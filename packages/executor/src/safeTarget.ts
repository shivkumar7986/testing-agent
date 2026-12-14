/**
 * @file SSRF and Private Network Target URL Guard
 *
 * **Purpose:**
 * Validates target website URLs before browser launch or network inspection, rejecting invalid schemes
 * and hostnames that resolve to loopback, link-local, or RFC1918/ULA private IP ranges unless explicitly permitted.
 *
 * **Key Contents:**
 * - `PRIVATE_IP_PATTERNS` (internal): IPv4 and IPv6 private/loopback/link-local regular expressions.
 * - `UnsafeTargetError`: Typed error (`code = 'UNSAFE_TARGET'`) thrown when a URL fails validation.
 * - `assertSafeTarget`: Parses the URL, verifies `http:`/`https:`, resolves DNS records, and blocks private addresses when `allowPrivate` is `false`.
 *
 * **How It Works:**
 * `apps/api` and executor entrypoints invoke `assertSafeTarget(url, { allowPrivate })` prior to navigating or
 * inspecting a target website, preventing server-side request forgery against internal infrastructure.
 */
import { lookup } from 'node:dns/promises'
import net from 'node:net'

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

/** Typed error (`code: 'UNSAFE_TARGET'`) thrown when a target URL is malformed, uses a disallowed protocol, or resolves to a private network. */
export class UnsafeTargetError extends Error {
  readonly code = 'UNSAFE_TARGET'

  /**
   * Constructs an `UnsafeTargetError` with `name = 'UnsafeTargetError'`.
   *
   * @param message - Explanation of why the target URL was rejected.
   */
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeTargetError'
  }
}

/**
 * Validates that `raw` is a well-formed `http:`/`https:` URL and does not resolve to private or loopback IP addresses unless `allowPrivate` is `true`.
 *
 * **Working:**
 * 1. Parses `raw` via `new URL(raw)`, throwing `UnsafeTargetError` if invalid.
 * 2. Rejects any protocol other than `'http:'` or `'https:'`.
 * 3. Returns `u` immediately if `allowPrivate` is `true`.
 * 4. Checks the raw IP (if `net.isIP(host)`) or all DNS `lookup(host, { all: true })` results against `PRIVATE_IP_PATTERNS`, throwing `UnsafeTargetError` if any address matches.
 *
 * @param raw - Candidate URL string to validate.
 * @param opts - Optional flags (`allowPrivate`, defaulting to `false`).
 * @returns Validated `URL` instance.
 */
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

  const host = u.hostname.replace(/^\[|\]$/g, '')
  const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true })
  if (addrs.some((a) => PRIVATE_IP_PATTERNS.some((rx) => rx.test(a.address)))) {
    throw new UnsafeTargetError(`Target "${u.hostname}" resolves to a private or loopback address`)
  }
  return u
}

