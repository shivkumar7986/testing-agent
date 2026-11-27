import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../../middleware/auth'
import { requireRole } from '../../middleware/requireRole'
import { validateBody } from '../../middleware/validate'
import { configsService } from './configs.service'

const CredentialBody = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
})

export const configsRouter = Router()
configsRouter.use(requireAuth)

configsRouter.get('/websites/:id/config', async (req, res, next) => {
  try {
    res.json({ data: await configsService.getCurrentConfig(req.params.id) })
  } catch (err) {
    next(err)
  }
})

configsRouter.put('/websites/:id/config', requireRole('admin', 'qa_lead'), async (req, res, next) => {
  try {
    res.json({ data: await configsService.saveNewVersion(String(req.params.id), req.body, req.user!) })
  } catch (err) {
    next(err)
  }
})

configsRouter.put(
  '/websites/:id/credentials/:roleId',
  requireRole('admin'),
  validateBody(CredentialBody),
  async (req, res, next) => {
    try {
      res.json({
        data: await configsService.upsertCredential(
          String(req.params.id),
          String(req.params.roleId),
          req.body.username,
          req.body.password,
          req.user!
        ),
      })
    } catch (err) {
      next(err)
    }
  }
)

configsRouter.delete('/websites/:id/credentials/:roleId', requireRole('admin'), async (req, res, next) => {
  try {
    res.json({ data: await configsService.deleteCredential(String(req.params.id), String(req.params.roleId), req.user!) })
  } catch (err) {
    next(err)
  }
})

