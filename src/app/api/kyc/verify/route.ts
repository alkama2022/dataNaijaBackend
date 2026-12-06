import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { kycSchema } from '@/lib/validators'
import { verifyKycIdentity } from '@/lib/kyc'
import { encrypt } from '@/lib/crypto'
import { consume } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'
import { writeAuditLog } from '@/lib/audit'

/**
 * Submit KYC (BVN or NIN) for verification.
 * Protected route.
 *
 * The verification itself is delegated to a real identity provider. The
 * account is only marked verified when that provider confirms; a failed or
 * unconfigured provider never marks the account verified.
 */
export const POST = withLogging(async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }
    const { userId } = auth

    const body = await request.json()
    const parsed = kycSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const { type, id, consent } = parsed.data

    const rateLimit = await consume(`kyc:${userId}`, { limit: 3, windowMs: 60 * 60_000 })
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many verification attempts. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil(rateLimit.retryAfterMs / 1000)) } }
      )
    }

    // Audit: submitted — do NOT include the kycId value
    await writeAuditLog({
      actorType: 'customer',
      actorId: userId,
      customerId: userId,
      eventType: 'kyc.submitted',
      outcome: 'success',
      metadata: { type, consent },
    })

    const verification = await verifyKycIdentity({ type, id })
    if (!verification.verified) {
      await writeAuditLog({
        actorType: 'customer',
        actorId: userId,
        customerId: userId,
        eventType: 'kyc.failed',
        outcome: 'failure',
        metadata: { type, consent, reason: verification.error ?? 'Verification failed.' },
      })
      return NextResponse.json(
        { success: false, verified: false, error: verification.error ?? 'Verification failed.' },
        { status: 400 }
      )
    }

    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        kycVerified: true,
        kycType: type,
        kycId: encrypt(id),
      },
    })

    // Audit: verified — do NOT include the kycId value
    // NOTE: kycId is stored AES-256-GCM encrypted (see src/lib/crypto.ts).
    // Any future code that reads user.kycId for display must call decrypt(user.kycId).
    await writeAuditLog({
      actorType: 'customer',
      actorId: userId,
      customerId: userId,
      eventType: 'kyc.verified',
      outcome: 'success',
      metadata: { type, consent },
    })

    return NextResponse.json({
      success: true,
      message: 'Verified. Your account number is ready.',
      user: {
        id: user.id,
        kycVerified: user.kycVerified,
        kycType: user.kycType,
      },
    })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'kyc.verify.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
