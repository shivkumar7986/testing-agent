# AI Website Testing Agent — Detailed MySQL Backend Integration Plan

> **Database:** MySQL 8.0+ (InnoDB, `utf8mb4`) via Prisma ORM  
> **Backend:** Node.js 20+ · TypeScript · Express · Socket.IO · BullMQ (Redis) · Argon2id · AES-256-GCM  
> **AI Engines:** Ollama (Local `/api/chat`) + Gemini (Cloud `generateContent`)  
> **Frontend Target:** `apps/web` (Next.js 14 App Router on port `3071`)

---

## 1. Architecture & Workspace Layout

Root [`package.json`](file:///home/sit-shiv/web-testing-agent/package.json) uses **npm workspaces**. Update `"workspaces"` to include `packages/*`:

```json
{
  "workspaces": ["apps/*", "packages/*"]
}
```

```
web-testing-agent/
├─ apps/
│  ├─ web/                  # Existing Next.js 14 dashboard (port 3071)
│  ├─ api/                  # Express REST API + Socket.IO gateway (port 4000)
│  │  └─ src/
│  │     ├─ config/env.ts
│  │     ├─ app.ts
│  │     ├─ server.ts
│  │     ├─ middleware/     # auth, requireRole, validate, rateLimit, errorHandler, audit
│  │     ├─ realtime/       # socket.ts, eventBridge.ts
│  │     ├─ queues/         # producers.ts
│  │     ├─ utils/          # crypto.ts, errors.ts, logger.ts, pagination.ts
│  │     └─ modules/        # auth, users, websites, configs, tasks, plans, runs, reports, providers, dashboard, audit, notifications, settings, jobs
│  └─ worker/               # BullMQ background workers (generate_plan, execute_run, build_report, retention_cleanup)
├─ packages/
│  ├─ shared/               # Zod schemas, DTO types, enums, error codes (shared with apps/web & apps/api)
│  ├─ db/                   # Prisma schema (MySQL), migrations, immutability triggers, seed.ts
│  ├─ ai/                   # LLMProvider, OllamaProvider, GeminiProvider, promptBuilder, repairLoop
│  └─ executor/             # HttpExecutor, SSRF guard, validation checks, failure classifier
└─ ecosystem.config.js      # PM2 processes: testing-agent-web (3071), testing-agent-api (4000), testing-agent-worker
```

---

## 2. Environment Variables (`.env`)

```env
# MySQL 8.0+ Connection
DATABASE_URL="mysql://testing_user:strong_password@127.0.0.1:3306/web_testing_agent"

# Redis (BullMQ + Socket.IO pub/sub)
REDIS_URL="redis://127.0.0.1:6379"

# API & CORS
PORT=4000
NODE_ENV=development
WEB_ORIGIN="http://localhost:3071"

# Auth & Encryption
JWT_SECRET="replace-with-64-char-random-hex"
JWT_EXPIRES_IN="24h"
SESSION_TTL_HOURS=168                                # 7 days sliding/max session lifetime
ENCRYPTION_KEY="replace-with-64-char-hex-32-bytes"   # AES-256-GCM key for website credentials & AI API keys

# AI Providers
OLLAMA_BASE_URL="http://127.0.0.1:11434"
OLLAMA_DEFAULT_MODEL="qwen2.5:14b"
GEMINI_API_KEY=""
GEMINI_DEFAULT_MODEL="gemini-2.5-flash"

# Execution Limits
RUN_TIMEOUT_MS=600000
STEP_TIMEOUT_MS=30000
RETENTION_DAYS=90
```

---

## 3. MySQL Database Layer (`packages/db`)

### 3.1 Key MySQL 8.0+ Design Adaptations (vs PostgreSQL)
1. **No scalar `String[]` arrays in MySQL**: `WebsiteRole.allowedModules` and `Task.tags` are stored as `Json` columns (`string[]` validated via Zod).
2. **`@db.Text` / `@db.LongText` for long strings**: Prisma MySQL maps `String` to `VARCHAR(191)` by default. Prompts, rules, instructions, error messages, encrypted secrets, and notes must use `@db.Text`.
3. **InnoDB Index Key Limits**: With `utf8mb4`, `@@unique([baseUrl, environment])` works cleanly when `baseUrl` is `@db.VarChar(255)`.
4. **UUID Primary Keys**: `@id @default(uuid()) @db.Char(36)`.
5. **Immutability Triggers**: MySQL uses `BEFORE UPDATE` / `BEFORE DELETE` triggers with `SIGNAL SQLSTATE '45000'`.

### 3.2 Complete Prisma Schema (`packages/db/prisma/schema.prisma`)

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "mysql"
  url      = env("DATABASE_URL")
}

enum PlatformRole {
  admin
  qa_lead
  qa_engineer
  viewer
}

enum Environment {
  dev
  staging
  qa
  production
}

enum WebsiteStatus {
  active
  archived
}

enum TaskStatus {
  draft
  plan_generated
  approved
  running
  completed
  failed
  archived
}

enum PlanStatus {
  draft
  in_review
  approved
  rejected
  superseded
}

enum RunStatus {
  queued
  running
  passed
  failed
  error
  cancelled
}

enum StepStatus {
  passed
  failed
  skipped
  error
}

enum Priority {
  high
  medium
  low
}

enum ProviderKind {
  ollama
  gemini
}

enum RunTrigger {
  manual
  rerun
  schedule
}

enum ValidationType {
  route_check
  form_structure
  auth_response
  redirect
  navigation
  heading
  content_rule
  custom
}

model User {
  id            String         @id @default(uuid()) @db.Char(36)
  name          String         @db.VarChar(120)
  email         String         @unique @db.VarChar(191)
  passwordHash  String         @db.Text
  role          PlatformRole   @default(qa_engineer)
  isActive      Boolean        @default(true)
  failedLogins  Int            @default(0)
  lockedUntil   DateTime?
  lastLoginAt   DateTime?
  createdAt     DateTime       @default(now())
  updatedAt     DateTime       @updatedAt
  websites      Website[]
  tasks         Task[]
  runs          Run[]
  sessions      Session[]
  apiTokens     ApiToken[]
  notifications Notification[]
}

model Session {
  id           String    @id @default(uuid()) @db.Char(36)
  userId       String    @db.Char(36)
  ip           String?   @db.VarChar(45)
  userAgent    String?   @db.VarChar(255)
  lastActiveAt DateTime  @default(now())
  expiresAt    DateTime
  revokedAt    DateTime?
  createdAt    DateTime  @default(now())
  user         User      @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@index([userId, revokedAt])
  @@index([expiresAt])
}

model ApiToken {
  id         String    @id @default(uuid()) @db.Char(36)
  userId     String    @db.Char(36)
  name       String    @db.VarChar(120)
  tokenHash  String    @db.VarChar(128)
  lastUsedAt DateTime?
  expiresAt  DateTime?
  user       User      @relation(fields: [userId], references: [id], onDelete: Cascade)
}

model AiProvider {
  id              String       @id @default(uuid()) @db.Char(36)
  kind            ProviderKind @unique
  baseUrl         String?      @db.VarChar(255)
  defaultModel    String       @db.VarChar(120)
  apiKeyEncrypted String?      @db.Text
  isDefault       Boolean      @default(false)
  isEnabled       Boolean      @default(true)
  updatedAt       DateTime     @updatedAt
}

model WorkspaceSetting {
  key   String @id @db.VarChar(100)
  value Json
}

model Website {
  id          String          @id @default(uuid()) @db.Char(36)
  name        String          @db.VarChar(150)
  baseUrl     String          @db.VarChar(255)
  loginUrl    String          @db.VarChar(255)
  environment Environment
  groupKey    String?         @db.VarChar(100)
  isInternal  Boolean         @default(false)
  status      WebsiteStatus   @default(active)
  createdById String          @db.Char(36)
  createdAt   DateTime        @default(now())
  updatedAt   DateTime        @updatedAt
  createdBy   User            @relation(fields: [createdById], references: [id])
  configs     WebsiteConfig[]
  credentials Credential[]
  tasks       Task[]

  @@unique([baseUrl, environment])
  @@index([environment, status])
}

model WebsiteConfig {
  id                 String          @id @default(uuid()) @db.Char(36)
  websiteId          String          @db.Char(36)
  version            Int
  summary            String?         @db.VarChar(255)
  authFlow           Json
  customInstructions String?         @db.Text
  isCurrent          Boolean         @default(true)
  createdById        String          @db.Char(36)
  createdAt          DateTime        @default(now())
  website            Website         @relation(fields: [websiteId], references: [id])
  roles              WebsiteRole[]
  modules            WebsiteModule[]
  rules              BusinessRule[]

  @@unique([websiteId, version])
  @@index([websiteId, isCurrent])
}

model WebsiteRole {
  id             String        @id @default(uuid()) @db.Char(36)
  configId       String        @db.Char(36)
  name           String        @db.VarChar(100)
  description    String?       @db.Text
  landingPath    String        @db.VarChar(255)
  allowedModules Json          // string[]
  config         WebsiteConfig @relation(fields: [configId], references: [id], onDelete: Cascade)
  credentials    Credential[]
}

model WebsiteModule {
  id              String        @id @default(uuid()) @db.Char(36)
  configId        String        @db.Char(36)
  name            String        @db.VarChar(120)
  path            String        @db.VarChar(255)
  expectedHeading String?       @db.VarChar(255)
  keyElements     Json?
  navPath         Json?
  config          WebsiteConfig @relation(fields: [configId], references: [id], onDelete: Cascade)
}

model BusinessRule {
  id       String        @id @default(uuid()) @db.Char(36)
  configId String        @db.Char(36)
  moduleId String?       @db.Char(36)
  text     String        @db.Text
  priority Priority      @default(medium)
  isActive Boolean       @default(true)
  config   WebsiteConfig @relation(fields: [configId], references: [id], onDelete: Cascade)
}

model Credential {
  id                String      @id @default(uuid()) @db.Char(36)
  websiteId         String      @db.Char(36)
  roleId            String      @db.Char(36)
  usernameEncrypted String      @db.Text
  passwordEncrypted String      @db.Text
  keyVersion        Int         @default(1)
  updatedAt         DateTime    @updatedAt
  website           Website     @relation(fields: [websiteId], references: [id])
  role              WebsiteRole @relation(fields: [roleId], references: [id])

  @@unique([websiteId, roleId])
}

model Task {
  id            String         @id @default(uuid()) @db.Char(36)
  websiteId     String         @db.Char(36)
  configVersion Int
  title         String         @db.VarChar(200)
  prompt        String         @db.Text
  roleId        String?        @db.Char(36)
  providerKind  ProviderKind
  model         String?        @db.VarChar(120)
  priority      Priority       @default(medium)
  tags          Json           // string[]
  status        TaskStatus     @default(draft)
  createdById   String         @db.Char(36)
  createdAt     DateTime       @default(now())
  updatedAt     DateTime       @updatedAt
  website       Website        @relation(fields: [websiteId], references: [id])
  createdBy     User           @relation(fields: [createdById], references: [id])
  plans         TestPlan[]
  generations   AiGeneration[]
  runs          Run[]

  @@index([websiteId, status])
}

model AiGeneration {
  id             String       @id @default(uuid()) @db.Char(36)
  taskId         String       @db.Char(36)
  planId         String?      @db.Char(36)
  providerKind   ProviderKind
  model          String       @db.VarChar(120)
  promptSnapshot Json
  rawResponse    Json?
  tokensIn       Int?
  tokensOut      Int?
  latencyMs      Int?
  status         String       @db.VarChar(30) // queued | succeeded | failed
  error          String?      @db.Text
  createdAt      DateTime     @default(now())
  task           Task         @relation(fields: [taskId], references: [id])

  @@index([taskId, createdAt])
}

model TestPlan {
  id              String     @id @default(uuid()) @db.Char(36)
  taskId          String     @db.Char(36)
  version         Int
  status          PlanStatus @default(draft)
  generatedBy     String     @db.VarChar(20) // ai | user
  engine          ProviderKind?
  model           String?    @db.VarChar(120)
  tokensUsed      Int?
  summary         String?    @db.Text
  feedbackNote    String?    @db.Text
  rejectionReason String?    @db.Text
  approvedById    String?    @db.Char(36)
  approvedAt      DateTime?
  createdAt       DateTime   @default(now())
  task            Task       @relation(fields: [taskId], references: [id])
  cases           TestCase[]
  runs            Run[]

  @@unique([taskId, version])
}

model TestCase {
  id              String     @id @default(uuid()) @db.Char(36)
  planId          String     @db.Char(36)
  position        Int
  title           String     @db.VarChar(255)
  objective       String?    @db.Text
  expectedOutcome String     @db.Text
  isOptional      Boolean    @default(false)
  plan            TestPlan   @relation(fields: [planId], references: [id], onDelete: Restrict)
  steps           TestStep[]

  @@unique([planId, position])
}

model TestStep {
  id             String         @id @default(uuid()) @db.Char(36)
  caseId         String         @db.Char(36)
  position       Int
  action         String         @db.Text
  validationType ValidationType
  target         Json?
  expected       Json?
  testCase       TestCase       @relation(fields: [caseId], references: [id], onDelete: Restrict)

  @@unique([caseId, position])
}

model Run {
  id             String          @id @default(uuid()) @db.Char(36)
  planId         String          @db.Char(36)
  taskId         String          @db.Char(36)
  runNumber      Int
  idempotencyKey String?         @unique @db.VarChar(128)
  trigger        RunTrigger      @default(manual)
  status         RunStatus       @default(queued)
  executor       String          @default("http") @db.VarChar(30)
  startedAt      DateTime?
  finishedAt     DateTime?
  durationMs     Int?
  triggeredById  String          @db.Char(36)
  plan           TestPlan        @relation(fields: [planId], references: [id], onDelete: Restrict)
  task           Task            @relation(fields: [taskId], references: [id], onDelete: Restrict)
  triggeredBy    User            @relation(fields: [triggeredById], references: [id])
  caseResults    RunCaseResult[]
  stepLogs       StepLog[]
  report         Report?

  @@index([taskId, startedAt])
  @@index([status])
}

model RunCaseResult {
  id         String     @id @default(uuid()) @db.Char(36)
  runId      String     @db.Char(36)
  caseId     String     @db.Char(36)
  status     StepStatus
  durationMs Int?
  run        Run        @relation(fields: [runId], references: [id], onDelete: Restrict)
}

model StepLog {
  id              String     @id @default(uuid()) @db.Char(36)
  runId           String     @db.Char(36)
  caseId          String     @db.Char(36)
  stepId          String     @db.Char(36)
  status          StepStatus
  startedAt       DateTime
  endedAt         DateTime
  durationMs      Int
  checkPerformed  String     @db.Text
  requestSummary  Json?
  responseSummary Json?
  errorCategory   String?    @db.VarChar(60)
  errorMessage    String?    @db.Text
  run             Run        @relation(fields: [runId], references: [id], onDelete: Restrict)
  notes           QaNote[]

  @@index([runId, startedAt])
  @@index([status])
}

model QaNote {
  id        String   @id @default(uuid()) @db.Char(36)
  stepLogId String   @db.Char(36)
  userId    String   @db.Char(36)
  note      String   @db.Text
  createdAt DateTime @default(now())
  stepLog   StepLog  @relation(fields: [stepLogId], references: [id])
}

model Report {
  id             String    @id @default(uuid()) @db.Char(36)
  runId          String    @unique @db.Char(36)
  summary        Json
  passRate       Float
  shareToken     String?   @unique @db.VarChar(128)
  shareExpiresAt DateTime?
  pdfPath        String?   @db.VarChar(255)
  createdAt      DateTime  @default(now())
  run            Run       @relation(fields: [runId], references: [id])
}

model AuditLog {
  id          String   @id @default(uuid()) @db.Char(36)
  userId      String?  @db.Char(36)
  actorName   String   @db.VarChar(120)
  actorRole   String   @db.VarChar(30)
  action      String   @db.VarChar(100)
  entityType  String   @db.VarChar(60)
  entityId    String   @db.VarChar(120)
  before      Json?
  after       Json?
  diffPreview String?  @db.Text
  ip          String?  @db.VarChar(45)
  createdAt   DateTime @default(now())

  @@index([entityType, entityId, createdAt])
}

model Notification {
  id        String    @id @default(uuid()) @db.Char(36)
  userId    String    @db.Char(36)
  type      String    @db.VarChar(60)
  payload   Json
  readAt    DateTime?
  createdAt DateTime  @default(now())
  user      User      @relation(fields: [userId], references: [id])

  @@index([userId, readAt])
}
```

### 3.3 MySQL Immutability Triggers (Custom SQL Migration)

Add to a Prisma migration (`packages/db/prisma/migrations/..._immutability_triggers/migration.sql`):

```sql
-- Prevent UPDATE/DELETE on AuditLog
CREATE TRIGGER trg_audit_log_no_update
BEFORE UPDATE ON AuditLog
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'AuditLog is append-only and cannot be updated';
END;

CREATE TRIGGER trg_audit_log_no_delete
BEFORE DELETE ON AuditLog
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'AuditLog is append-only and cannot be deleted';
END;

-- Prevent UPDATE/DELETE on StepLog (except retention cleanup nullifying payload summaries)
CREATE TRIGGER trg_step_log_no_delete
BEFORE DELETE ON StepLog
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'StepLog records are immutable and cannot be deleted';
END;

-- Prevent modifying a Run once finishedAt is set
CREATE TRIGGER trg_run_immutable_after_finish
BEFORE UPDATE ON Run
FOR EACH ROW
BEGIN
  IF OLD.finishedAt IS NOT NULL THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Finished Run records are immutable';
  END IF;
END;
```

---

## 4. Core API Bootstrap (`apps/api/src/`)

### 4.1 `apps/api/src/config/env.ts`
Validates all environment variables at startup using Zod so misconfigurations fail immediately.

```ts
import 'dotenv/config'
import { z } from 'zod'

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url().startsWith('mysql://'),
  REDIS_URL: z.string().min(1),
  WEB_ORIGIN: z.string().url().default('http://localhost:3071'),
  JWT_SECRET: z.string().min(32),
  JWT_EXPIRES_IN: z.string().default('24h'),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(168),
  ENCRYPTION_KEY: z.string().length(64), // 32 bytes hex
  OLLAMA_BASE_URL: z.string().url().default('http://127.0.0.1:11434'),
  OLLAMA_DEFAULT_MODEL: z.string().default('qwen2.5:14b'),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_DEFAULT_MODEL: z.string().default('gemini-2.5-flash'),
  RUN_TIMEOUT_MS: z.coerce.number().default(600_000),
  STEP_TIMEOUT_MS: z.coerce.number().default(30_000),
  RETENTION_DAYS: z.coerce.number().default(90),
})

export const env = envSchema.parse(process.env)
```

### 4.2 `apps/api/src/utils/crypto.ts`
AES-256-GCM encryption for website credentials and Gemini API keys, plus SHA-256 hashing for refresh tokens. **Never** decrypts credentials inside `apps/api` responses—only inside `apps/worker`.

```ts
import crypto from 'node:crypto'
import { env } from '../config/env'

const KEY = Buffer.from(env.ENCRYPTION_KEY, 'hex')

export function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`
}

export function decryptSecret(payload: string): string {
  const [ivHex, tagHex, dataHex] = payload.split(':')
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(ivHex, 'hex'))
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'))
  return Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]).toString('utf8')
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}
```

### 4.3 `apps/api/src/middleware/auth.ts` & `requireRole.ts`

```ts
// auth.ts
import type { Request, Response, NextFunction } from 'express'
import jwt from 'jsonwebtoken'
import { prisma } from '@testing-agent/db'
import { env } from '../config/env'
import { AppError } from '../utils/errors'

export interface AuthPayload {
  sub: string
  sid: string // Session ID in MySQL/Redis
  email: string
  name: string
  role: 'admin' | 'qa_lead' | 'qa_engineer' | 'viewer'
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ')) {
    return next(new AppError(401, 'UNAUTHORIZED', 'Missing access token'))
  }
  try {
    const token = header.slice(7)
    const payload = jwt.verify(token, env.JWT_SECRET) as AuthPayload

    const session = await prisma.session.findUnique({
      where: { id: payload.sid },
      include: { user: { select: { isActive: true, role: true } } },
    })

    if (!session || session.revokedAt || session.expiresAt < new Date() || !session.user.isActive) {
      return next(new AppError(401, 'SESSION_REVOKED', 'Session expired or revoked'))
    }

    req.user = { ...payload, role: session.user.role }
    next()
  } catch {
    next(new AppError(401, 'TOKEN_EXPIRED', 'Invalid or expired access token'))
  }
}

// requireRole.ts
export function requireRole(...allowed: AuthPayload['role'][]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user || !allowed.includes(req.user.role)) {
      return next(new AppError(403, 'FORBIDDEN', 'Insufficient permissions'))
    }
    next()
  }
}
```

### 4.4 `apps/api/src/app.ts` & `apps/api/src/server.ts`

```ts
// app.ts
import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import cookieParser from 'cookie-parser'
import { env } from './config/env'
import { requestId } from './middleware/requestId'
import { errorHandler } from './middleware/errorHandler'
import { apiRouter } from './routes'

export function createApp() {
  const app = express()
  app.use(helmet())
  app.use(cors({ origin: env.WEB_ORIGIN, credentials: true }))
  app.use(express.json({ limit: '2mb' }))
  app.use(cookieParser())
  app.use(requestId)

  app.get('/health', (_req, res) => res.json({ ok: true }))
  app.use('/api/v1', apiRouter)
  app.use(errorHandler)
  return app
}
```

```ts
// server.ts
import http from 'node:http'
import { createApp } from './app'
import { env } from './config/env'
import { initSocket } from './realtime/socket'
import { startEventBridge } from './realtime/eventBridge'
import { logger } from './utils/logger'

const app = createApp()
const server = http.createServer(app)
const io = initSocket(server)

startEventBridge(io)

server.listen(env.PORT, () => {
  logger.info({ port: env.PORT }, 'API server listening')
})
```

---

## 5. Page-by-Page Backend Integration & Code

Every frontend page in `apps/web/src/app/` maps to dedicated Express routes, controller, and Prisma service logic.

### Page 1: Login (`apps/web/src/app/(auth)/login/page.tsx`)
- **Endpoints:** `POST /api/v1/auth/login`, `POST /api/v1/auth/logout`, `GET /api/v1/auth/me`, `GET /api/v1/auth/sessions`
- **Behavior (JWT + Session):** Verifies password with **Argon2id**, locks account for 15 minutes after 5 failed attempts, creates a `Session` row in MySQL (storing `ip`, `userAgent`, `expiresAt`), and signs a JWT containing `{ sub: user.id, sid: session.id, email, name, role }`. On every request, `requireAuth` verifies the JWT and checks that `Session` is active (`revokedAt IS NULL`). Logout revokes the `Session` immediately.

```ts
// apps/api/src/modules/auth/auth.service.ts
import argon2 from 'argon2'
import jwt from 'jsonwebtoken'
import { prisma } from '@testing-agent/db'
import { env } from '../../config/env'
import { AppError } from '../../utils/errors'

export const authService = {
  async login(email: string, password: string, meta: { ip?: string; userAgent?: string }) {
    const user = await prisma.user.findUnique({ where: { email } })
    if (!user || !user.isActive) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password')
    }
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw new AppError(423, 'ACCOUNT_LOCKED', 'Account temporarily locked due to failed logins')
    }

    const valid = await argon2.verify(user.passwordHash, password)
    if (!valid) {
      const nextFails = user.failedLogins + 1
      await prisma.user.update({
        where: { id: user.id },
        data: {
          failedLogins: nextFails,
          lockedUntil: nextFails >= 5 ? new Date(Date.now() + 15 * 60_000) : null,
        },
      })
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password')
    }

    const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 3600_000)

    const [, session] = await prisma.$transaction([
      prisma.user.update({
        where: { id: user.id },
        data: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() },
      }),
      prisma.session.create({
        data: {
          userId: user.id,
          ip: meta.ip,
          userAgent: meta.userAgent?.slice(0, 255),
          expiresAt,
        },
      }),
      prisma.auditLog.create({
        data: {
          userId: user.id,
          actorName: user.name,
          actorRole: user.role,
          action: 'auth.login',
          entityType: 'user',
          entityId: user.id,
          ip: meta.ip,
        },
      }),
    ])

    const accessToken = jwt.sign(
      { sub: user.id, sid: session.id, email: user.email, name: user.name, role: user.role },
      env.JWT_SECRET,
      { expiresIn: env.JWT_EXPIRES_IN as any }
    )

    return {
      user: { id: user.id, name: user.name, email: user.email, role: user.role },
      sessionId: session.id,
      accessToken,
    }
  },

  async logout(sessionId: string) {
    await prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    })
  },

  async revokeAllUserSessions(userId: string) {
    await prisma.session.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    })
  },
}
```

---

### Page 2: Dashboard (`apps/web/src/app/(app)/dashboard/page.tsx`)
- **Endpoints:** `GET /api/v1/dashboard/summary`, `GET /api/v1/dashboard/trends`
- **Behavior:** Aggregates active websites, active tasks, 7-day run count, overall pass rate, "Needs Approval" queue (`TestPlan.status = 'in_review'`), and 30-day MySQL daily pass/fail counts using `DATE(startedAt)`.

```ts
// apps/api/src/modules/dashboard/dashboard.service.ts
import { prisma } from '@testing-agent/db'

export const dashboardService = {
  async getSummary(filters: { websiteId?: string; environment?: string }) {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600_000)

    const [websitesCount, activeTasksCount, recentRuns, needsApproval] = await Promise.all([
      prisma.website.count({ where: { status: 'active' } }),
      prisma.task.count({ where: { status: { not: 'archived' }, websiteId: filters.websiteId } }),
      prisma.run.findMany({
        where: {
          startedAt: { gte: sevenDaysAgo },
          ...(filters.websiteId ? { task: { websiteId: filters.websiteId } } : {}),
        },
        select: { status: true },
      }),
      prisma.testPlan.findMany({
        where: { status: 'in_review' },
        include: { task: { include: { website: true } } },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
    ])

    const finished = recentRuns.filter((r) => r.status === 'passed' || r.status === 'failed')
    const passed = finished.filter((r) => r.status === 'passed').length
    const passRate = finished.length ? Math.round((passed / finished.length) * 100) : 0

    return {
      websitesCount,
      activeTasksCount,
      runsLast7Days: recentRuns.length,
      passRate,
      needsApproval,
    }
  },

  async getTrends(days = 30) {
    // MySQL-native DATE() aggregation
    const rows = await prisma.$queryRaw<
      Array<{ day: string; passed: bigint; failed: bigint }>
    >`
      SELECT
        DATE_FORMAT(startedAt, '%Y-%m-%d') AS day,
        SUM(CASE WHEN status = 'passed' THEN 1 ELSE 0 END) AS passed,
        SUM(CASE WHEN status IN ('failed', 'error') THEN 1 ELSE 0 END) AS failed
      FROM Run
      WHERE startedAt >= DATE_SUB(NOW(), INTERVAL ${days} DAY)
      GROUP BY DATE_FORMAT(startedAt, '%Y-%m-%d')
      ORDER BY day ASC
    `
    return rows.map((r) => ({
      day: r.day,
      passed: Number(r.passed),
      failed: Number(r.failed),
    }))
  },
}
```

---

### Page 3: Websites (`apps/web/src/app/(app)/websites/page.tsx`, `new/page.tsx`, `[id]/page.tsx`)
- **Endpoints:** `GET /websites`, `POST /websites`, `GET /websites/:id`, `PATCH /websites/:id`, `POST /websites/:id/archive`, `POST /websites/:id/restore`
- **Behavior:** Enforces unique `(baseUrl, environment)`, blocks `qa_engineer` from creating/editing/archiving (`requireRole('admin', 'qa_lead')`), initializes a blank `WebsiteConfig (v1)` inside a transaction on website creation, and returns `taskCount` + `lastRunStatus` matching the UI cards.

```ts
// apps/api/src/modules/websites/websites.service.ts
import { prisma } from '@testing-agent/db'
import { AppError } from '../../utils/errors'

export const websitesService = {
  async list(query: { environment?: string; status?: string; search?: string }) {
    const sites = await prisma.website.findMany({
      where: {
        ...(query.environment ? { environment: query.environment as any } : {}),
        ...(query.status ? { status: query.status as any } : {}),
        ...(query.search
          ? { OR: [{ name: { contains: query.search } }, { baseUrl: { contains: query.search } }] }
          : {}),
      },
      include: {
        _count: { select: { tasks: true } },
        tasks: {
          take: 1,
          orderBy: { updatedAt: 'desc' },
          include: { runs: { take: 1, orderBy: { startedAt: 'desc' } } },
        },
      },
      orderBy: { updatedAt: 'desc' },
    })

    return sites.map((s) => ({
      ...s,
      taskCount: s._count.tasks,
      lastRunStatus: s.tasks[0]?.runs[0]?.status ?? null,
    }))
  },

  async create(
    input: { name: string; baseUrl: string; loginUrl: string; environment: any; groupKey?: string; isInternal?: boolean },
    actor: { id: string; name: string; role: string }
  ) {
    const existing = await prisma.website.findUnique({
      where: { baseUrl_environment: { baseUrl: input.baseUrl, environment: input.environment } },
    })
    if (existing) {
      throw new AppError(409, 'DUPLICATE_WEBSITE', 'Website URL already exists for this environment')
    }

    return prisma.$transaction(async (tx) => {
      const website = await tx.website.create({
        data: { ...input, createdById: actor.id },
      })

      await tx.websiteConfig.create({
        data: {
          websiteId: website.id,
          version: 1,
          summary: 'Initial blank config',
          isCurrent: true,
          createdById: actor.id,
          authFlow: {
            method: 'form',
            usernameSelector: 'input[name="username"]',
            passwordSelector: 'input[name="password"]',
            submitSelector: 'button[type="submit"]',
            successIndicatorSelector: 'body',
            redirectTarget: '/dashboard',
          },
        },
      })

      await tx.auditLog.create({
        data: {
          userId: actor.id,
          actorName: actor.name,
          actorRole: actor.role,
          action: 'website.created',
          entityType: 'website',
          entityId: website.id,
          after: website as any,
        },
      })

      return { ...website, taskCount: 0 }
    })
  },
}
```

---

### Page 4: Website Configuration (`apps/web/src/app/(app)/websites/[id]/config/page.tsx`)
- **Endpoints:** `GET /websites/:id/config`, `PUT /websites/:id/config`, `GET /websites/:id/config/versions`, `PUT /websites/:id/credentials/:roleId`, `DELETE /websites/:id/credentials/:roleId`
- **Behavior:** Every config save creates a new immutable `WebsiteConfig (version + 1)` with `isCurrent = true` and sets previous versions to `isCurrent = false` inside a MySQL transaction. Credentials are encrypted with AES-256-GCM and the API **only returns masked flags** (`hasCredentials: true`, `usernameMasked: "••••••"`).

```ts
// apps/api/src/modules/configs/configs.service.ts
import { prisma } from '@testing-agent/db'
import { encryptSecret } from '../../utils/crypto'
import { AppError } from '../../utils/errors'

export const configsService = {
  async getCurrentConfig(websiteId: string) {
    const [current, versions, credentials] = await Promise.all([
      prisma.websiteConfig.findFirst({
        where: { websiteId, isCurrent: true },
        include: { roles: true, modules: true, rules: true },
      }),
      prisma.websiteConfig.findMany({
        where: { websiteId },
        orderBy: { version: 'desc' },
        select: { id: true, version: true, summary: true, createdAt: true, createdById: true },
      }),
      prisma.credential.findMany({
        where: { websiteId },
        select: { id: true, roleId: true, keyVersion: true, updatedAt: true },
      }),
    ])
    if (!current) throw new AppError(404, 'CONFIG_NOT_FOUND', 'Website configuration not found')

    return {
      websiteId,
      version: current.version,
      roles: current.roles,
      modules: current.modules,
      authFlow: current.authFlow,
      businessRules: current.rules,
      customInstructions: current.customInstructions ?? '',
      credentials: credentials.map((c) => ({
        roleId: c.roleId,
        hasCredentials: true,
        maskedUsername: '••••••••',
        updatedAt: c.updatedAt,
      })),
      versions,
    }
  },

  async saveNewVersion(websiteId: string, payload: any, actor: { id: string; name: string; role: string }) {
    return prisma.$transaction(async (tx) => {
      const current = await tx.websiteConfig.findFirst({
        where: { websiteId, isCurrent: true },
      })
      const nextVersion = (current?.version ?? 0) + 1

      await tx.websiteConfig.updateMany({
        where: { websiteId, isCurrent: true },
        data: { isCurrent: false },
      })

      const created = await tx.websiteConfig.create({
        data: {
          websiteId,
          version: nextVersion,
          summary: payload.summary || `Updated configuration v${nextVersion}`,
          authFlow: payload.authFlow,
          customInstructions: payload.customInstructions ?? '',
          isCurrent: true,
          createdById: actor.id,
          roles: { create: payload.roles ?? [] },
          modules: { create: payload.modules ?? [] },
          rules: { create: payload.businessRules ?? [] },
        },
        include: { roles: true, modules: true, rules: true },
      })

      await tx.auditLog.create({
        data: {
          userId: actor.id,
          actorName: actor.name,
          actorRole: actor.role,
          action: 'website.config_updated',
          entityType: 'website_config',
          entityId: created.id,
          diffPreview: `version: ${current?.version ?? 0} → ${nextVersion}`,
        },
      })

      return created
    })
  },

  async upsertCredential(
    websiteId: string,
    roleId: string,
    username: string,
    password: string,
    actor: { id: string; name: string; role: string }
  ) {
    const usernameEncrypted = encryptSecret(username)
    const passwordEncrypted = encryptSecret(password)

    await prisma.credential.upsert({
      where: { websiteId_roleId: { websiteId, roleId } },
      update: { usernameEncrypted, passwordEncrypted },
      create: { websiteId, roleId, usernameEncrypted, passwordEncrypted },
    })

    await prisma.auditLog.create({
      data: {
        userId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'credential.updated',
        entityType: 'credential',
        entityId: `${websiteId}:${roleId}`,
      },
    })

    return { roleId, hasCredentials: true, maskedUsername: '••••••••' }
  },
}
```

---

### Page 5: Tasks (`apps/web/src/app/(app)/tasks/page.tsx`, `new/page.tsx`, `[id]/page.tsx`)
- **Endpoints:** `GET /tasks`, `POST /tasks`, `GET /tasks/:id`, `PATCH /tasks/:id`, `POST /tasks/:id/clone`, `POST /tasks/:id/archive`
- **Behavior:** Captures `configVersion` at task creation time so historical tasks always know which website rules were active. Returns denormalized `websiteName`, `currentPlanId`, and `lastRunPassRate`.

```ts
// apps/api/src/modules/tasks/tasks.service.ts
import { prisma } from '@testing-agent/db'
import { AppError } from '../../utils/errors'

export const tasksService = {
  async create(
    input: {
      websiteId: string
      title: string
      prompt: string
      roleId?: string
      providerKind: 'ollama' | 'gemini'
      model?: string
      priority?: 'high' | 'medium' | 'low'
      tags?: string[]
    },
    actor: { id: string; name: string; role: string }
  ) {
    const config = await prisma.websiteConfig.findFirst({
      where: { websiteId: input.websiteId, isCurrent: true },
      include: { website: true },
    })
    if (!config) throw new AppError(404, 'WEBSITE_NOT_FOUND', 'Website or active config not found')
    if (config.website.status === 'archived') {
      throw new AppError(400, 'WEBSITE_ARCHIVED', 'Cannot create tasks for an archived website')
    }

    const task = await prisma.task.create({
      data: {
        websiteId: input.websiteId,
        configVersion: config.version,
        title: input.title,
        prompt: input.prompt,
        roleId: input.roleId,
        providerKind: input.providerKind,
        model: input.model,
        priority: input.priority ?? 'medium',
        tags: input.tags ?? [],
        createdById: actor.id,
      },
      include: { website: true },
    })

    await prisma.auditLog.create({
      data: {
        userId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        action: 'task.created',
        entityType: 'task',
        entityId: task.id,
      },
    })

    return { ...task, websiteName: task.website.name }
  },
}
```

---

### Page 6: Plan Review & Locking (`apps/web/src/app/(app)/plans/[id]/page.tsx`)
- **Endpoints:** `POST /tasks/:id/plans/generate` (`202 { jobId }`), `GET /plans/:id`, `PATCH /plans/:id/cases`, `POST /plans/:id/approve`, `POST /plans/:id/reject`, `POST /plans/:id/regenerate`
- **Behavior:**
  - `generate` & `regenerate` create an `AiGeneration(queued)` row and enqueue a BullMQ `generate_plan` job.
  - `approve` requires `admin` or `qa_lead`, locks the plan (`status = 'approved'`), and updates `Task.status = 'approved'`.
  - Editing cases/steps on an **already approved** plan automatically clones it into `version + 1` (`status = 'in_review'`) instead of mutating the locked version.

```ts
// apps/api/src/modules/plans/plans.service.ts
import { prisma } from '@testing-agent/db'
import { planQueue } from '../../queues/producers'
import { AppError } from '../../utils/errors'

export const plansService = {
  async enqueueGeneration(taskId: string, feedback: string | undefined, actor: { id: string }) {
    const task = await prisma.task.findUnique({ where: { id: taskId } })
    if (!task) throw new AppError(404, 'TASK_NOT_FOUND', 'Task not found')

    const generation = await prisma.aiGeneration.create({
      data: {
        taskId,
        providerKind: task.providerKind,
        model: task.model || 'default',
        promptSnapshot: { prompt: task.prompt, feedback: feedback ?? null },
        status: 'queued',
      },
    })

    const job = await planQueue.add('generate_plan', {
      generationId: generation.id,
      taskId,
      feedback,
      actorId: actor.id,
    })

    return { jobId: job.id, generationId: generation.id }
  },

  async updateCases(planId: string, cases: any[], actor: { id: string }) {
    const plan = await prisma.testPlan.findUnique({ where: { id: planId } })
    if (!plan) throw new AppError(404, 'PLAN_NOT_FOUND', 'Plan not found')

    return prisma.$transaction(async (tx) => {
      if (plan.status === 'approved') {
        // Lock rule: create vN+1 instead of mutating approved plan
        const latest = await tx.testPlan.findFirst({
          where: { taskId: plan.taskId },
          orderBy: { version: 'desc' },
        })
        const nextVersion = (latest?.version ?? plan.version) + 1

        const newPlan = await tx.testPlan.create({
          data: {
            taskId: plan.taskId,
            version: nextVersion,
            status: 'in_review',
            generatedBy: 'user',
            engine: plan.engine,
            model: plan.model,
            summary: plan.summary,
          },
        })

        for (const [cIdx, c] of cases.entries()) {
          await tx.testCase.create({
            data: {
              planId: newPlan.id,
              position: cIdx + 1,
              title: c.title,
              objective: c.objective,
              expectedOutcome: c.expectedOutcome,
              isOptional: Boolean(c.isOptional),
              steps: {
                create: (c.steps || []).map((s: any, sIdx: number) => ({
                  position: sIdx + 1,
                  action: s.action,
                  validationType: s.validationType,
                  target: s.target,
                  expected: s.expected,
                })),
              },
            },
          })
        }
        return tx.testPlan.findUnique({
          where: { id: newPlan.id },
          include: { cases: { orderBy: { position: 'asc' }, include: { steps: { orderBy: { position: 'asc' } } } } },
        })
      }

      // Mutable draft/in_review plan: replace cases & steps cleanly
      await tx.testStep.deleteMany({ where: { testCase: { planId } } })
      await tx.testCase.deleteMany({ where: { planId } })

      for (const [cIdx, c] of cases.entries()) {
        await tx.testCase.create({
          data: {
            planId,
            position: cIdx + 1,
            title: c.title,
            objective: c.objective,
            expectedOutcome: c.expectedOutcome,
            isOptional: Boolean(c.isOptional),
            steps: {
              create: (c.steps || []).map((s: any, sIdx: number) => ({
                position: sIdx + 1,
                action: s.action,
                validationType: s.validationType,
                target: s.target,
                expected: s.expected,
              })),
            },
          },
        })
      }

      return tx.testPlan.findUnique({
        where: { id: planId },
        include: { cases: { orderBy: { position: 'asc' }, include: { steps: { orderBy: { position: 'asc' } } } } },
      })
    })
  },

  async approve(planId: string, actor: { id: string; name: string; role: string }) {
    const plan = await prisma.testPlan.findUnique({ where: { id: planId } })
    if (!plan) throw new AppError(404, 'PLAN_NOT_FOUND', 'Plan not found')

    return prisma.$transaction(async (tx) => {
      await tx.testPlan.updateMany({
        where: { taskId: plan.taskId, status: 'approved', id: { not: planId } },
        data: { status: 'superseded' },
      })
      const updated = await tx.testPlan.update({
        where: { id: planId },
        data: { status: 'approved', approvedById: actor.id, approvedAt: new Date() },
      })
      await tx.task.update({ where: { id: plan.taskId }, data: { status: 'approved' } })
      await tx.auditLog.create({
        data: {
          userId: actor.id,
          actorName: actor.name,
          actorRole: actor.role,
          action: 'plan.approved',
          entityType: 'test_plan',
          entityId: planId,
        },
      })
      return updated
    })
  },
}
```

---

### Page 7: Live Run Execution (`apps/web/src/app/(app)/runs/[id]/page.tsx`)
- **Endpoints:** `POST /plans/:id/runs` (supports `Idempotency-Key`), `POST /runs/:id/rerun`, `POST /runs/:id/cancel`, `GET /runs/:id`, `GET /runs/:id/steps`, `POST /step-logs/:id/notes`
- **Real-Time Socket (`apps/api/src/realtime/socket.ts` & `eventBridge.ts`):** Joins room `run:{runId}` and relays `run.started`, `step.finished`, `run.finished`, and `run.cancelled` from Redis pub/sub.

```ts
// apps/api/src/modules/runs/runs.service.ts
import { prisma } from '@testing-agent/db'
import { runQueue } from '../../queues/producers'
import { redisPub } from '../../realtime/eventBridge'
import { AppError } from '../../utils/errors'

export const runsService = {
  async triggerRun(planId: string, idempotencyKey: string | undefined, actor: { id: string; name: string; role: string }) {
    if (idempotencyKey) {
      const existing = await prisma.run.findUnique({ where: { idempotencyKey } })
      if (existing) return existing
    }

    const plan = await prisma.testPlan.findUnique({
      where: { id: planId },
      include: { task: true },
    })
    if (!plan) throw new AppError(404, 'PLAN_NOT_FOUND', 'Plan not found')
    if (plan.status !== 'approved') {
      throw new AppError(409, 'PLAN_NOT_APPROVED', 'Only approved plans can be executed')
    }

    const run = await prisma.$transaction(async (tx) => {
      const lastRun = await tx.run.findFirst({
        where: { taskId: plan.taskId },
        orderBy: { runNumber: 'desc' },
      })
      const runNumber = (lastRun?.runNumber ?? 0) + 1

      const created = await tx.run.create({
        data: {
          planId,
          taskId: plan.taskId,
          runNumber,
          idempotencyKey,
          status: 'queued',
          triggeredById: actor.id,
        },
      })

      await tx.task.update({ where: { id: plan.taskId }, data: { status: 'running' } })
      return created
    })

    await runQueue.add('execute_run', { runId: run.id }, { jobId: `run-${run.id}` })
    return run
  },

  async cancelRun(runId: string) {
    const run = await prisma.run.findUnique({ where: { id: runId } })
    if (!run || run.finishedAt) {
      throw new AppError(409, 'RUN_ALREADY_FINISHED', 'Cannot cancel a completed run')
    }
    const updated = await prisma.run.update({
      where: { id: runId },
      data: { status: 'cancelled', finishedAt: new Date() },
    })
    await redisPub.publish(`events:run:${runId}`, JSON.stringify({ event: 'run.cancelled', payload: updated }))
    return updated
  },

  async addQaNote(stepLogId: string, note: string, userId: string) {
    return prisma.qaNote.create({ data: { stepLogId, note, userId } })
  },
}
```

---

### Page 8: Reports & Compare (`apps/web/src/app/(app)/reports/page.tsx`, `[id]/page.tsx`, `compare/page.tsx`)
- **Endpoints:** `GET /reports`, `GET /runs/:id/report`, `POST /reports/compare`, `GET /reports/:id/export?format=csv|json|pdf`, `POST /reports/:id/share`
- **Behavior:** Generates step-by-step comparison diffs (status transitions + duration deltas), streams CSV/JSON exports directly from MySQL `Report` + `StepLog` rows, and creates expiring read-only `shareToken` links.

```ts
// apps/api/src/modules/reports/reports.service.ts
import crypto from 'node:crypto'
import { prisma } from '@testing-agent/db'
import { AppError } from '../../utils/errors'

export const reportsService = {
  async compareRuns(runAId: string, runBId: string) {
    const [runA, runB] = await Promise.all([
      prisma.run.findUnique({ where: { id: runAId }, include: { stepLogs: { orderBy: { startedAt: 'asc' } } } }),
      prisma.run.findUnique({ where: { id: runBId }, include: { stepLogs: { orderBy: { startedAt: 'asc' } } } }),
    ])
    if (!runA || !runB) throw new AppError(404, 'RUN_NOT_FOUND', 'One or both runs not found')

    const mapB = new Map(runB.stepLogs.map((s) => [s.stepId, s]))
    const diffs = runA.stepLogs.map((stepA) => {
      const stepB = mapB.get(stepA.stepId)
      return {
        stepId: stepA.stepId,
        checkPerformed: stepA.checkPerformed,
        statusA: stepA.status,
        statusB: stepB?.status ?? 'missing',
        durationMsA: stepA.durationMs,
        durationMsB: stepB?.durationMs ?? null,
        durationDeltaMs: stepB ? stepB.durationMs - stepA.durationMs : null,
        changed: stepA.status !== stepB?.status,
      }
    })
    return { runA, runB, diffs }
  },

  async createShareLink(reportId: string, expiresInHours = 72) {
    const shareToken = crypto.randomBytes(24).toString('hex')
    const shareExpiresAt = new Date(Date.now() + expiresInHours * 3600_000)
    return prisma.report.update({
      where: { id: reportId },
      data: { shareToken, shareExpiresAt },
    })
  },
}
```

---

### Page 9: Settings & Notifications (`apps/web/src/app/(app)/settings/*`)
- **Providers (`/settings/providers`)**: `GET/PUT /providers/:kind`, `POST /providers/:kind/test`, `GET /providers/ollama/models` (Admin only). Encrypts Gemini API keys with `encryptSecret`.
- **Users (`/settings/users`)**: `GET/POST /users`, `PATCH /users/:id`, `DELETE /users/:id`. Enforces hierarchy (`qa_lead` can only manage `qa_engineer`; `admin` manages all).
- **Audit (`/settings/audit`)**: `GET /audit` — Admin sees all logs; QA Lead sees `qa_lead` and `qa_engineer` logs only.
- **General (`/settings/general`)**: `GET/PUT /settings` + Kill switch (`POST /settings/kill-switch` pauses/drains BullMQ queues).

---

## 6. AI Layer (`packages/ai`) & Worker (`apps/worker`)

### 6.1 Dual-Engine AI (`packages/ai/src/planGenerator.ts`)
- Builds delimited prompt blocks (`<website_data>`, `<business_rules>`) with **zero credentials**.
- Calls `OllamaProvider` (`POST {OLLAMA_BASE_URL}/api/chat` with `format: planJsonSchema`) or `GeminiProvider` (`POST .../generateContent` with `responseSchema`).
- Validates output against `PlanDraftSchema` (Zod); on failure, runs up to **2 repair passes** feeding Zod errors back to the model.

### 6.2 BullMQ Workers (`apps/worker/src/processors/executeRun.ts`)
1. Loads `Run`, `TestPlan`, `TestCase`s, `TestStep`s, `Website`, and `Credential`.
2. Decrypts credentials **in memory only** via `decryptSecret`.
3. Executes each step sequentially using `HttpExecutor` (SSRF-checked against `Website.baseUrl`, private IP ranges blocked unless `website.isInternal === true`, production read-only guard).
4. Writes immutable `StepLog` to MySQL and publishes `step.finished` to Redis `events:run:{runId}`.
5. On step failure: marks remaining steps in that `TestCase` as `skipped` and continues to the next case.
6. Finalizes `Run` (`passed` if all non-optional cases passed, else `failed`), enqueues `build_report`, and publishes `run.finished`.

---

## 7. Wiring `apps/web` to the Real Backend

Update [`apps/web/src/lib/apiClient.ts`](file:///home/sit-shiv/web-testing-agent/apps/web/src/lib/apiClient.ts) and [`apps/web/src/lib/socket.ts`](file:///home/sit-shiv/web-testing-agent/apps/web/src/lib/socket.ts) so `NEXT_PUBLIC_USE_MOCKS=false` switches cleanly to Express + Socket.IO:

```ts
// apps/web/src/lib/apiClient.ts (excerpt)
import { mockClient } from '@/mocks/mockClient'
import { useAuthStore } from '@/stores/auth.store'

const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api/v1'
const USE_MOCKS = process.env.NEXT_PUBLIC_USE_MOCKS !== 'false'

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const { accessToken, setAuth, clearAuth } = useAuthStore.getState()
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      ...init?.headers,
    },
  })

  if (res.status === 401) {
    clearAuth()
    if (typeof window !== 'undefined') window.location.href = '/login'
  }

  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err?.error?.message || `HTTP ${res.status}`)
  }
  const json = await res.json()
  return json.data
}

export const apiClient = USE_MOCKS ? mockClient : {
  getWebsites: () => request('/websites'),
  getWebsiteById: (id: string) => request(`/websites/${id}`),
  createWebsite: (body: any) => request('/websites', { method: 'POST', body: JSON.stringify(body) }),
  // ...remaining methods matching mockClient's exact signatures
}
```

---

## 8. Execution Order

1. Update root `package.json` workspaces to `["apps/*", "packages/*"]`.
2. Create `packages/shared` (Zod schemas, enums, DTOs).
3. Create `packages/db` (MySQL Prisma schema, migration + immutability triggers, `seed.ts`).
4. Implement `apps/api` core (`env.ts`, `crypto.ts`, `app.ts`, `server.ts`, auth/RBAC middleware, Socket.IO + Redis bridge).
5. Implement `apps/api/src/modules/*` (all 14 modules matching Section 5).
6. Implement `packages/ai`, `packages/executor`, and `apps/worker`.
7. Switch `NEXT_PUBLIC_USE_MOCKS=false` in `apps/web` and verify end-to-end against MySQL + Redis + Ollama/Gemini.

