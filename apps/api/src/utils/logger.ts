import fs from 'node:fs'
import path from 'node:path'
import pino from 'pino'
import { env } from '../config/env'

const logDir = path.resolve(__dirname, '../../../../logs')
fs.mkdirSync(logDir, { recursive: true })
const logFile = path.join(logDir, 'api.log')

function formatLine(level: string, obj: any, msg?: string): string {
  const time = new Date().toLocaleTimeString('en-GB', { hour12: false })
  if (typeof obj === 'string') {
    return `[${time}] ${level.toUpperCase()} ${obj}`
  }
  const errMsg = obj?.err?.message || obj?.message || ''
  const errStack = obj?.err?.stack ? `\n${obj.err.stack.split('\n').slice(0, 4).join('\n')}` : ''
  const meta = Object.entries(obj || {})
    .filter(([k]) => k !== 'err' && k !== 'level' && k !== 'time' && k !== 'pid' && k !== 'hostname')
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' ')
  return `[${time}] ${level.toUpperCase()} ${msg || ''} ${meta} ${errMsg}${errStack}`.trim()
}

function writeLog(level: string, objOrMsg: any, msg?: string) {
  const line = formatLine(level, objOrMsg, msg)
  if (level === 'error') console.error(line)
  else console.log(line)
  fs.appendFile(logFile, `${line}\n`, () => {})
}

export const logger =
  env.NODE_ENV === 'production'
    ? pino({
        level: 'info',
        redact: {
          paths: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.apiKey'],
          censor: '[REDACTED]',
        },
      })
    : {
        info: (objOrMsg: any, msg?: string) => writeLog('info', objOrMsg, msg),
        warn: (objOrMsg: any, msg?: string) => writeLog('warn', objOrMsg, msg),
        error: (objOrMsg: any, msg?: string) => writeLog('error', objOrMsg, msg),
        debug: (objOrMsg: any, msg?: string) => writeLog('debug', objOrMsg, msg),
      }
