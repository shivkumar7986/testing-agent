import { env } from '../config/env'

export function isAllowedWebOrigin(origin?: string): boolean {
  if (!origin) return true
  if (origin === env.WEB_ORIGIN) return true
  try {
    const reqUrl = new URL(origin)
    const configured = new URL(env.WEB_ORIGIN)
    const allowedPort = configured.port || (configured.protocol === 'https:' ? '443' : '80')
    const reqPort = reqUrl.port || (reqUrl.protocol === 'https:' ? '443' : '80')
    if (reqPort === allowedPort && (reqUrl.protocol === 'http:' || reqUrl.protocol === 'https:')) {
      return true
    }
  } catch {
    return false
  }
  return false
}
