import pino from 'pino'

const logger = pino({ level: 'info' })
logger.info('Standalone worker is unused; autonomous runs are orchestrated by the API')
