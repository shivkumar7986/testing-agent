// Enforces a strict origin allowlist for Express CORS and Socket.IO handshakes.
// Exports `isAllowedWebOrigin` validating normalized protocol, hostname, and effective port.
import { env } from '../config/env'

// --- Helpers ---

// Normalizes an HTTP/HTTPS origin into `protocol//hostname:effectivePort` or returns null if invalid.
function normalizeOrigin(rawOrigin: string): string | null {
  const trimmed = rawOrigin.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return null
    }
    const protocol = parsed.protocol.toLowerCase()
    const hostname = parsed.hostname.toLowerCase()
    const effectivePort = parsed.port || (protocol === 'https:' ? '443' : '80')
    return `${protocol}//${hostname}:${effectivePort}`
  } catch {
    return null
  }
}

// Collects all normalized origins from WEB_ORIGIN and optional comma-separated ALLOWED_ORIGINS.
function getAllowedOrigins(): Set<string> {
  const allowed = new Set<string>()
  const primary = normalizeOrigin(env.WEB_ORIGIN)
  if (primary) allowed.add(primary)

  if (!env.ALLOWED_ORIGINS) return allowed
  for (const entry of env.ALLOWED_ORIGINS.split(',')) {
    const normalized = normalizeOrigin(entry)
    if (normalized) allowed.add(normalized)
  }
  return allowed
}

// --- Public API ---

// Permits non-browser requests without an Origin header or exact normalized allowlist matches.
export function isAllowedWebOrigin(origin?: string): boolean {
  if (!origin) return true
  const normalized = normalizeOrigin(origin)
  if (!normalized) return false
  return getAllowedOrigins().has(normalized)
}
