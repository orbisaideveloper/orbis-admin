import type { FastifyInstance } from 'fastify'
import { createCustomerService, CustomerError } from '../customer/service.js'
import { createOwnerVerifier, OwnerAccessError } from '../security/owner.js'
import { customerOwnerBindings } from './customer-directory.js'

export function registerDailyLedgerWebGrants(app: FastifyInstance,
  verify = createOwnerVerifier({ origin: process.env.ORBIS_ADMIN_SUPABASE_URL ?? '',
    publishableKey: process.env.ORBIS_ADMIN_SUPABASE_PUBLISHABLE_KEY ?? '', bindings: customerOwnerBindings() }),
  service = createCustomerService({ enabled: process.env.ORBIS_CUSTOMER_AUTH === 'enabled',
    origin: process.env.ORBIS_CUSTOMER_SUPABASE_URL, publicKey: process.env.ORBIS_CUSTOMER_PUBLISHABLE_KEY,
    serviceKey: process.env.ORBIS_CUSTOMER_SERVICE_KEY,
    dailyLedgerWebGrants: process.env.ORBIS_DAILY_LEDGER_WEB_GRANTS === 'enabled' })) {
  app.post('/api/v1/admin/daily-ledger/web-grants', { bodyLimit: 2048 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff')
    try {
      const owner = await verify(request.headers.authorization)
      return await service.setDailyLedgerWebGrant(owner, request.body)
    } catch (error) {
      if (error instanceof CustomerError || error instanceof OwnerAccessError) {
        return reply.code(error.status).send({ error: error.code })
      }
      return reply.code(503).send({ error: 'DAILY_LEDGER_GRANT_UNAVAILABLE' })
    }
  })
}
