import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { getAdminUser } from '@/lib/admin/session'
import { writeAuditLog } from '@/lib/audit'
import { consume } from '@/lib/rate-limit'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest, { params }: { params: { id: string } }) {
  const admin = await getAdminUser()
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const conversation = await prisma.supportConversation.findUnique({
    where: { id: params.id },
    include: {
      customer: { select: { id: true, fullName: true, phone: true, email: true, balance: true, kycVerified: true, createdAt: true, isSuspended: true } },
      assignedAgent: { select: { id: true, fullName: true } },
      messages: { orderBy: { createdAt: 'asc' }, include: { attachments: true } },
      tickets: { orderBy: { createdAt: 'desc' } },
      internalNotes: { orderBy: { createdAt: 'asc' }, include: { author: { select: { id: true, fullName: true } } } },
    },
  })
  if (!conversation) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 })
  await prisma.supportMessage.updateMany({
    where: { conversationId: conversation.id, senderType: 'customer', readAt: null },
    data: { readAt: new Date() },
  })
  await prisma.supportConversation.update({
    where: { id: conversation.id },
    data: { agentUnread: 0 },
  })
  const transactions = await prisma.transaction.findMany({
    where: { userId: conversation.customerId },
    orderBy: { date: 'desc' },
    take: 10,
  })
  return NextResponse.json({ conversation, transactions })
}

export async function POST(request: NextRequest, { params }: { params: { id: string } }) {
  const admin = await getAdminUser()
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const limited = await consume(`support:admin:${admin.id}`, { limit: 60, windowMs: 60_000 })
  if (!limited.allowed) return NextResponse.json({ error: 'Too many support actions. Please slow down.' }, { status: 429 })

  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Invalid request' }, { status: 400 })
  const conversation = await prisma.supportConversation.findUnique({ where: { id: params.id } })
  if (!conversation) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 })

  if (body.action === 'reply') {
    const text = typeof body.body === 'string' ? body.body.trim().slice(0, 4000) : ''
    if (!text) return NextResponse.json({ error: 'Reply cannot be empty' }, { status: 400 })
    const message = await prisma.$transaction(async (tx) => {
      const created = await tx.supportMessage.create({
        data: { conversationId: conversation.id, senderId: admin.id, senderType: 'admin', body: text },
      })
      await tx.supportConversation.update({
        where: { id: conversation.id },
        data: {
          lastMessageAt: created.createdAt,
          customerUnread: { increment: 1 },
          status: conversation.status === 'Resolved' ? 'Reopened' : conversation.status,
          reopenedAt: conversation.status === 'Resolved' ? new Date() : conversation.reopenedAt,
          resolvedAt: null,
        },
      })
      await tx.notification.create({
        data: { userId: conversation.customerId, title: 'New support reply', body: text.slice(0, 240), letter: 'S' },
      })
      return created
    })
    await writeAuditLog({ actorType: 'admin', actorId: admin.id, customerId: conversation.customerId, eventType: 'support.reply.sent', newState: { conversationId: conversation.id }, outcome: 'success' })
    return NextResponse.json({ message }, { status: 201 })
  }

  if (body.action === 'note') {
    const text = typeof body.body === 'string' ? body.body.trim().slice(0, 4000) : ''
    if (!text) return NextResponse.json({ error: 'Note cannot be empty' }, { status: 400 })
    const note = await prisma.supportInternalNote.create({ data: { conversationId: conversation.id, authorId: admin.id, body: text } })
    await writeAuditLog({ actorType: 'admin', actorId: admin.id, customerId: conversation.customerId, eventType: 'support.note.added', outcome: 'success' })
    return NextResponse.json({ note }, { status: 201 })
  }

  if (body.action === 'update') {
    const status = ['Open', 'Pending', 'Resolved', 'Reopened'].includes(body.status) ? body.status : conversation.status
    const priority = ['Low', 'Normal', 'High', 'Urgent'].includes(body.priority) ? body.priority : conversation.priority
    const category = typeof body.category === 'string' && body.category.trim() ? body.category.trim().slice(0, 80) : conversation.category
    const resolutionNotes = typeof body.resolutionNotes === 'string' ? body.resolutionNotes.trim().slice(0, 4000) : conversation.resolutionNotes
    const updated = await prisma.supportConversation.update({
      where: { id: conversation.id },
      data: {
        status,
        priority,
        category,
        resolutionNotes,
        assignedAgentId: body.assignedToMe === true ? admin.id : conversation.assignedAgentId,
        resolvedAt: status === 'Resolved' ? new Date() : null,
      },
    })
    await writeAuditLog({ actorType: 'admin', actorId: admin.id, customerId: conversation.customerId, eventType: 'support.conversation.updated', previousState: { status: conversation.status, priority: conversation.priority }, newState: { status, priority }, outcome: 'success' })
    await prisma.notification.create({
      data: { userId: conversation.customerId, title: 'Support status updated', body: `Your conversation is now ${status.toLowerCase()}.`, letter: 'S' },
    })
    return NextResponse.json({ conversation: updated })
  }

  return NextResponse.json({ error: 'Unsupported action' }, { status: 400 })
}
