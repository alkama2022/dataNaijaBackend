import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { creditWalletAfterSuccessfulPayment, verifyPayment } from '@/lib/payments'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'

/**
 * Verify a wallet funding payment and credit the wallet once it succeeded.
 * Protected route.
 *
 * The customer pays through the `authorizationUrl` returned by
 * `POST /api/wallet/fund`; this endpoint confirms with the gateway before
 * crediting. The reference must match a pending intent owned by the caller,
 * including its exact amount and currency.
 */
export const POST = withLogging(async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }
    const { userId } = auth

    const body = (await request.json().catch(() => null)) as { reference?: string } | null
    const reference = body?.reference
    if (
      typeof reference !== 'string' ||
      reference.trim().length === 0 ||
      reference.length > 128
    ) {
      return NextResponse.json(
        { error: 'Invalid input', details: { reference: ['Reference is required'] } },
        { status: 400 }
      )
    }
    const ref = reference.trim()

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, balance: true },
    })
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    const payment = await prisma.walletPayment.findUnique({ where: { reference: ref } })
    if (!payment || payment.userId !== user.id) {
      return NextResponse.json({ error: 'Payment reference not found' }, { status: 404 })
    }
    if (payment.status === 'Credited') {
      return NextResponse.json({ success: true, credited: false, newBalance: user.balance })
    }
    if (payment.status !== 'Pending') {
      return NextResponse.json({ success: false, error: 'Payment is not pending' }, { status: 400 })
    }

    const verification = await verifyPayment(ref)
    if (!verification || !verification.success) {
      return NextResponse.json({ success: false, error: 'Payment not completed' }, { status: 400 })
    }
    if (
      verification.reference !== payment.reference ||
      verification.amount !== payment.amount * 100 ||
      verification.currency !== payment.currency
    ) {
      return NextResponse.json(
        { success: false, error: 'Payment does not match the requested funding amount' },
        { status: 400 }
      )
    }

    const credit = await creditWalletAfterSuccessfulPayment({
      userId: user.id,
      ref,
      amountKobo: verification.amount,
      currency: verification.currency,
      title: 'Wallet Funding',
      subtitle: 'Card Payment',
    })

    return NextResponse.json({ success: true, credited: credit.credited, newBalance: credit.balance })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'wallet.fund.verify.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
