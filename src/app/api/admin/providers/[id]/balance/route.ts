import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { requireAdmin } from '@/lib/admin/session'
import { writeAuditLog } from '@/lib/audit'
import { naira } from '@/lib/admin/analytics'

export const dynamic = 'force-dynamic'

export async function POST(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const admin = await requireAdmin()

  const provider = await prisma.provider.findUnique({ where: { id: params.id } })
  if (!provider) {
    return NextResponse.json({ error: 'Provider not found.' }, { status: 404 })
  }

  let body: { amount?: unknown } = {}
  try {
    body = await request.json()
  } catch {
    // No body — fall through to validation below.
  }

  const amount = Number(body.amount)
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return NextResponse.json({ error: 'Enter a valid amount.' }, { status: 400 })
  }

  const previousBalance = provider.walletBalance
  await prisma.provider.update({
    where: { id: params.id },
    data: { walletBalance: Math.round(amount) },
  })

  await writeAuditLog({
    actorType: 'admin',
    actorId: admin.id,
    eventType: 'admin.provider.balance.recorded',
    outcome: 'success',
    previousState: { walletBalance: previousBalance },
    newState: { walletBalance: Math.round(amount) },
    metadata: { providerId: params.id, providerName: provider.name },
  })

  return NextResponse.json({
    providerId: provider.id,
    providerName: provider.name,
    previousBalance,
    walletBalance: Math.round(amount),
    message: `${provider.name}'s wallet balance recorded as ${naira(amount)}.`,
  })
}
