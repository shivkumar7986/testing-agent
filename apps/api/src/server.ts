import http from 'node:http'
import { createApp } from './app'
import { env } from './config/env'
import { initSocket } from './realtime/socket'
import { startEventBridge } from './realtime/eventBridge'
import { logger } from './utils/logger'
import { recoverStaleWork } from './queues/producers'

const app = createApp()
const server = http.createServer(app)
const io = initSocket(server)

startEventBridge(io)
void recoverStaleWork()

server.listen(env.PORT, () => {
    logger.info({ port: env.PORT }, 'API server listening')
})