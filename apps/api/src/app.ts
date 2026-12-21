// Express application factory configuring security headers, CORS, protected media routes, and API router.
// Exports `createApp`.
import fs from 'node:fs'
import path from 'node:path'
import express, { type Response } from 'express'
import cors from 'cors'
import helmet from 'helmet'
import cookieParser from 'cookie-parser'
import { isAllowedWebOrigin } from './config/cors'
import { requireMediaAuth } from './middleware/auth'
import { requestId } from './middleware/requestId'
import { errorHandler } from './middleware/errorHandler'
import { apiRouter } from './routes'

// --- Types & Constants ---

const SAFE_DIR_RE = /^[a-zA-Z0-9._-]+$/
const SAFE_SHOT_RE = /^[a-zA-Z0-9._@-]+\.png$/
const SAFE_FLAT_SHOT_RE = /^[a-zA-Z0-9._-]+\.png$/
const SAFE_VIDEO_RE = /^[a-zA-Z0-9._@-]+\.webm$/

// --- Helpers ---

// Resolves a validated media file path inside `shotRoot` and returns null on traversal or invalid names.
function resolveMediaPath(
  shotRoot: string,
  segments: { runDir?: string; filename: string },
  filenamePattern: RegExp
): { fullPath: string; safeDir?: string } | null {
  const safeName = path.basename(segments.filename)
  if (safeName !== segments.filename || !filenamePattern.test(safeName)) {
    return null
  }

  let fullPath: string
  let safeDir: string | undefined
  if (segments.runDir !== undefined) {
    safeDir = path.basename(segments.runDir)
    if (safeDir !== segments.runDir || !SAFE_DIR_RE.test(safeDir)) {
      return null
    }
    fullPath = path.join(shotRoot, safeDir, safeName)
  } else {
    fullPath = path.join(shotRoot, safeName)
  }

  const rootPrefix = shotRoot.endsWith(path.sep) ? shotRoot : `${shotRoot}${path.sep}`
  if (!fullPath.startsWith(rootPrefix)) {
    return null
  }
  return { fullPath, safeDir }
}

// Sends a protected media artifact with private caching headers.
function sendMediaFile(
  res: Response,
  fullPath: string,
  notFoundMessage: string,
  extraHeaders?: Record<string, string>
) {
  if (!fs.existsSync(fullPath)) {
    console.warn('[media] file not found:', fullPath)
    res.status(404).json({ error: { code: 'NOT_FOUND', message: notFoundMessage } })
    return
  }
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
  res.setHeader('Cache-Control', 'private, max-age=3600')
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value)
    }
  }
  res.sendFile(fullPath)
}

// --- App Factory ---

// Creates and configures the Express application instance.
export function createApp() {
  const app = express()
  const shotRoot = path.resolve(process.env.SCREENSHOT_DIR || '/tmp/sentinel-shots')

  app.use(helmet())
  app.use(
    cors({
      origin: (origin, cb) => cb(null, isAllowedWebOrigin(origin)),
      credentials: true,
    })
  )
  app.use(express.json({ limit: '2mb' }))
  app.use(cookieParser())
  app.use(requestId)

  app.get('/health', (_req, res) => res.json({ ok: true }))

  app.get('/api/v1/screenshots/:runDir/:filename', requireMediaAuth, (req, res) => {
    const resolved = resolveMediaPath(
      shotRoot,
      {
        runDir: typeof req.params.runDir === 'string' ? req.params.runDir : '',
        filename: typeof req.params.filename === 'string' ? req.params.filename : '',
      },
      SAFE_SHOT_RE
    )
    if (!resolved) {
      res.status(400).json({ error: { code: 'INVALID_FILENAME', message: 'Invalid screenshot path' } })
      return
    }
    sendMediaFile(res, resolved.fullPath, 'Screenshot not found')
  })

  app.get('/api/v1/videos/:runDir/:filename', requireMediaAuth, (req, res) => {
    const resolved = resolveMediaPath(
      shotRoot,
      {
        runDir: typeof req.params.runDir === 'string' ? req.params.runDir : '',
        filename: typeof req.params.filename === 'string' ? req.params.filename : '',
      },
      SAFE_VIDEO_RE
    )
    if (!resolved || !resolved.safeDir) {
      res.status(400).json({ error: { code: 'INVALID_FILENAME', message: 'Invalid video path' } })
      return
    }
    const headers: Record<string, string> = { 'Content-Type': 'video/webm' }
    if (req.query.download === '1') {
      headers['Content-Disposition'] = `attachment; filename="run-${resolved.safeDir}.webm"`
    }
    sendMediaFile(res, resolved.fullPath, 'Video not found', headers)
  })

  app.get('/api/v1/screenshots/:filename', requireMediaAuth, (req, res) => {
    const resolved = resolveMediaPath(
      shotRoot,
      { filename: typeof req.params.filename === 'string' ? req.params.filename : '' },
      SAFE_FLAT_SHOT_RE
    )
    if (!resolved) {
      res.status(400).json({ error: { code: 'INVALID_FILENAME', message: 'Invalid screenshot filename' } })
      return
    }
    sendMediaFile(res, resolved.fullPath, 'Screenshot not found')
  })

  app.use('/api/v1', apiRouter)
  app.use(errorHandler)
  return app
}
