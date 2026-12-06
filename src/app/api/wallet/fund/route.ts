import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { fundSchema } from '@/lib/validators'
import { generateReference } from '@/lib/purchases'
import { createPayment, isGatewayConfigured } from '@/lib/payments'
import { consume } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'
import { writeAuditLog } from '@/lib/audit'

/**
 * Fund the wallet.
 * Protected route.
 *
 * When a live payment gateway is configured (`PAYSTACK_SECRET_KEY`), this
 * endpoint only creates a hosted payment and returns the `authorizationUrl`
 * the customer pays through. The wallet is credited later, after the gateway
 * confirms — through `/api/wallet/fund/verify` or the Paystack webhook.
 *
 * The local simulation is disabled in production, where an unavailable
 * payment gateway must never produce a wallet credit.
 */
export const POST = withLogging(async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }
    const { userId } = auth

    const body = await request.json()
    const parsed = fundSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const { amount, method, proofUrl } = parsed.data

    const user = await prisma.user.findUnique({
      where: { id: userId },
    })
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    const rateLimit = await consume(`fund:${user.id}`, { limit: 3, windowMs: 60 * 60_000 })
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many funding attempts. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil(rateLimit.retryAfterMs / 1000)) } }
      )
    }

    if (method === 'Bank Transfer' || method === 'Manual Funding') {
      const ref = generateReference()
      const intent = await prisma.walletPayment.create({
        data: {
          reference: ref,
          userId: user.id,
          amount,
          currency: 'NGN',
          status: 'Pending',
          gateway: 'Manual',
          method,
          proofUrl: proofUrl ?? null,
        },
      })
      await writeAuditLog({
        actorType: 'customer',
        actorId: user.id,
        customerId: user.id,
        transactionRef: intent.reference,
        eventType: 'wallet.manual_funding.requested',
        outcome: 'success',
        metadata: { amount, method, proofSubmitted: Boolean(proofUrl) },
      })
      return NextResponse.json({
        success: false,
        requiresApproval: true,
        reference: intent.reference,
        amount,
        status: 'Pending',
      }, { status: 202 })
    }

    // Live gateway mode: persist the user-bound intent before initializing
    // Paystack so even an early webhook has an expected owner and amount.
    if (isGatewayConfigured()) {
      const ref = generateReference()
      const intent = await prisma.walletPayment.create({
        data: {
          reference: ref,
          userId: user.id,
          amount,
          currency: 'NGN',
          status: 'Pending',
        },
      })
      let payment: Awaited<ReturnType<typeof createPayment>>
      try {
        payment = await createPayment({
          amount,
          email: user.email ?? `${user.phone}@datanaija.local`,
          reference: ref,
        })
      } catch (error) {
        await prisma.walletPayment.update({
          where: { id: intent.id },
          data: { status: 'Failed' },
        })
        throw error
      }

      await writeAuditLog({
        actorType: 'customer',
        actorId: user.id,
        customerId: user.id,
        transactionRef: payment.reference,
        eventType: 'wallet.fund.initiated',
        outcome: 'success',
        metadata: { amount, method, gateway: 'paystack' },
      })

      return NextResponse.json({
        success: false,
        requiresPayment: true,
        authorizationUrl: payment.authorizationUrl,
        reference: payment.reference,
        amount,
      })
    }

    if (process.env.NODE_ENV === 'production') {
      return NextResponse.json(
        { error: 'Wallet funding is temporarily unavailable.' },
        { status: 503 }
      )
    }

    // Development fallback: simulated instant credit.
    const ref = generateReference()

    // Credit balance and create transaction atomically
    const result = await prisma.$transaction([
      prisma.user.update({
        where: { id: user.id },
        data: { balance: { increment: amount } },
      }),
      prisma.transaction.create({
        data: {
          userId: user.id,
          title: 'Wallet Funding',
          subtitle: method,
          amount,
          status: 'Successful',
          phone: '-',
          ref,
          typeKey: 'w',
          date: new Date(),
        },
      }),
    ])

    await writeAuditLog({
      actorType: 'customer',
      actorId: user.id,
      customerId: user.id,
      transactionRef: ref,
      eventType: 'wallet.fund.initiated',
      outcome: 'success',
      metadata: { amount, method, gateway: 'dev_simulation' },
    })

    return NextResponse.json({
      success: true,
      transaction: {
        id: result[1].id,
        title: result[1].title,
        subtitle: result[1].subtitle,
        amount: result[1].amount,
        status: result[1].status,
        ref: result[1].ref,
      },
      newBalance: result[0].balance,
    })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'wallet.fund.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
