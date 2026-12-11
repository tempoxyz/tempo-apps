import { env } from 'cloudflare:workers'
import { createHandler } from './handler'

export { KeyCoordinator } from './coordinator'

export default createHandler(env)
