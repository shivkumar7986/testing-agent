// SSRF and private-network URL validator run before launching or inspecting a target website.
// Edit this file when updating allowed URL schemes or blocked private/loopback IP ranges.
import { lookup } from 'node:dns/promises'
import net from 'node:net'

// --- Constants ---

// RFC1918, loopback, link-local, 0.0.0.0/8, and IPv6 loopback/ULA/link-local ranges blocked by default
const PRIVATE_IP_PATTERNS = [
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^0\./,
  /^::1$/,
  /^::ffff:127\./i,
  /^fc|^fd/i,
  /^fe80/i,
]

// --- Types ---

/** Error (`code = 'UNSAFE_TARGET'`) thrown when a URL is malformed, uses a disallowed scheme, or resolves to a private network. */
export class UnsafeTargetError extends Error {
  readonly code = 'UNSAFE_TARGET'

  constructor(message: string) {
    super(message)
    this.name = 'UnsafeTargetError'
  }
}

// --- Main Flow ---

/** Validates that `raw` is an http(s) URL and does not resolve to private/loopback IPs unless `allowPrivate` is true. */
export async function assertSafeTarget(
  raw: string,
  { allowPrivate = false }: { allowPrivate?: boolean } = {}
): Promise<URL> {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new UnsafeTargetError(`Invalid URL: "${raw}"`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new UnsafeTargetError('Only http(s) URLs are allowed')
  }
  if (allowPrivate) return u

  // Strip IPv6 brackets before checking raw IPs or resolving all DNS A/AAAA records
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true })
  if (addrs.some((a) => PRIVATE_IP_PATTERNS.some((rx) => rx.test(a.address)))) {
    throw new UnsafeTargetError(`Target "${u.hostname}" resolves to a private or loopback address`)
  }
  return u
}

