import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { getAdminUser } from '@/lib/admin/session'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const admin = await getAdminUser()
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const url = new URL(request.url)
  const q = url.searchParams.get('q')?.trim() ?? ''
  const status = url.searchParams.get('status')?.trim() ?? ''
  const priority = url.searchParams.get('priority')?.trim() ?? ''
  const assigned = url.searchParams.get('assigned')?.trim() ?? ''

  const conversations = await prisma.supportConversation.findMany({
    where: {
      ...(status && status !== 'All' ? { status } : {}),
      ...(priority && priority !== 'All' ? { priority } : {}),
      ...(assigned === 'me' ? { assignedAgentId: admin.id } : {}),
      ...(assigned === 'unassigned' ? { assignedAgentId: null } : {}),
      ...(q ? {
        OR: [
          { subject: { contains: q, mode: 'insensitive' } },
          { category: { contains: q, mode: 'insensitive' } },
          { customer: { fullName: { contains: q, mode: 'insensitive' } } },
          { customer: { phone: { contains: q } } },
          { customer: { email: { contains: q, mode: 'insensitive' } } },
          { messages: { some: { body: { contains: q, mode: 'insensitive' } } } },
          { tickets: { some: { reference: { contains: q, mode: 'insensitive' } } } },
        ],
      } : {}),
    },
    include: {
      customer: { select: { id: true, fullName: true, phone: true, email: true } },
      assignedAgent: { select: { id: true, fullName: true } },
      messages: { orderBy: { createdAt: 'desc' }, take: 1, include: { attachments: true } },
      tickets: { orderBy: { createdAt: 'desc' }, take: 3 },
    },
    orderBy: [{ agentUnread: 'desc' }, { lastMessageAt: 'desc' }],
  })
  return NextResponse.json({ conversations })
}
