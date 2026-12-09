import type { Page } from 'playwright'

/** Shared helper to fill and submit a standard login form on the current page. */
export async function submitLoginForm(
  page: Page,
  opts: { username: string; password: string; submitLabel?: string; timeoutMs?: number }
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 8000
  const userLoc = page
    .locator(
      'input[type="email"], input[name*="user" i], input[name*="email" i], input[name*="login" i], input[type="text"]'
    )
    .first()
  const passLoc = page.locator('input[type="password"]').first()

  await userLoc.waitFor({ state: 'visible', timeout: 3000 })
  await userLoc.fill(opts.username)
  const passVisible = await passLoc.isVisible().catch(() => false)
  if (!passVisible) {
    const nextBtn = page
      .locator('button:has-text("Continue"), button:has-text("Next"), button[type="submit"], input[type="submit"]')
      .first()
    await nextBtn.click({ timeout: 4000 }).catch(() => {})
    await passLoc.waitFor({ state: 'visible', timeout: 4000 })
  } else {
    await passLoc.waitFor({ state: 'visible', timeout: 3000 })
  }
  await passLoc.fill(opts.password)

  const submitBtn = opts.submitLabel
    ? page
        .getByRole('button', { name: opts.submitLabel, exact: false })
        .or(page.locator('button[type="submit"], input[type="submit"]'))
        .first()
    : page.locator('button[type="submit"], input[type="submit"], button').first()

  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {}),
    submitBtn.click({ timeout: 4000 }),
  ])
  await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {})
}
