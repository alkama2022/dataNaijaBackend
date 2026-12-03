import { NextRequest, NextResponse } from 'next/server'
import { authenticateRequest } from '@/lib/auth-middleware'
import { consume } from '@/lib/rate-limit'
import { priceQuoteSchema } from '@/lib/validators'
import { createCustomerPriceQuote, PricingError } from '@/lib/pricing'
import { writeAuditLog } from '@/lib/audit'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'

export const dynamic = 'force-dynamic'

export const POST = withLogging(async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    const rateLimit = await consume(`price-quote:${auth.userId}`, {
      limit: 30,
      windowMs: 60_000,
    })
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many price requests. Please try again later.' },
        {
          status: 429,
          headers: {
            'Retry-After': String(Math.ceil(rateLimit.retryAfterMs / 1000)),
          },
        }
      )
    }

    const parsed = priceQuoteSchema.safeParse(await request.json())
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const { quote, calculated } = await createCustomerPriceQuote({
      userId: auth.userId,
      planId: parsed.data.planId,
    })
    await writeAuditLog({
      actorType: 'customer',
      actorId: auth.userId,
      customerId: auth.userId,
      eventType: 'purchase.quote.created',
      outcome: 'success',
      metadata: {
        quoteId: quote.id,
        planId: calculated.plan.id,
        expiresAt: quote.expiresAt.toISOString(),
      },
    })

    return NextResponse.json(
      {
        quoteId: quote.id,
        plan: {
          id: calculated.plan.id,
          network: calculated.plan.network.name,
          type: calculated.plan.type,
          gb: calculated.plan.gb,
          days: calculated.plan.days,
        },
        sellingPrice: quote.sellingPrice,
        expiresAt: quote.expiresAt.toISOString(),
      },
      { status: 201 }
    )
  } catch (error) {
    if (error instanceof PricingError) {
      return NextResponse.json(
        {
          error: error.message,
          reason: error.reason,
          ...(error.currentQuote ? { currentQuote: error.currentQuote } : {}),
        },
        { status: error.status }
      )
    }
    logger.error({ event: 'purchase.quote.error', error })
    return NextResponse.json(
      { error: 'Could not create a price quote.' },
      { status: 500 }
    )
  }
})
