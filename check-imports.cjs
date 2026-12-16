'use strict'
const fs = require('fs')
const s = fs.readFileSync('src/app/admin/actions.ts', 'utf8')
const tokens = ['headers', 'consume', 'calculateCurrentPrice', 'resolveAnchor', 'computeNextRun']
tokens.forEach(k => {
  console.log(k + ': imported=' + s.includes("import { " + k) + ' / present=' + s.includes(k))
})
