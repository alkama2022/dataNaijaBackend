import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { signupSchema } from '@/lib/validators'
import { signToken } from '@/lib/auth'
import { consume } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'
import { writeAuditLog } from '@/lib/audit'
import bcrypt from 'bcryptjs'
import { randomBytes } from 'crypto'

/**
 * Create a new account.
 * Generates a referral code from the user's name + random suffix.
 */
export const POST = withLogging(async function POST(request: NextRequest) {
  try {
    const body = await request.json()

    const parsed = signupSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const { fullName, phone, email, password } = parsed.data

    const signupIp =
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
      request.headers.get('x-real-ip') ??
      'unknown'
    const rateLimit = await consume(`signup:${signupIp}`, { limit: 5, windowMs: 60 * 60_000 })
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many sign-up attempts. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil(rateLimit.retryAfterMs / 1000)) } }
      )
    }

    // Check if phone or email already exists
    const existing = await prisma.user.findFirst({
      where: {
        OR: [{ phone }, ...(email ? [{ email }] : [])],
      },
    })
    if (existing) {
      await writeAuditLog({
        actorType: 'customer',
        eventType: 'auth.signup.failure',
        outcome: 'failure',
        metadata: { reason: 'account_exists' },
      })
      return NextResponse.json(
        { error: 'Account already exists with this phone or email' },
        { status: 409 }
      )
    }

    // Generate a simple unique referral code: first letters of name + 4 random digits
    const initials =
      fullName
        .split(/\s+/)
        .filter(Boolean)
        .map((part) => part[0]?.toUpperCase())
        .join('')
    const referralCode = `${initials}${randomBytes(4).toString('hex').toUpperCase()}`

    const passwordHash = await bcrypt.hash(password, 10)

    const user = await prisma.user.create({
      data: {
        fullName,
        phone,
        email,
        passwordHash,
        referralCode,
        balance: 0,
      },
    })

    const token = await signToken({
      userId: user.id as string,
      phone: user.phone,
      tokenVersion: user.tokenVersion,
    } as { userId: string; phone: string; tokenVersion: number })

    await writeAuditLog({
      actorType: 'customer',
      actorId: user.id,
      customerId: user.id,
      eventType: 'auth.signup.success',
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
    logger.error({ requestId: 'unknown', event: 'auth.signup.error', error })
    await writeAuditLog({
      actorType: 'customer',
      eventType: 'auth.signup.failure',
      outcome: 'failure',
      metadata: { reason: 'internal_error' },
    })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
