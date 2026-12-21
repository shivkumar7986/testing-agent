// Express routes for listing tracked issues, generating verification task drafts, and updating issue status.
// Mounted at /issues under the API router (/api/v1/issues).
import { Router } from 'express'
import { UpdateTrackedIssueSchema } from '@testing-agent/shared'
import { requireAuth } from '../../middleware/auth'
import { validateBody } from '../../middleware/validate'
import {
  getIssueTaskDraft,
  listTrackedIssues,
  updateTrackedIssueStatus,
} from './issues.service'

// --- Router Setup ---

export const issuesRouter = Router()
issuesRouter.use(requireAuth)

// --- Routes ---

// Lists tracked issues filtered by optional websiteId, taskId, and status query parameters.
issuesRouter.get('/', async (req, res, next) => {
  try {
    const issues = await listTrackedIssues({
      websiteId: typeof req.query.websiteId === 'string' ? req.query.websiteId : undefined,
      taskId: typeof req.query.taskId === 'string' ? req.query.taskId : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
    })
    res.json({ data: issues })
  } catch (err) {
    next(err)
  }
})

// Returns a pre-filled verification task draft derived from the specified tracked issue.
issuesRouter.get('/:id/task-draft', async (req, res, next) => {
  try {
    const draft = await getIssueTaskDraft(String(req.params.id))
    res.json({ data: draft })
  } catch (err) {
    next(err)
  }
})

// Updates a tracked issue status ('open' | 'ignored') with Zod body validation.
issuesRouter.patch('/:id', validateBody(UpdateTrackedIssueSchema), async (req, res, next) => {
  try {
    const updated = await updateTrackedIssueStatus(String(req.params.id), req.body.status)
    res.json({ data: updated })
  } catch (err) {
    next(err)
  }
})
