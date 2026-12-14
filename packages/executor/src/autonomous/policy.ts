/**
 * @file Pre-Action Safety, Scope Boundary, and Destructive Action Policy Gate
 *
 * **Purpose:**
 * Evaluates every planned `AgentAction` against origin/scope boundaries, `formValidation` mode, malformed action
 * payloads, and destructive-action guardrails (`block`, `ask_approval`, `allow`) before execution.
 *
 * **Key Contents:**
 * - `PolicyVerdict`: Discriminated verdict union (`allow`, `block`, `needs_approval`).
 * - `isDestructiveText` & `normOrigin` (internal): Classifies destructive labels (excluding benign filter/form/sort resets) and normalizes origins.
 * - `ActionPolicy`: Class enforcing origin/scope containment and destructive confirmation gating via `check(action, obs, item)`.
 *
 * **How It Works:**
 * `runAutonomous` constructs `ActionPolicy(safety, scope, origin, loginPath, formValidation)` and calls `check()`
 * before every action in a step batch. Non-mutating navigation/prompt actions pass immediately; `navigate` and
 * external links enforce origin/path-prefix containment; and destructive actions or checklist items consult `gateDestructive`.
 */
import type { AgentAction, ChecklistItem, SafetyConfig, TestScope } from '@testing-agent/shared'
import type { Observation } from './observe'

/** Decision returned by `ActionPolicy.check` indicating whether an action can run, is blocked, or needs operator approval. */
export type PolicyVerdict =
  | { kind: 'allow' }
  | { kind: 'block'; reason: string }
  | { kind: 'needs_approval'; reason: string }

const DESTRUCTIVE =
  /\b(delete|remove|destroy|deactivate|deactive|archive|revoke|reset|purge|terminate|log\s*out|sign\s*out|cancel\s+(?:subscription|order|plan|membership)|trash|discard|unsubscribe|close\s+account|unlink|disconnect|clear\s+all|empty\s+cart|place\s+order|pay\s+now|publish|send\s+(?:campaign|email|broadcast))\b/i

const BENIGN_RESET_RE =
  /\b(?:reset|remove)\s+(?:filters?|search|form|view|sorting|sort|selection|fields?|table|zoom|layout|password)\b/i

const ADMIN_ROOT_PATH_RE =
  /^\/(admin|panel|cms|dashboard|manage|backend|wp-admin|cp|control-panel)(?:\/|$)/i

const PUBLIC_FRONTEND_SCOPE_RE =
  /\b(public(?:\s+\w+)?|front[- ]?end|live\s+(?:site|website|page|post|blog|article|url|view)|visit\s+site|view\s+(?:site|live|post|page|article|blog|on\s+(?:site|frontend|website))|published\s+(?:post|page|blog|article|content|view)|preview|short\s*codes?\s+render|render(?:ed|ing)\s+on\s+(?:the\s+)?(?:public|site|website|frontend|page|post))\b/i

const AUTH_ESCAPE_NAV_RE =
  /^\/(?:(?:admin|panel|cms|dashboard|manage|backend|wp-admin|cp|control-panel|auth|account|user|users)\/)?(?:log[-_]?out|sign[-_]?out)(?:\/|$)/i

const DESTRUCTIVE_ACTION_NAV_RE =
  /(?:^|\/)(?:[a-z0-9]+_delete|delete_[a-z0-9]+|destroy_[a-z0-9]+|[a-z0-9]+_destroy)(?:\/|$)|\/(?:delete|destroy|purge|remove)\/(?:\d+|[0-9a-f-]{8,})(?:\/|$)/i

/**
 * Tests whether a UI label or dialog title describes a destructive operation after stripping benign UI reset phrases.
 *
 * **Working:**
 * Removes matches of `BENIGN_RESET_RE` (e.g., `"reset filters"`, `"remove selection"`) and tests against `DESTRUCTIVE`.
 *
 * @param s - Element label, option text, or dialog heading.
 * @returns `true` if the text indicates a destructive action.
 */
function isDestructiveText(s: string): boolean {
  return DESTRUCTIVE.test(s.replace(BENIGN_RESET_RE, ''))
}

/**
 * Normalizes a URL origin by lowercasing, stripping `www.`, and mapping `127.0.0.1` to `localhost`.
 *
 * @param raw - Absolute URL string.
 * @returns Canonical origin string.
 */
function normOrigin(raw: string): string {
  const u = new URL(raw)
  return `${u.protocol}//${u.host.replace(/^www\./i, '').replace(/^127\.0\.0\.1/, 'localhost').toLowerCase()}`
}

/**
 * Policy evaluator enforcing host/path-scope isolation, `formValidation` mode, and destructive-action gating.
 */
export class ActionPolicy {
  /**
   * Creates an `ActionPolicy` bound to the run's safety config, drafted `TestScope`, target origin, and options.
   *
   * @param cfg - `SafetyConfig` specifying destructive mode and allowlists.
   * @param scope - Active `TestScope` defining permitted `pathPrefixes`.
   * @param origin - Base website origin URL.
   * @param loginPath - Optional configured login pathname permitted even outside `pathPrefixes`.
   * @param formValidation - Form validation mode (`'auto'`, `'always'`, or `'off'`).
   */
  constructor(
    private cfg: SafetyConfig,
    private scope: TestScope,
    private origin: string,
    private loginPath?: string,
    private formValidation: 'auto' | 'always' | 'off' = 'auto'
  ) {}

  /**
   * Resolves the policy verdict for a destructive action or checklist item according to `SafetyConfig`.
   *
   * **Working:**
   * Allows immediately if `cfg.allowDestructive`, `destructiveMode === 'allow'`, or `item.id` is in `cfg.allowedDestructive`;
   * otherwise returns `needs_approval` when `destructiveMode === 'ask_approval'` or `block` when `'block'`.
   *
   * @param label - Human-readable label of the control or option.
   * @param item - Optional active `ChecklistItem`.
   * @returns `PolicyVerdict`.
   */
  private gateDestructive(label: string, item?: ChecklistItem): PolicyVerdict {
    const mode = this.cfg.allowDestructive ? 'allow' : (this.cfg.destructiveMode ?? 'ask_approval')
    if (mode === 'allow') return { kind: 'allow' }
    const explicitlyAllowed = Boolean(item && this.cfg.allowedDestructive.includes(item.id))
    if (explicitlyAllowed) return { kind: 'allow' }
    if (mode === 'ask_approval') {
      return {
        kind: 'needs_approval',
        reason: `Destructive action "${label}" requires approval`,
      }
    }
    return {
      kind: 'block',
      reason: `Destructive action "${label}" blocked (destructiveMode=block)`,
    }
  }

  /**
   * Evaluates a planned `AgentAction` against the current `Observation` and active `ChecklistItem`.
   *
   * **Working:**
   * 1. Permits control/navigation/prompt actions (`finish`, `goBack`, `scroll`, `listMore`, `request_credentials`, `request_otp`).
   * 2. Blocks `standardChecks` when `formValidation === 'off'`.
   * 3. Validates `navigate` paths against `this.origin`, `this.loginPath`, and `this.scope.pathPrefixes`.
   * 4. Validates target `agentId` existence, exclusive `value`/`valueRef` on `fill`, same-origin external links on `click`,
   *    and routes destructive labels, confirmation dialogs, or destructive checklist items through `gateDestructive`.
   *
   * @param a - Planned `AgentAction`.
   * @param obs - Current DOM `Observation`.
   * @param item - Optional active `ChecklistItem`.
   * @returns `PolicyVerdict` (`allow`, `block`, or `needs_approval`).
   */
  check(a: AgentAction, obs: Observation, item?: ChecklistItem): PolicyVerdict {
    if (
      a.type === 'finish' ||
      a.type === 'goBack' ||
      a.type === 'scroll' ||
      a.type === 'listMore' ||
      a.type === 'request_credentials' ||
      a.type === 'request_otp'
    ) {
      return { kind: 'allow' }
    }

    if (a.type === 'standardChecks' && this.formValidation === 'off') {
      return {
        kind: 'block',
        reason: 'Form validation is disabled (formValidation=off) for this task',
      }
    }

    const itemIsDestructive = Boolean(item && (item.risk === 'destructive' || item.kind === 'destructive'))

    if (a.type === 'navigate') {
      try {
        const u = new URL(a.path, obs.url)
        if (normOrigin(u.origin) !== normOrigin(this.origin)) {
          return { kind: 'block', reason: `Off-origin navigation blocked (${u.origin})` }
        }
        const normTarget = u.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
        const normLogin = this.loginPath
          ? this.loginPath.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
          : undefined
        const normStart =
          (this.scope.startPath || '')
            .split(/[?#]/)[0]
            .replace(/\/{2,}/g, '/')
            .replace(/\/+$/, '') || '/'
        const isLoginRoute = Boolean(normLogin && normTarget === normLogin)

        if (
          (AUTH_ESCAPE_NAV_RE.test(normTarget) || DESTRUCTIVE_ACTION_NAV_RE.test(normTarget)) &&
          normTarget !== normStart &&
          !isLoginRoute
        ) {
          if (itemIsDestructive) {
            return this.gateDestructive(u.pathname, item)
          }
          return {
            kind: 'block',
            reason: `Navigation "${u.pathname}" blocked (out-of-bounds logout or destructive path)`,
          }
        }

        const allowsAll = this.scope.pathPrefixes.some((p) => p.trim() === '/')
        const matchesPrefix = this.scope.pathPrefixes.some((p) => {
          const clean = p.replace(/\/{2,}/g, '/').replace(/\/+$/, '')
          return clean ? normTarget === clean || normTarget.startsWith(`${clean}/`) : true
        })

        const scopePaths = [this.scope.startPath, ...this.scope.pathPrefixes]
        const hasAdminScope = scopePaths.some((p) => ADMIN_ROOT_PATH_RE.test((p || '').trim()))
        const scopeText = [
          this.scope.goal || '',
          ...(this.scope.items || []).map((it) => `${it.title} ${(it.scenarios || []).join(' ')}`),
          item?.title || '',
        ].join(' ')
        const wantsPublicFrontend = PUBLIC_FRONTEND_SCOPE_RE.test(scopeText)
        const targetIsAdminRoute = ADMIN_ROOT_PATH_RE.test(normTarget)
        const allowsSameOriginFrontend = !targetIsAdminRoute && (hasAdminScope || wantsPublicFrontend)

        const inScope = allowsAll || isLoginRoute || matchesPrefix || allowsSameOriginFrontend
        if (!inScope) {
          return { kind: 'block', reason: `Navigation "${u.pathname}" left allowed scope` }
        }
      } catch {
        return { kind: 'block', reason: `Invalid navigate path "${a.path}"` }
      }
      return { kind: 'allow' }
    }

    if (a.type === 'standardChecks') {
      const submitEl = obs.elements.find((e) => e.id === a.formAgentId)
      const submitLabel = submitEl?.name || a.formAgentId
      if ((submitEl && isDestructiveText(submitEl.name)) || itemIsDestructive) {
        return this.gateDestructive(submitLabel, item)
      }
      return { kind: 'allow' }
    }

    const targetId = a.agentId
    if (targetId) {
      const el = obs.elements.find((e) => e.id === targetId)
      if (!el) {
        return { kind: 'block', reason: `Unknown agentId "${targetId}"` }
      }
      if (a.type === 'fill') {
        const hasVal = a.value !== undefined
        const hasRef = a.valueRef !== undefined
        if (hasVal === hasRef) {
          return { kind: 'block', reason: 'fill action must provide exactly one of value or valueRef' }
        }
      }
      if (a.type === 'click') {
        if (el.role === 'link') {
          const urlMatch = (el.actionHint || '').match(/https?:\/\/[^\s"'<>]+/i)
          const rawLinkCandidate =
            urlMatch?.[0] ||
            (el.hrefPath && /^https?:\/\//i.test(el.hrefPath.trim()) ? el.hrefPath.trim() : '')
          if (rawLinkCandidate) {
            try {
              const targetUrl = new URL(rawLinkCandidate)
              if (normOrigin(targetUrl.origin) !== normOrigin(this.origin)) {
                return {
                  kind: 'block',
                  reason: `Off-origin external link click blocked (${targetUrl.origin})`,
                }
              }
            } catch {
              // ignore malformed URL inside hint/hrefPath
            }
          }
        }
        const isDestructiveLabel = isDestructiveText(el.name)
        const inDestructiveDialog =
          obs.dialogs.some((d) => isDestructiveText(d.title)) &&
          /\b(yes|confirm|ok|proceed|continue)\b/i.test(el.name)
        const destructiveByItem =
          itemIsDestructive && ['button', 'submit', 'link'].includes(el.role)

        if (isDestructiveLabel || inDestructiveDialog || destructiveByItem) {
          return this.gateDestructive(el.name || targetId, item)
        }
      } else if (a.type === 'select') {
        if (isDestructiveText(a.option) || isDestructiveText(el.name)) {
          return this.gateDestructive(a.option || el.name || targetId, item)
        }
      } else if (a.type === 'check') {
        if (isDestructiveText(el.name)) {
          return this.gateDestructive(el.name || targetId, item)
        }
      } else if (a.type === 'press' && a.key.toLowerCase() === 'enter') {
        if (isDestructiveText(el.name) || itemIsDestructive) {
          return this.gateDestructive(el.name || targetId, item)
        }
      }
    }

    return { kind: 'allow' }
  }
}
