import { Router } from 'express'
import { authRouter } from './modules/auth/auth.routes'
import { usersRouter } from './modules/users/users.routes'
import { websitesRouter } from './modules/websites/websites.routes'
import { configsRouter } from './modules/configs/configs.routes'
import { tasksRouter } from './modules/tasks/tasks.routes'
import { runsRouter } from './modules/runs/runs.routes'
import { reportsRouter } from './modules/reports/reports.routes'
import { issuesRouter } from './modules/issues/issues.routes'
import { providersRouter } from './modules/providers/providers.routes'
import { dashboardRouter } from './modules/dashboard/dashboard.routes'
import { miscRouter } from './modules/misc/misc.routes'

export const apiRouter = Router()

apiRouter.use('/auth', authRouter)
apiRouter.use('/users', usersRouter)
apiRouter.use('/websites', websitesRouter)
apiRouter.use('/', configsRouter)
apiRouter.use('/tasks', tasksRouter)
apiRouter.use('/', runsRouter)
apiRouter.use('/', reportsRouter)
apiRouter.use('/issues', issuesRouter)
apiRouter.use('/providers', providersRouter)
apiRouter.use('/dashboard', dashboardRouter)
apiRouter.use('/', miscRouter)
