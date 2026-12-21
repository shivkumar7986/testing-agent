/**
 * @file Prisma Database Client Singleton (`@web-tester/db`)
 *
 * **Purpose:**
 * Initializes and exports a singleton `PrismaClient` wired to MariaDB/MySQL via `@prisma/adapter-mariadb`,
 * along with re-exporting all generated `@prisma/client` models and types.
 *
 * **Key Contents:**
 * - `createAdapter` (internal): Parses `DATABASE_URL` into a `PrismaMariaDb` connection-pool adapter.
 * - `prisma`: Singleton `PrismaClient` instance cached on `globalThis` outside production.
 * - Wildcard re-export of `@prisma/client`.
 *
 * **How It Works:**
 * Reads `process.env.DATABASE_URL`, constructs a pooled MariaDB adapter (default port `3306`, limit `10`),
 * configures environment-appropriate Prisma logging, and attaches the client to `globalThis` in non-production
 * environments to avoid exhausting database connections during hot reloads.
 */
import { PrismaClient } from '@prisma/client'
import { PrismaMariaDb } from '@prisma/adapter-mariadb'

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient }

/**
 * Builds a `PrismaMariaDb` driver adapter from the `DATABASE_URL` environment variable.
 *
 * **Working:**
 * 1. Reads `process.env.DATABASE_URL`; returns `undefined` if unset so Prisma falls back to default initialization.
 * 2. Parses host, port (defaulting to `3306`), URL-decoded credentials, and database name from the URL pathname.
 * 3. Returns a `PrismaMariaDb` pool configured with `connectionLimit: 10` and `allowPublicKeyRetrieval: true`.
 *
 * @returns Configured `PrismaMariaDb` adapter instance, or `undefined` when `DATABASE_URL` is absent.
 */
function createAdapter() {
  const rawUrl = process.env.DATABASE_URL
  if (!rawUrl) return undefined
  const u = new URL(rawUrl)
  return new PrismaMariaDb({
    host: u.hostname,
    port: u.port ? Number(u.port) : 3306,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, ''),
    connectionLimit: 10,
    allowPublicKeyRetrieval: true,
  })
}

/** Shared singleton `PrismaClient` instance used across API services and seed scripts. */
export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter: createAdapter(),
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  })

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma
}

export * from '@prisma/client'
