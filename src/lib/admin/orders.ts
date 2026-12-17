import { prisma } from '@/lib/prisma'
import { writeAuditLog } from '@/lib/audit'
import { reverseReferralForPurchase, creditReferralForPurchase } from '@/lib/referrals'

/**
 * The order operations the admin panel can perform.
 *
 * They live here, away from the server actions, so the rules — especially
 * the ones that move money — can be tested on their own.
 */

/** A problem the admin needs to see, with a message they can act on. */
export class OrderError extends Error {}

/**
 * Marks a held order as delivered.
 *
 * Mirrors the automatic settlement path: writes ledger entries, credits the
 * referral reward, and marks the transaction Successful — all idempotent via
 * skipDuplicates on the ledger.
 */
export async function markOrderDelivered(
  transactionId: string
): Promise<string> {
  const transaction = await prisma.transaction.findUnique({
    where: { id: transactionId },
  })
  if (!transaction) {
    throw new OrderError('Order not found.')
  }
  if (!['Pending', 'Processing'].includes(transaction.status)) {
    throw new OrderError(
      'Only orders held for review can be marked as delivered.'
    )
  }

  const updated = await prisma.transaction.updateMany({
    where: { id: transactionId, status: { in: ['Pending', 'Processing'] } },
    data: { status: 'Successful' },
  })
  if (updated.count !== 1) {
    throw new OrderError('This order was already updated. Refresh and try again.')
  }

  // Write ledger entries so this delivery appears correctly in reconciliation
  // and margin reports — same rows the automatic settlement path produces.
  const snapshot = await prisma.transactionPricingSnapshot.findUnique({
    where: { transactionId },
  })
  if (snapshot) {
    await prisma.financialLedgerEntry.createMany({
      data: [
        {
          transactionId,
          category: 'customer_revenue',
          amount: Math.abs(transaction.amount),
          reference: transaction.ref,
        },
        {
          transactionId,
          category: 'provider_cost',
          amount: -(snapshot.providerCost ?? 0),
          reference: transaction.ref,
        },
      ],
      skipDuplicates: true,
    })
  }

  // Credit the referral reward now that delivery is confirmed.
  await creditReferralForPurchase({
    buyerId: transaction.userId,
    transactionRef: transaction.ref,
    amount: Math.abs(transaction.amount),
    cost: snapshot?.providerCost ?? undefined,
  }).catch(() => {
    // Non-fatal: a referral failure must not roll back the delivery confirmation.
  })

  await writeAuditLog({
    actorType: 'admin',
    transactionRef: transaction.ref,
    customerId: transaction.userId,
    eventType: 'admin.order.delivered',
    outcome: 'success',
    metadata: { transactionId },
  })

  return transaction.ref
}

/**
 * Refunds a held order and credits the customer's wallet.
 *
 * The status change and the credit happen in one transaction, so the
 * money can never be refunded twice. Only held orders can be refunded.
 */
export async function refundHeldOrder(
  transactionId: string
): Promise<{
  amount: number
  customer: string
  ref: string
  referralReversed: number
}> {
  const transaction = await prisma.transaction.findUnique({
    where: { id: transactionId },
    include: { user: { select: { fullName: true } } },
  })
  if (!transaction) {
    throw new OrderError('Order not found.')
  }
  if (!['Pending', 'Processing'].includes(transaction.status)) {
    throw new OrderError('Only orders held for review can be refunded.')
  }

  const amount = Math.abs(transaction.amount)

  const refunded = await prisma.$transaction(async (tx) => {
    const update = await tx.transaction.updateMany({
      where: { id: transactionId, status: { in: ['Pending', 'Processing'] } },
      data: { status: 'Failed' },
    })
    if (update.count !== 1) return false
    const referral = await reverseReferralForPurchase(tx, transaction.ref)

    // Reverse any activity reward that was granted when the purchase was
    // settled — clamp to zero so a missing or already-reversed reward row
    // never produces a negative deduction.
    const rewardEntry = await tx.financialLedgerEntry.findFirst({
      where: { transactionId, category: 'activity_reward' },
      select: { amount: true },
    })
    const rewardAmount = Math.max(0, rewardEntry?.amount ?? 0)

    await tx.user.update({
      where: { id: transaction.userId },
      data: { balance: { increment: amount - rewardAmount } },
    })
    await tx.financialLedgerEntry.create({
      data: {
        transactionId,
        category: 'refund',
        amount,
        reference: transaction.ref,
        metadata: { source: 'admin_manual_refund' },
      },
    })
    if (rewardAmount > 0) {
      await tx.financialLedgerEntry.create({
        data: {
          transactionId,
          category: 'reversal',
          amount: -rewardAmount,
          reference: transaction.ref + '-reward-reversal',
          metadata: { source: 'activity_reward_clawback' },
        },
      })
    }
    return { referralReversed: referral?.amount ?? 0, rewardReversed: rewardAmount }
  })
  if (!refunded) {
    throw new OrderError('This order was already updated. Refresh and try again.')
  }

  await writeAuditLog({
    actorType: 'admin',
    transactionRef: transaction.ref,
    customerId: transaction.userId,
    eventType: 'admin.order.refund',
    outcome: 'success',
    metadata: {
      amount,
      transactionId,
      customer: transaction.user.fullName,
      referralReversed: refunded.referralReversed,
      rewardReversed: refunded.rewardReversed,
    },
  })

  return {
    amount,
    customer: transaction.user.fullName,
    ref: transaction.ref,
    referralReversed: refunded.referralReversed,
  }
}
