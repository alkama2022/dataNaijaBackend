'use strict'
const fs = require('fs')
let s = fs.readFileSync('src/app/admin/actions.ts', 'utf8').replace(/\r\n/g, '\n')

function rep(label, oldStr, newStr) {
  if (!s.includes(oldStr)) { throw new Error('MISSING: ' + label) }
  s = s.split(oldStr).join(newStr)
  console.log('  OK  ' + label)
}

// Add headers import after redirect
rep('headers',
  "import { redirect } from 'next/navigation'",
  "import { redirect } from 'next/navigation'\nimport { headers } from 'next/headers'"
)

// Add consume + pricing + schedule imports after syncProviderPrices
rep('consume/pricing/schedule',
  "import { syncProviderPrices } from '@/lib/provider-pricing-sync'",
  "import { syncProviderPrices } from '@/lib/provider-pricing-sync'\n"
  + "import { consume } from '@/lib/rate-limit'\n"
  + "import { calculateCurrentPrice } from '@/lib/pricing'\n"
  + "import { computeNextRun, resolveAnchor } from '@/lib/auto_buy/schedule'"
)

fs.writeFileSync('src/app/admin/actions.ts', s)
console.log('imports patched')
