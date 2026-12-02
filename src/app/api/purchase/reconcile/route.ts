import { NextRequest, NextResponse } from 'next/server'
import { authenticateRequest } from '@/lib/auth-middleware'
import { creditReferralForPurchase } from '@/lib/referrals'
import { PurchaseError, reconcilePendingPurchase } from '@/lib/purchases'
import { consume } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'
import { writeAuditLog } from '@/lib/audit'

export const POST = withLogging(async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    const body = (await request.json().catch(() => null)) as
      | { reference?: unknown }
      | null
    const reference = body?.reference
    if (
      typeof reference !== 'string' ||
      reference.trim().length === 0 ||
      reference.length > 64
    ) {
      return NextResponse.json(
        { error: 'Invalid input', details: { reference: ['A valid order reference is required'] } },
        { status: 400 }
      )
    }

    const rateLimit = await consume(`purchase:${auth.userId}`, {
      limit: 5,
      windowMs: 60_000,
    })
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many purchase attempts. Please try again later.' },
        {
          status: 429,
          headers: { 'Retry-After': String(Math.ceil(rateLimit.retryAfterMs / 1000)) },
        }
      )
    }

    const result = await reconcilePendingPurchase(auth.userId, reference.trim())
    await writeAuditLog({
      actorType: 'customer',
      actorId: auth.userId,
      customerId: auth.userId,
      transactionRef: result.transaction.ref,
      eventType: result.pending ? 'purchase.pending' : 'purchase.reconciled',
      outcome: result.pending ? 'skipped' : 'success',
      metadata: { replayed: result.replayed, pending: result.pending },
    })

    if (result.transaction.status === 'Successful') {
      await creditReferralForPurchase({
        buyerId: auth.userId,
        transactionRef: result.transaction.ref,
        amount: Math.abs(result.transaction.amount),
        cost: result.cost,
      })
    }

    return NextResponse.json(
      {
        success: result.transaction.status === 'Successful',
        transaction: result.transaction,
        newBalance: result.newBalance,
        replayed: result.replayed,
        pending: result.pending,
        ...(result.pending
          ? { message: 'Your order is still being verified. The funds remain reserved.' }
          : result.transaction.status === 'Failed'
            ? { message: 'The provider rejected the purchase. Your reserved funds were returned.' }
            : {}),
      },
      { status: result.pending ? 202 : 200 }
    )
  } catch (error) {
    if (error instanceof PurchaseError) {
      return NextResponse.json({ error: error.message }, { status: error.status })
    }
    logger.error({ requestId: 'unknown', event: 'purchase.reconcile.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
