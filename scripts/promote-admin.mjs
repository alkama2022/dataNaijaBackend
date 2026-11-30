/**
 * Promotes a customer account to an admin so they can sign in to the
 * admin panel.
 *
 *   npm run admin:promote -- 08012345678 my-admin-name
 */

import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

async function main() {
  const phone = process.argv[2]
  const adminUsername = process.argv[3]?.trim().toLowerCase()

  if (!phone || !adminUsername || adminUsername.length < 3 || adminUsername.length > 64) {
    console.error('Usage: npm run admin:promote -- <phone number> <username>')
    process.exit(1)
  }

  const user = await prisma.user.findUnique({ where: { phone } })
  if (!user) {
    console.error(`No account with the phone number ${phone}.`)
    process.exit(1)
  }

  await prisma.user.update({
    where: { id: user.id },
    data: { isAdmin: true, adminUsername },
  })
  console.log(`${user.fullName} (${phone}) can now sign in to /admin as ${adminUsername}.`)
}

main()
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
