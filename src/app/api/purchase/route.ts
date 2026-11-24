import { NextRequest, NextResponse } from 'next/server'
import { verifyToken } from '@/lib/auth'
import { purchaseSchema } from '@/lib/validators'
import { PurchaseError, purchaseDataBundle } from '@/lib/purchases'
import { creditReferralForPurchase } from '@/lib/referrals'
import { consume } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'
import { writeAuditLog } from '@/lib/audit'

/**
 * Purchase a data bundle.
 * Protected route: requires `Authorization: Bearer <token>`.
 *
 * The money rules live in `src/lib/purchases.ts`:
 *  1. the price comes from the catalogue, never from the client;
 *  2. the debit is conditional, so the wallet can never go negative;
 *  3. the reference is random, so two purchases never collide;
 *  4. an `Idempotency-Key` header makes a retried request free.
 */
export const POST = withLogging(async function POST(request: NextRequest) {
  try {
    const authHeader = request.headers.get('authorization')
    if (!authHeader?.startsWith('Bearer ')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    let payload
    try {
      payload = await verifyToken(authHeader.slice(7))
    } catch {
      return NextResponse.json({ error: 'Invalid token' }, { status: 401 })
    }

    const body = await request.json()
    const parsed = purchaseSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const { network, type, dataType, phone, planId } = parsed.data
    const userId = (payload as { userId: string }).userId

    const rateLimit = consume(`purchase:${userId}`, { limit: 5, windowMs: 60_000 })
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many purchase attempts. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil(rateLimit.retryAfterMs / 1000)) } }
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
      phone,
      idempotencyKey: request.headers.get('idempotency-key'),
    })

    await writeAuditLog({
      actorType: 'customer',
      actorId: userId,
      customerId: userId,
      transactionRef: result.transaction.ref,
      eventType: 'purchase.success',
      outcome: 'success',
      metadata: { network, planId, replayed: result.replayed, newBalance: result.newBalance },
    })

    // A referred customer who just completed a purchase earns their referrer
    // the first-purchase bonus, or the commission on every later purchase.
    // Replayed purchases are skipped: the reward belongs to the first charge.
    if (!result.replayed) {
      await creditReferralForPurchase({
        buyerId: userId,
        amount: Math.abs(result.transaction.amount),
        cost: result.cost,
      })
    }

    return NextResponse.json({
      success: true,
      transaction: result.transaction,
      newBalance: result.newBalance,
      replayed: result.replayed,
    })
  } catch (error) {
    if (error instanceof PurchaseError) {
      return NextResponse.json({ error: error.message }, { status: error.status })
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
