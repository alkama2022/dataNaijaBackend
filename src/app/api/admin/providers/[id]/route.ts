import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { requireAdmin } from '@/lib/admin/session'
import { writeAuditLog } from '@/lib/audit'
import { z } from 'zod'

const providerSchema = z.object({
  name: z.string().min(2).max(80),
  baseUrl: z.string().optional().nullable(),
  apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/, {
    message: 'Use a variable name such as PROVIDER_A_API_KEY.',
  }),
  resolvePath: z.string().default('/resolve-bundle'),
  purchasePath: z.string().default('/purchase'),
  verifyPath: z.string().default('/verify-delivery'),
  timeoutMs: z.number().int().min(1000).max(120000).default(15000),
  walletLowThreshold: z.number().int().min(0).default(10000),
  maxSingleTransaction: z.number().int().positive().optional().nullable(),
  defaultRoutingPriority: z.number().int().min(0).max(1000).default(0),
  supportedNetworks: z.array(z.string()).optional(),
  supportedServices: z.array(z.string()).optional(),
  isActive: z.boolean().optional(),
  isDown: z.boolean().optional(),
})

export async function GET(
  _request: NextRequest,
  { params }: { params: { id: string } }
) {
  await requireAdmin()

  const provider = await prisma.provider.findUnique({
    where: { id: params.id },
    include: {
      healthChecks: {
        orderBy: { checkedAt: 'desc' },
        take: 20,
        select: {
          id: true,
          status: true,
          responseMs: true,
          error: true,
          checkedAt: true,
        },
      },
      routingPriorities: {
        where: { isActive: true },
        orderBy: { priority: 'desc' },
        select: {
          id: true,
          networkId: true,
          planId: true,
          priority: true,
          isActive: true,
        },
      },
      _count: {
        select: {
          transactions: {
            where: { date: { gte: new Date(Date.now() - 7 * 24 * 3_600_000) } },
          },
        },
      },
    },
  })

  if (!provider) {
    return NextResponse.json({ error: 'Provider not found.' }, { status: 404 })
  }

  return NextResponse.json({
    ...provider,
    credentialConfigured: Boolean(
      provider.apiKeyEnv && process.env[provider.apiKeyEnv]?.trim()
    ),
  })
}

export async function PUT(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  await requireAdmin()

  try {
    const body = await request.json()
    const parsed = providerSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid input', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      )
    }

    const previous = await prisma.provider.findUnique({ where: { id: params.id } })
    if (!previous) {
      return NextResponse.json({ error: 'Provider not found.' }, { status: 404 })
    }

    const {
      name,
      baseUrl,
      apiKeyEnv,
      resolvePath,
      purchasePath,
      verifyPath,
      timeoutMs,
      walletLowThreshold,
      maxSingleTransaction,
      defaultRoutingPriority,
      supportedNetworks,
      supportedServices,
      isActive,
      isDown,
    } = parsed.data

    if (baseUrl) {
      try {
        const url = new URL(baseUrl)
        if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
          return NextResponse.json({ error: 'Production provider URLs must use HTTPS.' }, { status: 400 })
        }
      } catch {
        return NextResponse.json({ error: 'Enter a valid provider base URL.' }, { status: 400 })
      }
    }

    const provider = await prisma.provider.update({
      where: { id: params.id },
      data: {
        name,
        baseUrl: baseUrl ?? previous.baseUrl,
        apiKeyEnv,
        resolvePath,
        purchasePath,
        verifyPath,
        timeoutMs,
        walletLowThreshold,
        maxSingleTransaction,
        defaultRoutingPriority,
        ...(supportedNetworks !== undefined ? { supportedNetworks } : {}),
        ...(supportedServices !== undefined ? { supportedServices } : {}),
        ...(previous.apiKeyEnv !== apiKeyEnv
          ? { credentialLastRotatedAt: new Date() }
          : {}),
        ...(isActive !== undefined ? { isActive } : {}),
        ...(isDown !== undefined ? { isDown } : {}),
      },
    })

    await writeAuditLog({
      actorType: 'admin',
      eventType: 'admin.provider.updated',
      outcome: 'success',
      previousState: {
        name: previous.name,
        apiKeyEnv: previous.apiKeyEnv,
        baseUrl: previous.baseUrl,
        isActive: previous.isActive,
        isDown: previous.isDown,
      },
      newState: {
        name,
        apiKeyEnv,
        baseUrl: baseUrl ?? previous.baseUrl,
        isActive: isActive ?? previous.isActive,
        isDown: isDown ?? previous.isDown,
        credentialRotated: previous.apiKeyEnv !== apiKeyEnv,
      },
      metadata: { providerId: params.id },
    })

    return NextResponse.json(provider)
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: string }).code === 'P2002'
    ) {
      return NextResponse.json({ error: 'A provider with this name already exists.' }, { status: 409 })
    }
    throw error
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: { id: string } }
) {
  await requireAdmin()

  const provider = await prisma.provider.findUnique({ where: { id: params.id } })
  if (!provider) {
    return NextResponse.json({ error: 'Provider not found.' }, { status: 404 })
  }

  const hasTransactions = await prisma.transaction.findFirst({
    where: { providerId: params.id },
    select: { id: true },
  })
  if (hasTransactions) {
    return NextResponse.json(
      {
        error: `${provider.name} cannot be removed because it has recorded transactions. Switch it off instead.`,
      },
      { status: 409 }
    )
  }

  await prisma.provider.delete({ where: { id: params.id } })

  await writeAuditLog({
    actorType: 'admin',
    eventType: 'admin.provider.deleted',
    outcome: 'success',
    metadata: { providerId: params.id, providerName: provider.name },
  })

  return NextResponse.json({ ok: true })
}
