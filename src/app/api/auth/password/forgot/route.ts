import { NextRequest, NextResponse } from 'next/server'
import bcrypt from 'bcryptjs'
import { prisma } from '@/lib/prisma'
import { passwordForgotSchema } from '@/lib/validators'
import { consume } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'
import { writeAuditLog } from '@/lib/audit'
import { isSmsProviderConfigured, otpMessage, sendSms } from '@/lib/sms'

export const dynamic = 'force-dynamic'

/**
 * Request a password-reset OTP.
 * Body: { phone }. Always answers generic success so the endpoint cannot
 * be used to discover which phone numbers have accounts.
 *
 * Creates a `PasswordReset` row with a bcrypt-hashed 6-digit OTP that
 * expires in 15 minutes; any previous OTP for the account is invalidated.
 * In non-production, when the SMS gateway is not configured, the OTP is
 * returned as `devOtp` so the flow can be completed locally.
 */
export const POST = withLogging(async function POST(request: NextRequest) {
  try {
    const body = await request.json()
    const parsed = passwordForgotSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const { phone } = parsed.data

    const rateLimit = await consume(`password-forgot:${phone}`, {
      limit: 3,
      windowMs: 15 * 60_000,
    })
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many reset requests. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil(rateLimit.retryAfterMs / 1000)) } }
      )
    }

    const user = await prisma.user.findUnique({ where: { phone } })
    if (!user) {
      // Same response as success — no phone enumeration.
      return NextResponse.json({ success: true, message: 'If the number is registered, a reset code has been sent.' })
    }

    const otp = String(Math.floor(100000 + Math.random() * 900000))
    const otpHash = await bcrypt.hash(otp, 10)
    const expiresAt = new Date(Date.now() + 15 * 60_000)

    // Invalidate any previous outstanding OTP, then create the new one.
    await prisma.passwordReset.updateMany({
      where: { userId: user.id, usedAt: null },
      data: { usedAt: new Date() },
    })
    await prisma.passwordReset.create({
      data: { userId: user.id, otpHash, expiresAt },
    })

    const sms = await sendSms(user.phone, otpMessage(otp))
    await writeAuditLog({
      actorType: 'customer',
      actorId: user.id,
      customerId: user.id,
      eventType: 'password.reset.requested',
      outcome: sms.sent ? 'success' : 'failure',
      metadata: { smsSent: sms.sent, reason: sms.reason ?? null },
    })

    if (!sms.sent && process.env.NODE_ENV === 'production') {
      // Fail closed in production: never leak the OTP, never pretend.
      logger.error({ event: 'password.forgot.sms_unavailable', reason: sms.reason })
      return NextResponse.json(
        { error: 'The reset code could not be sent. Please try again later.' },
        { status: 503 }
      )
    }

    return NextResponse.json({
      success: true,
      message: 'If the number is registered, a reset code has been sent.',
      // Dev/testing aid only — never in production.
      ...(process.env.NODE_ENV !== 'production' && !sms.sent ? { devOtp: otp } : {}),
    })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'auth.password.forgot.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
