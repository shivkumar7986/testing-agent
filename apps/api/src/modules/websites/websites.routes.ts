import { Router } from 'express'
import { CreateWebsiteSchema, UpdateWebsiteSchema } from '@testing-agent/shared'
import { requireAuth } from '../../middleware/auth'
import { requireRole } from '../../middleware/requireRole'
import { validateBody } from '../../middleware/validate'
import { websitesService } from './websites.service'

export const websitesRouter = Router()
websitesRouter.use(requireAuth)

websitesRouter.get('/', async (req, res, next) => {
  try {
    const data = await websitesService.list({
      environment: req.query.environment as string | undefined,
      status: req.query.status as string | undefined,
      search: req.query.search as string | undefined,
    })
    res.json({ data })
  } catch (err) {
    next(err)
  }
})

websitesRouter.get('/:id', async (req, res, next) => {
  try {
    res.json({ data: await websitesService.getById(req.params.id) })
  } catch (err) {
    next(err)
  }
})

websitesRouter.post('/', requireRole('admin', 'qa_lead'), validateBody(CreateWebsiteSchema), async (req, res, next) => {
  try {
    res.status(201).json({ data: await websitesService.create(req.body, req.user!) })
  } catch (err) {
    next(err)
  }
})

websitesRouter.patch('/:id', requireRole('admin', 'qa_lead'), validateBody(UpdateWebsiteSchema), async (req, res, next) => {
  try {
    res.json({ data: await websitesService.update(String(req.params.id), req.body, req.user!) })
  } catch (err) {
    next(err)
  }
})

websitesRouter.post('/:id/archive', requireRole('admin', 'qa_lead'), async (req, res, next) => {
  try {
    res.json({ data: await websitesService.update(String(req.params.id), { status: 'archived' }, req.user!) })
  } catch (err) {
    next(err)
  }
})

websitesRouter.post('/:id/restore', requireRole('admin', 'qa_lead'), async (req, res, next) => {
  try {
    res.json({ data: await websitesService.update(String(req.params.id), { status: 'active' }, req.user!) })
  } catch (err) {
    next(err)
  }
})

websitesRouter.delete('/:id', requireRole('admin', 'qa_lead'), async (req, res, next) => {
  try {
    res.json({ data: await websitesService.remove(String(req.params.id), req.user!) })
  } catch (err) {
    next(err)
  }
})

