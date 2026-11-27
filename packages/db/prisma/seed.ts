import path from 'node:path'
import dotenv from 'dotenv'
import argon2 from 'argon2'
import { PrismaClient } from '@prisma/client'

dotenv.config({ path: path.resolve(__dirname, '../../../.env') })

const prisma = new PrismaClient()

async function main() {
  const passwordHash = await argon2.hash('Admin@12345')

  const admin = await prisma.user.upsert({
    where: { email: 'admin@testingagent.ai' },
    update: {},
    create: {
      name: 'Alex Chen',
      email: 'admin@testingagent.ai',
      passwordHash,
      role: 'admin',
      isActive: true,
    },
  })

  await prisma.user.upsert({
    where: { email: 'riya@company.com' },
    update: {},
    create: {
      name: 'Riya Sharma',
      email: 'riya@company.com',
      passwordHash,
      role: 'qa_lead',
      isActive: true,
    },
  })

  await prisma.user.upsert({
    where: { email: 'karan@company.com' },
    update: {},
    create: {
      name: 'Karan Verma',
      email: 'karan@company.com',
      passwordHash,
      role: 'qa_engineer',
      isActive: true,
    },
  })

  await prisma.aiProvider.upsert({
    where: { kind: 'ollama' },
    update: {},
    create: {
      kind: 'ollama',
      baseUrl: process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434',
      defaultModel: process.env.OLLAMA_DEFAULT_MODEL || 'qwen2.5:14b',
      isDefault: true,
      isEnabled: true,
    },
  })

  await prisma.aiProvider.upsert({
    where: { kind: 'gemini' },
    update: {},
    create: {
      kind: 'gemini',
      defaultModel: process.env.GEMINI_DEFAULT_MODEL || 'gemini-3.8-flash',
      isDefault: false,
      isEnabled: true,
    },
  })

  const existingSite = await prisma.website.findUnique({
    where: {
      baseUrl_environment: {
        baseUrl: 'https://staging.logistics-portal.example',
        environment: 'staging',
      },
    },
  })

  if (!existingSite) {
    const website = await prisma.website.create({
      data: {
        name: 'Logistics Portal',
        baseUrl: 'https://staging.logistics-portal.example',
        loginUrl: 'https://staging.logistics-portal.example/login',
        environment: 'staging',
        groupKey: 'logistics',
        createdById: admin.id,
      },
    })

    const config = await prisma.websiteConfig.create({
      data: {
        websiteId: website.id,
        version: 1,
        summary: 'Initial seeded configuration',
        isCurrent: true,
        createdById: admin.id,
        authFlow: {
          method: 'form',
          usernameSelector: 'input[name="email"]',
          passwordSelector: 'input[name="password"]',
          submitSelector: 'button[type="submit"]',
          successIndicatorSelector: 'h1',
          redirectTarget: '/dashboard',
        },
        customInstructions: 'Ignore cookie consent banners. Verify headings on every module.',
        roles: {
          create: [
            {
              name: 'Dispatcher',
              description: 'Manages shipments and live tracking',
              landingPath: '/dashboard',
              allowedModules: ['Dashboard', 'Tracking', 'Shipments'],
            },
          ],
        },
        modules: {
          create: [
            { name: 'Dashboard', path: '/dashboard', expectedHeading: 'Operations Dashboard' },
            { name: 'Tracking', path: '/tracking', expectedHeading: 'Live Shipment Tracking' },
          ],
        },
        rules: {
          create: [
            {
              text: 'Authenticated Dispatcher must be redirected to /dashboard after login.',
              priority: 'high',
              isActive: true,
            },
            {
              text: 'Tracking page must render the Live Shipment Tracking heading.',
              priority: 'high',
              isActive: true,
            },
          ],
        },
      },
      include: { roles: true },
    })

    await prisma.task.create({
      data: {
        websiteId: website.id,
        configVersion: 1,
        title: 'Verify login and open the Tracking page',
        prompt: 'Verify login as Dispatcher and navigate from Dashboard to the Tracking page.',
        roleId: config.roles[0]?.id,
        providerKind: 'ollama',
        model: process.env.OLLAMA_DEFAULT_MODEL || 'qwen2.5:14b',
        priority: 'high',
        tags: ['smoke', 'auth', 'tracking'],
        status: 'draft',
        createdById: admin.id,
      },
    })
  }

  console.log('Seed completed successfully')
}

main()
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })

