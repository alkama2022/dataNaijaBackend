'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { headers } from 'next/headers'
import bcrypt from 'bcryptjs'
import { prisma } from '@/lib/prisma'
import { signToken } from '@/lib/auth'
import {
  endAdminSession,
  requireAdmin,
  startAdminSession,
} from '@/lib/admin/session'
import { saveSettings } from '@/lib/admin/settings'
import { naira } from '@/lib/admin/analytics'
import {
  markOrderDelivered as markOrderDeliveredAction,
  refundHeldOrder,
  OrderError,
} from '@/lib/admin/orders'
import { writeAuditLog } from '@/lib/audit'
import { logger } from '@/lib/logger'
import { syncProviderPrices } from '@/lib/provider-pricing-sync'
import { consume } from '@/lib/rate-limit'
import { calculateCurrentPrice } from '@/lib/pricing'
import { computeNextRun, resolveAnchor } from '@/lib/auto_buy/schedule'
import { encryptPaymentField } from '@/lib/payment-encryption'
import { validateNuban } from '@/lib/validators'

/**
 * The admin panel's writes.
 *
 * Every action is a server action, so the pages stay simple: a plain
 * `<form action={...}>` and the page re-renders with the new data.
 *
 * After a write the action redirects back with a `?msg=` (or `?error=`)
 * query parameter. That keeps the result visible without needing a
 * client-side state library.
 */

/** Goes back to `path` with a success message. */
function flash(path: string, message: string): never {
  redirect(`${path}?msg=${encodeURIComponent(message)}`)
}

/** Goes back to `path` with an error message. */
function fail(path: string, message: string): never {
  redirect(`${path}?error=${encodeURIComponent(message)}`)
}

/** Reads a trimmed string field. */
function text(formData: FormData, key: string): string {
  return String(formData.get(key) ?? '').trim()
}

/** The message of an expected failure, or a generic one. */
function messageOf(error: unknown): string {
  if (error instanceof OrderError) return error.message
  return 'Something went wrong. Please try again.'
}

// ── Session ───────────────────────────────────────────────────────

export async function signInAction(formData: FormData) {
  const adminUsername = text(formData, 'username').toLowerCase()
  const password = String(formData.get('password') ?? '')
  const next = text(formData, 'next') || '/admin'

  if (adminUsername.length < 3 || adminUsername.length > 64 || password.length < 6) {
    fail('/admin/signin', 'Invalid credentials')
  }

  const clientIp =
    ((await headers()).get('x-forwarded-for'))?.split(',')[0]?.trim() ?? 'unknown'
  const [userLimit, ipLimit] = await Promise.all([
    consume('admin-signin:u:' + adminUsername, { limit: 5, windowMs: 15 * 60_000 }),
    consume('admin-signin:i:' + clientIp, { limit: 20, windowMs: 15 * 60_000 }),
  ])
  if (!userLimit.allowed || !ipLimit.allowed) {
    await writeAuditLog({
      actorType: 'admin', eventType: 'admin.signin.rate_limited',
      outcome: 'failure', metadata: { reason: 'too_many_attempts' },
    })
    fail('/admin/signin', 'Too many sign-in attempts. Please try again later.')
  }
  let user: Awaited<ReturnType<typeof prisma.user.findUnique>>
  try {
    user = await prisma.user.findUnique({ where: { adminUsername } })
  } catch (error) {
    logger.error({
      event: 'admin.signin.database_unavailable',
      error,
      errorCode: 'DATABASE_UNAVAILABLE',
    })
    fail('/admin/signin', 'Sign-in is temporarily unavailable. Please try again.')
  }
  // The same message for an unknown number and a wrong password, so the
  // form does not confirm which accounts exist.
  if (!user || !user.isAdmin) {
    await writeAuditLog({
      actorType: 'admin',
      eventType: 'admin.signin.failure',
      outcome: 'failure',
      metadata: { reason: 'invalid_credentials' },
    })
    fail('/admin/signin', 'Invalid credentials')
  }
  if (user.isSuspended) {
    await writeAuditLog({
      actorType: 'admin',
      actorId: user.id,
      eventType: 'admin.signin.failure',
      outcome: 'failure',
      metadata: { reason: 'suspended' },
    })
    fail('/admin/signin', 'This account is suspended.')
  }

  const matches = await bcrypt.compare(password, user.passwordHash)
  if (!matches) {
    await writeAuditLog({
      actorType: 'admin',
      actorId: user.id,
      eventType: 'admin.signin.failure',
      outcome: 'failure',
      metadata: { reason: 'wrong_password' },
    })
    fail('/admin/signin', 'Invalid credentials')
  }

  const token = await signToken({
    userId: user.id,
    phone: user.phone,
    tokenVersion: user.tokenVersion,
  } as { userId: string; phone: string; tokenVersion: number })
  startAdminSession(token)

  await writeAuditLog({
    actorType: 'admin',
    actorId: user.id,
    eventType: 'admin.signin.success',
    outcome: 'success',
  })

  redirect(next === '/admin' || next.startsWith('/admin/') ? next : '/admin')
}

export async function signOutAction() {
  endAdminSession()
  redirect('/admin/signin')
}

// ── Prices ────────────────────────────────────────────────────────

export async function savePlanPrices(formData: FormData) {
  await requireAdmin()
  const priceUpdates: Array<{ planId: string; price: number }> = []
  const costUpdates: Array<{
    planId: string
    providerId: string
    cost: number | null
  }> = []

  for (const [key, value] of Array.from(formData.entries())) {
    if (key.startsWith('price-')) {
      const planId = key.slice('price-'.length)
      const price = Number(String(value))
      if (!planId || !Number.isSafeInteger(price) || price <= 0) {
        fail('/admin/prices', 'Enter a valid sell price.')
      }
      priceUpdates.push({ planId, price })
      continue
    }

    if (key.startsWith('cost:')) {
      const [, providerId, planId] = key.split(':')
      const rawCost = String(value).trim()
      const cost = rawCost === '' ? null : Number(rawCost)
      if (
        !providerId ||
        !planId ||
        (cost !== null && (!Number.isSafeInteger(cost) || cost < 0))
      ) {
        fail('/admin/prices', 'Enter a valid provider cost or leave it blank.')
      }
      costUpdates.push({ providerId, planId, cost })
    }
  }

  if (priceUpdates.length === 0 && costUpdates.length === 0) {
    fail('/admin/prices', 'Nothing to save.')
  }

  await prisma.$transaction(async (tx) => {
    for (const update of priceUpdates) {
      await tx.dataPlan.update({
        where: { id: update.planId },
        data: { price: update.price },
      })
    }

    for (const update of costUpdates) {
      if (update.cost === null) {
        await tx.providerPlanCost.deleteMany({
          where: {
            providerId: update.providerId,
            planId: update.planId,
          },
        })
      } else {
        await tx.providerPlanCost.upsert({
          where: {
            providerId_planId: {
              providerId: update.providerId,
              planId: update.planId,
            },
          },
          create: {
            providerId: update.providerId,
            planId: update.planId,
            cost: update.cost,
            source: 'manual',
          },
          update: { cost: update.cost, source: 'manual', lastSyncError: null },
        })
      }
    }
  })
  revalidatePath('/admin/prices')
  revalidatePath('/admin/providers')
  await writeAuditLog({
    actorType: 'admin',
    eventType: 'admin.price.change',
    outcome: 'success',
    metadata: { priceUpdateCount: priceUpdates.length, costUpdateCount: costUpdates.length },
  })
  flash('/admin/prices', 'Prices and provider costs saved.')
}

export async function togglePlanActive(formData: FormData) {
  await requireAdmin()
  const planId = text(formData, 'planId')
  const plan = await prisma.dataPlan.findUnique({ where: { id: planId } })
  if (!plan) fail('/admin/prices', 'Plan not found.')

  await prisma.dataPlan.update({
    where: { id: planId },
    data: { isActive: !plan.isActive },
  })
  revalidatePath('/admin/prices')
  flash('/admin/prices', `${plan.id} switched ${plan.isActive ? 'off' : 'on'}.`)
}

export async function addPlan(formData: FormData) {
  await requireAdmin()
  const networkName = text(formData, 'network')
  const type = text(formData, 'type')
  const size = text(formData, 'size')
  const sellPrice = Number(text(formData, 'sellPrice'))

  if (!networkName || !type || !size) {
    fail('/admin/prices', 'Network, data type and plan size are required.')
  }
  if (!Number.isSafeInteger(sellPrice) || sellPrice <= 0) {
    fail('/admin/prices', 'Enter a valid sell price.')
  }

  const network = await prisma.network.findFirst({ where: { name: networkName } })
  if (!network) {
    fail('/admin/prices', 'That network does not exist.')
  }

  // The plan id is derived from its details so the seed and the admin
  // panel produce the same rows.
  const id = `${network.name}-${type}-${size}`
  const existing = await prisma.dataPlan.findUnique({ where: { id } })
  if (existing) {
    fail('/admin/prices', 'That plan already exists.')
  }

  await prisma.dataPlan.create({
    data: {
      id,
      networkId: network.id,
      type,
      gb: size,
      days: '30 Days',
      price: Math.round(sellPrice),
      isActive: true,
    },
  })

  revalidatePath('/admin/prices')
  flash('/admin/prices', 'Plan added. Press Save prices to publish it.')
}

export async function savePricingRule(formData: FormData) {
  const admin = await requireAdmin()
  const scope = text(formData, 'scope')
  const networkId = text(formData, 'networkId')
  const planId = text(formData, 'planId')
  if (!['GLOBAL', 'NETWORK', 'PLAN'].includes(scope)) {
    fail('/admin/prices', 'Choose a valid pricing rule scope.')
  }

  let scopeKey = 'global'
  let resolvedNetworkId: string | null = null
  let resolvedPlanId: string | null = null
  if (scope === 'NETWORK') {
    const network = await prisma.network.findUnique({ where: { id: networkId } })
    if (!network) fail('/admin/prices', 'Choose an existing network.')
    resolvedNetworkId = network.id
    scopeKey = `network:${network.id}`
  } else if (scope === 'PLAN') {
    const plan = await prisma.dataPlan.findUnique({
      where: { id: planId },
      select: { id: true, networkId: true },
    })
    if (!plan) fail('/admin/prices', 'Choose an existing bundle.')
    resolvedPlanId = plan.id
    resolvedNetworkId = plan.networkId
    scopeKey = `plan:${plan.id}`
  }

  function optionalInteger(name: string, maximum = 10_000_000) {
    const raw = text(formData, name)
    if (!raw) return null
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
      fail('/admin/prices', `Enter a valid ${name}.`)
    }
    return value
  }

  const fixedProfit = optionalInteger('fixedProfit')
  const percentageBps = optionalInteger('percentageBps', 1_000_000)
  const minimumProfit = optionalInteger('minimumProfit')
  const transactionFee = optionalInteger('transactionFee')
  const maximumSellingPrice = optionalInteger('maximumSellingPrice')
  const isActive = text(formData, 'isActive') === 'true'
  if (
    fixedProfit === null &&
    percentageBps === null &&
    minimumProfit === null &&
    transactionFee === null &&
    maximumSellingPrice === null
  ) {
    fail('/admin/prices', 'Enter at least one pricing rule value.')
  }
  if (scope === 'GLOBAL' && minimumProfit === null) {
    fail('/admin/prices', 'Configure a global minimum profit before pricing.')
  }

  const previous = await prisma.pricingRule.findUnique({ where: { scopeKey } })
  await prisma.pricingRule.upsert({
    where: { scopeKey },
    create: {
      scope,
      scopeKey,
      networkId: resolvedNetworkId,
      planId: resolvedPlanId,
      fixedProfit,
      percentageBps,
      minimumProfit,
      transactionFee,
      maximumSellingPrice,
      isActive,
      createdById: admin.id,
      updatedById: admin.id,
    },
    update: {
      scope,
      networkId: resolvedNetworkId,
      planId: resolvedPlanId,
      fixedProfit,
      percentageBps,
      minimumProfit,
      transactionFee,
      maximumSellingPrice,
      isActive,
      updatedById: admin.id,
    },
  })
  await writeAuditLog({
    actorType: 'admin',
    actorId: admin.id,
    eventType: 'admin.pricing_rule.updated',
    outcome: 'success',
    previousState: previous
      ? {
          fixedProfit: previous.fixedProfit,
          percentageBps: previous.percentageBps,
          minimumProfit: previous.minimumProfit,
          transactionFee: previous.transactionFee,
          maximumSellingPrice: previous.maximumSellingPrice,
          isActive: previous.isActive,
        }
      : undefined,
    newState: {
      scope,
      scopeKey,
      fixedProfit,
      percentageBps,
      minimumProfit,
      transactionFee,
      maximumSellingPrice,
      isActive,
    },
  })
  revalidatePath('/admin/prices')
  revalidatePath('/admin/providers')
  flash('/admin/prices', 'Dynamic pricing rule saved.')
}

export async function saveProviderPricingPolicy(formData: FormData) {
  const admin = await requireAdmin()
  const providerId = text(formData, 'providerId')
  const maxPriceAgeMinutes = Number(text(formData, 'maxPriceAgeMinutes'))
  const pricingSyncIntervalMinutes = Number(
    text(formData, 'pricingSyncIntervalMinutes')
  )
  if (
    !Number.isSafeInteger(maxPriceAgeMinutes) ||
    maxPriceAgeMinutes < 1 ||
    maxPriceAgeMinutes > 1440 ||
    !Number.isSafeInteger(pricingSyncIntervalMinutes) ||
    pricingSyncIntervalMinutes < 1 ||
    pricingSyncIntervalMinutes > 1440 ||
    maxPriceAgeMinutes < pricingSyncIntervalMinutes
  ) {
    fail(
      '/admin/prices',
      'Price freshness must be at least as long as the synchronization interval.'
    )
  }
  const previous = await prisma.provider.findUnique({
    where: { id: providerId },
  })
  if (!previous) fail('/admin/prices', 'Provider not found.')
  await prisma.provider.update({
    where: { id: providerId },
    data: { maxPriceAgeMinutes, pricingSyncIntervalMinutes },
  })
  await writeAuditLog({
    actorType: 'admin',
    actorId: admin.id,
    eventType: 'admin.provider.pricing_policy.updated',
    outcome: 'success',
    previousState: {
      maxPriceAgeMinutes: previous.maxPriceAgeMinutes,
      pricingSyncIntervalMinutes: previous.pricingSyncIntervalMinutes,
    },
    newState: { maxPriceAgeMinutes, pricingSyncIntervalMinutes },
    metadata: { providerId },
  })
  revalidatePath('/admin/prices')
  revalidatePath('/admin/providers')
  flash('/admin/prices', 'Provider price policy saved.')
}

export async function syncProviderPricesAction() {
  const admin = await requireAdmin()
  try {
    const result = await syncProviderPrices({ force: true })
    await writeAuditLog({
      actorType: 'admin',
      actorId: admin.id,
      eventType: 'admin.provider.price_sync.requested',
      outcome: 'success',
      metadata: result,
    })
    revalidatePath('/admin/prices')
    revalidatePath('/admin/providers')
    flash('/admin/prices', `Price sync finished: ${result.status}.`)
  } catch (error) {
    logger.error({ event: 'admin.provider.price_sync.failed', actorId: admin.id, error })
    fail('/admin/prices', 'Price synchronization failed. Check provider status.')
  }
}

// ── Providers ─────────────────────────────────────────────────────

export async function toggleProviderActive(formData: FormData) {
  await requireAdmin()
  const providerId = text(formData, 'providerId')
  const provider = await prisma.provider.findUnique({ where: { id: providerId } })
  if (!provider) {
    fail('/admin/providers', 'Provider not found.')
  }

  await prisma.provider.update({
    where: { id: providerId },
    data: { isActive: !provider.isActive },
  })
  revalidatePath('/admin/providers')
  await writeAuditLog({
    actorType: 'admin',
    eventType: 'admin.provider.toggle',
    outcome: 'success',
    metadata: { providerId, providerName: provider.name, wasActive: provider.isActive, nowActive: !provider.isActive },
  })
  flash(
    '/admin/providers',
    `${provider.name} switched ${provider.isActive ? 'off' : 'on'}.`
  )
}

export async function toggleProviderOutage(formData: FormData) {
  await requireAdmin()
  const providerId = text(formData, 'providerId')
  const provider = await prisma.provider.findUnique({ where: { id: providerId } })
  if (!provider) {
    fail('/admin/providers', 'Provider not found.')
  }

  await prisma.provider.update({
    where: { id: providerId },
    data: { isDown: !provider.isDown },
  })
  revalidatePath('/admin/providers')
  flash(
    '/admin/providers',
    provider.isDown
      ? `${provider.name} is back online.`
      : `${provider.name} marked down in routing settings.`
  )
}

export async function recordProviderBalance(formData: FormData) {
  await requireAdmin()
  const providerId = text(formData, 'providerId')
  const amount = Number(text(formData, 'amount'))

  if (!Number.isSafeInteger(amount) || amount <= 0) {
    fail('/admin/providers', 'Enter a valid amount.')
  }

  const provider = await prisma.provider.findUnique({ where: { id: providerId } })
  if (!provider) {
    fail('/admin/providers', 'Provider not found.')
  }

  // The money is moved in the provider's own dashboard, so this records
  // the balance it reports rather than adding to it.
  await prisma.provider.update({
    where: { id: providerId },
    data: { walletBalance: Math.round(amount) },
  })
  revalidatePath('/admin/providers')
  flash(
    '/admin/providers',
    `${provider.name}'s wallet balance recorded as ${naira(amount)}.`
  )
}

export async function addProvider(formData: FormData) {
  await requireAdmin()
  const name = text(formData, 'name')
  const baseUrl = text(formData, 'baseUrl')
  const apiKeyEnv = text(formData, 'apiKeyEnv')
  const resolvePath = text(formData, 'resolvePath') || '/resolve-bundle'
  const purchasePath = text(formData, 'purchasePath') || '/purchase'
  const verifyPath = text(formData, 'verifyPath') || '/verify-delivery'
  const timeoutMs = Number(text(formData, 'timeoutMs') || '15000')
  const supportedNetworksRaw = text(formData, 'supportedNetworks')
  const supportedServicesRaw = text(formData, 'supportedServices')
  const supportedNetworks: string[] =
    supportedNetworksRaw === ''
      ? []
      : supportedNetworksRaw
          .split(',')
          .map((value) => value.trim().toUpperCase())
          .filter((value) => value.length > 0)
  const supportedServices: string[] =
    supportedServicesRaw === ''
      ? []
      : supportedServicesRaw
          .split(',')
          .map((value) => value.trim().toLowerCase())
          .filter((value) => value.length > 0)
  if (name.length < 2 || name.length > 80) {
    fail('/admin/providers', 'Enter a valid provider name.')
  }
  if (!apiKeyEnv || !/^[A-Z][A-Z0-9_]*$/.test(apiKeyEnv)) {
    fail('/admin/providers', 'Use an environment variable name such as PROVIDER_A_API_KEY.')
  }
  if (baseUrl) {
    try {
      const url = new URL(baseUrl)
      if (url.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
        fail('/admin/providers', 'Production provider URLs must use HTTPS.')
      }
    } catch {
      fail('/admin/providers', 'Enter a valid provider base URL.')
    }
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) {
    fail('/admin/providers', 'Timeout must be between 1,000 and 120,000 milliseconds.')
  }
  await prisma.provider.create({
    data: {
      name,
      adapterKey: 'generic-http-v1',
      baseUrl: baseUrl || null,
      apiKeyEnv,
      resolvePath,
      purchasePath,
      verifyPath,
      timeoutMs,
      supportedNetworks,
      supportedServices,
      isActive: true,
    },
  })
  await writeAuditLog({
    actorType: 'admin',
    eventType: 'admin.provider.created',
    outcome: 'success',
    metadata: { name, baseUrl: baseUrl || null, apiKeyEnv },
  })
  revalidatePath('/admin/providers')
  flash('/admin/providers', `${name} added. Set ${apiKeyEnv} in the server environment.`)
}

export async function editProvider(formData: FormData) {
  await requireAdmin()
  const providerId = text(formData, 'providerId')
  const name = text(formData, 'name')
  const baseUrl = text(formData, 'baseUrl')
  const apiKeyEnv = text(formData, 'apiKeyEnv')
  const resolvePath = text(formData, 'resolvePath') || '/resolve-bundle'
  const purchasePath = text(formData, 'purchasePath') || '/purchase'
  const verifyPath = text(formData, 'verifyPath') || '/verify-delivery'
  const timeoutMs = Number(text(formData, 'timeoutMs') || '15000')
  const walletLowThreshold = Number(text(formData, 'walletLowThreshold') || '10000')
  const maxSingleTransactionRaw = text(formData, 'maxSingleTransaction')
  const maxSingleTransaction =
    maxSingleTransactionRaw === '' ? null : Number(maxSingleTransactionRaw)
  const defaultRoutingPriority = Number(
    text(formData, 'defaultRoutingPriority') || '0'
  )
  const supportedNetworksRaw = text(formData, 'supportedNetworks')
  const supportedServicesRaw = text(formData, 'supportedServices')

  if (!providerId) fail('/admin/providers', 'Provider not specified.')
  if (name.length < 2 || name.length > 80) {
    fail('/admin/providers', 'Enter a valid provider name.')
  }
  if (!apiKeyEnv || !/^[A-Z][A-Z0-9_]*$/.test(apiKeyEnv)) {
    fail('/admin/providers', 'Use an environment variable name such as PROVIDER_A_API_KEY.')
  }
  if (baseUrl) {
    try {
      const url = new URL(baseUrl)
      if (url.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
        fail('/admin/providers', 'Production provider URLs must use HTTPS.')
      }
    } catch {
      fail('/admin/providers', 'Enter a valid provider base URL.')
    }
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) {
    fail('/admin/providers', 'Timeout must be between 1,000 and 120,000 milliseconds.')
  }
  if (!Number.isSafeInteger(walletLowThreshold) || walletLowThreshold < 0) {
    fail('/admin/providers', 'Enter a valid wallet low threshold.')
  }
  if (
    maxSingleTransaction !== null &&
    (!Number.isSafeInteger(maxSingleTransaction) || maxSingleTransaction <= 0)
  ) {
    fail('/admin/providers', 'Enter a valid maximum single transaction amount.')
  }
  if (!Number.isSafeInteger(defaultRoutingPriority)) {
    fail('/admin/providers', 'Enter a valid routing priority.')
  }

  const supportedNetworks: string[] =
    supportedNetworksRaw === ''
      ? []
      : supportedNetworksRaw
          .split(',')
          .map((value) => value.trim().toUpperCase())
          .filter((value) => value.length > 0)
  const supportedServices: string[] =
    supportedServicesRaw === ''
      ? []
      : supportedServicesRaw
          .split(',')
          .map((value) => value.trim().toLowerCase())
          .filter((value) => value.length > 0)

  const previous = await prisma.provider.findUnique({ where: { id: providerId } })
  if (!previous) fail('/admin/providers', 'Provider not found.')

  const credentialRotated = previous.apiKeyEnv !== apiKeyEnv

  await prisma.provider.update({
    where: { id: providerId },
    data: {
      name,
      baseUrl: baseUrl || null,
      apiKeyEnv,
      resolvePath,
      purchasePath,
      verifyPath,
      timeoutMs,
      walletLowThreshold: Math.round(walletLowThreshold),
      maxSingleTransaction,
      defaultRoutingPriority,
      supportedNetworks,
      supportedServices,
      ...(credentialRotated ? { credentialLastRotatedAt: new Date() } : {}),
    },
  })
  revalidatePath('/admin/providers')
  await writeAuditLog({
    actorType: 'admin',
    eventType: 'admin.provider.updated',
    outcome: 'success',
    previousState: {
      name: previous.name,
      apiKeyEnv: previous.apiKeyEnv,
      baseUrl: previous.baseUrl,
      isActive: previous.isActive,
    },
    newState: {
      name,
      apiKeyEnv,
      baseUrl: baseUrl || null,
      credentialRotated,
    },
    metadata: { providerId },
  })
  flash(
    '/admin/providers',
    `${name} updated.${credentialRotated ? ` New credential variable ${apiKeyEnv} must be set on the server.` : ''}`
  )
}

export async function deleteProvider(formData: FormData) {
  await requireAdmin()
  const providerId = text(formData, 'providerId')
  if (!providerId) fail('/admin/providers', 'Provider not specified.')

  const provider = await prisma.provider.findUnique({ where: { id: providerId } })
  if (!provider) fail('/admin/providers', 'Provider not found.')

  const hasTransactions = await prisma.transaction.findFirst({
    where: { providerId },
    select: { id: true },
  })
  if (hasTransactions) {
    fail(
      '/admin/providers',
      `${provider.name} cannot be removed because it has recorded transactions. Switch it off instead.`
    )
  }

  await prisma.provider.delete({ where: { id: providerId } })
  revalidatePath('/admin/providers')
  await writeAuditLog({
    actorType: 'admin',
    eventType: 'admin.provider.deleted',
    outcome: 'success',
    metadata: { providerId, providerName: provider.name },
  })
  flash('/admin/providers', `${provider.name} removed.`)
}

export async function testProviderConnection(formData: FormData) {
  const admin = await requireAdmin()
  const providerId = text(formData, 'providerId')
  const provider = await prisma.provider.findUnique({ where: { id: providerId } })
  if (!provider) fail('/admin/providers', 'Provider not found.')

  const plans = await prisma.dataPlan.findMany({
    where: { isActive: true },
    include: { network: { select: { name: true } } },
    take: 1,
  })
  const plan = plans[0]
  if (!plan) fail('/admin/providers', 'No active plan available to test against.')

  const { runProviderHealthCheck } = await import('@/lib/admin/health')
  const result = await runProviderHealthCheck(providerId, {
    actorType: 'admin',
    actorId: admin.id,
  })

  revalidatePath('/admin/providers')
  flash(
    '/admin/providers',
    `${provider.name} connection test: ${result.status}.${
      result.error ? ` (${result.error})` : ''
    }`
  )
}

export async function runAllHealthChecksAction() {
  await requireAdmin()
  const { runAllProviderHealthChecks } = await import('@/lib/admin/health')
  const results = await runAllProviderHealthChecks({ actorType: 'admin' })
  const failures = results.filter((result) => result.status === 'unavailable')
  revalidatePath('/admin/providers')
  flash(
    '/admin/providers',
    `Health check complete: ${results.length} provider(s) checked, ${failures.length} unavailable.`
  )
}

export async function setProviderRoutingPriority(formData: FormData) {
  await requireAdmin()
  const providerId = text(formData, 'providerId')
  const networkId = text(formData, 'networkId') || null
  const planId = text(formData, 'planId') || null
  const priorityRaw = text(formData, 'priority')
  const priority = Number(priorityRaw)
  const isActive = text(formData, 'isActive') === 'true'

  if (!providerId) fail('/admin/providers', 'Provider not specified.')
  if (!Number.isSafeInteger(priority) || priority < 0 || priority > 1000) {
    fail('/admin/providers', 'Enter a valid priority between 0 and 1000.')
  }
  if (!networkId && !planId) {
    fail('/admin/providers', 'Choose a network or a plan to scope the priority to.')
  }

  const provider = await prisma.provider.findUnique({ where: { id: providerId } })
  if (!provider) fail('/admin/providers', 'Provider not found.')
  if (networkId) {
    const network = await prisma.network.findUnique({ where: { id: networkId } })
    if (!network) fail('/admin/providers', 'Choose an existing network.')
  }
  if (planId) {
    const plan = await prisma.dataPlan.findUnique({ where: { id: planId } })
    if (!plan) fail('/admin/providers', 'Choose an existing plan.')
  }

  const existing = await prisma.providerRoutingPriority.findFirst({
    where: { providerId, networkId, planId },
  })
  if (existing) {
    await prisma.providerRoutingPriority.update({
      where: { id: existing.id },
      data: { priority, isActive },
    })
  } else {
    await prisma.providerRoutingPriority.create({
      data: { providerId, networkId, planId, priority, isActive },
    })
  }
  revalidatePath('/admin/providers')
  await writeAuditLog({
    actorType: 'admin',
    eventType: 'admin.provider.routing_priority.updated',
    outcome: 'success',
    metadata: { providerId, networkId, planId, priority, isActive },
  })
  flash('/admin/providers', 'Routing priority saved.')
}

export async function savePaymentMethod(formData: FormData) {
  const admin = await requireAdmin()
  const key = text(formData, 'key')
  const name = text(formData, 'name')
  const type = text(formData, 'type')
  const gateway = text(formData, 'gateway') || 'Manual'
  const instructions = text(formData, 'instructions')
  const accountName = text(formData, 'accountName')
  const accountNumber = text(formData, 'accountNumber')
  const bankName = text(formData, 'bankName')
  const sortOrder = Number(text(formData, 'sortOrder') || '0')
  if (!key || key.length > 80 || !name || name.length > 100) {
    fail('/admin/payments', 'Enter a valid payment method key and name.')
  }
  if (!['Gateway', 'BankTransfer', 'Manual'].includes(type)) {
    fail('/admin/payments', 'Choose a valid payment method type.')
  }
  if (!Number.isSafeInteger(sortOrder) || sortOrder < 0) {
    fail('/admin/payments', 'Enter a valid sort order.')
  }

  // Validate NUBAN for bank transfer methods that provide an account number.
  if (type === 'BankTransfer' && accountNumber) {
    if (!validateNuban(accountNumber)) {
      fail('/admin/payments', 'Enter a valid Nigerian bank account number (NUBAN).')
    }
  }

  // Encrypt sensitive bank details before persisting. Encryption is required
  // when a PAYMENT_ENCRYPTION_KEY is configured; without it, bank details
  // cannot be stored securely.
  const encryptedAccountName = accountName ? encryptPaymentField(accountName) : null
  const encryptedAccountNumber = accountNumber ? encryptPaymentField(accountNumber) : null
  const encryptedBankName = bankName ? encryptPaymentField(bankName) : null

  if (
    (accountName && !encryptedAccountName) ||
    (accountNumber && !encryptedAccountNumber) ||
    (bankName && !encryptedBankName)
  ) {
    fail(
      '/admin/payments',
      'Payment encryption is not configured. Set PAYMENT_ENCRYPTION_KEY on the server (32 hex bytes, e.g. `openssl rand -hex 32`).'
    )
  }

  await prisma.paymentMethod.upsert({
    where: { key },
    create: {
      key,
      name,
      type,
      gateway,
      instructions: instructions || null,
      accountName: encryptedAccountName,
      accountNumber: encryptedAccountNumber,
      bankName: encryptedBankName,
      sortOrder,
      isActive: true,
    },
    update: {
      name,
      type,
      gateway,
      instructions: instructions || null,
      accountName: encryptedAccountName,
      accountNumber: encryptedAccountNumber,
      bankName: encryptedBankName,
      sortOrder,
    },
  })
  await writeAuditLog({
    actorType: 'admin',
    actorId: admin.id,
    eventType: 'admin.payment_method.saved',
    outcome: 'success',
    metadata: { key, name, type, gateway },
  })
  revalidatePath('/admin/payments')
  flash('/admin/payments', `${name} saved.`)
}

export async function togglePaymentMethod(formData: FormData) {
  const admin = await requireAdmin()
  const id = text(formData, 'methodId')
  const method = await prisma.paymentMethod.findUnique({ where: { id } })
  if (!method) fail('/admin/payments', 'Payment method not found.')
  await prisma.paymentMethod.update({
    where: { id },
    data: { isActive: !method.isActive },
  })
  await writeAuditLog({
    actorType: 'admin',
    actorId: admin.id,
    eventType: 'admin.payment_method.toggle',
    outcome: 'success',
    metadata: { methodId: id, nowActive: !method.isActive },
  })
  revalidatePath('/admin/payments')
  flash('/admin/payments', `${method.name} switched ${method.isActive ? 'off' : 'on'}.`)
}

export async function approveManualFunding(formData: FormData) {
  const admin = await requireAdmin()
  const paymentId = text(formData, 'paymentId')
  const note = text(formData, 'reviewNote')
  const payment = await prisma.walletPayment.findUnique({
    where: { id: paymentId },
    include: { user: { select: { id: true, fullName: true } } },
  })
  if (!payment) fail('/admin/payments', 'Funding request not found.')
  if (payment.status !== 'Pending') {
    fail('/admin/payments', 'This funding request was already reviewed.')
  }
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.walletPayment.updateMany({
      where: { id: paymentId, status: 'Pending' },
      data: {
        status: 'Credited',
        gateway: 'Manual',
        reviewedById: admin.id,
        reviewNote: note || null,
        completedAt: new Date(),
      },
    })
    if (claimed.count !== 1) throw new Error('Funding request could not be claimed.')
    await tx.user.update({
      where: { id: payment.userId },
      data: { balance: { increment: payment.amount } },
    })
    await tx.transaction.create({
      data: {
        userId: payment.userId,
        title: 'Wallet Funding',
        subtitle: payment.method,
        amount: payment.amount,
        status: 'Successful',
        phone: '-',
        ref: payment.reference,
        typeKey: 'w',
        date: new Date(),
      },
    })
  })
  await writeAuditLog({
    actorType: 'admin',
    actorId: admin.id,
    customerId: payment.userId,
    transactionRef: payment.reference,
    eventType: 'wallet.manual_funding.approved',
    outcome: 'success',
    metadata: { amount: payment.amount, customer: payment.user.fullName, note: note || null },
  })
  revalidatePath('/admin/payments')
  flash('/admin/payments', 'Manual funding approved and credited.')
}

export async function rejectManualFunding(formData: FormData) {
  const admin = await requireAdmin()
  const paymentId = text(formData, 'paymentId')
  const note = text(formData, 'reviewNote')
  const payment = await prisma.walletPayment.findUnique({ where: { id: paymentId } })
  if (!payment) fail('/admin/payments', 'Funding request not found.')
  if (payment.status !== 'Pending') {
    fail('/admin/payments', 'This funding request was already reviewed.')
  }
  await prisma.walletPayment.update({
    where: { id: paymentId },
    data: {
      status: 'Rejected',
      gateway: 'Manual',
      reviewedById: admin.id,
      reviewNote: note || null,
      completedAt: new Date(),
    },
  })
  await writeAuditLog({
    actorType: 'admin',
    actorId: admin.id,
    customerId: payment.userId,
    transactionRef: payment.reference,
    eventType: 'wallet.manual_funding.rejected',
    outcome: 'success',
    metadata: { amount: payment.amount, note: note || null },
  })
  revalidatePath('/admin/payments')
  flash('/admin/payments', 'Manual funding request rejected.')
}

// ── Users ─────────────────────────────────────────────────────────

export async function toggleUserSuspension(formData: FormData) {
  await requireAdmin()
  const userId = text(formData, 'userId')
  const user = await prisma.user.findUnique({ where: { id: userId } })
  if (!user) {
    fail('/admin/users', 'User not found.')
  }
  if (user.isAdmin) {
    fail('/admin/users', 'Admins cannot be suspended here.')
  }

  await prisma.user.update({
    where: { id: userId },
    data: {
      isSuspended: !user.isSuspended,
      ...((!user.isSuspended) ? { tokenVersion: { increment: 1 } } : {}),
    },
  })
  revalidatePath('/admin/users')
  await writeAuditLog({
    actorType: 'admin',
    customerId: userId,
    eventType: user.isSuspended ? 'admin.user.unsuspended' : 'admin.user.suspended',
    outcome: 'success',
    metadata: { userId, fullName: user.fullName },
  })
  flash(
    '/admin/users',
    user.isSuspended
      ? `${user.fullName} reactivated.`
      : `${user.fullName} suspended.`
  )
}

// ── Orders ────────────────────────────────────────────────────────

export async function markOrderDelivered(formData: FormData) {
  await requireAdmin()
  const transactionId = text(formData, 'transactionId')

  try {
    const ref = await markOrderDeliveredAction(transactionId)
    revalidatePath('/admin/orders')
    flash('/admin/orders', `${ref} marked as delivered.`)
  } catch (error) {
    fail('/admin/orders', messageOf(error))
  }
}

export async function refundOrder(formData: FormData) {
  await requireAdmin()
  const transactionId = text(formData, 'transactionId')

  try {
    const refund = await refundHeldOrder(transactionId)
    revalidatePath('/admin/orders')
    flash(
      '/admin/orders',
      `${naira(refund.amount)} refunded to ${refund.customer}'s wallet.`
    )
  } catch (error) {
    fail('/admin/orders', messageOf(error))
  }
}

// ── Auto-Buy ──────────────────────────────────────────────────────

export async function toggleAutoBuy(formData: FormData) {
  await requireAdmin()
  const scheduleId = text(formData, 'scheduleId')
  const status = text(formData, 'status')
  if (status !== 'Active' && status !== 'Paused') {
    fail('/admin/auto-buy', 'Invalid status.')
  }

  const schedule = await prisma.autoBuySchedule.findUnique({
    where: { id: scheduleId },
  })
  if (!schedule) {
    fail('/admin/auto-buy', 'Schedule not found.')
  }

  if (status === 'Active' && schedule.planId) {
    let currentSellingPrice = schedule.price
    try {
      const priced = await calculateCurrentPrice(schedule.planId)
      if (priced.sellingPrice > schedule.price) {
        fail('/admin/auto-buy',
          'Bundle price rose to \u20a6' + priced.sellingPrice +
          '. Customer must confirm before this rule can resume.')
      }
      currentSellingPrice = priced.sellingPrice
    } catch {
      // Pricing unavailable; resume at stored price, runner will re-check.
    }
    const now = new Date()
    const anchorAt = resolveAnchor({
      from: now, timezone: schedule.timezone,
      unit: schedule.unit as 'hours' | 'days' | 'weeks' | 'months',
      interval: schedule.interval, daysOfWeek: schedule.daysOfWeek,
      timeOfDay: schedule.timeOfDay, startDate: null,
    })
    await prisma.autoBuySchedule.update({
      where: { id: scheduleId },
      data: {
        status, price: currentSellingPrice, anchorAt,
        nextRunAt: computeNextRun(
          { frequency: schedule.frequency, interval: schedule.interval,
            unit: schedule.unit as 'hours' | 'days' | 'weeks' | 'months',
            daysOfWeek: schedule.daysOfWeek, timeOfDay: schedule.timeOfDay,
            timezone: schedule.timezone, anchorAt },
          now
        ),
        pendingSlot: null, consecutiveFailures: 0,
      },
    })
  } else {
    await prisma.autoBuySchedule.update({
      where: { id: scheduleId },
      data: { status, pendingSlot: null },
    })
  }
  revalidatePath('/admin/auto-buy')
  flash(
    '/admin/auto-buy',
    status === 'Active'
      ? schedule.network + ' ' + schedule.planGb + ' is active again.'
      : schedule.network + ' ' + schedule.planGb + ' paused.'
  )
}

// ── Referrals ─────────────────────────────────────────────────────

export async function saveReferralSettings(formData: FormData) {
  await requireAdmin()
  const firstBonus = text(formData, 'firstBonus')
  const commissionPct = text(formData, 'commissionPct')
  const monthlyCap = text(formData, 'monthlyCap')
  const minToWithdraw = text(formData, 'minToWithdraw')
  const lifetime = text(formData, 'lifetime')
  const whoCanEarn = text(formData, 'whoCanEarn')

  for (const value of [firstBonus, commissionPct, monthlyCap, minToWithdraw]) {
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      fail('/admin/referrals', 'Enter valid whole-number referral values.')
    }
  }
  if (Number(commissionPct) > 100) {
    fail('/admin/referrals', 'Commission cannot exceed 100%.')
  }
  if (!['Lifetime', '12 months', '6 months'].includes(lifetime)) {
    fail('/admin/referrals', 'Choose a valid referral duration.')
  }
  if (!['Everyone', 'Agents only'].includes(whoCanEarn)) {
    fail('/admin/referrals', 'Choose a valid referral audience.')
  }

  await saveSettings({
    'referral.enabled': formData.get('enabled') === 'on' ? '1' : '0',
    'referral.firstBonus': firstBonus,
    'referral.commissionPct': commissionPct,
    'referral.monthlyCap': monthlyCap,
    'referral.minToWithdraw': minToWithdraw,
    'referral.lifetime': lifetime,
    'referral.whoCanEarn': whoCanEarn,
  })
  revalidatePath('/admin/referrals')
  flash(
    '/admin/referrals',
    'Referral settings saved. Rewards are credited to referrers on every confirmed purchase.'
  )
}

// ── Routing ───────────────────────────────────────────────────────

export async function saveRoutingSettings(formData: FormData) {
  await requireAdmin()
  const weights = [
    text(formData, 'weightPrice'),
    text(formData, 'weightReliability'),
    text(formData, 'weightFault'),
    text(formData, 'weightAvailability'),
  ]
  if (
    weights.some(
      (value) => !/^\d{1,3}$/.test(value) || Number(value) > 100
    )
  ) {
    fail('/admin/providers', 'Routing weights must be between 0 and 100.')
  }

  const requestedMode = text(formData, 'mode')
  if (requestedMode !== 'smart' && requestedMode !== 'cheap') {
    fail('/admin/providers', 'Choose a valid routing mode.')
  }

  await saveSettings({
    'routing.mode': requestedMode,
    'routing.weight.price': weights[0],
    'routing.weight.reliability': weights[1],
    'routing.weight.fault': weights[2],
    'routing.weight.availability': weights[3],
  })
  revalidatePath('/admin/providers')
  flash(
    '/admin/providers',
    'Routing rules saved. Purchases use these weights when selecting a provider.'
  )
}

// ── Support inbox ────────────────────────────────────────────────

export async function supportReplyAction(formData: FormData) {
  const admin = await requireAdmin()
  const conversationId = text(formData, 'conversationId')
  const body = text(formData, 'body')
  if (!conversationId || body.length < 1) {
    fail('/admin/support', 'Enter a reply.')
  }
  const conversation = await prisma.supportConversation.findUnique({
    where: { id: conversationId },
  })
  if (!conversation) fail('/admin/support', 'Conversation not found.')

  await prisma.$transaction(async (tx) => {
    const message = await tx.supportMessage.create({
      data: {
        conversationId,
        senderId: admin.id,
        senderType: 'admin',
        body: body.slice(0, 4000),
      },
    })
    await tx.supportConversation.update({
      where: { id: conversationId },
      data: {
        lastMessageAt: message.createdAt,
        customerUnread: { increment: 1 },
        status: conversation.status === 'Resolved' ? 'Reopened' : conversation.status,
        resolvedAt: null,
      },
    })
    await tx.notification.create({
      data: {
        userId: conversation.customerId,
        title: 'New support reply',
        body: body.slice(0, 240),
        letter: 'S',
      },
    })
  })
  await writeAuditLog({
    actorType: 'admin',
    actorId: admin.id,
    customerId: conversation.customerId,
    eventType: 'support.reply.sent',
    newState: { conversationId },
    outcome: 'success',
  })
  revalidatePath('/admin/support')
  flash(`/admin/support?id=${encodeURIComponent(conversationId)}`, 'Reply sent.')
}

export async function supportNoteAction(formData: FormData) {
  const admin = await requireAdmin()
  const conversationId = text(formData, 'conversationId')
  const body = text(formData, 'body')
  if (!conversationId || body.length < 1) fail('/admin/support', 'Enter an internal note.')
  await prisma.supportInternalNote.create({
    data: { conversationId, authorId: admin.id, body: body.slice(0, 4000) },
  })
  await writeAuditLog({
    actorType: 'admin',
    actorId: admin.id,
    eventType: 'support.note.added',
    newState: { conversationId },
    outcome: 'success',
  })
  revalidatePath('/admin/support')
  flash(`/admin/support?id=${encodeURIComponent(conversationId)}`, 'Internal note added.')
}

export async function supportUpdateAction(formData: FormData) {
  const admin = await requireAdmin()
  const conversationId = text(formData, 'conversationId')
  const status = text(formData, 'status')
  const priority = text(formData, 'priority')
  const category = text(formData, 'category')
  const resolutionNotes = text(formData, 'resolutionNotes')
  if (!['Open', 'Pending', 'Resolved', 'Reopened'].includes(status)) {
    fail('/admin/support', 'Choose a valid support status.')
  }
  if (!['Low', 'Normal', 'High', 'Urgent'].includes(priority)) {
    fail('/admin/support', 'Choose a valid priority.')
  }
  const existing = await prisma.supportConversation.findUnique({
    where: { id: conversationId },
  })
  if (!existing) fail('/admin/support', 'Conversation not found.')

  await prisma.supportConversation.update({
    where: { id: conversationId },
    data: {
      status,
      priority,
      category: category.slice(0, 80),
      resolutionNotes: resolutionNotes.slice(0, 4000),
      assignedAgentId: formData.get('assignedToMe') === 'on' ? admin.id : existing.assignedAgentId,
      resolvedAt: status === 'Resolved' ? new Date() : null,
    },
  })
  await prisma.notification.create({
    data: {
      userId: existing.customerId,
      title: 'Support status updated',
      body: `Your conversation is now ${status.toLowerCase()}.`,
      letter: 'S',
    },
  })
  await writeAuditLog({
    actorType: 'admin',
    actorId: admin.id,
    customerId: existing.customerId,
    eventType: 'support.conversation.updated',
    previousState: { status: existing.status, priority: existing.priority },
    newState: { status, priority },
    outcome: 'success',
  })
  revalidatePath('/admin/support')
  flash(`/admin/support?id=${encodeURIComponent(conversationId)}`, 'Conversation updated.')
}
