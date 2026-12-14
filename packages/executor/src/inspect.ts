/**
 * @file Deterministic Login Form Auto-Submission Helper
 *
 * **Purpose:**
 * Locates and submits standard single-step or two-step (email-first, then password) login forms within a page or modal
 * without touching header, navigation, or footer chrome inputs.
 *
 * **Key Contents:**
 * - `submitLoginForm`: Scopes to the active login form or modal, fills username/email, handles two-step Continue/Next
 *   transitions if the password field is not yet visible, fills the password, and clicks the form submit button.
 *
 * **How It Works:**
 * Called by `AuthController` during initial auto-login or credential-prompt replay, narrowing locators to the
 * enclosing `<form>` or modal dialog before dispatching `fill` and `click` with navigation settlement.
 */
import type { Locator, Page } from 'playwright'

/**
 * Fills and submits a standard single-step or two-step login form scoped to its form/modal container.
 *
 * **Working:**
 * 1. Resolves the tightest login container (`form:has(input[type="password"]:visible)`, visible modal dialog, non-chrome form, or `page`).
 * 2. Waits for and fills the visible email/username input (excluding header/nav/footer chrome when root-scoped).
 * 3. If no password input is visible yet, clicks `Continue`/`Next`/submit to advance a two-step login flow and waits for the password field.
 * 4. Re-scopes `submitScope` to the password field's enclosing `<form>` or active modal, fills `opts.password`, and clicks the submit button while waiting for navigation/DOM settlement.
 *
 * @param page - Active Playwright `Page`.
 * @param opts - Login credentials (`username`, `password`), optional `submitLabel`, and navigation `timeoutMs` (default `8000`).
 * @returns Promise resolving after the login submission click and initial DOM settlement complete.
 */
export async function submitLoginForm(
  page: Page,
  opts: { username: string; password: string; submitLabel?: string; timeoutMs?: number }
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 8000

  const findLoginScope = async (): Promise<Locator | Page> => {
    const formWithPwd = page.locator('form:has(input[type="password"]:visible)').first()
    if ((await formWithPwd.count().catch(() => 0)) > 0) return formWithPwd

    const visibleModal = page
      .locator(
        '[role="dialog"]:has(input[type="password"]:visible, input[type="email"]:visible, input[name*="email" i]:visible, input[name*="user" i]:visible, input[name*="login" i]:visible), .modal.show:has(input:visible), dialog[open]:has(input:visible), [aria-modal="true"]:has(input:visible)'
      )
      .locator('visible=true')
      .first()
    if ((await visibleModal.count().catch(() => 0)) > 0) return visibleModal

    const nonChromeForm = page
      .locator(
        'form:not(header form):not(nav form):not(footer form):not([role="search"]):has(input[type="email"]:visible, input[name*="email" i]:visible, input[name*="user" i]:visible, input[name*="login" i]:visible, input[type="password"]:visible)'
      )
      .first()
    if ((await nonChromeForm.count().catch(() => 0)) > 0) return nonChromeForm

    return page
  }

  let scope: Locator | Page = await findLoginScope()
  const isRootPageScope = scope === page
  const excludeChrome = isRootPageScope ? ':not(header *):not(nav *):not(footer *)' : ''

  const userLoc = scope
    .locator(
      `input[type="email"]${excludeChrome}, input[name*="email" i]${excludeChrome}, input[name*="user" i]${excludeChrome}, input[name*="login" i]${excludeChrome}, input[id*="email" i]${excludeChrome}, input[id*="user" i]${excludeChrome}, input[type="text"]${excludeChrome}:not([name*="search" i]):not([id*="search" i]):not([placeholder*="search" i])`
    )
    .locator('visible=true')
    .first()
  let passLoc = scope.locator(`input[type="password"]${excludeChrome}`).first()

  await userLoc.waitFor({ state: 'visible', timeout: 3000 })
  await userLoc.fill(opts.username)

  const passVisible = await passLoc.isVisible().catch(() => false)
  if (!passVisible) {
    const nextBtn = scope
      .locator(
        `button:has-text("Continue")${excludeChrome}, button:has-text("Next")${excludeChrome}, button[type="submit"]${excludeChrome}, input[type="submit"]${excludeChrome}`
      )
      .locator('visible=true')
      .first()
    await nextBtn.click({ timeout: 4000 }).catch(() => {})
    const reScopedPwd = page
      .locator(
        'form:has(input[type="password"]:visible) input[type="password"], [role="dialog"]:visible input[type="password"], .modal.show:visible input[type="password"], input[type="password"]:not(header *):not(nav *):not(footer *)'
      )
      .locator('visible=true')
      .first()
    await reScopedPwd.waitFor({ state: 'visible', timeout: 4000 })
    passLoc = reScopedPwd
  } else {
    await passLoc.waitFor({ state: 'visible', timeout: 3000 })
  }

  // Re-scope strictly to the password input's enclosing <form> or active modal
  const pwdForm = passLoc.locator('xpath=ancestor::form[1]')
  let submitScope: Locator | Page = scope
  if ((await pwdForm.count().catch(() => 0)) > 0) {
    submitScope = pwdForm.first()
  } else if (scope === page) {
    const updatedScope = await findLoginScope()
    if (updatedScope !== page) submitScope = updatedScope
  }

  await passLoc.fill(opts.password)

  const submitBtn = opts.submitLabel
    ? submitScope
        .getByRole('button', { name: opts.submitLabel, exact: false })
        .or(submitScope.locator('button[type="submit"], input[type="submit"]'))
        .locator('visible=true')
        .first()
    : submitScope === page
      ? submitScope
          .locator(
            'button[type="submit"]:not(header *):not(nav *):not(footer *), input[type="submit"]:not(header *):not(nav *):not(footer *), button:has-text("Sign In"):not(header *):not(nav *):not(footer *), button:has-text("Log In"):not(header *):not(nav *):not(footer *), button:has-text("Login"):not(header *):not(nav *):not(footer *)'
          )
          .locator('visible=true')
          .first()
      : submitScope
          .locator(
            'button[type="submit"], input[type="submit"], button:has-text("Sign In"), button:has-text("Log In"), button:has-text("Login"), button:has-text("Continue"), button'
          )
          .locator('visible=true')
          .first()

  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {}),
    submitBtn.click({ timeout: 4000 }),
  ])
  await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {})
}
