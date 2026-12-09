import type { AgentAction, ChecklistItem, SafetyConfig, TestScope } from '@testing-agent/shared'
import type { Observation } from './observe'

export type PolicyVerdict =
  | { kind: 'allow' }
  | { kind: 'block'; reason: string }
  | { kind: 'needs_approval'; reason: string }

const DESTRUCTIVE =
  /\b(delete|remove|destroy|deactivate|deactive|archive|revoke|reset|purge|terminate|log ?out|sign ?out)\b/i
const BENIGN_RESET_RE =
  /\breset\s+(?:filters?|search|form|view|sorting|sort|selection|fields?|table|zoom|layout|password)\b/i

function isDestructiveText(s: string): boolean {
  return DESTRUCTIVE.test(s.replace(BENIGN_RESET_RE, ''))
}

function normOrigin(raw: string): string {
  const u = new URL(raw)
  return `${u.protocol}//${u.host.replace(/^www\./i, '').replace(/^127\.0\.0\.1/, 'localhost').toLowerCase()}`
}

export class ActionPolicy {
  constructor(
    private cfg: SafetyConfig,
    private scope: TestScope,
    private origin: string,
    private loginPath?: string,
    private formValidation: 'auto' | 'always' | 'off' = 'auto'
  ) {}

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

    if (a.type === 'navigate') {
      try {
        const u = new URL(a.path, obs.url)
        if (normOrigin(u.origin) !== normOrigin(this.origin)) {
          return { kind: 'block', reason: `Off-origin navigation blocked (${u.origin})` }
        }
        const normTarget = u.pathname.replace(/\/+$/, '') || '/'
        const normLogin = this.loginPath ? this.loginPath.replace(/\/+$/, '') : undefined
        const isLoginRoute = Boolean(normLogin && normTarget === normLogin)
        const allowsAll = this.scope.pathPrefixes.some((p) => p.trim() === '/')
        const inScope =
          allowsAll ||
          isLoginRoute ||
          this.scope.pathPrefixes.some((p) => {
            const clean = p.replace(/\/+$/, '')
            return clean ? normTarget.startsWith(clean) || normTarget.includes(clean) : true
          })
        if (!inScope) {
          return { kind: 'block', reason: `Navigation "${u.pathname}" left allowed scope` }
        }
      } catch {
        return { kind: 'block', reason: `Invalid navigate path "${a.path}"` }
      }
      return { kind: 'allow' }
    }

    const targetId = a.type === 'standardChecks' ? a.formAgentId : a.agentId
    if (targetId) {
      const el = obs.elements.find((e) => e.id === targetId)
      if (!el && a.type !== 'standardChecks') {
        return { kind: 'block', reason: `Unknown agentId "${targetId}"` }
      }
      if (a.type === 'fill') {
        const hasVal = a.value !== undefined
        const hasRef = a.valueRef !== undefined
        if (hasVal === hasRef) {
          return { kind: 'block', reason: 'fill action must provide exactly one of value or valueRef' }
        }
      }
      if (el && a.type === 'click') {
        if (el.role === 'link') {
          const urlMatch = (el.actionHint || '').match(/https?:\/\/[^\s"'<>]+/i)
          if (urlMatch) {
            try {
              const targetUrl = new URL(urlMatch[0])
              if (normOrigin(targetUrl.origin) !== normOrigin(this.origin)) {
                return {
                  kind: 'block',
                  reason: `Off-origin external link click blocked (${targetUrl.origin})`,
                }
              }
            } catch {
              // ignore malformed URL inside hint
            }
          }
        }
        const isDestructiveLabel =
          isDestructiveText(el.name) || isDestructiveText(el.actionHint || '')
        const inDestructiveDialog =
          obs.dialogs.some((d) => isDestructiveText(d.title)) &&
          /\b(yes|confirm|ok|proceed|continue)\b/i.test(el.name)

        const mode = this.cfg.allowDestructive ? 'allow' : (this.cfg.destructiveMode ?? 'ask_approval')
        if ((isDestructiveLabel || inDestructiveDialog) && mode !== 'allow') {
          const explicitlyAllowed = Boolean(item && this.cfg.allowedDestructive.includes(item.id))
          if (!explicitlyAllowed) {
            const label = el.name || el.actionHint || targetId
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
        }
      }
    }

    return { kind: 'allow' }
  }
}
