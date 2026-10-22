import log from 'electron-log/main'

log.initialize()
log.transports.file.level = 'info'
log.transports.console.level = 'debug'
log.transports.file.maxSize = 8 * 1024 * 1024

export const logger = log
export const mainLog = log.scope('main')
export const engineLog = log.scope('engine')
export const browserLog = log.scope('browser')
export const dbLog = log.scope('db')
