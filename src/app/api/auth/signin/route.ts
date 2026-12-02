import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { signinSchema } from '@/lib/validators'
import { signToken } from '@/lib/auth'
import { consume } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'
import { writeAuditLog } from '@/lib/audit'
import bcrypt from 'bcryptjs'

/**
 * Sign in with phone number and password.
 * On success returns a JWT that Flutter stores in SharedPreferences and sends
 * back as `Authorization: Bearer <token>` on subsequent requests.
 */
export const POST = withLogging(async function POST(request: NextRequest) {
  try {
    const body = await request.json()

    // Validate input against the same rules the Flutter app enforces.
    const parsed = signinSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const identifier = (parsed.data.identifier ?? parsed.data.phone ?? '').trim()
    const password = parsed.data.password
    const isEmail = identifier.includes('@')
    const phone = isEmail ? undefined : identifier

    const rateLimit = await consume(`signin:${identifier}`, { limit: 5, windowMs: 15 * 60_000 })
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many sign-in attempts. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil(rateLimit.retryAfterMs / 1000)) } }
      )
    }

    const user = isEmail
      ? await prisma.user.findUnique({ where: { email: identifier } })
      : await prisma.user.findUnique({ where: { phone: phone! } })
    if (!user) {
      // Generic message to prevent phone enumeration.
      await writeAuditLog({
        actorType: 'customer',
        eventType: 'auth.signin.failure',
        outcome: 'failure',
        metadata: { reason: 'user_not_found' },
      })
      return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
    }

    if (user.isSuspended) {
      return NextResponse.json(
        { error: 'This account has been suspended. Contact support.' },
        { status: 403 }
      )
    }

    const passwordMatches = await bcrypt.compare(password, user.passwordHash)
    if (!passwordMatches) {
      await writeAuditLog({
        actorType: 'customer',
        actorId: user.id,
        customerId: user.id,
        eventType: 'auth.signin.failure',
        outcome: 'failure',
        metadata: { reason: 'wrong_password' },
      })
      return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
    }

    const token = await signToken({
      userId: user.id as string,
      phone: user.phone,
      tokenVersion: user.tokenVersion,
    } as { userId: string; phone: string; tokenVersion: number })

    await writeAuditLog({
      actorType: 'customer',
      actorId: user.id,
      customerId: user.id,
      eventType: 'auth.signin.success',
      outcome: 'success',
    })

    return NextResponse.json({
      token,
      user: {
        id: user.id,
        fullName: user.fullName,
        email: user.email,
        phone: user.phone,
        balance: user.balance,
        kycVerified: user.kycVerified,
        fingerprintEnabled: user.fingerprintEnabled,
        balanceHidden: user.balanceHidden,
        referralBonus: user.referralBonus,
      },
    })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'auth.signin.error', error })
    await writeAuditLog({
      actorType: 'customer',
      eventType: 'auth.signin.failure',
      outcome: 'failure',
      metadata: { reason: 'internal_error' },
    })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
