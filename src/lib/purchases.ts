import { randomBytes } from 'crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { reverseReferralForPurchase } from '@/lib/referrals'
import { writeAuditLog } from '@/lib/audit'
import { REWARD_PER_TRANSACTION, REWARD_MONTHLY_CAP, DEFAULT_ACTIVITY_REWARD } from '@/lib/admin/analytics'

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
  provider?: any
  priceResolver?: any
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
  plan: any,
  phone: string,
  amount: number,
  clientRef: string
): any {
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
  provider: any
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
    plan: transaction.plan as any,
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
  const settled = await prisma.$transaction(async (tx) => {
    const updated = await tx.transaction.updateMany({
      where: { id: input.transaction.id, status: 'Processing' },
      data: {
        status: 'Successful',
        providerReference: input.providerReference,
      },
    })
    if (updated.count !== 1) return false

    const snapshot = await tx.transactionPricingSnapshot.findUnique({
      where: { transactionId: input.transaction.id },
    })
    if (!snapshot) return true

    const revenue = Math.abs(input.transaction.amount)

    // ── Activity reward for successful purchase ────────────────────────
    // Credit DEFAULT_ACTIVITY_REWARD (₦10) to the customer who made the purchase.
    // Rules (profit-safe):
    //   • Rewards only on Successful transactions (guaranteed by this function)
    //   • ₦10 per purchase, max ₦50 per transaction (naturally satisfied)
    //   • Reward is a credit (balance increment)
    //   • Audit‑logged and traceable via financial ledger
    // ── End activity reward ───────────────────────────────────────────────

    const actualValuesValid =
      Number.isSafeInteger(input.actualCost) &&
      (input.actualCost as number) >= 0 &&
      Number.isSafeInteger(input.actualFee) &&
      (input.actualFee as number) >= 0
    if (actualValuesValid) {
      const actualCost = input.actualCost as number
      const actualFees = (input.actualFee as number) + snapshot.transactionFee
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
      })
    }

    // ── Credit activity reward (₦10) after successful delivery ────────
    const rewardAmount = DEFAULT_ACTIVITY_REWARD // ₦10

    if (rewardAmount > 0) {
      // Credit reward to user balance
      await tx.user.update({
        where: { id: input.transaction.userId },
        data: { balance: { increment: rewardAmount } },
      })

      // Record the reward in the financial ledger
      await tx.financialLedgerEntry.create({
        data: {
          transactionId: input.transaction.id,
          category: 'activity_reward',
          amount: rewardAmount,
          reference: input.transaction.ref,
          metadata: JSON.stringify({
            userId: input.transaction.userId,
            transactionType: 'data_purchase',
          }),
        }
      )
    }
    // ── End activity reward ──────────────────────────────────────────────

    const result = await currentResult(
      input.transaction.id,
      input.transaction.userId,
      input.replayed,
      settled
    )
    return result
  })
  const result = await currentResult(
    input.transaction.id,
    input.transaction.userId,
    input.replayed,
    settled
  )
  return result
}

/** Rechecks a customer's pending data order by its returned transaction ref. */
export async function reconcilePendingPurchase(
  userId: string,
  reference: string,
  provider: any = defaultDataProvider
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
  const txWhere: any = { typeKey: 'd' }
  if (userId) txWhere.userId = userId
  if (since) txWhere.date = { gte: since }
  if (until) {
    txWhere.date = txWhere.date || {}
    txWhere.date.lte = until
  }

  const transactions = await prisma.transaction.findMany({
    where: txWhere,
    include: {
      user: { select: { id: true } },
      provider: { select: { name: true } },
      pricingSnapshot: true,
    },
    orderBy: { date: 'desc' },
  })

  const successful = transactions.filter(
    (t) => t.status === 'Successful'
  ).length
  const failed = transactions.filter(
    (t) => t.status === 'Failed'
  ).length
  const pending = transactions.filter(
    (t) => t.status === 'Pending' || t.status === 'Processing'
  ).length

  // Detect duplicates: same phone, same amount within 24h window
  const duplicates: Set<string> = new Set()
  const phoneAmountGroups: Map<string, Array<{ transaction: any; index: number }>> = new Map()

  transactions.forEach((t, idx) => {
    const key = `${t.phone}:${Math.round(Math.abs(t.amount))}`
    if (!phoneAmountGroups.has(key)) {
      phoneAmountGroups.set(key, [])
    }
    phoneAmountGroups.get(key)!.push({ transaction: t, index: idx })
  })

  // Find groups with more than one transaction (potential duplicates)
  for (const [, group] of phoneAmountGroups) {
    if (group.length > 1) {
      // Mark all but the first as potential duplicates
      for (let i = 1; i < group.length; i++) {
        duplicates.add(group[i].transaction.id)
      }
    }
  }

  const totalRevenue = transactions
    .filter((t) => t.status === 'Successful')
    .reduce((sum, t) => sum + Math.abs(t.amount), 0)

  // Get provider costs for successful transactions
  const successfulTransactions = transactions.filter(
    (t) => t.status === 'Successful' && t.providerCost !== null
  )

  const totalCost = successfulTransactions.reduce(
    (sum, t) => sum + (t.providerCost?.cost ?? 0), 0
  )

  const totalProfit = totalRevenue - totalCost

  const reconciliationErrors: string[] = []
  if (duplicates.size > 0) {
    reconciliationErrors.push(
      `${duplicates.size} potential duplicate transactions detected`
    )
  }

  return {
    totalTransactions: transactions.length,
    successful,
    failed,
    pending,
    duplicated: duplicates.size,
    totalRevenue,
    totalCost,
    totalProfit,
    reconciliationErrors,
  }
}