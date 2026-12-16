'use strict'
const fs = require('fs')

let s = fs.readFileSync('src/app/admin/actions.ts', 'utf8').replace(/\r\n/g, '\n')

function rep(label, oldStr, newStr) {
  if (!s.includes(oldStr)) {
    throw new Error('MISSING anchor: ' + label + '\n>>>' + oldStr.slice(0, 150) + '<<<')
  }
  s = s.split(oldStr).join(newStr)
  console.log('  OK  ' + label)
}

// 1. safe auto-buy resume — replace the simple update block with a price-aware version
rep('auto-buy safe resume',
  "  await prisma.autoBuySchedule.update({\n"
  + "    where: { id: scheduleId },\n"
  + "    data: { status, pendingSlot: null },\n"
  + "  })\n"
  + "  revalidatePath('/admin/auto-buy')\n"
  + "  flash(\n"
  + "    '/admin/auto-buy',\n"
  + "    status === 'Active'\n"
  + "      ? `${schedule.network} ${schedule.planGb} is active again.`\n"
  + "      : `${schedule.network} ${schedule.planGb} paused.`\n"
  + "  )\n"
  + "}",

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
  + "  flash(\n"
  + "    '/admin/auto-buy',\n"
  + "    status === 'Active'\n"
  + "      ? schedule.network + ' ' + schedule.planGb + ' is active again.'\n"
  + "      : schedule.network + ' ' + schedule.planGb + ' paused.'\n"
  + "  )\n"
  + "}"
)

// 2. manual cost source
rep('manual cost source',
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
  + "          update: { cost: update.cost, source: 'manual', lastSyncError: null },"
)

// 3. stale flash messages
rep('referral flash',
  "'Referral settings saved. The current purchase flow does not yet apply these rewards.'",
  "'Referral settings saved. Rewards are credited to referrers on every confirmed purchase.'"
)
rep('routing flash',
  "'Routing rules saved. Purchases are not yet connected to provider routing.'",
  "'Routing rules saved. Purchases use these weights when selecting a provider.'"
)

fs.writeFileSync('src/app/admin/actions.ts', s)
console.log('\nactions.ts patched (remaining edits).')
