'use strict'
const fs = require('fs')
let s = fs.readFileSync('src/lib/purchases.ts', 'utf8').replace(/\r\n/g, '\n')

// Find the entire old getReconciliationSummary implementation and replace it
// with a SQL-aggregated version that never loads unbounded rows into memory.
const START_MARKER = 'export async function getReconciliationSummary('
const END_MARKER = '\n}\n'

const startIdx = s.indexOf(START_MARKER)
if (startIdx === -1) { console.error('START MARKER NOT FOUND'); process.exit(1) }

// Walk forward to find the closing brace of this top-level function
let depth = 0
let endIdx = -1
for (let i = startIdx; i < s.length; i++) {
  if (s[i] === '{') depth++
  else if (s[i] === '}') {
    depth--
    if (depth === 0) { endIdx = i + 1; break }
  }
}
if (endIdx === -1) { console.error('END BRACE NOT FOUND'); process.exit(1) }

const NEW_FN = `export async function getReconciliationSummary(
  userId?: string,
  since?: Date,
  until?: Date
): Promise<ReconciliationSummary> {
  const dateFilter =
    since || until
      ? { date: { ...(since ? { gte: since } : {}), ...(until ? { lte: until } : {}) } }
      : {}

  const userFilter = userId ? { userId } : {}

  // Aggregate counts and sums in the database rather than loading every row
  // into memory — safe on large histories.
  const [counts, revenue, cost, pendingCount, processingCount] = await Promise.all([
    // Status counts
    prisma.transaction.groupBy({
      by: ['status'],
      where: { typeKey: 'd', ...userFilter, ...dateFilter },
      _count: { id: true },
    }),
    // Revenue from successful transactions
    prisma.transaction.aggregate({
      where: { typeKey: 'd', status: 'Successful', ...userFilter, ...dateFilter },
      _sum: { amount: true },
    }),
    // Provider cost from successful transactions
    prisma.transaction.aggregate({
      where: {
        typeKey: 'd', status: 'Successful',
        providerCost: { not: null },
        ...userFilter, ...dateFilter,
      },
      _sum: { providerCost: true },
    }),
    // Pending count
    prisma.transaction.count({
      where: { typeKey: 'd', status: 'Pending', ...userFilter, ...dateFilter },
    }),
    // Processing count
    prisma.transaction.count({
      where: { typeKey: 'd', status: 'Processing', ...userFilter, ...dateFilter },
    }),
  ])

  const totalTransactions = counts.reduce((sum, row) => sum + row._count.id, 0)
  const successful = counts.find((r) => r.status === 'Successful')?._count.id ?? 0
  const failed = counts.find((r) => r.status === 'Failed')?._count.id ?? 0
  const pending = pendingCount + processingCount

  const totalRevenue = Math.abs(revenue._sum.amount ?? 0)
  const totalCost = Math.abs(cost._sum.providerCost ?? 0)
  const totalProfit = totalRevenue - totalCost

  // Detect genuine duplicates: same (userId, phone, amount, planId) within 5 minutes.
  // Uses a raw query so the detection stays inside the database.
  const dupeRows = await prisma.$queryRaw<Array<{ duplicated: bigint }>>\`
    SELECT COUNT(*) AS duplicated
    FROM (
      SELECT t.id
      FROM "Transaction" t
      INNER JOIN (
        SELECT "userId", phone, ABS(amount) AS abs_amount, "planId",
               MIN(date) AS first_date
        FROM "Transaction"
        WHERE "typeKey" = 'd'
          \${userId ? Prisma.sql\`AND "userId" = \${userId}\` : Prisma.empty}
          \${since ? Prisma.sql\`AND date >= \${since}\` : Prisma.empty}
          \${until ? Prisma.sql\`AND date <= \${until}\` : Prisma.empty}
        GROUP BY "userId", phone, ABS(amount), "planId"
        HAVING COUNT(*) > 1
      ) dup
        ON t."userId"  = dup."userId"
       AND t.phone     = dup.phone
       AND ABS(t.amount) = dup.abs_amount
       AND (t."planId" = dup."planId" OR (t."planId" IS NULL AND dup."planId" IS NULL))
       AND t.date BETWEEN dup.first_date AND dup.first_date + INTERVAL '5 minutes'
    ) sub
  \`

  const duplicated = Number(dupeRows[0]?.duplicated ?? 0)
  const reconciliationErrors: string[] = []
  if (duplicated > 0) {
    reconciliationErrors.push(
      \`\${duplicated} potential duplicate transactions detected (same phone/amount/plan within 5 minutes)\`
    )
  }

  return {
    totalTransactions,
    successful,
    failed,
    pending,
    duplicated,
    totalRevenue,
    totalCost,
    totalProfit,
    reconciliationErrors,
  }
}`

s = s.slice(0, startIdx) + NEW_FN + s.slice(endIdx)

// Make sure Prisma is imported (it already is at the top of the file)
if (!s.includes("import { Prisma }") && !s.includes("from '@prisma/client'")) {
  console.error('WARNING: Prisma import not found — check manually')
}

fs.writeFileSync('src/lib/purchases.ts', s)
console.log('getReconciliationSummary replaced with SQL-aggregated version')
