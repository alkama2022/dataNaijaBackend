'use strict'
const fs = require('fs')

const checks = [
  ['src/lib/referrals.ts', 'balance: { increment: payout }'],
  ['src/lib/referrals.ts', 'balance: { decrement: reward.amount }'],
  ['src/lib/crypto.ts', 'deterministicIdHash'],
  ['src/lib/validators.ts', 'fingerprintEnabled: z.boolean'],
  ['src/app/api/mobile/bootstrap/route.ts', 'rawPaymentMethods'],
  ['src/app/api/mobile/bootstrap/route.ts', 'decryptPaymentField'],
  ['src/app/api/wallet/transactions/route.ts', "get('q') ??"],
  ['src/app/api/admin/bi/route.ts', 'logger.error'],
  ['src/app/api/admin/bi/route.ts', 'export async function GET'],
  ['src/app/api/support/conversations/[id]/messages/route.ts', 'conversation.status,'],
  ['src/app/api/kyc/verify/route.ts', 'deterministicIdHash'],
  ['src/app/api/kyc/verify/route.ts', 'kycIdHash'],
  ['src/lib/admin/orders.ts', 'creditReferralForPurchase'],
  ['src/lib/admin/orders.ts', 'skipDuplicates'],
  ['src/app/admin/actions.ts', 'admin-signin:u:'],
  ['src/app/admin/actions.ts', 'resolveAnchor'],
  ['src/app/admin/actions.ts', "source: 'manual'"],
  ['src/app/admin/actions.ts', 'Rewards are credited'],
  ['prisma/schema.prisma', 'kycIdHash'],
  ['.env.example', 'KYC_HASH_KEY'],
  ['src/app/api/webhooks/paystack/route.ts', 'reverseWalletAfterRefund'],
  ['src/lib/payments.ts', 'paystackFetch'],
  ['src/lib/kyc.ts', 'AbortController'],
  ['src/app/api/saved-phones/[id]/route.ts', 'Saved phone number not found'],
  ['src/app/api/auth/profile/route.ts', 'fingerprintEnabled'],
]

let missing = 0
for (const [f, pat] of checks) {
  let c = ''
  try { c = fs.readFileSync(f, 'utf8') } catch (e) { console.log('NO FILE  ' + f); missing++; continue }
  const ok = c.includes(pat)
  if (!ok) missing++
  console.log((ok ? 'OK     ' : 'MISSING') + '  ' + f + '  [' + pat + ']')
}
console.log('\n' + (missing === 0 ? 'ALL CHECKS PASSED' : missing + ' STILL MISSING'))
