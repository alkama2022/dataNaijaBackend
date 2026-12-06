import { NextRequest, NextResponse } from 'next/server'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { prisma } from '@/lib/prisma'
import { authenticateRequest } from '@/lib/auth-middleware'

export const dynamic = 'force-dynamic'

const allowed = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])

export async function POST(
  request: NextRequest,
  { params }: { params: { id: string; messageId: string } }
) {
  const auth = await authenticateRequest(request)
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Invalid request' }, { status: 400 })

  const mimeType = typeof body.mimeType === 'string' ? body.mimeType : ''
  const fileName = typeof body.fileName === 'string' ? path.basename(body.fileName).slice(0, 180) : 'attachment'
  const base64 = typeof body.base64 === 'string' ? body.base64 : ''
  if (!allowed.has(mimeType)) return NextResponse.json({ error: 'Only JPG, PNG, GIF, and WebP images are allowed.' }, { status: 400 })
  if (!base64 || base64.length > 7_000_000) return NextResponse.json({ error: 'Attachment is too large.' }, { status: 413 })

  let buffer: Buffer
  try {
    buffer = Buffer.from(base64, 'base64')
  } catch {
    return NextResponse.json({ error: 'Invalid attachment.' }, { status: 400 })
  }
  if (buffer.length < 8 || buffer.length > 5 * 1024 * 1024) {
    return NextResponse.json({ error: 'Attachment must be between 8 bytes and 5 MB.' }, { status: 400 })
  }

  const message = await prisma.supportMessage.findFirst({
    where: { id: params.messageId, conversationId: params.id, senderId: auth.userId },
  })
  if (!message) return NextResponse.json({ error: 'Message not found' }, { status: 404 })

  const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'gif'
  const key = `${auth.userId}/${randomUUID()}.${extension}`
  const directory = path.join(process.cwd(), 'public', 'support-attachments', auth.userId)
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(process.cwd(), 'public', 'support-attachments', key), buffer)

  const attachment = await prisma.supportAttachment.create({
    data: {
      messageId: message.id,
      fileName,
      mimeType,
      sizeBytes: buffer.length,
      storageUrl: `/support-attachments/${key}`,
    },
  })
  return NextResponse.json({ attachment }, { status: 201 })
}
