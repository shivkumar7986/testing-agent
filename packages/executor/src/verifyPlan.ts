import { chromium } from 'playwright'
import type { PlaywrightPlan, PlaywrightStep, Target } from '@testing-agent/shared'
import { act, installGuard, locate, resolveTargetUrl, SecretVault, type Policy } from './index'

export interface VerifyWarning {
  stepId: string
  title: string
  type: 'locator_not_found' | 'heading_mismatch' | 'route_error'
  detail: string
  actualHeadings?: string[]
}

export interface VerifyPlanResult {
  plan: PlaywrightPlan
  healedCount: number
  checkedSteps: number
  warnings: VerifyWarning[]
}

async function extractStableSelector(loc: ReturnType<import('playwright').Page['locator']>): Promise<Target['primary'] | null> {
  try {
    const info = await loc.evaluate((el) => {
      const tag = el.tagName.toLowerCase()
      const testId =
        el.getAttribute('data-testid') ||
        el.getAttribute('data-test') ||
        el.getAttribute('data-cy') ||
        el.getAttribute('data-qa')
      if (testId) return { strategy: 'testid' as const, value: testId }
      const id = el.getAttribute('id')
      if (id && !/^\d/.test(id) && !id.includes(' ')) return { strategy: 'css' as const, value: `#${id}` }
      const name = el.getAttribute('name')
      if (name) return { strategy: 'css' as const, value: `${tag}[name="${name.replace(/"/g, '\\"')}"]` }
      return null
    })
    return info
  } catch {
    return null
  }
}

/**
 * Non-destructive pre-save verification & auto-heal for generated PlaywrightPlans.
 * Logs in when credentials are present, verifies locators with locate() + healFromDom(),
 * upgrades step.target.primary when healed, and never clicks mutates:true actions past login.
 */
export async function verifyAndHealPlan(
  inputPlan: PlaywrightPlan,
  policy: Policy,
  vault: SecretVault,
  opts: {
    stepTimeoutMs?: number
    maxVerifyMs?: number
    storageState?: any
    signal?: AbortSignal
  } = {}
): Promise<VerifyPlanResult> {
  const timeout = opts.stepTimeoutMs ?? 2500
  const maxVerifyMs = opts.maxVerifyMs ?? 25_000
  const verifyDeadline = Date.now() + maxVerifyMs
  const plan: PlaywrightPlan = structuredClone(inputPlan)
  const warnings: VerifyWarning[] = []
  let healedCount = 0
  let checkedSteps = 0

  const loginPaths = new Set(
    policy.allowedMutations.filter((m) => m.method === 'POST').map((m) => m.path.replace(/\/{2,}/g, '/'))
  )

  const headless = process.env.PLAYWRIGHT_HEADLESS !== 'false'
  const browser = await chromium.launch({
    headless,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  })

  const blocked: string[] = []
  try {
    const context = await browser.newContext({
      serviceWorkers: 'block',
      acceptDownloads: false,
      viewport: { width: 1280, height: 800 },
      ...(opts.storageState ? { storageState: opts.storageState } : {}),
    })
    await context.addInitScript('window.__name = window.__name || function(t){ return t; };')
    await installGuard(context, policy, blocked)
    const page = await context.newPage()
    page.setDefaultTimeout(timeout)

    for (const c of plan.cases) {
      if (opts.signal?.aborted || Date.now() > verifyDeadline) break
      for (const step of c.steps as PlaywrightStep[]) {
        if (opts.signal?.aborted || Date.now() > verifyDeadline) break
        checkedSteps++

        const curPath = (() => {
          try {
            return new URL(page.url()).pathname.replace(/\/{2,}/g, '/')
          } catch {
            return '/'
          }
        })()
        const onLoginPage = loginPaths.has(curPath) || curPath.includes('login')

        try {
          if (step.op === 'goto') {
            const targetUrl = resolveTargetUrl(step.value ?? '/', policy.baseUrl)
            const res = await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout })
            if ((res?.status() ?? 0) >= 400) {
              warnings.push({
                stepId: step.id,
                title: step.title,
                type: 'route_error',
                detail: `HTTP ${res?.status()} on ${step.value}`,
              })
            }
            continue
          }

          if ((step.op === 'fill' || step.op === 'click') && step.target) {
            const { loc, healed } = await locate(page, step.target, timeout, step.op === 'click')
            if (healed) {
              const upgraded = await extractStableSelector(loc)
              if (upgraded && upgraded.value !== step.target.primary.value) {
                const oldPrimary = step.target.primary
                const existingFallbacks = step.target.fallbacks || []
                const hasOld = existingFallbacks.some(
                  (f) => f.strategy === oldPrimary.strategy && f.value === oldPrimary.value
                )
                step.target.primary = upgraded
                if (!hasOld) step.target.fallbacks = [oldPrimary, ...existingFallbacks].slice(0, 4)
                healedCount++
              }
            }

            // Only actually execute if non-mutating OR we are on the login page
            if (!step.mutates || onLoginPage) {
              if (step.op === 'click') {
                await loc.click().catch(() => {})
              } else {
                await act(page, step, policy.baseUrl, vault, timeout)
              }
            } else {
              await loc.waitFor({ state: 'visible', timeout: 1500 }).catch(() => {})
            }
          }

          // Check heading expectation if we're on a settled non-skipped step
          if (step.expect?.type === 'heading' && (!step.mutates || onLoginPage)) {
            const headingLoc = page.getByRole('heading', { name: step.expect.text, exact: false }).first()
            const ok = await headingLoc.waitFor({ state: 'visible', timeout: 2000 }).then(() => true).catch(() => false)
            if (!ok) {
              const actualHeadings = await page
                .evaluate(() =>
                  Array.from(document.querySelectorAll('h1, h2, h3, [role="heading"]'))
                    .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
                    .filter(Boolean)
                    .slice(0, 8)
                )
                .catch(() => [] as string[])
              warnings.push({
                stepId: step.id,
                title: step.title,
                type: 'heading_mismatch',
                detail: `Heading "${step.expect.text}" not visible on ${page.url()}`,
                actualHeadings,
              })
            }
          }
        } catch (err: any) {
          warnings.push({
            stepId: step.id,
            title: step.title,
            type: 'locator_not_found',
            detail: String(err?.message || err).split('\n')[0].slice(0, 200),
          })
        }
      }
    }

    return { plan, healedCount, checkedSteps, warnings }
  } finally {
    await browser.close().catch(() => {})
  }
}

