import path from 'node:path'
import crypto from 'node:crypto'
import dotenv from 'dotenv'
import IORedis from 'ioredis'
import pino from 'pino'
import { Worker, Queue } from 'bullmq'
import { prisma, type ValidationType } from '@testing-agent/db'
import { OllamaProvider, GeminiProvider, compilePlaywrightPlan, type SiteContext } from '@testing-agent/ai'
import { runPlan, SecretVault, type Policy, type StepResult } from '@testing-agent/executor'
import type { PlaywrightPlan, Expect } from '@testing-agent/shared'

dotenv.config({ path: path.resolve(__dirname, '../../../.env') })

const logger = pino({ level: 'info' })
const connection = new IORedis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', {
  maxRetriesPerRequest: null,
})
const redisPub = new IORedis(process.env.REDIS_URL || 'redis://127.0.0.1:6379')
const reportQueue = new Queue('reports', { connection })

function decryptSecret(payload: string): string {
  const key = Buffer.from(process.env.ENCRYPTION_KEY || '', 'hex')
  const [ivHex, tagHex, dataHex] = payload.split(':')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'))
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'))
  return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8')
}

function mapExpectType(type: Expect['type']): ValidationType {
  if (type === 'route_check' || type === 'redirect' || type === 'heading' || type === 'content_rule') {
    return type
  }
  return 'custom'
}

// 1. Plan Generation Worker (Playwright deterministic compiler)
new Worker(
  'plans',
  async (job) => {
    const { generationId, taskId, feedback, actorId } = job.data
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      include: { website: true },
    })
    if (!task) throw new Error('Task not found')

    const config = await prisma.websiteConfig.findFirst({
      where: { websiteId: task.websiteId, version: task.configVersion },
      include: { roles: true, modules: true, rules: { where: { isActive: true } } },
    })

    const providerRow = await prisma.aiProvider.findUnique({ where: { kind: task.providerKind } })
    const provider =
      task.providerKind === 'gemini'
        ? new GeminiProvider(
            providerRow?.apiKeyEncrypted ? decryptSecret(providerRow.apiKeyEncrypted) : process.env.GEMINI_API_KEY || '',
            task.model || providerRow?.defaultModel || 'gemini-3.8-flash'
          )
        : new OllamaProvider(
            providerRow?.baseUrl || process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434',
            task.model || providerRow?.defaultModel || 'qwen2.5:14b'
          )

    const role = config?.roles.find((r) => r.id === task.roleId)
    const authFlow = (config?.authFlow as Record<string, any>) ?? {}
    const siteCtx: SiteContext = {
      baseUrl: task.website.baseUrl,
      allowedHost: new URL(task.website.baseUrl).host,
      readOnly: task.website.environment === 'production',
      role: role?.name || 'user',
      loginPath: new URL(task.website.loginUrl, task.website.baseUrl).pathname,
      usernameLabel: authFlow.usernameLabel || authFlow.usernameSelector || 'Email',
      passwordLabel: authFlow.passwordLabel || authFlow.passwordSelector || 'Password',
      submitLabel: authFlow.submitLabel || 'Sign in',
      modules: (config?.modules ?? []).map((m) => ({
        name: m.name,
        path: m.path,
        heading: m.expectedHeading || m.name,
      })),
      rules: (config?.rules ?? []).map((r) => ({ id: r.id, text: r.text })),
    }

    try {
      const result = await compilePlaywrightPlan(task.prompt, siteCtx, provider, {
        feedback,
        modelOverride: task.model || undefined,
      })

      const plan = await prisma.$transaction(async (tx) => {
        const latest = await tx.testPlan.findFirst({ where: { taskId }, orderBy: { version: 'desc' } })
        const nextVersion = (latest?.version ?? 0) + 1

        await tx.testPlan.updateMany({
          where: { taskId, status: { in: ['draft', 'in_review'] } },
          data: { status: 'superseded' },
        })

        const created = await tx.testPlan.create({
          data: {
            taskId,
            version: nextVersion,
            status: 'in_review',
            generatedBy: 'ai',
            engine: task.providerKind,
            model: result.model,
            tokensUsed: (result.tokensIn || 0) + (result.tokensOut || 0),
            summary: result.plan.summary || `Playwright plan v${nextVersion}`,
          },
        })

        for (const [cIdx, c] of result.plan.cases.entries()) {
          await tx.testCase.create({
            data: {
              planId: created.id,
              position: cIdx + 1,
              title: c.title,
              objective: c.objective,
              expectedOutcome: c.expected_outcome || c.title,
              isOptional: Boolean(c.is_optional),
              steps: {
                create: c.steps.map((s, sIdx) => ({
                  position: sIdx + 1,
                  action: s.title,
                  validationType: mapExpectType(s.expect.type),
                  target: { op: s.op, value: s.value, mutates: s.mutates, locator: s.target } as any,
                  expected: s.expect as any,
                })),
              },
            },
          })
        }

        await tx.task.update({ where: { id: taskId }, data: { status: 'plan_generated' } })
        await tx.aiGeneration.update({
          where: { id: generationId },
          data: {
            planId: created.id,
            model: result.model,
            rawResponse: result.raw as any,
            tokensIn: result.tokensIn,
            tokensOut: result.tokensOut,
            latencyMs: result.latencyMs,
            status: 'succeeded',
          },
        })

        await tx.notification.create({
          data: {
            userId: actorId,
            type: 'plan.ready',
            payload: { taskId, planId: created.id, title: task.title },
          },
        })
        return created
      })

      await redisPub.publish(
        `events:job:${job.id}`,
        JSON.stringify({ event: 'job.progress', payload: { status: 'completed', planId: plan.id } })
      )
    } catch (err: any) {
      await prisma.aiGeneration.update({
        where: { id: generationId },
        data: { status: 'failed', error: err?.message },
      })
      throw err
    }
  },
  { connection, concurrency: 2 }
)

// 2. Run Execution Worker (Playwright Chromium runner)
new Worker(
  'runs',
  async (job) => {
    const { runId } = job.data
    const run = await prisma.run.findUnique({
      where: { id: runId },
      include: {
        task: { include: { website: true } },
        plan: { include: { cases: { orderBy: { position: 'asc' }, include: { steps: { orderBy: { position: 'asc' } } } } } },
      },
    })
    if (!run || run.status === 'cancelled') return

    const startedAt = new Date()
    await prisma.run.update({ where: { id: runId }, data: { status: 'running', executor: 'playwright', startedAt } })
    await redisPub.publish(`events:run:${runId}`, JSON.stringify({ event: 'run.started', payload: { runId } }))

    const vault = new SecretVault()
    if (run.task.roleId) {
      const [cred, role] = await Promise.all([
        prisma.credential.findUnique({
          where: { websiteId_roleId: { websiteId: run.task.websiteId, roleId: run.task.roleId } },
        }),
        prisma.websiteRole.findUnique({ where: { id: run.task.roleId } }),
      ])
      if (cred) {
        const roleKey = role?.name || 'user'
        vault.set(`${roleKey}.username`, decryptSecret(cred.usernameEncrypted))
        vault.set(`${roleKey}.password`, decryptSecret(cred.passwordEncrypted))
      }
    }

    const baseHost = new URL(run.task.website.baseUrl).host
    const loginPath = new URL(run.task.website.loginUrl, run.task.website.baseUrl).pathname
    const policy: Policy = {
      baseUrl: run.task.website.baseUrl,
      allowedHosts: [baseHost],
      readOnly: run.task.website.environment === 'production',
      allowedMutations: [{ method: 'POST', path: loginPath }],
    }

    if (!run.plan) throw new Error('Run has no test plan')
    const plan = run.plan

    const pwPlan: PlaywrightPlan = {
      summary: plan.summary || '',
      cases: plan.cases.map((c) => ({
        id: c.id,
        title: c.title,
        objective: c.objective ?? undefined,
        expected_outcome: c.expectedOutcome,
        is_optional: c.isOptional,
        steps: c.steps.map((s) => {
          const t = (s.target as any) || {}
          return {
            id: s.id,
            title: s.action,
            op: t.op || 'none',
            value: t.value,
            mutates: Boolean(t.mutates),
            target: t.locator,
            expect: (s.expected as Expect) || { type: 'route_check', path: '/', status: 200 },
          }
        }),
      })),
    }

    const stepResults: StepResult[] = []
    await runPlan(pwPlan, policy, vault, {
      stepTimeoutMs: Number(process.env.STEP_TIMEOUT_MS || 8000),
      shotDir: '/tmp/sentinel-shots',
      onStepFinished: async (res) => {
        stepResults.push(res)
        const now = new Date()
        const stepLog = await prisma.stepLog.create({
          data: {
            runId,
            caseId: res.caseId || plan.cases[0]?.id || '',
            stepId: res.id,
            status: res.status,
            startedAt: new Date(now.getTime() - res.ms),
            endedAt: now,
            durationMs: res.ms,
            checkPerformed: `${res.title} (${res.check}${res.healed ? ', healed' : ''})`,
            responseSummary: res.screenshot ? ({ screenshot: res.screenshot } as any) : undefined,
            errorCategory: res.status === 'failed' ? 'assertion_failed' : undefined,
            errorMessage: res.error,
          },
        })
        await redisPub.publish(`events:run:${runId}`, JSON.stringify({ event: 'step.finished', payload: stepLog }))
      },
    })

    let allRequiredPassed = true
    for (const c of plan.cases) {
      const cSteps = stepResults.filter((r) => r.caseId === c.id)
      const caseFailed = cSteps.some((r) => r.status === 'failed')
      if (caseFailed && !c.isOptional) allRequiredPassed = false
      await prisma.runCaseResult.create({
        data: {
          runId,
          caseId: c.id,
          status: caseFailed ? 'failed' : 'passed',
          durationMs: cSteps.reduce((sum, r) => sum + r.ms, 0),
        },
      })
    }

    const finishedAt = new Date()
    const finalStatus = allRequiredPassed ? 'passed' : 'failed'
    const finishedRun = await prisma.run.update({
      where: { id: runId },
      data: {
        status: finalStatus,
        finishedAt,
        durationMs: finishedAt.getTime() - startedAt.getTime(),
      },
      include: { stepLogs: true, caseResults: true },
    })

    await prisma.task.update({
      where: { id: run.taskId },
      data: { status: finalStatus === 'passed' ? 'completed' : 'failed' },
    })

    await reportQueue.add('build_report', { runId })
    await redisPub.publish(`events:run:${runId}`, JSON.stringify({ event: 'run.finished', payload: finishedRun }))
  },
  { connection, concurrency: 2 }
)

// 3. Report Builder Worker
new Worker(
  'reports',
  async (job) => {
    const { runId } = job.data
    const run = await prisma.run.findUnique({
      where: { id: runId },
      include: { caseResults: true, stepLogs: true },
    })
    if (!run) return

    const total = run.caseResults.length
    const passed = run.caseResults.filter((c) => c.status === 'passed').length
    const passRate = total ? Math.round((passed / total) * 100) : 0

    await prisma.report.upsert({
      where: { runId },
      update: { passRate, summary: { totalCases: total, passedCases: passed, stepCount: run.stepLogs.length } },
      create: {
        runId,
        passRate,
        summary: { totalCases: total, passedCases: passed, stepCount: run.stepLogs.length },
      },
    })
  },
  { connection, concurrency: 4 }
)

logger.info('BullMQ Playwright workers started (plans, runs, reports)')
