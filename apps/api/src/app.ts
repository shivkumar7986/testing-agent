import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import cookieParser from 'cookie-parser'
import { env } from './config/env'
import { requestId } from './middleware/requestId'
import { errorHandler } from './middleware/errorHandler'
import { apiRouter } from './routes'

export function createApp() {
    const app = express()
    app.use(helmet())
    app.use(cors({ origin: env.WEB_ORIGIN, credentials: true }))
    app.use(express.json({ limit: '2mb' }))
    app.use(cookieParser())
    app.use(requestId)

    app.get('/health', (_req, res) => res.json({ ok: true }))
    app.get('/api/v1/screenshots/:runDir/:filename', (req, res) => {
        const safeDir = path.basename(req.params.runDir)
        const safeName = path.basename(req.params.filename)
        if (
            safeDir !== req.params.runDir ||
            safeName !== req.params.filename ||
            !/^[a-zA-Z0-9._-]+$/.test(safeDir) ||
            !/^[a-zA-Z0-9._@-]+\.png$/.test(safeName)
        ) {
            res.status(400).json({ error: { code: 'INVALID_FILENAME', message: 'Invalid screenshot path' } })
            return
        }
        const fullPath = path.join('/tmp/sentinel-shots', safeDir, safeName)
        if (!fs.existsSync(fullPath)) {
            res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Screenshot not found' } })
            return
        }
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
        res.sendFile(fullPath)
    })
    app.get('/api/v1/videos/:runDir/:filename', (req, res) => {
        const safeDir = path.basename(req.params.runDir)
        const safeName = path.basename(req.params.filename)
        if (
            safeDir !== req.params.runDir ||
            safeName !== req.params.filename ||
            !/^[a-zA-Z0-9._-]+$/.test(safeDir) ||
            !/^[a-zA-Z0-9._@-]+\.webm$/.test(safeName)
        ) {
            res.status(400).json({ error: { code: 'INVALID_FILENAME', message: 'Invalid video path' } })
            return
        }
        const shotRoot = process.env.SCREENSHOT_DIR || '/tmp/sentinel-shots'
        const fullPath = path.join(shotRoot, safeDir, safeName)
        if (!fs.existsSync(fullPath)) {
            res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Video not found' } })
            return
        }
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
        res.setHeader('Content-Type', 'video/webm')
        if (req.query.download === '1') {
            res.setHeader('Content-Disposition', `attachment; filename="run-${safeDir}.webm"`)
        }
        res.sendFile(fullPath)
    })
    app.get('/api/v1/screenshots/:filename', (req, res) => {
        const safeName = path.basename(req.params.filename)
        if (safeName !== req.params.filename || !/^[a-zA-Z0-9._-]+\.png$/.test(safeName)) {
            res.status(400).json({ error: { code: 'INVALID_FILENAME', message: 'Invalid screenshot filename' } })
            return
        }
        const fullPath = path.join('/tmp/sentinel-shots', safeName)
        if (!fs.existsSync(fullPath)) {
            res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Screenshot not found' } })
            return
        }
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
        res.sendFile(fullPath)
    })
    app.get('/api/v1/videos/:runDir/:filename', (req, res) => {
        const safeDir = path.basename(req.params.runDir)
        const safeName = path.basename(req.params.filename)
        if (
            safeDir !== req.params.runDir ||
            safeName !== req.params.filename ||
            !/^[a-zA-Z0-9._-]+$/.test(safeDir) ||
            !/^[a-zA-Z0-9._@-]+\.webm$/.test(safeName)
        ) {
            res.status(400).json({ error: { code: 'INVALID_FILENAME', message: 'Invalid video path' } })
            return
        }
        const shotRoot = process.env.SCREENSHOT_DIR || '/tmp/sentinel-shots'
        const fullPath = path.join(shotRoot, safeDir, safeName)
        if (!fs.existsSync(fullPath)) {
            res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Video not found' } })
            return
        }
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
        res.setHeader('Content-Type', 'video/webm')
        if (req.query.download === '1') {
            res.setHeader('Content-Disposition', `attachment; filename="run-${safeDir}.webm"`)
        }
        res.sendFile(fullPath)
    })
    app.use('/api/v1', apiRouter)
    app.use(errorHandler)
    return app
}