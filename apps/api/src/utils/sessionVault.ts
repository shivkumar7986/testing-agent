import fs from 'node:fs'
import path from 'node:path'
import { encryptSecret, decryptSecret } from './crypto'

const SESSION_DIR = process.env.SESSION_DIR || '/tmp/sentinel-sessions'

function safePart(v: string): string {
  return (v || 'default').replace(/[^a-z0-9_-]/gi, '_')
}

function sessionFilePath(websiteId: string, roleSlug: string): string {
  return path.join(SESSION_DIR, `${safePart(websiteId)}__${safePart(roleSlug)}.enc`)
}

export function loadSavedSession(websiteId: string, roleSlug: string): any | undefined {
  try {
    const file = sessionFilePath(websiteId, roleSlug)
    if (!fs.existsSync(file)) return undefined
    const encrypted = fs.readFileSync(file, 'utf8')
    const raw = decryptSecret(encrypted)
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export function saveSessionState(websiteId: string, roleSlug: string, state: any): void {
  if (!state) return
  try {
    fs.mkdirSync(SESSION_DIR, { recursive: true })
    const file = sessionFilePath(websiteId, roleSlug)
    const encrypted = encryptSecret(JSON.stringify(state))
    fs.writeFileSync(file, encrypted, 'utf8')
  } catch {
    // Non-fatal: session caching failure must never break plan generation or runs
  }
}

