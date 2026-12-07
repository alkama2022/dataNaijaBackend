import Link from 'next/link'
import { prisma } from '@/lib/prisma'
import { requireAdmin } from '@/lib/admin/session'
import { Flash, PageHeader } from '../../_components/page-parts'
import { supportReplyAction, supportUpdateAction, supportNoteAction } from '../../actions'

export default async function SupportInboxPage({
  searchParams,
}: {
  searchParams: { id?: string; q?: string; status?: string; priority?: string; assigned?: string; msg?: string; error?: string }
}) {
  const admin = await requireAdmin()
  const search = searchParams.q ?? ''
  const status = searchParams.status ?? 'All'
  const priority = searchParams.priority ?? 'All'
  const assigned = searchParams.assigned ?? 'All'
  const conversations = await prisma.supportConversation.findMany({
    where: {
      ...(status !== 'All' ? { status } : {}),
      ...(priority !== 'All' ? { priority } : {}),
      ...(assigned === 'Me' ? { assignedAgentId: admin.id } : {}),
      ...(assigned === 'Unassigned' ? { assignedAgentId: null } : {}),
      ...(search ? {
        OR: [
          { customer: { fullName: { contains: search, mode: 'insensitive' } } },
          { customer: { phone: { contains: search } } },
          { customer: { email: { contains: search, mode: 'insensitive' } } },
          { subject: { contains: search, mode: 'insensitive' } },
          { messages: { some: { body: { contains: search, mode: 'insensitive' } } } },
        ],
      } : {}),
    },
    include: {
      customer: true,
      assignedAgent: { select: { id: true, fullName: true } },
      messages: { orderBy: { createdAt: 'desc' }, take: 1 },
      tickets: { orderBy: { createdAt: 'desc' }, take: 2 },
    },
    orderBy: [{ agentUnread: 'desc' }, { lastMessageAt: 'desc' }],
  })

  const selected = searchParams.id
    ? await prisma.supportConversation.findUnique({
        where: { id: searchParams.id },
        include: {
          customer: true,
          assignedAgent: { select: { id: true, fullName: true } },
          messages: { orderBy: { createdAt: 'asc' }, include: { attachments: true } },
          tickets: { orderBy: { createdAt: 'desc' } },
          internalNotes: { orderBy: { createdAt: 'asc' }, include: { author: { select: { fullName: true } } } },
        },
      })
    : conversations[0]
      ? await prisma.supportConversation.findUnique({
          where: { id: conversations[0].id },
          include: {
            customer: true,
            assignedAgent: { select: { id: true, fullName: true } },
            messages: { orderBy: { createdAt: 'asc' }, include: { attachments: true } },
            tickets: { orderBy: { createdAt: 'desc' } },
            internalNotes: { orderBy: { createdAt: 'asc' }, include: { author: { select: { fullName: true } } } },
          },
        })
      : null

  if (selected) {
    await prisma.$transaction([
      prisma.supportMessage.updateMany({
        where: { conversationId: selected.id, senderType: 'customer', readAt: null },
        data: { readAt: new Date() },
      }),
      prisma.supportConversation.update({
        where: { id: selected.id },
        data: { agentUnread: 0 },
      }),
    ])
  }

  const transactions = selected
    ? await prisma.transaction.findMany({ where: { userId: selected.customerId }, orderBy: { date: 'desc' }, take: 10 })
    : []

  return (
    <>
      <PageHeader title="Support inbox" subtitle="Customer conversations and complaint history" />
      <Flash message={searchParams.msg} error={searchParams.error} />
      <form method="get" className="support-filters">
        <input className="f" name="q" defaultValue={search} placeholder="Search name, phone, email or message" aria-label="Search conversations" />
        <select className="f" name="status" defaultValue={status} aria-label="Filter by status">
          {['All', 'Open', 'Pending', 'Resolved', 'Reopened'].map((value) => <option key={value}>{value}</option>)}
        </select>
        <select className="f" name="priority" defaultValue={priority} aria-label="Filter by priority">
          {['All', 'Low', 'Normal', 'High', 'Urgent'].map((value) => <option key={value}>{value}</option>)}
        </select>
        <select className="f" name="assigned" defaultValue={assigned} aria-label="Filter by assignment">
          <option>All</option><option value="Me">Assigned to me</option><option value="Unassigned">Unassigned</option>
        </select>
        <button className="btn sm" type="submit">Apply filters</button>
        <Link className="btn sm ghost" href="/admin/support">Clear</Link>
      </form>
      <p className="support-result-count" aria-live="polite">
        {conversations.length} {conversations.length === 1 ? 'conversation' : 'conversations'}
        {search || status !== 'All' || priority !== 'All' || assigned !== 'All' ? ' match these filters' : ' in your inbox'}
      </p>
      <div className={`support-inbox${selected ? ' has-selection' : ''}`}>
        <div className="card support-list">
          {conversations.map((conversation) => {
            const last = conversation.messages[0]
            return (
              <Link
                key={conversation.id}
                className={selected?.id === conversation.id ? 'support-row on' : 'support-row'}
                href={`/admin/support?id=${conversation.id}${status !== 'All' ? `&status=${status}` : ''}${search ? `&q=${encodeURIComponent(search)}` : ''}`}
              >
                <div className="support-row-head">
                  <strong>{conversation.customer.fullName}</strong>
                  {conversation.agentUnread > 0 ? <span className="bd">{conversation.agentUnread}</span> : null}
                </div>
                <span className="mut">{conversation.customer.phone}</span>
                <div className="support-preview">{last?.body ?? conversation.subject ?? 'No messages'}</div>
                <div className="support-meta">
                  <span className="pill p-n">{conversation.status}</span>
                  <span className={`support-priority priority-${conversation.priority.toLowerCase()}`}>{conversation.priority}</span>
                </div>
                <span className="support-assignee">{conversation.assignedAgent?.fullName ?? 'Unassigned'}</span>
              </Link>
            )
          })}
          {conversations.length === 0 ? <p className="mut empty">No support conversations match.</p> : null}
        </div>

        <div className="card support-thread">
          {selected ? (
            <>
              <Link
                className="support-back-link"
                href={`/admin/support${status !== 'All' || priority !== 'All' || assigned !== 'All' || search ? `?${new URLSearchParams({
                  ...(status !== 'All' ? { status } : {}),
                  ...(priority !== 'All' ? { priority } : {}),
                  ...(assigned !== 'All' ? { assigned } : {}),
                  ...(search ? { q: search } : {}),
                }).toString()}` : ''}`}
              >
                ← All conversations
              </Link>
              <div className="support-thread-head">
                <div>
                  <strong>{selected.customer.fullName}</strong>
                  <div className="mut">{selected.customer.phone} · {selected.category} · {selected.priority}</div>
                </div>
                <span className="pill p-n">{selected.status}</span>
              </div>
              <div className="support-messages">
                {selected.messages.map((message) => (
                  <div key={message.id} className={message.senderType === 'admin' ? 'support-message admin' : 'support-message'}>
                    <div>{message.body}</div>
                    <small>{new Date(message.createdAt).toLocaleString('en-NG')}</small>
                  </div>
                ))}
              </div>
              <form action={supportReplyAction} className="support-reply">
                <input type="hidden" name="conversationId" value={selected.id} />
                <textarea className="f" name="body" required maxLength={4000} rows={3} placeholder="Reply to customer" />
                <button className="btn sm" type="submit">Send reply</button>
              </form>
              <form action={supportNoteAction} className="support-reply">
                <input type="hidden" name="conversationId" value={selected.id} />
                <textarea className="f" name="body" required maxLength={4000} rows={2} placeholder="Add internal note (customer cannot see)" />
                <button className="btn sm ghost" type="submit">Add note</button>
              </form>
              {selected.internalNotes.length > 0 ? (
                <div className="support-notes">
                  {selected.internalNotes.map((note) => (
                    <div key={note.id}><strong>{note.author.fullName}</strong><p>{note.body}</p></div>
                  ))}
                </div>
              ) : null}
            </>
          ) : <p className="mut empty">Select or create a customer conversation.</p>}
        </div>

        <div className="card support-details">
          {selected ? (
            <>
              <h3>Customer 360</h3>
              <p><strong>{selected.customer.fullName}</strong></p>
              <p className="mut">{selected.customer.phone}</p>
              <p className="mut">{selected.customer.email ?? 'No email'}</p>
              <p>Wallet: <strong>₦{selected.customer.balance.toLocaleString('en-NG')}</strong></p>
              <p>KYC: {selected.customer.kycVerified ? 'Verified' : 'Not verified'}</p>
              <p>Registered: {new Date(selected.customer.createdAt).toLocaleDateString('en-NG')}</p>
              <form action={supportUpdateAction} className="support-update">
                <input type="hidden" name="conversationId" value={selected.id} />
                <label>Status<select className="f" name="status" defaultValue={selected.status}><option>Open</option><option>Pending</option><option>Resolved</option><option>Reopened</option></select></label>
                <label>Priority<select className="f" name="priority" defaultValue={selected.priority}><option>Low</option><option>Normal</option><option>High</option><option>Urgent</option></select></label>
                <label>Category<input className="f" name="category" defaultValue={selected.category} /></label>
                <label>Resolution<textarea className="f" name="resolutionNotes" defaultValue={selected.resolutionNotes ?? ''} rows={3} /></label>
                <label className="row"><input type="checkbox" name="assignedToMe" defaultChecked={selected.assignedAgentId === admin.id} /> Assign to me</label>
                <button className="btn sm" type="submit">Save</button>
              </form>
              <h3 style={{ marginTop: 18 }}>Recent transactions</h3>
              {transactions.map((transaction) => (
                <div key={transaction.id} className="support-tx">
                  <strong>{transaction.ref}</strong>
                  <span>{transaction.status} · ₦{Math.abs(transaction.amount).toLocaleString('en-NG')}</span>
                </div>
              ))}
            </>
          ) : null}
        </div>
      </div>
    </>
  )
}
