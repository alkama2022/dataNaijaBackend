import { NextRequest, NextResponse } from 'next/server'
import { authenticateRequest } from '@/lib/auth-middleware'
import { purchaseSchema } from '@/lib/validators'
import { PurchaseError, purchaseDataBundle } from '@/lib/purchases'
import { creditReferralForPurchase } from '@/lib/referrals'
import { consume } from '@/lib/rate-limit'
import { verifyTransactionPin } from '@/lib/pin'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'
import { writeAuditLog } from '@/lib/audit'

/**
 * Purchase a data bundle.
 * Protected route: requires `Authorization: Bearer <token>`.
 *
 * The money and delivery rules live in `src/lib/purchases.ts`:
 *  1. the price comes from the catalogue, never from the client;
 *  2. the wallet debit is reserved before delivery and is conditional;
 *  3. provider-confirmed delivery is required for a Successful status;
 *  4. an `Idempotency-Key` header makes a retried request free.
 */
export const POST = withLogging(async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }
    const { userId } = auth

    const body = await request.json()
    const parsed = purchaseSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const { network, type, dataType, phone, planId, quoteId } = parsed.data

    const rateLimit = await consume(`purchase:${userId}`, { limit: 5, windowMs: 60_000 })
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many purchase attempts. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil(rateLimit.retryAfterMs / 1000)) } }
      )
    }

    // Spending requires the transaction PIN once the customer has set
    // one. Wallet funding deliberately stays PIN-free.
    const pinCheck = await verifyTransactionPin(
      userId,
      request.headers.get('x-transaction-pin')
    )
    if (!pinCheck.ok) {
      return NextResponse.json(
        { error: pinCheck.error },
        {
          status: pinCheck.status,
          ...(pinCheck.retryAfterMs
            ? { headers: { 'Retry-After': String(Math.ceil(pinCheck.retryAfterMs / 1000)) } }
            : {}),
        }
      )
    }

    await writeAuditLog({
      actorType: 'customer',
      actorId: userId,
      customerId: userId,
      eventType: 'purchase.initiated',
      outcome: 'success',
      metadata: { network, type, dataType, phone, planId },
    })

    const result = await purchaseDataBundle({
      userId,
      network,
      type,
      dataType,
      planId,
      quoteId,
      phone,
      idempotencyKey: request.headers.get('idempotency-key'),
    })

    await writeAuditLog({
      actorType: 'customer',
      actorId: userId,
      customerId: userId,
      transactionRef: result.transaction.ref,
      eventType: result.pending
        ? 'purchase.pending'
        : result.transaction.status === 'Successful'
          ? 'purchase.success'
          : 'purchase.failed',
      outcome: result.pending
        ? 'skipped'
        : result.transaction.status === 'Successful'
          ? 'success'
          : 'failure',
      metadata: {
        network,
        planId,
        replayed: result.replayed,
        pending: result.pending,
        newBalance: result.newBalance,
      },
    })

    // The payout ledger makes this safe on retries, so a failed reward write
    // can be completed by the next request without paying twice.
    if (result.transaction.status === 'Successful') {
      await creditReferralForPurchase({
        buyerId: userId,
        transactionRef: result.transaction.ref,
        amount: Math.abs(result.transaction.amount),
        cost: result.cost,
      })
    }

    return NextResponse.json({
      success: result.transaction.status === 'Successful',
      transaction: result.transaction,
      newBalance: result.newBalance,
      replayed: result.replayed,
      pending: result.pending,
      ...(result.pending
        ? { message: 'Your order is being verified. The funds remain reserved.' }
        : result.transaction.status === 'Failed'
          ? { message: 'The provider rejected the purchase. Your reserved funds were returned.' }
          : {}),
    }, { status: result.pending ? 202 : 200 })
  } catch (error) {
    if (error instanceof PurchaseError) {
      return NextResponse.json(
        {
          error: error.message,
          ...(error.currentQuote ? { currentQuote: error.currentQuote } : {}),
        },
        { status: error.status }
      )
    }
    logger.error({ requestId: 'unknown', event: 'purchase.error', error })
    await writeAuditLog({
      actorType: 'customer',
      eventType: 'purchase.failure',
      outcome: 'failure',
      metadata: { reason: 'internal_error' },
    })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
