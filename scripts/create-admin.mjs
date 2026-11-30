import bcrypt from 'bcryptjs'
import { randomBytes } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import { createInterface } from 'node:readline/promises'

const prisma = new PrismaClient()

function askHidden(prompt) {
  const input = process.stdin
  const output = process.stdout

  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== 'function') {
    throw new Error('Run this command in an interactive terminal to enter the password securely.')
  }

  return new Promise((resolve, reject) => {
    const wasRaw = input.isRaw
    let value = ''
    let finished = false

    function finish(error) {
      if (finished) return
      finished = true
      input.removeListener('data', onData)
      input.setRawMode(wasRaw)
      input.pause()
      output.write('\n')
      if (error) reject(error)
      else resolve(value)
    }

    function onData(chunk) {
      for (const character of chunk.toString()) {
        if (character === '\u0003') {
          finish(new Error('Cancelled.'))
          return
        }
        if (character === '\r' || character === '\n') {
          finish()
          return
        }
        if (character === '\u007f' || character === '\b') {
          const characters = Array.from(value)
          if (characters.length > 0) {
            characters.pop()
            value = characters.join('')
            output.write('\b \b')
          }
          continue
        }
        if (character >= ' ') {
          value += character
          output.write('*')
        }
      }
    }

    output.write(prompt)
    input.setRawMode(true)
    input.resume()
    input.on('data', onData)
  })
}

async function promptForAdmin() {
  if (
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    typeof process.stdin.setRawMode !== 'function'
  ) {
    throw new Error('Run this command in an interactive terminal to enter the password securely.')
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout })
  let fullName
  let phone
  let adminUsername
  let email

  try {
    fullName = (await rl.question('Full name: ')).trim()
    phone = (await rl.question('Phone number: ')).trim()
    adminUsername = (await rl.question('Admin username: ')).trim().toLowerCase()
    email = (await rl.question('Email (optional): ')).trim()
  } finally {
    rl.close()
  }

  if (fullName.length < 2) throw new Error('Full name must be at least 2 characters.')
  if (!/^0[789][01]\d{8}$/.test(phone)) {
    throw new Error('Enter a valid Nigerian phone number.')
  }
  if (adminUsername.length < 3 || adminUsername.length > 64) {
    throw new Error('Username must be between 3 and 64 characters.')
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Enter a valid email address, or leave it blank.')
  }

  const password = await askHidden('Password: ')
  const confirmation = await askHidden('Confirm password: ')
  if (password.length < 6) throw new Error('Password must be at least 6 characters.')
  if (password !== confirmation) throw new Error('Passwords do not match.')

  return { fullName, phone, adminUsername, email: email || null, password }
}

async function main() {
  await prisma.$connect()
  const admin = await promptForAdmin()

  if (await prisma.user.findUnique({ where: { phone: admin.phone } })) {
    throw new Error('An account already exists with that phone number. Use admin:promote for an existing account.')
  }
  if (await prisma.user.findUnique({ where: { adminUsername: admin.adminUsername } })) {
    throw new Error('That admin username is already taken.')
  }
  if (admin.email && await prisma.user.findUnique({ where: { email: admin.email } })) {
    throw new Error('An account already exists with that email address.')
  }

  await prisma.user.create({
    data: {
      fullName: admin.fullName,
      phone: admin.phone,
      adminUsername: admin.adminUsername,
      email: admin.email,
      passwordHash: await bcrypt.hash(admin.password, 10),
      referralCode: `ADM${randomBytes(4).toString('hex').toUpperCase()}`,
      isAdmin: true,
    },
  })

  console.log(`Created admin account "${admin.adminUsername}". Sign in at /admin/signin.`)
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
