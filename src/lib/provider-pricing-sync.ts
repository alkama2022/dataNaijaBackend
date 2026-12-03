import { randomUUID } from 'crypto'
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { writeAuditLog } from '@/lib/audit'
import { fetchLiveProviderPrice } from '@/lib/auto_buy/provider'

const PRICE_SYNC_LOCK_KEY = 'provider-pricing-sync'
const PRICE_SYNC_LOCK_TTL_MS = 15 * 60_000

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === 'P2002'
  )
}

async function acquireLock(now: Date, token: string): Promise<boolean> {
  try {
    await prisma.providerSyncLock.create({
      data: {
        key: PRICE_SYNC_LOCK_KEY,
        token,
        expiresAt: new Date(now.getTime() + PRICE_SYNC_LOCK_TTL_MS),
      },
    })
    return true
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
  }
  const claimed = await prisma.providerSyncLock.updateMany({
    where: { key: PRICE_SYNC_LOCK_KEY, expiresAt: { lt: now } },
    data: {
      token,
      expiresAt: new Date(now.getTime() + PRICE_SYNC_LOCK_TTL_MS),
    },
  })
  return claimed.count === 1
}

function maxRequestsPerRun(): number {
  const configured = Number(process.env.DATA_PROVIDER_SYNC_MAX_REQUESTS ?? 25)
  if (!Number.isSafeInteger(configured) || configured < 1) return 25
  return Math.min(configured, 250)
}

export async function syncProviderPrices(options?: {
  force?: boolean
  now?: Date
}) {
  const now = options?.now ?? new Date()
  const providerName = process.env.DATA_PROVIDER_NAME?.trim()
  if (!providerName) {
    throw new Error(
      'Set DATA_PROVIDER_NAME to identify the supplier behind DATA_PROVIDER_*.'
    )
  }

  const provider = await prisma.provider.upsert({
    where: { name: providerName },
    create: {
      name: providerName,
      adapterKey: 'generic-http-v1',
      isActive: false,
      isDown: false,
    },
    update: { adapterKey: 'generic-http-v1' },
  })

  if (
    !options?.force &&
    provider.pricingSyncedAt &&
    now.getTime() - provider.pricingSyncedAt.getTime() <
      provider.pricingSyncIntervalMinutes * 60_000
  ) {
    return { status: 'Skipped', reason: 'sync_interval_not_elapsed' }
  }

  const lockToken = randomUUID()
  if (!(await acquireLock(now, lockToken))) {
    return { status: 'Skipped', reason: 'sync_already_running' }
  }

  const startedAt = Date.now()
  const run = await prisma.providerSyncLog.create({
    data: { providerId: provider.id, status: 'Running' },
  })
  try {
    const plans = await prisma.dataPlan.findMany({
      where: { isActive: true, network: { isActive: true } },
      include: { network: true },
      orderBy: { id: 'asc' },
    })
    if (plans.length === 0) {
      await prisma.provider.update({
        where: { id: provider.id },
        data: {
          pricingSyncStatus: 'Unavailable',
          lastPricingError: 'There are no active products to synchronize.',
          pricingSyncedAt: now,
        },
      })
      await prisma.providerSyncLog.update({
        where: { id: run.id },
        data: {
          status: 'Failed',
          completedAt: new Date(),
          durationMs: Date.now() - startedAt,
          error: 'There are no active products to synchronize.',
        },
      })
      return { status: 'Failed', requested: 0, succeeded: 0, failed: 0 }
    }

    const limit = Math.min(maxRequestsPerRun(), plans.length)
    const cursor = provider.priceSyncCursor % plans.length
    const selected = Array.from({ length: limit }, (_, index) => {
      return plans[(cursor + index) % plans.length]
    })
    let succeeded = 0
    let failed = 0
    const failures: string[] = []

    for (const plan of selected) {
      const result = await fetchLiveProviderPrice({
        network: plan.network.name,
        planType: plan.type,
        planGb: plan.gb,
        planDays: plan.days,
        planId: plan.id,
      })
      if (result.available && result.providerCost !== null && result.fee !== null) {
        await prisma.providerPlanCost.upsert({
          where: {
            providerId_planId: { providerId: provider.id, planId: plan.id },
          },
          create: {
            providerId: provider.id,
            planId: plan.id,
            cost: result.providerCost,
            fee: result.fee,
            currency: result.currency,
            source: 'live',
            availability: 'available',
            lastVerifiedAt: result.verifiedAt,
            lastResponseMs: result.responseMs,
          },
          update: {
            cost: result.providerCost,
            fee: result.fee,
            currency: result.currency,
            source: 'live',
            availability: 'available',
            lastVerifiedAt: result.verifiedAt,
            lastSyncError: null,
            lastResponseMs: result.responseMs,
          },
        })
        await prisma.providerPriceHistory.create({
          data: {
            providerId: provider.id,
            planId: plan.id,
            cost: result.providerCost,
            fee: result.fee,
            currency: result.currency,
            availability: 'available',
            source: 'live',
            responseMs: result.responseMs,
          },
        })
        succeeded += 1
      } else {
        await prisma.providerPlanCost.upsert({
          where: {
            providerId_planId: { providerId: provider.id, planId: plan.id },
          },
          create: {
            providerId: provider.id,
            planId: plan.id,
            cost: 0,
            fee: 0,
            source: 'live',
            availability: 'unavailable',
            lastSyncError: result.error,
            lastResponseMs: result.responseMs,
          },
          update: {
            source: 'live',
            availability: 'unavailable',
            lastSyncError: result.error,
            lastResponseMs: result.responseMs,
          },
        })
        await prisma.providerPriceHistory.create({
          data: {
            providerId: provider.id,
            planId: plan.id,
            currency: 'NGN',
            availability: 'unavailable',
            source: 'live',
            responseMs: result.responseMs,
            error: result.error,
          },
        })
        failed += 1
        if (result.error) failures.push(result.error)
      }
    }

    const completedAt = new Date()
    const status =
      failed === 0 ? 'Successful' : succeeded === 0 ? 'Failed' : 'Partial'
    const message = failures.length
      ? Array.from(new Set(failures)).slice(0, 3).join('; ')
      : null
    await prisma.$transaction([
      prisma.provider.update({
        where: { id: provider.id },
        data: {
          pricingSyncStatus: status,
          pricingSyncedAt: completedAt,
          lastPricingError: message,
          priceSyncCursor: (cursor + selected.length) % plans.length,
        },
      }),
      prisma.providerSyncLog.update({
        where: { id: run.id },
        data: {
          status,
          completedAt,
          requestedCount: selected.length,
          successfulCount: succeeded,
          failedCount: failed,
          durationMs: Date.now() - startedAt,
          error: message,
        },
      }),
    ])
    await writeAuditLog({
      actorType: 'system',
      eventType: 'provider.price.sync',
      outcome: status === 'Successful' ? 'success' : 'failure',
      metadata: {
        providerId: provider.id,
        requested: selected.length,
        succeeded,
        failed,
      },
    })
    return {
      status,
      providerId: provider.id,
      requested: selected.length,
      succeeded,
      failed,
      nextCursor: (cursor + selected.length) % plans.length,
    }
  } catch (error) {
    logger.error({
      event: 'provider.price.sync_failed',
      providerId: provider.id,
      error,
    })
    await prisma.provider.update({
      where: { id: provider.id },
      data: {
        pricingSyncStatus: 'Failed',
        pricingSyncedAt: new Date(),
        lastPricingError: 'Provider price synchronization failed.',
      },
    })
    await prisma.providerSyncLog.update({
      where: { id: run.id },
      data: {
        status: 'Failed',
        completedAt: new Date(),
        durationMs: Date.now() - startedAt,
        error: 'Provider price synchronization failed.',
      },
    })
    throw error
  } finally {
    await prisma.providerSyncLock.deleteMany({
      where: { key: PRICE_SYNC_LOCK_KEY, token: lockToken },
    })
  }
}
