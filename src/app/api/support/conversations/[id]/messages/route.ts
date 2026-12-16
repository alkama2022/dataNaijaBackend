import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { consume } from '@/lib/rate-limit'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest, { params }: { params: { id: string } }) {
  const auth = await authenticateRequest(request)
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const url = new URL(request.url)
  const take = Math.min(Math.max(Number(url.searchParams.get('take') ?? '30'), 1), 100)
  const cursor = url.searchParams.get('cursor')
  const conversation = await prisma.supportConversation.findFirst({
    where: { id: params.id, customerId: auth.userId },
  })
  if (!conversation) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 })
  const messages = await prisma.supportMessage.findMany({
    where: { conversationId: conversation.id },
    include: { attachments: true },
    orderBy: { createdAt: 'desc' },
    take,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  })
  return NextResponse.json({
    messages: messages.reverse(),
    nextCursor: messages.length === take ? messages[messages.length - 1]?.id : null,
  })
}

export async function POST(request: NextRequest, { params }: { params: { id: string } }) {
  const auth = await authenticateRequest(request)
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const limited = await consume(`support:message:${auth.userId}`, { limit: 30, windowMs: 60_000 })
  if (!limited.allowed) return NextResponse.json({ error: 'Too many messages. Please slow down.' }, { status: 429 })

  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Invalid request' }, { status: 400 })
  const text = typeof body.body === 'string' ? body.body.trim().slice(0, 4000) : ''
  const clientMessageId = typeof body.clientMessageId === 'string' ? body.clientMessageId.slice(0, 100) : null
  if (!text) return NextResponse.json({ error: 'Message cannot be empty' }, { status: 400 })

  const conversation = await prisma.supportConversation.findFirst({
    where: { id: params.id, customerId: auth.userId },
  })
  if (!conversation) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 })

  if (clientMessageId) {
    const existing = await prisma.supportMessage.findUnique({ where: { clientMessageId } })
    if (existing) return NextResponse.json({ message: existing }, { status: 200 })
  }

  const message = await prisma.$transaction(async (tx) => {
    const created = await tx.supportMessage.create({
      data: {
        conversationId: conversation.id,
        senderId: auth.userId,
        senderType: 'customer',
        body: text,
        clientMessageId,
      },
      include: { attachments: true },
    })
    await tx.supportConversation.update({
      where: { id: conversation.id },
      data: {
        lastMessageAt: created.createdAt,
        agentUnread: { increment: 1 },
        // Preserve Pending (agent awaiting customer reply) rather than
        // resetting it to Open on every incoming customer message.
        status: conversation.status === 'Resolved' ? 'Reopened' : conversation.status,
      },
    })
    return created
  })

  return NextResponse.json({ message }, { status: 201 })
}
