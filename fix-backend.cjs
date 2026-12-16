'use strict'
const fs = require('fs')

function rep(file, pairs) {
  let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  for (const [oldS, newS] of pairs) {
    if (!text.includes(oldS)) {
      throw new Error('PATTERN MISSING in ' + file + ':\n' + oldS.slice(0, 200))
    }
    text = text.split(oldS).join(newS)
  }
  fs.writeFileSync(file, text, 'utf8')
  console.log('patched ' + file + ' (' + pairs.length + ' replacement(s))')
}

// ─── 1. referrals.ts ─────────────────────────────────────────────────────────
rep('src/lib/referrals.ts', [
  [
    '    if (payout > 0) {\n'
  + '      await tx.user.update({\n'
  + '        where: { id: referrer.id },\n'
  + '        data: { referralBonus: { increment: payout } },\n'
  + '      })\n'
  + '    }',
    '    if (payout > 0) {\n'
  + '      await tx.user.update({\n'
  + '        where: { id: referrer.id },\n'
  + '        data: {\n'
  + '          referralBonus: { increment: payout },\n'
  + '          balance: { increment: payout },\n'
  + '        },\n'
  + '      })\n'
  + '    }',
  ],
  [
    '    await tx.user.update({\n'
  + '      where: { id: reward.referrerId },\n'
  + '      data: { referralBonus: { decrement: reward.amount } },\n'
  + '    })',
    '    await tx.user.update({\n'
  + '      where: { id: reward.referrerId },\n'
  + '      data: {\n'
  + '        referralBonus: { decrement: reward.amount },\n'
  + '        balance: { decrement: reward.amount },\n'
  + '      },\n'
  + '    })',
  ],
])

// ─── 2. crypto.ts ────────────────────────────────────────────────────────────
rep('src/lib/crypto.ts', [
  [
    "import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'",
    "import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'crypto'",
  ],
  [
    '/**\n'
  + ' * AES-256-GCM decrypt.\n'
  + ' * Accepts the format produced by `encrypt`.\n'
  + ' */',
    '/**\n'
  + ' * Deterministic HMAC-SHA256 of a sensitive identifier.\n'
  + ' * Used for one-identity-one-account enforcement without storing a reversible value.\n'
  + ' */\n'
  + 'export function deterministicIdHash(value: string): string {\n'
  + '  const key = process.env.KYC_HASH_KEY ?? process.env.JWT_SECRET ?? \'\'\n'
  + '  if (!key) throw new Error(\'KYC_HASH_KEY (or JWT_SECRET) must be set\')\n'
  + '  return createHmac(\'sha256\', key).update(value).digest(\'hex\')\n'
  + '}\n'
  + '\n'
  + '/**\n'
  + ' * AES-256-GCM decrypt.\n'
  + ' * Accepts the format produced by `encrypt`.\n'
  + ' */',
  ],
])

// ─── 3. validators.ts ────────────────────────────────────────────────────────
rep('src/lib/validators.ts', [
  [
    'export const profileUpdateSchema = z.object({\n'
  + '  fullName: z.string().trim().min(2, \'Full name is required\').optional(),\n'
  + '  email: z\n'
  + '    .string()\n'
  + '    .trim()\n'
  + '    .email(\'Invalid email address\')\n'
  + '    .nullable()\n'
  + '    .optional(),\n'
  + '})',
    'export const profileUpdateSchema = z.object({\n'
  + '  fullName: z.string().trim().min(2, \'Full name is required\').optional(),\n'
  + '  email: z\n'
  + '    .string()\n'
  + '    .trim()\n'
  + '    .email(\'Invalid email address\')\n'
  + '    .nullable()\n'
  + '    .optional(),\n'
  + '  fingerprintEnabled: z.boolean().optional(),\n'
  + '  balanceHidden: z.boolean().optional(),\n'
  + '})',
  ],
])

// ─── 4. mobile bootstrap – decrypt bank fields ───────────────────────────────
rep('src/app/api/mobile/bootstrap/route.ts', [
  [
    "import { getPublicDataPrices } from '@/lib/pricing'",
    "import { getPublicDataPrices } from '@/lib/pricing'\n"
  + "import { decryptPaymentField } from '@/lib/payment-encryption'",
  ],
  [
    '      paymentMethods,\n'
  + '    ] = await Promise.all([',
    '      rawPaymentMethods,\n'
  + '    ] = await Promise.all([',
  ],
  [
    '    const { pinHash, ...profile } = user\n'
  + '    return NextResponse.json(',
    '    const { pinHash, ...profile } = user\n'
  + '    const paymentMethods = rawPaymentMethods.map((method) => ({\n'
  + '      key: method.key,\n'
  + '      name: method.name,\n'
  + '      type: method.type,\n'
  + '      gateway: method.gateway,\n'
  + '      instructions: method.instructions,\n'
  + '      accountName: method.accountName ? decryptPaymentField(method.accountName) : null,\n'
  + '      accountNumber: method.accountNumber ? decryptPaymentField(method.accountNumber) : null,\n'
  + '      bankName: method.bankName ? decryptPaymentField(method.bankName) : null,\n'
  + '    }))\n'
  + '    return NextResponse.json(',
  ],
])

// ─── 5. wallet/transactions – accept both q and query params ─────────────────
rep('src/app/api/wallet/transactions/route.ts', [
  [
    "    const query = searchParams.get('q') || ''",
    "    const query = searchParams.get('q') ?? searchParams.get('query') ?? ''",
  ],
])

// ─── 6. admin/bi – remove redundant POST, structured logger ──────────────────
rep('src/app/api/admin/bi/route.ts', [
  [
    "import { requireAdmin } from '@/lib/admin/session'\n"
  + "import { getBIDashboardData } from '@/lib/admin/analytics'",
    "import { requireAdmin } from '@/lib/admin/session'\n"
  + "import { getBIDashboardData } from '@/lib/admin/analytics'\n"
  + "import { logger } from '@/lib/logger'",
  ],
  [
    "  } catch (error) {\n"
  + "    console.error('BI dashboard error:', error)\n"
  + "    return NextResponse.json(\n"
  + "      { error: 'Failed to generate BI dashboard data' },\n"
  + "      { status: 500 }\n"
  + "    )\n"
  + "  }\n"
  + "}\n"
  + "export async function POST(request: NextRequest) {\n"
  + "  await requireAdmin()\n"
  + "  try {\n"
  + "    const body = await request.json()\n"
  + "    const { since, until } = body\n"
  + "    const data = await getBIDashboardData(\n"
  + "      since ? new Date(since) : undefined,\n"
  + "      until ? new Date(until) : undefined\n"
  + "    )\n"
  + "    return NextResponse.json({\n"
  + "      dashboard: data,\n"
  + "      message: 'BI dashboard generated successfully',\n"
  + "      generatedAt: new Date(),\n"
  + "    })\n"
  + "  } catch (error) {\n"
  + "    console.error('BI dashboard POST error:', error)\n"
  + "    return NextResponse.json(\n"
  + "      { error: 'Failed to generate BI dashboard data' },\n"
  + "      { status: 500 }\n"
  + "    )\n"
  + "  }\n"
  + "}",
    "  } catch (error) {\n"
  + "    logger.error({ event: 'admin.bi.error', error })\n"
  + "    return NextResponse.json(\n"
  + "      { error: 'Failed to generate BI dashboard data' },\n"
  + "      { status: 500 }\n"
  + "    )\n"
  + "  }\n"
  + "}",
  ],
])

// ─── 7. support messages – don't collapse Pending → Open ─────────────────────
rep('src/app/api/support/conversations/[id]/messages/route.ts', [
  [
    "        status: conversation.status === 'Resolved' ? 'Reopened' : 'Open',",
    "        status: conversation.status === 'Resolved' ? 'Reopened' : conversation.status,",
  ],
])

// ─── 8. kyc/verify – one identity, one account ───────────────────────────────
rep('src/app/api/kyc/verify/route.ts', [
  [
    "import { encrypt } from '@/lib/crypto'",
    "import { deterministicIdHash, encrypt } from '@/lib/crypto'",
  ],
  [
    "    const user = await prisma.user.update({\n"
  + "      where: { id: userId },\n"
  + "      data: {\n"
  + "        kycVerified: true,\n"
  + "        kycType: type,\n"
  + "        kycId: encrypt(id),\n"
  + "      },\n"
  + "    })",
    "    const idHash = deterministicIdHash(type + ':' + id)\n"
  + "    const dupe = await prisma.user.findFirst({\n"
  + "      where: { kycIdHash: idHash, id: { not: userId } },\n"
  + "      select: { id: true },\n"
  + "    })\n"
  + "    if (dupe) {\n"
  + "      await writeAuditLog({\n"
  + "        actorType: 'customer', actorId: userId, customerId: userId,\n"
  + "        eventType: 'kyc.duplicate_identity', outcome: 'failure',\n"
  + "        metadata: { type },\n"
  + "      })\n"
  + "      return NextResponse.json(\n"
  + "        { success: false, verified: false,\n"
  + "          error: 'This identification number is already linked to another account.' },\n"
  + "        { status: 409 }\n"
  + "      )\n"
  + "    }\n"
  + "    let user\n"
  + "    try {\n"
  + "      user = await prisma.user.update({\n"
  + "        where: { id: userId },\n"
  + "        data: {\n"
  + "          kycVerified: true,\n"
  + "          kycType: type,\n"
  + "          kycId: encrypt(id),\n"
  + "          kycIdHash: idHash,\n"
  + "        },\n"
  + "      })\n"
  + "    } catch (err) {\n"
  + "      if (typeof err === 'object' && err !== null && (err as {code?:string}).code === 'P2002') {\n"
  + "        return NextResponse.json(\n"
  + "          { success: false, verified: false,\n"
  + "            error: 'This identification number is already linked to another account.' },\n"
  + "          { status: 409 }\n"
  + "        )\n"
  + "      }\n"
  + "      throw err\n"
  + "    }",
  ],
])

// ─── 9. prisma/schema.prisma – kycIdHash ─────────────────────────────────────
rep('prisma/schema.prisma', [
  [
    "  kycVerified        Boolean  @default(false)\n"
  + "  kycType            String? // 'BVN' or 'NIN'\n"
  + "  kycId              String?",
    "  kycVerified        Boolean  @default(false)\n"
  + "  kycType            String? // 'BVN' or 'NIN'\n"
  + "  kycId              String?\n"
  + "  kycIdHash          String?  @unique // keyed HMAC for one-identity-one-account",
  ],
])

// ─── 10. admin/bi route import – add NextRequest if missing ──────────────────
// (bi route was already patched above; nothing extra needed)

// ─── 11. admin/actions.ts – imports ──────────────────────────────────────────
rep('src/app/admin/actions.ts', [
  [
    "'use server'\n"
  + "\n"
  + "import { revalidatePath } from 'next/cache'\n"
  + "import { redirect } from 'next/navigation'",
    "'use server'\n"
  + "\n"
  + "import { revalidatePath } from 'next/cache'\n"
  + "import { redirect } from 'next/navigation'\n"
  + "import { headers } from 'next/headers'",
  ],
  [
    "import { syncProviderPrices } from '@/lib/provider-pricing-sync'",
    "import { syncProviderPrices } from '@/lib/provider-pricing-sync'\n"
  + "import { consume } from '@/lib/rate-limit'\n"
  + "import { calculateCurrentPrice } from '@/lib/pricing'\n"
  + "import { computeNextRun, resolveAnchor } from '@/lib/auto_buy/schedule'",
  ],
])

// ─── 12. admin/actions.ts – rate-limit the sign-in action ────────────────────
rep('src/app/admin/actions.ts', [
  [
    "  let user: Awaited<ReturnType<typeof prisma.user.findUnique>>\n"
  + "  try {\n"
  + "    user = await prisma.user.findUnique({ where: { adminUsername } })",
    "  const clientIp =\n"
  + "    ((await headers()).get('x-forwarded-for'))?.split(',')[0]?.trim() ?? 'unknown'\n"
  + "  const [userLimit, ipLimit] = await Promise.all([\n"
  + "    consume('admin-signin:u:' + adminUsername, { limit: 5, windowMs: 15 * 60_000 }),\n"
  + "    consume('admin-signin:i:' + clientIp, { limit: 20, windowMs: 15 * 60_000 }),\n"
  + "  ])\n"
  + "  if (!userLimit.allowed || !ipLimit.allowed) {\n"
  + "    await writeAuditLog({\n"
  + "      actorType: 'admin', eventType: 'admin.signin.rate_limited',\n"
  + "      outcome: 'failure', metadata: { reason: 'too_many_attempts' },\n"
  + "    })\n"
  + "    fail('/admin/signin', 'Too many sign-in attempts. Please try again later.')\n"
  + "  }\n"
  + "  let user: Awaited<ReturnType<typeof prisma.user.findUnique>>\n"
  + "  try {\n"
  + "    user = await prisma.user.findUnique({ where: { adminUsername } })",
  ],
])

// ─── 13. admin/actions.ts – safe auto-buy resume ─────────────────────────────
rep('src/app/admin/actions.ts', [
  [
    "  await prisma.autoBuySchedule.update({\n"
  + "    where: { id: scheduleId },\n"
  + "    data: { status, pendingSlot: null },\n"
  + "  })\n"
  + "  revalidatePath('/admin/auto-buy')\n"
  + "  await writeAuditLog({\n"
  + "    actorType: 'admin',\n"
  + "    eventType: 'admin.auto_buy.toggle',",
    "  if (status === 'Active' && schedule.planId) {\n"
  + "    let currentSellingPrice = schedule.price\n"
  + "    try {\n"
  + "      const priced = await calculateCurrentPrice(schedule.planId)\n"
  + "      if (priced.sellingPrice > schedule.price) {\n"
  + "        fail('/admin/auto-buy',\n"
  + "          'Bundle price rose to \\u20a6' + priced.sellingPrice +\n"
  + "          '. Customer must confirm before this rule can resume.')\n"
  + "      }\n"
  + "      currentSellingPrice = priced.sellingPrice\n"
  + "    } catch {\n"
  + "      // Pricing unavailable; resume at stored price, runner will re-check.\n"
  + "    }\n"
  + "    const now = new Date()\n"
  + "    const anchorAt = resolveAnchor({\n"
  + "      from: now, timezone: schedule.timezone,\n"
  + "      unit: schedule.unit as 'hours' | 'days' | 'weeks' | 'months',\n"
  + "      interval: schedule.interval, daysOfWeek: schedule.daysOfWeek,\n"
  + "      timeOfDay: schedule.timeOfDay, startDate: null,\n"
  + "    })\n"
  + "    await prisma.autoBuySchedule.update({\n"
  + "      where: { id: scheduleId },\n"
  + "      data: {\n"
  + "        status, price: currentSellingPrice, anchorAt,\n"
  + "        nextRunAt: computeNextRun(\n"
  + "          { frequency: schedule.frequency, interval: schedule.interval,\n"
  + "            unit: schedule.unit as 'hours' | 'days' | 'weeks' | 'months',\n"
  + "            daysOfWeek: schedule.daysOfWeek, timeOfDay: schedule.timeOfDay,\n"
  + "            timezone: schedule.timezone, anchorAt },\n"
  + "          now\n"
  + "        ),\n"
  + "        pendingSlot: null, consecutiveFailures: 0,\n"
  + "      },\n"
  + "    })\n"
  + "  } else {\n"
  + "    await prisma.autoBuySchedule.update({\n"
  + "      where: { id: scheduleId },\n"
  + "      data: { status, pendingSlot: null },\n"
  + "    })\n"
  + "  }\n"
  + "  revalidatePath('/admin/auto-buy')\n"
  + "  await writeAuditLog({\n"
  + "    actorType: 'admin',\n"
  + "    eventType: 'admin.auto_buy.toggle',",
  ],
])

// ─── 14. admin/actions.ts – manual costs marked source:'manual' ──────────────
rep('src/app/admin/actions.ts', [
  [
    "          create: {\n"
  + "            providerId: update.providerId,\n"
  + "            planId: update.planId,\n"
  + "            cost: update.cost,\n"
  + "          },\n"
  + "          update: { cost: update.cost },",
    "          create: {\n"
  + "            providerId: update.providerId,\n"
  + "            planId: update.planId,\n"
  + "            cost: update.cost,\n"
  + "            source: 'manual',\n"
  + "          },\n"
  + "          update: { cost: update.cost, source: 'manual', lastSyncError: null },",
  ],
])

// ─── 15. admin/actions.ts – fix stale operator copy ──────────────────────────
rep('src/app/admin/actions.ts', [
  [
    "'Referral settings saved. The current purchase flow does not yet apply these rewards.'",
    "'Referral settings saved. Rewards are credited to referrers on every confirmed purchase.'",
  ],
  [
    "'Routing rules saved. Purchases are not yet connected to provider routing.'",
    "'Routing rules saved. Purchases use these weights when selecting a provider.'",
  ],
])

// ─── 16. admin/orders.ts – settlement parity ─────────────────────────────────
rep('src/lib/admin/orders.ts', [
  [
    "import { prisma } from '@/lib/prisma'\n"
  + "import { writeAuditLog } from '@/lib/audit'\n"
  + "import { reverseReferralForPurchase } from '@/lib/referrals'",
    "import { prisma } from '@/lib/prisma'\n"
  + "import { writeAuditLog } from '@/lib/audit'\n"
  + "import { reverseReferralForPurchase, creditReferralForPurchase } from '@/lib/referrals'",
  ],
  [
    "  if (updated.count !== 1) {\n"
  + "    throw new OrderError('This order was already updated. Refresh and try again.')\n"
  + "  }\n"
  + "  return transaction.ref",
    "  if (updated.count !== 1) {\n"
  + "    throw new OrderError('This order was already updated. Refresh and try again.')\n"
  + "  }\n"
  + "  const snapshot = await prisma.transactionPricingSnapshot.findUnique({ where: { transactionId } })\n"
  + "  if (snapshot) {\n"
  + "    await prisma.financialLedgerEntry.createMany({\n"
  + "      data: [\n"
  + "        { transactionId, category: 'customer_revenue',\n"
  + "          amount: Math.abs(transaction.amount), reference: transaction.ref },\n"
  + "        { transactionId, category: 'provider_cost',\n"
  + "          amount: -(snapshot.providerCost ?? 0), reference: transaction.ref },\n"
  + "      ],\n"
  + "      skipDuplicates: true,\n"
  + "    })\n"
  + "  }\n"
  + "  await creditReferralForPurchase({\n"
  + "    buyerId: transaction.userId,\n"
  + "    transactionRef: transaction.ref,\n"
  + "    amount: Math.abs(transaction.amount),\n"
  + "    cost: snapshot?.providerCost ?? undefined,\n"
  + "  }).catch(() => { /* non-fatal */ })\n"
  + "  return transaction.ref",
  ],
])

// ─── 17. .env.example – document all keys ────────────────────────────────────
rep('.env.example', [
  [
    "# Payment encryption key (32 hex bytes / 256 bits for AES-256-GCM)\n"
  + "# Generate with: openssl rand -hex 32\n"
  + "PAYMENT_ENCRYPTION_KEY=\n"
  + "# Paystack\n"
  + "PAYSTACK_SECRET_KEY=\n"
  + "PASTACK_PUBLIC_KEY=",
    "# JWT signing secret (32+ random bytes)\nJWT_SECRET=\n"
  + "\n# Scheduler / pricing-sync shared secret\nCRON_SECRET=\n"
  + "\n# Admin support API shared key\nADMIN_API_KEY=\n"
  + "\n# Payment field encryption (AES-256-GCM, 32 hex bytes)\nPAYMENT_ENCRYPTION_KEY=\n"
  + "\n# KYC identity hash key (falls back to JWT_SECRET)\nKYC_HASH_KEY=\n"
  + "\n# KYC value encryption key (32 hex bytes)\nKYC_ENCRYPTION_KEY=\n"
  + "\n# KYC provider\nKYC_PROVIDER_BASE_URL=\nKYC_PROVIDER_API_KEY=\nKYC_PROVIDER_TIMEOUT_MS=15000\n"
  + "\n# Paystack\nPAYSTACK_SECRET_KEY=\nPAYSTACK_PUBLIC_KEY=\nPAYSTACK_CALLBACK_URL=\nPAYSTACK_TIMEOUT_MS=15000\n"
  + "\n# VTU / data delivery provider\nDATA_PROVIDER_BASE_URL=\nDATA_PROVIDER_API_KEY=\n"
  + "DATA_PROVIDER_NAME=\nDATA_PROVIDER_RESOLVE_PATH=/resolve-bundle\n"
  + "DATA_PROVIDER_TIMEOUT_MS=15000\nDATA_PROVIDER_SYNC_MAX_REQUESTS=25\n"
  + "\n# SMS gateway (OTP)\nSMS_PROVIDER_BASE_URL=\nSMS_PROVIDER_API_KEY=\nSMS_PROVIDER_TIMEOUT_MS=15000\n"
  + "\n# CORS\nMOBILE_ALLOWED_ORIGINS=\n"
  + "\n# App URL\nNEXT_PUBLIC_APP_URL=",
  ],
])

console.log('\nAll backend patches applied.')
