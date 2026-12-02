import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { writeAuditLog } from '@/lib/audit'

export const POST = async function POST(request: NextRequest) {
  const auth = await authenticateRequest(request)
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status })
  }

  await prisma.user.update({
    where: { id: auth.userId },
    data: { tokenVersion: { increment: 1 } },
  })
  await writeAuditLog({
    actorType: 'customer',
    actorId: auth.userId,
    customerId: auth.userId,
    eventType: 'auth.logout',
    outcome: 'success',
  })

  return NextResponse.json({ success: true })
}
