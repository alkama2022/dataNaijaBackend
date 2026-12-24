import { randomBytes } from 'crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { reverseReferralForPurchase } from '@/lib/referrals'
import { writeAuditLog } from '@/lib/audit'
import { REWARD_PER_TRANSACTION, REWARD_MONTHLY_CAP, DEFAULT_ACTIVITY_REWARD } from '@/lib/admin/analytics'
import {
  defaultDataProvider,
  isDataProviderConfigured,
  fetchLiveProviderPrice,
  buildHttpDataProvider,
  type DataProvider,
  type ProviderPurchaseInput,
} from '@/lib/auto_buy/provider'
import { getQuoteForPurchase, PricingError } from '@/lib/pricing'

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
  readonly currentQuote?: {
    quoteId: string
    sellingPrice: number
    expiresAt: string
  }

  constructor(
    reason: PurchaseFailure,
    message: string,
    status: number,
    currentQuote?: PurchaseError['currentQuote']
  ) {
    super(message)
    this.reason = reason
    this.status = status
    this.currentQuote = currentQuote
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
  /** Customer-bound quote created by POST /api/purchase/quote. */
  quoteId: string
  /** The recipient number. */
  phone: string
  /** The request idempotency key. */
  idempotencyKey?: string | null
  /** Internal metadata used by the server-side Auto-Buy scheduler. */
  autoBuyScheduleId?: string | null
  transactionRef?: string | null
  /** Injectable provider seam for focused tests. */
  provider?: DataProvider
  priceResolver?: typeof fetchLiveProviderPrice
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

/** A random reference remains unique even for concurrent purchases. */
export function generateReference(): string {
  return `DN${randomBytes(8).toString('hex').toUpperCase()}`
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === 'P2002'
  )
}

/** Resolve a bundle without guessing when the catalogue has ambiguous labels. */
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

  if (family) {
    const matches = plans.filter(
      (plan) =>
        plan.type.toLowerCase() === family &&
        (plan.gb.toLowerCase() === wanted ||
          `${plan.gb} - ${plan.days}`.toLowerCase() === wanted)
    )
    return matches.length === 1 ? matches[0] : null
  }

  const selectors = [
    (plan: (typeof plans)[number]) =>
      `${plan.type} ${plan.gb} - ${plan.days}`.toLowerCase() === wanted,
    (plan: (typeof plans)[number]) =>
      `${plan.gb} - ${plan.days}`.toLowerCase() === wanted,
    (plan: (typeof plans)[number]) => plan.gb.toLowerCase() === wanted,
  ]
  for (const matchesForSelector of selectors) {
    const matches = plans.filter(matchesForSelector)
    if (matches.length > 1) return null
    if (matches.length === 1) return matches[0]
  }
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
  include: {
    plan: { include: { network: true } }
    pricingSnapshot: true
  }
}>

async function processExistingPurchase(
  transaction: ExistingPurchase,
  input: PurchaseInput,
  provider: DataProvider
): Promise<PurchaseResult> {
  if (
    !transaction.plan ||
    transaction.phone !== input.phone ||
    transaction.plan.network.name.toLowerCase() !==
      input.network.trim().toLowerCase() ||
    (input.type && transaction.plan.gb.toLowerCase() !== input.type.split(' - ')[0]?.trim().toLowerCase()) ||
    (input.dataType && transaction.plan.type.toLowerCase() !== input.dataType.trim().toLowerCase()) ||
    (input.planId && transaction.planId !== input.planId)
  ) {
    throw new PurchaseError(
      'invalid-idempotency-key',
      'This idempotency key was already used for a different purchase.',
      409
    )
  }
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
  if (!transaction.pricingSnapshot) {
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
    plan: transaction.plan,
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

/** settles a purchase that was previously in Processing status after provider delivery confirmation. */
async function settleProcessingPurchase(input: {
  transaction: ExistingPurchase
  providerReference: string | null
  replayed: boolean
  actualCost?: number
  actualFee?: number
}): Promise<PurchaseResult> {
  const settlement = await prisma.$transaction(async (tx) => {
    const updated = await tx.transaction.updateMany({
      where: { id: input.transaction.id, status: 'Processing' },
      data: {
        status: 'Successful',
        providerReference: input.providerReference,
      },
    })
    if (updated.count !== 1) return { settled: false, rewardAmount: 0 }

    const snapshot = await tx.transactionPricingSnapshot.findUnique({
      where: { transactionId: input.transaction.id },
    })
    if (snapshot) {
      const actualValuesValid =
        Number.isSafeInteger(input.actualCost) &&
        (input.actualCost as number) >= 0 &&
        Number.isSafeInteger(input.actualFee) &&
        (input.actualFee as number) >= 0
      if (actualValuesValid) {
        const actualCost = input.actualCost as number
        const actualFees = (input.actualFee as number) + snapshot.transactionFee
        const revenue = Math.abs(input.transaction.amount)
        const realizedGrossProfit = revenue - actualCost
        const realizedNetContribution = realizedGrossProfit - actualFees
        await tx.transactionPricingSnapshot.update({
          where: { id: snapshot.id },
          data: {
            actualProviderCost: actualCost,
            actualTransactionFees: actualFees,
            realizedGrossProfit,
            realizedNetContribution,
            reconciledAt: new Date(),
          },
        })
        await tx.financialLedgerEntry.createMany({
          data: [
            {
              transactionId: input.transaction.id,
              category: 'provider_cost',
              amount: -actualCost,
              reference: input.transaction.ref,
            },
            {
              transactionId: input.transaction.id,
              category: 'transaction_fee',
              amount: -actualFees,
              reference: input.transaction.ref,
            },
          ],
          skipDuplicates: true,
        })
      }
    }

    const now = new Date()
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)
    const rewardsThisMonth = await tx.financialLedgerEntry.aggregate({
      where: {
        category: 'activity_reward',
        createdAt: { gte: monthStart },
        transaction: { userId: input.transaction.userId },
      },
      _sum: { amount: true },
    })
    const rewardAmount = Math.max(
      0,
      Math.min(
        DEFAULT_ACTIVITY_REWARD,
        REWARD_PER_TRANSACTION,
        REWARD_MONTHLY_CAP - (rewardsThisMonth._sum.amount ?? 0)
      )
    )
    if (rewardAmount > 0) {
      await tx.user.update({
        where: { id: input.transaction.userId },
        data: { balance: { increment: rewardAmount } },
      })
      await tx.financialLedgerEntry.create({
        data: {
          transactionId: input.transaction.id,
          category: 'activity_reward',
          amount: rewardAmount,
          reference: input.transaction.ref,
          metadata: {
            userId: input.transaction.userId,
            transactionType: 'data_purchase',
          },
        },
      })
    }

    return { settled: true, rewardAmount }
  })
  if (settlement.rewardAmount > 0) {
    await writeAuditLog({
      actorType: 'system',
      customerId: input.transaction.userId,
      transactionRef: input.transaction.ref,
      eventType: 'purchase.activity_reward',
      outcome: 'success',
      metadata: { amount: settlement.rewardAmount },
    })
  }
  return await currentResult(
    input.transaction.id,
    input.transaction.userId,
    input.replayed,
    settlement.settled
  )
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
    await tx.financialLedgerEntry.create({
      data: {
        transactionId: input.transaction.id,
        category: 'refund',
        amount,
        reference: input.transaction.ref,
        metadata: { providerReference: input.providerReference },
      },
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
        actualCost: verification.actualCost,
        actualFee: verification.actualFee,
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
        actualCost: verification.actualCost,
        actualFee: verification.actualFee,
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
      (transaction.pricingSnapshot?.providerCost ?? 0) +
        (transaction.pricingSnapshot?.providerFee ?? 0),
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
        actualCost: verification.actualCost ?? purchase.actualCost,
        actualFee: verification.actualFee ?? purchase.actualFee,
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
        actualCost: verification.actualCost ?? purchase.actualCost,
        actualFee: verification.actualFee ?? purchase.actualFee,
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
    actualCost: purchase.actualCost,
    actualFee: purchase.actualFee,
  })
}

/**
 * Reserve the quoted amount atomically, then submit and verify delivery.
 * Ambiguous provider outcomes stay in Processing with the debit reserved.
 */
export async function purchaseDataBundle(
  input: PurchaseInput
): Promise<PurchaseResult> {
  const key = scopedKey(input.userId, input.idempotencyKey)
  let provider = input.provider ?? defaultDataProvider

  if (key) {
    const existing = await prisma.transaction.findUnique({
      where: { idempotencyKey: key },
      include: {
        plan: { include: { network: true } },
        pricingSnapshot: true,
      },
    })
    if (existing) return await processExistingPurchase(existing, input, provider)
  }

  const user = await prisma.user.findUnique({ where: { id: input.userId } })
  if (!user) {
    throw new PurchaseError('user-not-found', 'User not found.', 404)
  }
  if (!user.kycVerified) {
    throw new PurchaseError(
      'kyc-unverified',
      'KYC verification is required before purchasing.',
      403
    )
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

  let priced: Awaited<ReturnType<typeof getQuoteForPurchase>>
  try {
    priced = await getQuoteForPurchase({
      quoteId: input.quoteId,
      userId: input.userId,
      priceResolver: input.priceResolver,
    })
  } catch (error) {
    if (!(error instanceof PricingError)) throw error
    if (error.reason === 'price-changed') {
      throw new PurchaseError(
        'price-changed',
        error.message,
        error.status,
        error.currentQuote
      )
    }
    if (error.reason === 'plan-unavailable') {
      throw new PurchaseError('bundle-unavailable', error.message, error.status)
    }
    if (error.reason === 'quote-expired' || error.reason === 'quote-not-found') {
      throw new PurchaseError('price-changed', error.message, error.status)
    }
    throw new PurchaseError('provider-unavailable', error.message, error.status)
  }

  if (!input.provider) {
    const quotedProvider = await buildHttpDataProvider(priced.quote.providerId)
    if (quotedProvider) provider = quotedProvider
  }

  const plan = priced.calculated.plan
  const requestedType = input.type.trim().toLowerCase()
  const allowedTypes = new Set([
    plan.id.toLowerCase(),
    plan.gb.toLowerCase(),
    `${plan.gb} - ${plan.days}`.toLowerCase(),
    `${plan.type} ${plan.gb} - ${plan.days}`.toLowerCase(),
  ])
  if (
    (input.planId && input.planId !== plan.id) ||
    input.network.trim().toLowerCase() !== plan.network.name.toLowerCase() ||
    !allowedTypes.has(requestedType) ||
    (input.dataType &&
      input.dataType.trim().toLowerCase() !== plan.type.toLowerCase())
  ) {
    throw new PurchaseError(
      'bundle-unavailable',
      'The selected product does not match the price quote.',
      409
    )
  }

  const reference = input.transactionRef?.trim() || generateReference()
  try {
    const reserved = await prisma.$transaction(async (tx) => {
      const quoteClaim = await tx.priceQuote.updateMany({
        where: {
          id: priced.quote.id,
          userId: input.userId,
          status: 'Quoted',
          expiresAt: { gt: new Date() },
        },
        data: { status: 'Consumed' },
      })
      if (quoteClaim.count !== 1) {
        throw new PurchaseError(
          'price-changed',
          'This quote is no longer available. Request and confirm a new price.',
          409
        )
      }

      // Atomic balance check-and-deduct within Prisma transaction.
      // The transaction serializes operations, so concurrent purchases for the
      // same user will be queued: only one will succeed in deducting the amount,
      // the other will find the balance insufficient and throw.
      const result = await tx.$queryRaw<
        Array<{ balance: number }>
      >`UPDATE "User" SET balance = balance - ${priced.quote.sellingPrice} WHERE id = ${input.userId} AND balance >= ${priced.quote.sellingPrice} RETURNING balance`

      const user = result?.[0]

      if (!user) {
        throw new PurchaseError(
          'insufficient-funds',
          'Not enough balance. Fund your wallet.',
          400
        )
      }

      const transaction = await tx.transaction.create({
        data: {
          userId: input.userId,
          title: input.autoBuyScheduleId
            ? 'Auto-Buy Data Purchase'
            : 'Data Purchase',
          subtitle: `${plan.network.name} ${plan.gb} - ${plan.days}`,
          amount: -priced.quote.sellingPrice,
          status: 'Pending',
          phone: input.phone,
          ref: reference,
          typeKey: 'd',
          date: new Date(),
          idempotencyKey: key,
          autoBuyScheduleId: input.autoBuyScheduleId ?? null,
          providerId: priced.quote.providerId,
          providerCost: priced.quote.providerCost,
          planId: plan.id,
        },
        include: {
          plan: { include: { network: true } },
          pricingSnapshot: true,
        },
      })
      const pricingSnapshot = await tx.transactionPricingSnapshot.create({
        data: {
          transactionId: transaction.id,
          quoteId: priced.quote.id,
          planId: plan.id,
          providerId: priced.quote.providerId,
          pricingRuleId: priced.quote.pricingRuleId,
          providerCost: priced.quote.providerCost,
          providerFee: priced.quote.providerFee,
          transactionFee: priced.quote.transactionFee,
          configuredProfit: priced.quote.configuredProfit,
          profitType: priced.quote.profitType,
          percentageBps: priced.quote.percentageBps,
          minimumProfit: priced.quote.minimumProfit,
          sellingPrice: priced.quote.sellingPrice,
          expectedGrossProfit:
            priced.quote.sellingPrice - priced.quote.providerCost,
          expectedNetContribution:
            priced.quote.sellingPrice -
            priced.quote.providerCost -
            priced.quote.providerFee -
            priced.quote.transactionFee,
          providerVerifiedAt: priced.live.verifiedAt,
        },
      })
      await tx.priceQuote.update({
        where: { id: priced.quote.id },
        data: { transactionId: transaction.id },
      })
      const updatedUser = await tx.user.findUnique({
        where: { id: input.userId },
        select: { balance: true },
      })
      return {
        transaction: { ...transaction, pricingSnapshot },
        newBalance: updatedUser?.balance ?? 0,
      }
    })

    return await attemptDelivery({
      transaction: reserved.transaction,
      plan,
      provider,
      replayed: false,
    })
  } catch (error) {
    const mayBeConcurrentReplay =
      isUniqueViolation(error) ||
      (error instanceof PurchaseError && error.reason === 'price-changed')
    if (mayBeConcurrentReplay && key) {
      const existing = await prisma.transaction.findUnique({
        where: { idempotencyKey: key },
        include: {
          plan: { include: { network: true } },
          pricingSnapshot: true,
        },
      })
      if (existing) return await processExistingPurchase(existing, input, provider)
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
    include: {
      plan: { include: { network: true } },
      pricingSnapshot: true,
    },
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
      quoteId: '',
      provider,
    },
    provider
  )
}

/** Reconciliation summary for admin dashboard. */
export interface ReconciliationSummary {
  totalTransactions: number
  successful: number
  failed: number
  pending: number
  duplicated: number
  totalRevenue: number
  totalCost: number
  totalProfit: number
  reconciliationErrors: string[]
}

/** Generate reconciliation summary for a user or time period. */
export async function getReconciliationSummary(
  userId?: string,
  since?: Date,
  until?: Date
): Promise<ReconciliationSummary> {
  const dateFilter =
    since || until
      ? { date: { ...(since ? { gte: since } : {}), ...(until ? { lte: until } : {}) } }
      : {}

  const userFilter = userId ? { userId } : {}

  // Aggregate counts and sums in the database rather than loading every row
  // into memory — safe on large histories.
  const [counts, revenue, cost, pendingCount, processingCount] = await Promise.all([
    // Status counts
    prisma.transaction.groupBy({
      by: ['status'],
      where: { typeKey: 'd', ...userFilter, ...dateFilter },
      _count: { id: true },
    }),
    // Revenue from successful transactions
    prisma.transaction.aggregate({
      where: { typeKey: 'd', status: 'Successful', ...userFilter, ...dateFilter },
      _sum: { amount: true },
    }),
    // Provider cost from successful transactions
    prisma.transaction.aggregate({
      where: {
        typeKey: 'd', status: 'Successful',
        providerCost: { not: null },
        ...userFilter, ...dateFilter,
      },
      _sum: { providerCost: true },
    }),
    // Pending count
    prisma.transaction.count({
      where: { typeKey: 'd', status: 'Pending', ...userFilter, ...dateFilter },
    }),
    // Processing count
    prisma.transaction.count({
      where: { typeKey: 'd', status: 'Processing', ...userFilter, ...dateFilter },
    }),
  ])

  const totalTransactions = counts.reduce((sum, row) => sum + row._count.id, 0)
  const successful = counts.find((r) => r.status === 'Successful')?._count.id ?? 0
  const failed = counts.find((r) => r.status === 'Failed')?._count.id ?? 0
  const pending = pendingCount + processingCount

  const totalRevenue = Math.abs(revenue._sum.amount ?? 0)
  const totalCost = Math.abs(cost._sum.providerCost ?? 0)
  const totalProfit = totalRevenue - totalCost

  // Detect genuine duplicates: same (userId, phone, amount, planId) within 5 minutes.
  // Uses a raw query so the detection stays inside the database.
  const dupeRows = await prisma.$queryRaw<Array<{ duplicated: bigint }>>`
    SELECT COUNT(*) AS duplicated
    FROM (
      SELECT t.id
      FROM "Transaction" t
      INNER JOIN (
        SELECT "userId", phone, ABS(amount) AS abs_amount, "planId",
               MIN(date) AS first_date
        FROM "Transaction"
        WHERE "typeKey" = 'd'
          ${userId ? Prisma.sql`AND "userId" = ${userId}` : Prisma.empty}
          ${since ? Prisma.sql`AND date >= ${since}` : Prisma.empty}
          ${until ? Prisma.sql`AND date <= ${until}` : Prisma.empty}
        GROUP BY "userId", phone, ABS(amount), "planId"
        HAVING COUNT(*) > 1
      ) dup
        ON t."userId"  = dup."userId"
       AND t.phone     = dup.phone
       AND ABS(t.amount) = dup.abs_amount
       AND (t."planId" = dup."planId" OR (t."planId" IS NULL AND dup."planId" IS NULL))
       AND t.date BETWEEN dup.first_date AND dup.first_date + INTERVAL '5 minutes'
    ) sub
  `

  const duplicated = Number(dupeRows[0]?.duplicated ?? 0)
  const reconciliationErrors: string[] = []
  if (duplicated > 0) {
    reconciliationErrors.push(
      `${duplicated} potential duplicate transactions detected (same phone/amount/plan within 5 minutes)`
    )
  }

  return {
    totalTransactions,
    successful,
    failed,
    pending,
    duplicated,
    totalRevenue,
    totalCost,
    totalProfit,
    reconciliationErrors,
  }
}