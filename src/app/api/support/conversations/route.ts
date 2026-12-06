import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'
import { consume } from '@/lib/rate-limit'
import { writeAuditLog } from '@/lib/audit'
import { randomUUID } from 'node:crypto'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request)
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })

  const take = Math.min(Math.max(Number(new URL(request.url).searchParams.get('take') ?? '20'), 1), 50)
  const conversations = await prisma.supportConversation.findMany({
    where: { customerId: auth.userId },
    include: {
      tickets: { orderBy: { createdAt: 'desc' }, take: 1 },
      messages: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
    orderBy: { lastMessageAt: 'desc' },
    take,
  })
  return NextResponse.json({ conversations })
}

export async function POST(request: NextRequest) {
  const auth = await authenticateRequest(request)
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })

  const limited = await consume(`support:create:${auth.userId}`, { limit: 10, windowMs: 60_000 })
  if (!limited.allowed) return NextResponse.json({ error: 'Too many support requests. Try again shortly.' }, { status: 429 })

  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Invalid request' }, { status: 400 })
  const category = typeof body.category === 'string' && body.category.trim() ? body.category.trim().slice(0, 80) : 'Other'
  const subject = typeof body.subject === 'string' ? body.subject.trim().slice(0, 160) : null
  const description = typeof body.description === 'string' ? body.description.trim().slice(0, 4000) : ''
  const priority = ['Low', 'Normal', 'High', 'Urgent'].includes(body.priority) ? body.priority : 'Normal'
  const transactionRef = typeof body.transactionRef === 'string' ? body.transactionRef.trim().slice(0, 100) : null

  if (description.length > 0 && description.length < 5) {
    return NextResponse.json({ error: 'Please describe the issue with at least 5 characters.' }, { status: 400 })
  }

  const conversation = await prisma.$transaction(async (tx) => {
    const created = await tx.supportConversation.create({
      data: {
        customerId: auth.userId,
        status: 'Open',
        priority,
        category,
        subject,
      },
    })

    if (description) {
      await tx.supportMessage.create({
        data: {
          conversationId: created.id,
          senderId: auth.userId,
          senderType: 'customer',
          body: description,
        },
      })
      await tx.supportTicket.create({
        data: {
          reference: `DN-CMP-${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`,
          conversationId: created.id,
          customerId: auth.userId,
          category,
          description,
          priority,
          transactionRef,
        },
      })
      await tx.supportConversation.update({
        where: { id: created.id },
        data: { lastMessageAt: new Date(), agentUnread: 1, status: 'Open' },
      })
    }
    return created
  })

  await writeAuditLog({
    actorType: 'customer',
    actorId: auth.userId,
    customerId: auth.userId,
    transactionRef: transactionRef ?? undefined,
    eventType: 'support.conversation.created',
    newState: { conversationId: conversation.id, category, priority },
    outcome: 'success',
  })
  return NextResponse.json({ conversation }, { status: 201 })
}
