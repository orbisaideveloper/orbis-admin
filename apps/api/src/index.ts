import { registerDailyLedgerWebGrants } from './routes/daily-ledger-web-grants.js'
import { registerCustomerObservability } from './routes/customer-observability.js'
import { registerCustomerVerification } from './routes/customer-verification.js'
import { registerCustomerDirectory } from './routes/customer-directory.js'
import { registerCustomerRoutes } from './routes/customer.js'
import fastifyStatic from '@fastify/static'
import { registerMayaWorkspaceRoute } from './routes/maya.js'
import { registerMayaControls } from './routes/maya-controls.js'
import Fastify, { type FastifyInstance } from 'fastify'
import { installRuntimeDiagnostics } from './runtime-diagnostics.js'
import { resolve } from 'node:path'
import {
  buildHealthResponse,
  type HealthResponse,
} from '@orbis-admin/contracts'
import {
  registerProjectRoutes,
  type ProjectRegistryReader,
} from './routes/projects.js'

export type BuildAppOptions = {
  webRoot?: string
  projectRegistryReader?: ProjectRegistryReader
}

export const resolveDefaultWebRoot = (
  cwd: string = process.cwd(),
) => {
  const normalized = cwd.replaceAll('\\', '/')

  if (normalized.endsWith('/apps/api')) {
    return resolve(cwd, '../web/dist')
  }

  return resolve(cwd, 'apps/web/dist')
}

const shouldKeepNotFound = (pathname: string) =>
  pathname.startsWith('/api/') ||
  pathname === '/health' ||
  pathname.startsWith('/health/') ||
  pathname.startsWith('/assets/') ||
  pathname.includes('.')

const registerWebRuntime = (
  app: FastifyInstance,
  webRoot: string,
) => {
  app.register(fastifyStatic, {
    root: webRoot,
    wildcard: false,
  })

  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split('?')[0]

    if (shouldKeepNotFound(pathname)) {
      return reply.code(404).send({
        error: 'Not Found',
      })
    }

    return reply
      .type('text/html; charset=utf-8')
      .sendFile('index.html', {
        immutable: false,
        maxAge: 0,
      })
  })
}

export function buildApp(
  options: BuildAppOptions = {},
): FastifyInstance {
  const app = Fastify({
    logger: false,
    ajv: { customOptions: { removeAdditional: false } },
  })

  // One-time, metadata-only runtime traces. No credentials, IPs, paths or bodies.
  installRuntimeDiagnostics(app)

  app.get<{ Reply: HealthResponse }>(
    '/health',
    () =>
      buildHealthResponse(
        process.env.RENDER_GIT_COMMIT,
      ),
  )

  registerProjectRoutes(
    app,
    options.projectRegistryReader,
  )
  registerMayaWorkspaceRoute(app)
  registerMayaControls(app)
  registerCustomerRoutes(app)
  registerCustomerVerification(app)
  registerCustomerDirectory(app)
  registerDailyLedgerWebGrants(app)
  registerCustomerObservability(app)

  if (options.webRoot) {
    registerWebRuntime(app, options.webRoot)
  }

  return app
}

export async function startServer(
  port: number,
  options: BuildAppOptions = {},
  host = '0.0.0.0',
): Promise<FastifyInstance> {
  console.info('[orbis-admin-runtime] startup_begin')
  try {
    const app = buildApp(options)
    await app.listen({
      host,
      port,
    })
    console.info('[orbis-admin-runtime] listening_ready')
    return app
  } catch (error) {
    // Log stage only, not error messages that could expose configuration.
    console.error('[orbis-admin-runtime] startup_failed')
    throw error
  }
}

export {
  createIdentityDisplayId,
  createUuidV7,
} from './identity/identifiers.js'

export {
  normalizeEmail,
  normalizePhone,
  observationIdentifiers,
  resolveIdentityObservation,
} from './identity/resolution.js'
