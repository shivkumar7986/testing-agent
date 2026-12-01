import { formatDistanceToNow, format } from 'date-fns'

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const m = Math.floor(ms / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  return `${m}m ${s}s`
}

export function formatTimestamp(date: string | Date): string {
  return format(new Date(date), 'HH:mm:ss.SSS')
}

export function formatDate(date: string | Date): string {
  return format(new Date(date), 'MMM d, yyyy')
}

export function formatRelative(date: string | Date): string {
  return formatDistanceToNow(new Date(date), { addSuffix: true })
}

export function formatPassRate(passed: number, total: number): string {
  if (total === 0) return '—'
  return `${((passed / total) * 100).toFixed(1)}%`
}

export function humanizeCssSelector(raw: string): string {
  const first = raw.split(',')[0].trim()
  const lower = first.toLowerCase()

  const attrMatch = first.match(/\[(?:name|aria-label|placeholder|title|data-testid)=["']([^"']+)["']\]/i)
  if (attrMatch) {
    const label = attrMatch[1].replace(/[_-]+/g, ' ').trim()
    if (/^(button|btn)|prev|next|close|submit/i.test(lower)) return `${label} button`
    if (lower.startsWith('select')) return `${label} dropdown`
    return `${label} field`
  }

  if (/prev|chevron-left/.test(lower)) return 'Previous button'
  if (/next|chevron-right/.test(lower)) return 'Next button'
  if (/timegridweek|week-view/.test(lower)) return 'Calendar week view'
  if (/timegridday|day-view/.test(lower)) return 'Calendar day view'
  if (/fc-view|calendar/.test(lower) && !/filter/.test(lower)) return 'Calendar view'
  if (/add-event|add-button|fa-plus/.test(lower)) return 'Add button'
  if (/filter-dropdown|filter-menu/.test(lower)) return 'Filter menu'
  if (/filter/.test(lower)) return 'Filter button'
  if (/year-dropdown|year/.test(lower)) return 'Year dropdown'
  if (/modal.*close|data-dismiss/.test(lower)) return 'Close modal button'
  if (/\.modal/.test(lower)) return 'Popup modal'
  if (/fa-bell|bell/.test(lower)) return 'Notification bell button'
  if (/fa-th|launcher|grid/.test(lower)) return 'App launcher button'
  if (/ul ul|sub-menu|submenu|nav-second-level|treeview-menu|aria-expanded|data-state="open"/i.test(lower)) return 'Submenu items'
  if (/dropdown-menu/.test(lower)) return 'Dropdown menu'

  const cleaned = first
    .replace(/^(button|input|select|textarea|div|span|a|i)\b/i, '')
    .replace(/[#.[\]="']/g, ' ')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return 'page element'
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1)
}

export function friendlyTarget(loc: any): string {
  const primary = loc?.primary || loc
  const val = String(primary?.value ?? '').trim()
  if (!val) return 'page element'
  if (primary.strategy === 'role') return primary.name?.trim() ? `"${primary.name.trim()}" ${val}` : val
  if (primary.strategy === 'label') return `"${val}" field`
  if (primary.strategy === 'placeholder') return `"${val}" field`
  if (primary.strategy === 'text') return `"${val}"`
  return humanizeCssSelector(val)
}

export function friendlyValue(val?: string): string {
  if (!val) return ''
  if (val.includes('{{secret:')) return val.replace(/\{\{secret:([^}]+)\}\}/g, '[$1]')
  if (val.length > 45) return `${val.slice(0, 45)}…`
  return `"${val}"`
}

export function formatStepDetails(s: any): {
  opLabel: string
  opTone: string
  actionText: string
  expectText: string
  mutates: boolean
} {
  const t = typeof s?.target === 'object' && s.target ? s.target : {}
  const op = t.op || s?.op || 'none'
  const val = t.value ?? s?.value
  const loc = t.locator || s?.target?.locator
  const exp = (typeof s?.expected === 'object' && s.expected) || s?.expect || {}

  let opLabel = 'Check'
  let actionText = ''

  if (op === 'goto') {
    opLabel = 'Navigate'
    actionText = `Open ${val || '/'}`
  } else if (op === 'fill') {
    opLabel = 'Input'
    const tgt = friendlyTarget(loc)
    actionText = tgt.toLowerCase().includes('dropdown')
      ? `Select ${friendlyValue(val)} in ${tgt}`
      : `Enter ${friendlyValue(val)} into ${tgt}`
  } else if (op === 'click') {
    opLabel = 'Click'
    actionText = `Click ${friendlyTarget(loc)}`
  }

  let expectText = ''
  if (exp.type === 'route_check') {
    expectText = `Page loads ${exp.path || '/'} (HTTP ${exp.status || 200})`
  } else if (exp.type === 'redirect') {
    expectText = `Redirects to ${exp.toPath || '/'}`
  } else if (exp.type === 'heading') {
    expectText = `Heading "${exp.text}" is visible`
  } else if (exp.type === 'content_rule') {
    const tgt = friendlyTarget(exp.target)
    if (exp.predicate === 'text_contains') {
      expectText = exp.value ? `${tgt} contains "${exp.value}"` : `${tgt} is displayed`
    } else {
      expectText = `${tgt} is ${exp.predicate || 'visible'}`
    }
  }

  return {
    opLabel,
    opTone: 'bg-[var(--hover-subtle)] text-[var(--text-muted)] border border-[var(--border)]',
    actionText,
    expectText,
    mutates: Boolean(t.mutates || s?.mutates),
  }
}

