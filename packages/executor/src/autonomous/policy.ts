import type { AgentAction, ChecklistItem, SafetyConfig, TestScope } from '@testing-agent/shared'
import type { Observation } from './observe'

export type PolicyVerdict =
  | { kind: 'allow' }
  | { kind: 'block'; reason: string }

const DESTRUCTIVE = /\b(delete|remove|destroy|deactivate|deactive|archive|revoke|reset|purge|terminate|log ?out|sign ?out)\b/i

export class ActionPolicy {
  constructor(
    private cfg: SafetyConfig,
    private scope: TestScope,
    private origin: string
  ) {}

  check(a: AgentAction, obs: Observation, item?: ChecklistItem): PolicyVerdict {
    if (a.type === 'finish' || a.type === 'goBack' || a.type === 'scroll') {
      return { kind: 'allow' }
    }

    if (a.type === 'navigate') {
      try {
        const u = new URL(a.path, obs.url)
        if (u.origin !== this.origin) {
          return { kind: 'block', reason: `Off-origin navigation blocked (${u.origin})` }
        }
        const inScope = this.scope.pathPrefixes.some((p) => u.pathname.includes(p.replace(/\/+$/, '')))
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
        const isDestructiveLabel = DESTRUCTIVE.test(el.name)
        const inDestructiveDialog =
          obs.dialogs.some((d) => DESTRUCTIVE.test(d.title)) &&
          /\b(yes|confirm|ok|proceed|continue)\b/i.test(el.name)

        if ((isDestructiveLabel || inDestructiveDialog) && !this.cfg.allowDestructive) {
          const explicitlyAllowed =
            item?.risk === 'destructive' ||
            (item && this.cfg.allowedDestructive.includes(item.id))
          if (!explicitlyAllowed) {
            return {
              kind: 'block',
              reason: `Destructive action "${el.name}" blocked (not explicitly approved in checklist)`,
            }
          }
        }
      }
    }

    // Both production and staging allow all non-destructive actions (including form submits, edits, filters).
    return { kind: 'allow' }
  }
}

