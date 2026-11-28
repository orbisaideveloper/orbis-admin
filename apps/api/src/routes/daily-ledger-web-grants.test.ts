import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'
import { createCustomerService } from '../customer/service'
import { registerCustomerVerification } from './customer-verification'
import { registerDailyLedgerWebGrants } from './daily-ledger-web-grants'

const origin = 'https://aqcwhqdzniruvoqwfsij.supabase.co'
const target = '018d2000-0000-7000-8000-000000000002'
const actor = { authUserId: '018d1000-0000-7000-8000-000000000001',
  orbisIdentityId: '018d2000-0000-7000-8000-000000000001',
  sessionId: '018d1000-0000-7000-8000-000000000011',
  capabilities: ['orbis-admin:production:daily-ledger-web.manage'] }
const requestId = '018d3000-0000-7000-8000-000000000001'
const key = 'synthetic-service-verification-key'

const service = (fetchImpl: typeof fetch, enabled = true) => createCustomerService({
  origin, enabled: true, publicKey: 'fixture-public', serviceKey: 'fixture-service',
  fetchImpl, dailyLedgerWebGrants: enabled,
})

it('authenticates the operator, rejects forged fields and uses only verified actor/session', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ requestId, ownerId: target, action: 'grant' }))
  const app = Fastify()
  const verify = vi.fn().mockResolvedValue(actor)
  registerDailyLedgerWebGrants(app, verify, service(fetchImpl))
  const url = '/api/v1/admin/daily-ledger/web-grants'
  const payload = { ownerId: target, requestId, action: 'grant', tier: 'Plus', expiresAt: null }
  try {
    verify.mockResolvedValueOnce({ ...actor, capabilities: [] })
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(403)
    for (const bad of [{ ...payload, actor: target }, { ...payload, tier: 'Free' },
      { ...payload, expiresAt: '2026-02-30T00:00:00.000Z' }]) {
      expect((await app.inject({ method: 'POST', url, payload: bad })).statusCode).toBe(400)
    }
    expect(fetchImpl).not.toHaveBeenCalled()
    const result = await app.inject({ method: 'POST', url, payload })
    expect(result.statusCode).toBe(200)
    expect(result.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      p_owner: target, p_request_id: requestId, p_actor: actor.authUserId, p_actor_identity: actor.orbisIdentityId,
      p_session: actor.sessionId, p_action: 'grant', p_tier: 'Plus', p_expires_at: null,
    })
  } finally { await app.close() }
})

it('publishes a grant only for a verified internal Khata request and fails closed when lookup fails', async () => {
  const grant = { version: 'orbis.daily-ledger.web.v1', ownerId: target, tier: 'Plus', capability: 'webLedger',
    active: true, certified: true }
  const grantFetch = vi.fn().mockResolvedValueOnce(Response.json(grant))
    .mockResolvedValueOnce(Response.json({ ...grant, ownerId: actor.orbisIdentityId }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
  const fetchImpl: typeof fetch = async url => {
    const path = new URL(String(url)).pathname
    if (path === '/auth/v1/user') return Response.json({ id: actor.authUserId })
    if (path.endsWith('/orbis_customer_bootstrap')) return Response.json({ orbisIdentityId: target, displayId: 'ORB-U-23456789' })
    return grantFetch()
  }
  const current = service(fetchImpl)
  const app = Fastify()
  registerCustomerVerification(app, { key, current: current.verifiedSession })
  const claims = Buffer.from(JSON.stringify({ sub: actor.authUserId, iss: origin + '/auth/v1',
    role: 'authenticated', session_id: actor.sessionId })).toString('base64url')
  const authorization = 'Bearer e30.' + claims + '.signature'
  const url = '/api/v1/service/customer/session?product=orbis-khata'
  const headers = { authorization, 'x-orbis-verification-key': key }
  try {
    expect(await current.current(authorization.slice(7))).not.toHaveProperty('dailyLedger')
    expect((await app.inject({ url, headers: { authorization } })).statusCode).toBe(403)
    expect((await app.inject({ url: url.replace('orbis-khata', 'orbis-maya'), headers })).json())
      .not.toHaveProperty('dailyLedger')
    expect(grantFetch).not.toHaveBeenCalled()
    expect((await app.inject({ url, headers })).json().dailyLedger).toEqual(grant)
    expect((await app.inject({ url, headers })).json()).not.toHaveProperty('dailyLedger')
    const failed = await app.inject({ url, headers })
    expect(failed.statusCode).toBe(200)
    expect(failed.json()).not.toHaveProperty('dailyLedger')
  } finally { await app.close() }
})
