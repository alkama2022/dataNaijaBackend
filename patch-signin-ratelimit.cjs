'use strict'
const fs = require('fs')
let s = fs.readFileSync('src/app/admin/actions.ts', 'utf8').replace(/\r\n/g, '\n')

const OLD =
  "  let user: Awaited<ReturnType<typeof prisma.user.findUnique>>\n"
  + "  try {\n"
  + "    user = await prisma.user.findUnique({ where: { adminUsername } })"

const NEW =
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
  + "    user = await prisma.user.findUnique({ where: { adminUsername } })"

if (!s.includes(OLD)) { console.error('anchor not found'); process.exit(1) }
s = s.split(OLD).join(NEW)
fs.writeFileSync('src/app/admin/actions.ts', s)
console.log('OK  rate-limit sign-in patch applied')
