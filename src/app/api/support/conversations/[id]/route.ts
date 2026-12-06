import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { writeAuditLog } from '@/lib/audit'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest, { params }: { params: { id: string } }) {
  const auth = await authenticateRequest(request)
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const conversation = await prisma.supportConversation.findFirst({
    where: { id: params.id, customerId: auth.userId },
    include: {
      tickets: { orderBy: { createdAt: 'desc' } },
      messages: { orderBy: { createdAt: 'asc' }, include: { attachments: true } },
    },
  })
  if (!conversation) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 })
  return NextResponse.json({ conversation })
}

export async function PATCH(request: NextRequest, { params }: { params: { id: string } }) {
  const auth = await authenticateRequest(request)
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Invalid request' }, { status: 400 })

  const existing = await prisma.supportConversation.findFirst({
    where: { id: params.id, customerId: auth.userId },
  })
  if (!existing) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 })

  if (body.action === 'read') {
    await prisma.$transaction([
      prisma.supportMessage.updateMany({
        where: { conversationId: existing.id, senderType: 'admin', readAt: null },
        data: { readAt: new Date() },
      }),
      prisma.supportConversation.update({
        where: { id: existing.id },
        data: { customerUnread: 0 },
      }),
    ])
  } else if (body.action === 'reopen') {
    await prisma.supportConversation.update({
      where: { id: existing.id },
      data: { status: 'Reopened', reopenedAt: new Date(), agentUnread: { increment: 1 }, resolvedAt: null },
    })
    await writeAuditLog({
      actorType: 'customer', actorId: auth.userId, customerId: auth.userId,
      eventType: 'support.conversation.reopened',
      previousState: { status: existing.status },
      newState: { status: 'Reopened' },
      outcome: 'success',
    })
  } else {
    return NextResponse.json({ error: 'Unsupported action' }, { status: 400 })
  }

  return NextResponse.json({ ok: true })
}
