import { NextRequest, NextResponse } from 'next/server'
import { authenticateRequest } from '@/lib/auth-middleware'
import { prisma } from '@/lib/prisma'
import { withLogging } from '@/lib/api-logger'
import { getPublicDataPrices } from '@/lib/pricing'
import { decryptPaymentField } from '@/lib/payment-encryption'

export const dynamic = 'force-dynamic'

export const GET = withLogging(async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  try {
    const [
      user,
      networks,
      plans,
      recentTransactions,
      notifications,
      rawPaymentMethods,
    ] = await Promise.all([
      prisma.user.findUnique({
        where: { id: auth.userId },
        select: {
          id: true,
          fullName: true,
          email: true,
          phone: true,
          balance: true,
          kycVerified: true,
          fingerprintEnabled: true,
          balanceHidden: true,
          referralCode: true,
          referralBonus: true,
          role: true,
          isSuspended: true,
          pinHash: true,
        },
      }),
      prisma.network.findMany({
        where: { isActive: true },
        orderBy: { name: 'asc' },
      }),
      getPublicDataPrices(),
      prisma.transaction.findMany({
        where: { userId: auth.userId },
        orderBy: { date: 'desc' },
        take: 5,
      }),
      prisma.notification.findMany({
        where: { userId: auth.userId, isRead: false },
        orderBy: { date: 'desc' },
        take: 20,
      }),
      prisma.paymentMethod.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: {
          key: true,
          name: true,
          type: true,
          gateway: true,
          instructions: true,
          accountName: true,
          accountNumber: true,
          bankName: true,
        },
      }),
    ])

    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    const { pinHash, ...profile } = user

    // Decrypt bank details server-side so the mobile client never receives ciphertext.
    const paymentMethods = rawPaymentMethods.map((method) => ({
      key: method.key,
      name: method.name,
      type: method.type,
      gateway: method.gateway,
      instructions: method.instructions,
      accountName: method.accountName ? decryptPaymentField(method.accountName) : null,
      accountNumber: method.accountNumber ? decryptPaymentField(method.accountNumber) : null,
      bankName: method.bankName ? decryptPaymentField(method.bankName) : null,
    }))

    return NextResponse.json(
      {
        profile: { ...profile, pinSet: pinHash != null },
        wallet: {
          balance: user.balance,
          balanceHidden: user.balanceHidden,
        },
        networks,
        plans,
        recentTransactions,
        unreadNotifications: notifications.length,
        notifications,
        paymentMethods,
        serverTime: new Date().toISOString(),
      },
      {
        headers: {
          'Cache-Control': 'private, no-store',
        },
      }
    )
  } catch {
    return NextResponse.json(
      { error: 'Could not load mobile app data.' },
      { status: 500 }
    )
  }
})
