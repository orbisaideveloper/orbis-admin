import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'
import { createCustomerService } from '../customer/service'
import { OwnerAccessError } from '../security/owner'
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
const url = '/api/v1/admin/daily-ledger/web-grants'
const payload = { ownerId: target, requestId, action: 'grant', tier: 'Plus', expiresAt: null }

const service = (fetchImpl: typeof fetch, enabled = true) => createCustomerService({
  origin, enabled: true, publicKey: 'fixture-public', serviceKey: 'fixture-service',
  fetchImpl, dailyLedgerWebGrants: enabled,
})

it('authenticates the operator, rejects forged fields and uses only verified actor/session', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ requestId, ownerId: target, action: 'grant' }))
  const app = Fastify()
  const verify = vi.fn().mockResolvedValue(actor)
  registerDailyLedgerWebGrants(app, verify, service(fetchImpl))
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

it('rejects missing sessions and malformed grant input without contacting the database', async () => {
  const app = Fastify()
  const fetchImpl = vi.fn<typeof fetch>()
  const verify = vi.fn().mockResolvedValue(actor)
  registerDailyLedgerWebGrants(app, verify, service(fetchImpl))
  try {
    verify.mockResolvedValueOnce({ ...actor, sessionId: undefined })
    expect((await app.inject({ method: 'POST', url, payload })).json()).toEqual({ error: 'DAILY_LEDGER_GRANT_DENIED' })
    for (const bad of [null, 'text', [], { ...payload, ownerId: 1 }, { ...payload, ownerId: 'bad' },
      { ...payload, ownerId: target.replace('-7000-', '-4000-') }, { ...payload, requestId: false }, { ...payload, requestId: 'bad' },
      { ...payload, action: 'other' }, { ...payload, action: 'revoke' },
      { ...payload, expiresAt: 2028 }, { ...payload, expiresAt: '2028-02-29' },
      { ...payload, expiresAt: '2028-13-01T00:00:00.000Z' }]) {
      const result = await app.inject({ method: 'POST', url, payload: JSON.stringify(bad),
        headers: { 'content-type': 'application/json' } })
      expect(result.statusCode, JSON.stringify(bad)).toBe(400)
      expect(result.json()).toEqual({ error: 'DAILY_LEDGER_GRANT_INPUT_INVALID' })
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  } finally { await app.close() }
})

it('forwards exact revoke and dated Premium commands and rejects mismatched receipts', async () => {
  const app = Fastify()
  const revoked = { ownerId: target, requestId, action: 'revoke' }
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(revoked))
    .mockResolvedValueOnce(Response.json({ ownerId: target, requestId, action: 'grant' }))
  registerDailyLedgerWebGrants(app, async () => actor, service(fetchImpl))
  try {
    expect((await app.inject({ method: 'POST', url, payload: revoked })).json()).toEqual(revoked)
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toMatchObject({
      p_action: 'revoke', p_tier: null, p_expires_at: null,
    })
    const expiresAt = '2028-02-29T00:00:00.000Z'
    expect((await app.inject({ method: 'POST', url, payload: { ...payload, tier: 'Premium', expiresAt } })).statusCode).toBe(200)
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toMatchObject({
      p_action: 'grant', p_tier: 'Premium', p_expires_at: expiresAt,
    })
    for (const mismatch of [{ ownerId: actor.orbisIdentityId }, { requestId: target }, { action: 'revoke' }]) {
      fetchImpl.mockResolvedValueOnce(Response.json({ ...payload, ...mismatch }))
      const result = await app.inject({ method: 'POST', url, payload })
      expect(result.statusCode).toBe(503)
      expect(result.json()).toEqual({ error: 'DAILY_LEDGER_GRANT_RECEIPT_INVALID' })
    }
  } finally { await app.close() }
})

it('keeps the disabled route closed and maps verified denials and provider failures safely', async () => {
  const disabled = Fastify()
  const app = Fastify()
  const fetchImpl = vi.fn<typeof fetch>()
  const verify = vi.fn().mockResolvedValue(actor)
  registerDailyLedgerWebGrants(disabled, verify, service(fetchImpl, false))
  registerDailyLedgerWebGrants(app, verify, service(fetchImpl))
  try {
    const closed = await disabled.inject({ method: 'POST', url, payload })
    expect(closed.statusCode).toBe(503)
    expect(closed.json()).toEqual({ error: 'DAILY_LEDGER_GRANTS_DISABLED' })
    expect(fetchImpl).not.toHaveBeenCalled()
    verify.mockRejectedValueOnce(new OwnerAccessError(401, 'OWNER_LOGIN_REQUIRED'))
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(401)
    expect(fetchImpl).not.toHaveBeenCalled()
    for (const [status, code] of [[409, 'DAILY_LEDGER_GRANT_REQUEST_CONFLICT'], [400, 'DAILY_LEDGER_GRANT_TARGET_INVALID'],
      [403, 'DAILY_LEDGER_GRANT_DENIED'], [500, 'CUSTOMER_SERVICE_UNAVAILABLE']] as const) {
      fetchImpl.mockResolvedValueOnce(new Response(null, { status }))
      const result = await app.inject({ method: 'POST', url, payload })
      expect(result.statusCode).toBe(status === 500 ? 503 : status)
      expect(result.json()).toEqual({ error: code })
    }
    fetchImpl.mockRejectedValueOnce(new Error('private provider details'))
    const failed = await app.inject({ method: 'POST', url, payload })
    expect(failed.statusCode).toBe(503)
    expect(failed.json()).toEqual({ error: 'DAILY_LEDGER_GRANT_UNAVAILABLE' })
  } finally { await disabled.close(); await app.close() }
})

it('publishes a grant only for a verified internal Khata request and fails closed when lookup fails', async () => {
  const grant = { version: 'orbis.daily-ledger.web.v1', ownerId: target, tier: 'Plus', capability: 'webLedger',
    active: true, certified: true }
  const grantFetch = vi.fn().mockResolvedValueOnce(Response.json(grant))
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
    for (const invalid of [null, 'text', [], { ...grant, version: 'future' },
      { ...grant, ownerId: actor.orbisIdentityId }, { ...grant, capability: 'other' },
      { ...grant, tier: 'Free' }, { ...grant, active: false }, { ...grant, certified: false }]) {
      grantFetch.mockResolvedValueOnce(Response.json(invalid))
      const result = await app.inject({ url, headers })
      expect(result.statusCode).toBe(200)
      expect(result.json()).toEqual({ version: 'orbis.customer.v1',
        customer: { orbisIdentityId: target, displayId: 'ORB-U-23456789' } })
    }
    grantFetch.mockResolvedValueOnce(new Response(null, { status: 500 }))
    const failed = await app.inject({ url, headers })
    expect(failed.statusCode).toBe(200)
    expect(failed.json()).not.toHaveProperty('dailyLedger')
  } finally { await app.close() }
})

it('issues audit only through the scoped, verified service session and fails closed on revocation', async () => {
  const grant = { version: 'orbis.daily-ledger.audit.v1', ownerId: target, tier: 'Premium', capability: 'auditLedger',
    active: true, certified: true, role: 'admin' }
  const lookup = vi.fn().mockResolvedValueOnce(Response.json(grant)).mockResolvedValueOnce(Response.json(null))
  const fetchImpl: typeof fetch = async url => {
    const path = new URL(String(url)).pathname
    if (path === '/auth/v1/user') return Response.json({ id: actor.authUserId })
    if (path.endsWith('/orbis_customer_bootstrap')) return Response.json({ orbisIdentityId: target, displayId: 'ORB-U-23456789' })
    if (path.endsWith('/orbis_daily_ledger_audit_grant')) return lookup()
    return new Response(null, { status: 404 })
  }
  const current = createCustomerService({ origin, enabled: true, publicKey: 'fixture-public', serviceKey: 'fixture-service',
    fetchImpl, dailyLedgerAuditGrants: true })
  const app = Fastify()
  registerCustomerVerification(app, { key, current: current.verifiedSession })
  const claims = Buffer.from(JSON.stringify({ sub: actor.authUserId, iss: origin + '/auth/v1',
    role: 'authenticated', session_id: actor.sessionId })).toString('base64url')
  const authorization = 'Bearer e30.' + claims + '.signature'
  const path = '/api/v1/service/customer/session?product=orbis-khata'
  const headers = { authorization, 'x-orbis-verification-key': key }
  try {
    expect((await app.inject({ url: path, headers: { authorization } })).statusCode).toBe(403)
    expect(await current.current(authorization.slice(7))).not.toHaveProperty('dailyLedgerAudit')
    expect(lookup).not.toHaveBeenCalled()
    expect((await app.inject({ url: path, headers })).json().dailyLedgerAudit).toEqual(grant)
    expect((await app.inject({ url: path, headers })).json()).not.toHaveProperty('dailyLedgerAudit')
    lookup.mockResolvedValueOnce(Response.json({ ...grant, ownerId: actor.orbisIdentityId }))
    expect((await app.inject({ url: path, headers })).json()).not.toHaveProperty('dailyLedgerAudit')
    lookup.mockRejectedValueOnce(new Error('private audit provider failure'))
    const failed = await app.inject({ url: path, headers })
    expect(failed.statusCode).toBe(200)
    expect(failed.json()).toEqual({ version: 'orbis.customer.v1',
      customer: { orbisIdentityId: target, displayId: 'ORB-U-23456789' } })
  } finally { await app.close() }
})
