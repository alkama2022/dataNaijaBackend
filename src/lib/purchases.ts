import { randomBytes } from 'crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { reverseReferralForPurchase } from '@/lib/referrals'
import { writeAuditLog } from '@/lib/audit'
import { selectProviderForPlan } from '@/lib/provider-routing'
import {
  defaultDataProvider,
  isDataProviderConfigured,
  type DataProvider,
  type ProviderPurchaseInput,
} from '@/lib/auto_buy/provider'

/** The reason a purchase could not be completed. */
export type PurchaseFailure =
  | 'user-not-found'
  | 'kyc-unverified'
  | 'bundle-unavailable'
  | 'insufficient-funds'
  | 'provider-unavailable'
  | 'price-changed'
  | 'invalid-idempotency-key'
  | 'purchase-failed'
  | 'order-not-found'

/** A purchase that did not happen, with the reason why. */
export class PurchaseError extends Error {
  readonly reason: PurchaseFailure
  readonly status: number

  constructor(reason: PurchaseFailure, message: string, status: number) {
    super(message)
    this.reason = reason
    this.status = status
  }
}

export interface PurchaseInput {
  userId: string
  /** The network the bundle is for, e.g. `MTN`. */
  network: string
  /** The bundle the customer picked, e.g. `1GB - 30 Days`. */
  type: string
  /** The bundle family, e.g. `SME`. Two families sell the same size. */
  dataType?: string | null
  /** The id of the catalogue row, when the client knows it. */
  planId?: string | null
  /** The recipient number. */
  phone: string
  /** The request idempotency key. */
  idempotencyKey?: string | null
  /** Injectable provider seam for focused tests. */
  provider?: DataProvider
}

export interface PurchaseTransaction {
  id: string
  title: string
  subtitle: string
  amount: number
  status: string
  phone: string
  ref: string
}

export interface PurchaseResult {
  transaction: PurchaseTransaction
  /** The wallet balance after the purchase or reservation. */
  newBalance: number
  replayed: boolean
  /** True when a previously pending transaction became successful now. */
  completedNow: boolean
  /** True while delivery is unconfirmed; the debit remains reserved. */
  pending: boolean
  providerId: string | null
  /** The routed provider cost, in Naira. */
  cost: number | null
}

/**
 * A purchase reference.
 *
 * The suffix is random rather than taken from the clock, so two purchases
 * in the same millisecond still get different references.
 */
export function generateReference(): string {
  return 'DN' + randomBytes(8).toString('hex').toUpperCase()
}

/** True for a Postgres unique-constraint violation (Prisma error P2002). */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === 'P2002'
  )
}

/**
 * Looks the bundle up in the catalogue.
 *
 * The customer can send the plan id, or the bundle they picked. The
 * lookup never guesses: when more than one plan matches, the purchase is
 * refused rather than charging the wrong price.
 */
export async function resolveBundle(input: {
  network: string
  type: string
  dataType?: string | null
  planId?: string | null
}) {
  if (input.planId) {
    const plan = await prisma.dataPlan.findUnique({
      where: { id: input.planId },
      include: { network: true },
    })
    if (
      !plan ||
      !plan.isActive ||
      plan.network.name.toLowerCase() !== input.network.trim().toLowerCase() ||
      (input.dataType &&
        plan.type.toLowerCase() !== input.dataType.trim().toLowerCase())
    ) {
      return null
    }
    return plan
  }

  const plans = await prisma.dataPlan.findMany({
    where: { network: { name: input.network }, isActive: true },
    include: { network: true },
  })

  const wanted = input.type.trim().toLowerCase()
  const family = input.dataType?.trim().toLowerCase()

  const byId = plans.find((plan) => plan.id.toLowerCase() === wanted)
  if (byId) return byId

  if (family) {
    const byFamily = plans.filter(
      (plan) =>
        plan.type.toLowerCase() === family &&
        (`${plan.gb} - ${plan.days}`.toLowerCase() === wanted ||
          plan.gb.toLowerCase() === wanted)
    )
    return byFamily.length === 1 ? byFamily[0] : null
  }

  const byFullLabel = plans.filter(
    (plan) => `${plan.type} ${plan.gb} - ${plan.days}`.toLowerCase() === wanted
  )
  if (byFullLabel.length === 1) return byFullLabel[0]
  if (byFullLabel.length > 1) return null

  const bySizeAndDuration = plans.filter(
    (plan) => `${plan.gb} - ${plan.days}`.toLowerCase() === wanted
  )
  if (bySizeAndDuration.length === 1) return bySizeAndDuration[0]
  if (bySizeAndDuration.length > 1) return null

  const bySize = plans.filter((plan) => plan.gb.toLowerCase() === wanted)
  if (bySize.length === 1) return bySize[0]

  return null
}

/** The key is scoped to the customer, so two customers can use the same one. */
function scopedKey(userId: string, key?: string | null): string | null {
  const trimmed = key?.trim()
  if (!trimmed) return null
  if (trimmed.length > 120) {
    throw new PurchaseError(
      'invalid-idempotency-key',
      'Idempotency key must be 120 characters or fewer.',
      400
    )
  }
  return `${userId}:${trimmed}`
}

/** Shapes a transaction for the API. */
function present(transaction: {
  id: string
  title: string
  subtitle: string
  amount: number
  status: string
  phone: string
  ref: string
}): PurchaseTransaction {
  return {
    id: transaction.id,
    title: transaction.title,
    subtitle: transaction.subtitle,
    amount: transaction.amount,
    status: transaction.status,
    phone: transaction.phone,
    ref: transaction.ref,
  }
}

function providerInput(
  plan: NonNullable<Awaited<ReturnType<typeof resolveBundle>>>,
  phone: string,
  amount: number,
  clientRef: string
): ProviderPurchaseInput {
  return {
    network: plan.network.name,
    planType: plan.type,
    planGb: plan.gb,
    planDays: plan.days,
    planId: plan.id,
    phone,
    amount,
    clientRef,
  }
}

async function balanceFor(userId: string): Promise<number> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { balance: true },
  })
  return user?.balance ?? 0
}

type ExistingPurchase = Prisma.TransactionGetPayload<{
  include: { plan: { include: { network: true } } }
}>

async function processExistingPurchase(
  transaction: ExistingPurchase,
  input: PurchaseInput,
  provider: DataProvider
): Promise<PurchaseResult> {
  const balance = await balanceFor(input.userId)
  if (transaction.status === 'Successful') {
    return {
      transaction: present(transaction),
      newBalance: balance,
      replayed: true,
      completedNow: false,
      pending: false,
      providerId: transaction.providerId,
      cost: transaction.providerCost,
    }
  }
  if (transaction.status === 'Failed') {
    throw new PurchaseError(
      'purchase-failed',
      'This order was closed. Use a new idempotency key for another purchase.',
      409
    )
  }
  if (
    !['Pending', 'Processing'].includes(transaction.status) ||
    !transaction.planId ||
    !transaction.plan
  ) {
    return {
      transaction: present(transaction),
      newBalance: balance,
      replayed: true,
      completedNow: false,
      pending: true,
      providerId: transaction.providerId,
      cost: transaction.providerCost,
    }
  }
  if (
    provider === defaultDataProvider &&
    process.env.NODE_ENV === 'production' &&
    !isDataProviderConfigured()
  ) {
    throw new PurchaseError(
      'provider-unavailable',
      'Data delivery is temporarily unavailable. Your funds remain reserved.',
      503
    )
  }

  return await attemptDelivery({
    transaction,
    plan: transaction.plan as NonNullable<Awaited<ReturnType<typeof resolveBundle>>>,
    provider,
    replayed: true,
    alreadyProcessing: transaction.status === 'Processing',
  })
}

function isUnresolved(status: string): boolean {
  return status === 'Pending' || status === 'Processing'
}

async function currentResult(
  transactionId: string,
  userId: string,
  replayed: boolean,
  completedNow = false
): Promise<PurchaseResult> {
  const current = await prisma.transaction.findUnique({
    where: { id: transactionId },
  })
  if (!current) throw new Error('Purchase transaction disappeared.')
  return {
    transaction: present(current),
    newBalance: await balanceFor(userId),
    replayed,
    completedNow,
    pending: isUnresolved(current.status),
    providerId: current.providerId,
    cost: current.providerCost,
  }
}

async function settleProcessingPurchase(input: {
  transaction: ExistingPurchase
  providerReference: string | null
  replayed: boolean
}): Promise<PurchaseResult> {
  const settled = await prisma.transaction.updateMany({
    where: { id: input.transaction.id, status: 'Processing' },
    data: {
      status: 'Successful',
      providerReference: input.providerReference,
    },
  })
  const result = await currentResult(
    input.transaction.id,
    input.transaction.userId,
    input.replayed,
    settled.count === 1
  )
  if (result.transaction.status !== 'Successful' && !result.pending) {
    throw new Error('Provider confirmed delivery after the order was closed.')
  }
  return result
}

async function refundDefinitivelyFailedPurchase(input: {
  transaction: ExistingPurchase
  providerReference: string | null
  error?: string
  replayed: boolean
}): Promise<PurchaseResult> {
  const amount = Math.abs(input.transaction.amount)
  const refunded = await prisma.$transaction(async (tx) => {
    const update = await tx.transaction.updateMany({
      where: { id: input.transaction.id, status: 'Processing' },
      data: {
        status: 'Failed',
        providerReference: input.providerReference,
      },
    })
    if (update.count !== 1) return false

    await tx.user.update({
      where: { id: input.transaction.userId },
      data: { balance: { increment: amount } },
    })
    await reverseReferralForPurchase(tx, input.transaction.ref)
    return true
  })

  if (refunded) {
    await writeAuditLog({
      actorType: 'system',
      customerId: input.transaction.userId,
      transactionRef: input.transaction.ref,
      eventType: 'purchase.refund',
      outcome: 'success',
      metadata: {
        amount,
        providerReference: input.providerReference,
        reason: input.error ?? 'Provider definitively rejected the purchase.',
      },
    })
  }

  return await currentResult(
    input.transaction.id,
    input.transaction.userId,
    input.replayed
  )
}

async function attemptDelivery(input: {
  transaction: ExistingPurchase
  plan: NonNullable<Awaited<ReturnType<typeof resolveBundle>>>
  provider: DataProvider
  replayed: boolean
  alreadyProcessing?: boolean
}): Promise<PurchaseResult> {
  const transaction = input.transaction
  let providerReference = transaction.providerReference

  if (input.alreadyProcessing) {
    if (!input.provider.verifyDelivery) {
      return await currentResult(transaction.id, transaction.userId, input.replayed)
    }

    const verification = await input.provider.verifyDelivery({
      clientRef: transaction.ref,
      providerReference,
      phone: transaction.phone,
    })
    if (verification.success) {
      return await settleProcessingPurchase({
        transaction,
        providerReference,
        replayed: input.replayed,
      })
    }
    if (verification.outcome === 'failed') {
      return await refundDefinitivelyFailedPurchase({
        transaction,
        providerReference,
        error: verification.error,
        replayed: input.replayed,
      })
    }
    return await currentResult(transaction.id, transaction.userId, input.replayed)
  }

  const claimed = await prisma.transaction.updateMany({
    where: { id: transaction.id, status: 'Pending' },
    data: { status: 'Processing' },
  })
  if (claimed.count !== 1) {
    return await currentResult(transaction.id, transaction.userId, input.replayed)
  }

  if (providerReference && input.provider.verifyDelivery) {
    const verification = await input.provider.verifyDelivery({
      clientRef: transaction.ref,
      providerReference,
      phone: transaction.phone,
    })
    if (verification.success) {
      return await settleProcessingPurchase({
        transaction,
        providerReference,
        replayed: input.replayed,
      })
    }
    if (verification.outcome === 'failed') {
      return await refundDefinitivelyFailedPurchase({
        transaction,
        providerReference,
        error: verification.error,
        replayed: input.replayed,
      })
    }
    return await currentResult(transaction.id, transaction.userId, input.replayed)
  }

  const purchase = await input.provider.purchase(
    providerInput(
      input.plan,
      transaction.phone,
      Math.abs(transaction.amount),
      transaction.ref
    )
  )
  if (purchase.reference) {
    providerReference = purchase.reference
    await prisma.transaction.updateMany({
      where: { id: transaction.id, status: 'Processing' },
      data: { providerReference },
    })
  }

  if (!purchase.success && purchase.outcome === 'failed') {
    return await refundDefinitivelyFailedPurchase({
      transaction,
      providerReference,
      error: purchase.error,
      replayed: input.replayed,
    })
  }

  if (!purchase.success) {
    if (!input.provider.verifyDelivery) {
      return await currentResult(transaction.id, transaction.userId, input.replayed)
    }
    const verification = await input.provider.verifyDelivery({
      clientRef: transaction.ref,
      providerReference,
      phone: transaction.phone,
    })
    if (verification.success) {
      return await settleProcessingPurchase({
        transaction,
        providerReference,
        replayed: input.replayed,
      })
    }
    if (verification.outcome === 'failed') {
      return await refundDefinitivelyFailedPurchase({
        transaction,
        providerReference,
        error: verification.error,
        replayed: input.replayed,
      })
    }
    return await currentResult(transaction.id, transaction.userId, input.replayed)
  }

  if (input.provider.verifyDelivery) {
    const verification = await input.provider.verifyDelivery({
      clientRef: transaction.ref,
      providerReference,
      phone: transaction.phone,
    })
    if (verification.success) {
      return await settleProcessingPurchase({
        transaction,
        providerReference,
        replayed: input.replayed,
      })
    }
    if (verification.outcome === 'failed') {
      return await refundDefinitivelyFailedPurchase({
        transaction,
        providerReference,
        error: verification.error,
        replayed: input.replayed,
      })
    }
    return await currentResult(transaction.id, transaction.userId, input.replayed)
  }

  return await settleProcessingPurchase({
    transaction,
    providerReference,
    replayed: input.replayed,
  })
}

/**
 * Buys a data bundle. Funds are reserved before provider delivery and remain
 * reserved while the provider outcome is ambiguous.
 */
export async function purchaseDataBundle(
  input: PurchaseInput
): Promise<PurchaseResult> {
  const key = scopedKey(input.userId, input.idempotencyKey)
  const provider = input.provider ?? defaultDataProvider

  if (key) {
    const existing = await prisma.transaction.findUnique({
      where: { idempotencyKey: key },
      include: { plan: { include: { network: true } } },
    })
    if (existing) {
      return await processExistingPurchase(existing, input, provider)
    }
  }

  const user = await prisma.user.findUnique({ where: { id: input.userId } })
  if (!user) {
    throw new PurchaseError('user-not-found', 'User not found.', 404)
  }
  if (!user.kycVerified) {
    throw new PurchaseError('kyc-unverified', 'KYC verification is required before purchasing.', 403)
  }

  const plan = await resolveBundle({
    network: input.network,
    type: input.type,
    dataType: input.dataType,
    planId: input.planId,
  })
  if (!plan || plan.price <= 0) {
    throw new PurchaseError('bundle-unavailable', 'This bundle is not available.', 400)
  }

  if (
    provider === defaultDataProvider &&
    process.env.NODE_ENV === 'production' &&
    !isDataProviderConfigured()
  ) {
    throw new PurchaseError(
      'provider-unavailable',
      'Data delivery is temporarily unavailable.',
      503
    )
  }

  const bundle = await provider.resolveBundle({
    network: plan.network.name,
    planType: plan.type,
    planGb: plan.gb,
    planDays: plan.days,
    planId: plan.id,
  })
  if (!bundle.available || bundle.planId !== plan.id) {
    throw new PurchaseError(
      'provider-unavailable',
      bundle.reason ?? 'Data delivery is temporarily unavailable.',
      503
    )
  }
  if (bundle.price !== plan.price) {
    throw new PurchaseError(
      'price-changed',
      'The bundle price has changed. Refresh the catalogue and try again.',
      409
    )
  }

  const routing = await selectProviderForPlan({ planId: plan.id, sellPrice: plan.price })
  const ref = generateReference()

  try {
    const reserved = await prisma.$transaction(async (tx) => {
      const deducted = await tx.user.updateMany({
        where: { id: input.userId, balance: { gte: plan.price } },
        data: { balance: { decrement: plan.price } },
      })
      if (deducted.count === 0) {
        throw new PurchaseError(
          'insufficient-funds',
          'Not enough balance. Fund your wallet.',
          400
        )
      }

      const transaction = await tx.transaction.create({
        data: {
          userId: input.userId,
          title: 'Data Purchase',
          subtitle: `${plan.network.name} ${plan.gb} - ${plan.days}`,
          amount: -plan.price,
          status: 'Pending',
          phone: input.phone,
          ref,
          typeKey: 'd',
          date: new Date(),
          idempotencyKey: key,
          providerId: routing.providerId,
          providerCost: routing.cost,
          planId: plan.id,
        },
        include: { plan: { include: { network: true } } },
      })
      const updated = await tx.user.findUnique({
        where: { id: input.userId },
        select: { balance: true },
      })
      return { transaction, newBalance: updated?.balance ?? 0 }
    })

    const result = await attemptDelivery({
      transaction: reserved.transaction,
      plan,
      provider,
      replayed: false,
    })
    return result
  } catch (error) {
    if (isUniqueViolation(error) && key) {
      const existing = await prisma.transaction.findUnique({
        where: { idempotencyKey: key },
        include: { plan: { include: { network: true } } },
      })
      if (existing) {
        return await processExistingPurchase(existing, input, provider)
      }
    }

    throw error
  }
}

/** Rechecks a customer's pending data order by its returned transaction ref. */
export async function reconcilePendingPurchase(
  userId: string,
  reference: string,
  provider: DataProvider = defaultDataProvider
): Promise<PurchaseResult> {
  const transaction = await prisma.transaction.findUnique({
    where: { ref: reference },
    include: { plan: { include: { network: true } } },
  })
  if (!transaction || transaction.userId !== userId || transaction.typeKey !== 'd') {
    throw new PurchaseError('order-not-found', 'Pending order not found.', 404)
  }
  return await processExistingPurchase(
    transaction,
    {
      userId,
      network: transaction.plan?.network.name ?? '',
      type: '',
      phone: transaction.phone,
      provider,
    },
    provider
  )
}
