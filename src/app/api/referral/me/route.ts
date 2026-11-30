import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { logger } from '@/lib/logger'
import { withLogging } from '@/lib/api-logger'

export const dynamic = 'force-dynamic'

/**
 * Return the current user's referral information:
 * bonus balance, referral code, and list of referred friends.
 * Protected route.
 */
export const GET = withLogging(async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }
    const { userId } = auth

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        referralCode: true,
        referralBonus: true,
        referrals: {
          select: {
            id: true,
            friendName: true,
            friendStatus: true,
            earned: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    })
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    return NextResponse.json({
      referralCode: user.referralCode,
      referralBonus: user.referralBonus,
      friends: user.referrals.map((f: { id: string; friendName: string; friendStatus: string; earned: number }) => ({
        id: f.id,
        name: f.friendName,
        status: f.friendStatus,
        earned: f.earned,
      })),
    })
  } catch (error) {
    logger.error({ requestId: 'unknown', event: 'referral.me.error', error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
