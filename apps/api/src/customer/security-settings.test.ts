import { describe, expect, it, vi } from 'vitest'
import { createCustomerSecurity } from './security-settings.js'

const google = vi.hoisted(()=>({ subject:vi.fn() }))
vi.mock('./google.js',async importOriginal=>({...await importOriginal<typeof import('./google.js')>(),googleSubject:google.subject}))
const actor: { id: string; session_id: string; email: string | null; phone: string | null } = { id: 'actor', session_id: 'live-session', email: 'owner@example.test', phone: '+919876543210' }
const fresh = { ...actor, session_id: 'fresh-session' }
const freshToken = 'provider-fresh-session'
const current = 'current-session-token'
const statusPath = '/rest/v1/rpc/orbis_customer_security_status'
const origin = 'https://provider.example.test'
const googleClientId = '123-synthetic.apps.googleusercontent.com'
const newPassword = 'new-synthetic-password'
const oldPassword = 'old-synthetic-password'
const nonce = 'a'.repeat(43)
const googleProof={nonce,idToken:'synthetic-id-token'}
const proofDigest='a'.repeat(64)
const googleProofPath='/rest/v1/rpc/orbis_customer_password_google_proof'
const statusResult = { passwordSet: false, googleAccounts: [{ email: 'verified@example.test', provider_id: 'not-for-client' }, { email: null }] }

function fixture(opts: { passwordSet?: boolean; enabled?: boolean; withoutGoogle?:boolean } = {}) {
  google.subject.mockReset().mockResolvedValue({digest:proofDigest,subject:'234'})
  const calls: { path: string; method: string; token: string | null; body: Record<string, unknown> }[] = []
  const verifyActor = vi.fn(async (token: string) => token === freshToken ? fresh : actor)
  const responses = new Map<string, Response[]>()
  const queue = (path: string, ...list: Response[]) => responses.set(path, list)
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    const address = new URL(String(url))
    expect(address.origin).toBe(origin)
    const path = address.pathname + address.search
    calls.push({ path, method: init?.method ?? '', token: new Headers(init?.headers).get('authorization'),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
    const match = responses.get(path)?.shift()
    if (match) return match
    if (path === statusPath) return Response.json({ ...statusResult, passwordSet: opts.passwordSet ?? false })
    if (path === googleProofPath) return Response.json(true)
    if (path === '/auth/v1/token?grant_type=password') {
      return Response.json({ access_token: freshToken, refresh_token: 'never-return-this' })
    }
    if (path === '/auth/v1/logout?scope=local') return new Response(null, { status: 204 })
    if (path === '/auth/v1/user' && init?.method === 'PUT') return Response.json({ id: actor.id, internal: 'never-return-this' })
    throw new Error('Unexpected provider endpoint')
  })
  const service = createCustomerSecurity({ enabled: opts.enabled ?? true, origin, publicKey: 'test-public', serviceKey: 'test-service', fetchImpl, googleClientId:opts.withoutGoogle?undefined:googleClientId }, verifyActor)
  return { calls, service, queue, verifyActor, fetchImpl, writes: () => calls.filter(c => c.method === 'PUT') }
}

describe('customer security status', () => {
  it('does not reach the provider or database while disabled', async () => {
    const f = fixture({ enabled: false })
    await expect(f.service.status(current)).rejects.toMatchObject({ code: 'CUSTOMER_SECURITY_DISABLED' })
    expect(f.fetchImpl).not.toHaveBeenCalled()
    expect(f.verifyActor).not.toHaveBeenCalled()
  })
  it('projects only password state and verified Google email from the caller-scoped RPC', async () => {
    const f = fixture()
    expect(await f.service.status(current)).toEqual({ version: 'orbis.customer.security.v1', passwordSet: false,
      googleAccounts: [{ email: 'verified@example.test' }, { email: null }] })
    expect(f.calls[0]).toMatchObject({ token: 'Bearer test-service', body: { p_auth_user_id: actor.id, p_session_id: actor.session_id } })
  })
  it.each(['missing-at.test', '@example.test', 'owner@@example.test', 'owner@example',
    'owner@.test', 'owner@example.', 'owner@exam ple.test', 'owner@example.test\n',
    'a'.repeat(247) + '@e.test', 'a'.repeat(248) + '@e.test'])('preserves the status address boundary for %s', async email => {
    const f = fixture()
    f.queue(statusPath, Response.json({ passwordSet: false, googleAccounts: [{ email }] }))
    if (email.length === 254) {
      await expect(f.service.status(current)).resolves.toMatchObject({ googleAccounts: [{ email }] })
    } else {
      await expect(f.service.status(current)).rejects.toMatchObject({ code: 'CUSTOMER_SECURITY_STATUS_UNAVAILABLE' })
    }
  })
  it('uses the standard server fetch when no fixture transport is injected', async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json(statusResult))
    vi.stubGlobal('fetch', transport)
    try {
      const service = createCustomerSecurity({ enabled: true, origin, publicKey: 'test-public', serviceKey: 'test-service' }, async () => actor)
      await expect(service.status(current)).resolves.toMatchObject({ passwordSet: false })
      expect(transport).toHaveBeenCalledOnce()
    } finally { vi.unstubAllGlobals() }
  })
  it('does not query status if caller verification fails', async () => {
    const f = fixture()
    f.verifyActor.mockRejectedValueOnce(new Error('expired bearer'))
    await expect(f.service.status(current)).rejects.toThrow('expired bearer')
    expect(f.calls).toHaveLength(0)
  })
  it.each([null, { passwordSet: true, googleAccounts: [{ email: 123 }] }, { passwordSet: 'false' },
    { passwordSet: false, googleAccounts: Array.from({ length: 21 }, () => ({ email: null })) }])('rejects malformed state %#', async response => {
    const f = fixture()
    f.queue(statusPath, Response.json(response))
    await expect(f.service.status(current)).rejects.toMatchObject({ code: 'CUSTOMER_SECURITY_STATUS_UNAVAILABLE' })
  })
  it.each([new Response('{'), new Response('x'.repeat(65_537))])('rejects an invalid or oversized response', async response => {
    const f = fixture()
    f.queue(statusPath, response)
    await expect(f.service.status(current)).rejects.toMatchObject({ code: 'CUSTOMER_SECURITY_STATUS_UNAVAILABLE' })
  })
})

describe('fresh proof before mutation', () => {
  it('issues a purpose-specific challenge bound to the current user and session', async () => {
    const f=fixture()
    const result=await f.service.googleSetChallenge(current)
    expect(result).toMatchObject({clientId:googleClientId,nonce:expect.stringMatching(/^[-_A-Za-z0-9]{43}$/u)})
    expect(f.calls[1]).toMatchObject({path:googleProofPath,body:{p_actor:actor.id,p_session:actor.session_id,p_subject:null,p_digest:result.nonceDigest}})
    expect(f.writes()).toHaveLength(0)
  })
  it('does not start a non-linked challenge or a challenge without the Google configuration',async()=>{
    const f=fixture()
    f.queue(googleProofPath,Response.json(false))
    await expect(f.service.googleSetChallenge(current)).rejects.toMatchObject({code:'CUSTOMER_FRESH_PROOF_REQUIRED'})
    const offline=fixture({withoutGoogle:true})
    await expect(offline.service.googleSetChallenge(current)).rejects.toMatchObject({code:'CUSTOMER_GOOGLE_UNAVAILABLE'})
    await expect(offline.service.setPassword(current,{password:newPassword,...googleProof})).rejects.toMatchObject({code:'CUSTOMER_GOOGLE_UNAVAILABLE'})
    expect(offline.writes()).toHaveLength(0)
  })
  it('sets only after a fresh same-account linked Google proof, then rechecks the session', async () => {
    const f = fixture()
    await expect(f.service.setPassword(current, { password: newPassword, ...googleProof })).resolves.toEqual({ passwordUpdated: true })
    expect(f.calls.map(c => c.path)).toEqual([statusPath, googleProofPath, statusPath, '/auth/v1/user'])
    expect(google.subject).toHaveBeenCalledWith(googleProof,googleClientId)
    expect(f.calls[1]?.body).toEqual({p_actor:actor.id,p_session:actor.session_id,p_digest:proofDigest,p_subject:'234'})
    expect(f.writes()[0]).toMatchObject({ token: 'Bearer ' + current, body: { password: newPassword } })
  })
  it('changes only after verifying the current password for the same account', async () => {
    const f = fixture({ passwordSet: true })
    await expect(f.service.changePassword(current, { password: newPassword, currentPassword: oldPassword })).resolves.toEqual({ passwordUpdated: true })
    expect(f.calls[1]).toMatchObject({ path: '/auth/v1/token?grant_type=password', body: { email: actor.email, password: oldPassword } })
    expect(f.writes()[0]?.body).toEqual({ password: newPassword, current_password: oldPassword })
  })
  it('uses the verified provider phone if no email is present', async () => {
    const f = fixture({ passwordSet: true })
    f.verifyActor.mockImplementation(async token => ({ ...(token === freshToken ? fresh : actor), email: null }))
    await f.service.changePassword(current, { password: newPassword, currentPassword: oldPassword })
    expect(f.calls[1]?.body).toEqual({ phone: actor.phone, password: oldPassword })
  })
  it('falls back to the verified phone when the provider email is malformed', async () => {
    const f = fixture({ passwordSet: true })
    f.verifyActor.mockImplementation(async token => ({ ...(token === freshToken ? fresh : actor), email: 'owner@@example.test' }))
    await expect(f.service.changePassword(current, { password: newPassword, currentPassword: oldPassword })).resolves.toEqual({ passwordUpdated: true })
    expect(f.calls[1]?.body).toEqual({ phone: actor.phone, password: oldPassword })
  })
  it('does not fall back to a supplied or unparseable contact', async () => {
    const f = fixture({ passwordSet: true })
    f.verifyActor.mockResolvedValue({ ...actor, email: null, phone: 'invalid-number' })
    await expect(f.service.changePassword(current, { password: newPassword, currentPassword: oldPassword })).rejects.toMatchObject({ code: 'CUSTOMER_PASSWORD_RECOVERY_CONTACT_REQUIRED' })
    expect(f.calls).toHaveLength(1)
  })
  it.each([
    { name: 'wrong password', path: '/auth/v1/token?grant_type=password', response: () => new Response('private', { status: 401 }), code: 'CUSTOMER_SECURITY_ACTION_FAILED' },
    { name: 'malformed proof', path: '/auth/v1/token?grant_type=password', response: () => Response.json({ access_token: '' }), code: 'CUSTOMER_FRESH_PROOF_REQUIRED' },
    { name: 'original token returned', path: '/auth/v1/token?grant_type=password', response: () => Response.json({ access_token: current }), code: 'CUSTOMER_FRESH_PROOF_REQUIRED' },
    { name: 'provider rate limit', path: '/auth/v1/token?grant_type=password', response: () => new Response(null, { status: 429 }), code: 'CUSTOMER_RATE_LIMITED' },
    { name: 'proof revoke failed', path: '/auth/v1/logout?scope=local', response: () => new Response(null, { status: 503 }), code: 'CUSTOMER_SECURITY_ACTION_FAILED' },
  ])('does not write for $name', async ({ path, response, code }) => {
    const f = fixture({ passwordSet: true })
    f.queue(path, response())
    await expect(f.service.changePassword(current, { password: newPassword, currentPassword: oldPassword })).rejects.toMatchObject({ code })
    expect(f.writes()).toHaveLength(0)
  })
  it.each([{ ...fresh, id: 'different-actor' }, { ...fresh, session_id: actor.session_id }])('refuses cross-account or recycled proof %#', async verified => {
    const f = fixture({passwordSet:true})
    f.verifyActor.mockResolvedValueOnce(actor).mockResolvedValueOnce(verified)
    await expect(f.service.changePassword(current, { password: newPassword, currentPassword:oldPassword })).rejects.toMatchObject({ code: 'CUSTOMER_FRESH_PROOF_REQUIRED' })
    expect(f.writes()).toHaveLength(0)
  })
  it('refuses a stale set-mode choice and a rejected or used Google proof', async () => {
    const race = fixture()
    race.queue(statusPath, Response.json(statusResult), Response.json({ ...statusResult, passwordSet: true }))
    await expect(race.service.setPassword(current, { password: newPassword, ...googleProof })).rejects.toMatchObject({ code: 'CUSTOMER_PASSWORD_STATE_CHANGED' })
    expect(race.writes()).toHaveLength(0)
    const reused = fixture()
    reused.queue(googleProofPath, Response.json(false))
    await expect(reused.service.setPassword(current, { password: newPassword, ...googleProof })).rejects.toMatchObject({ code: 'CUSTOMER_FRESH_PROOF_REQUIRED' })
    expect(reused.writes()).toHaveLength(0)
  })
  it('does not claim success if the provider response does not match the expected account', async () => {
    const f = fixture()
    f.queue('/auth/v1/user', Response.json({ id: 'unexpected' }))
    await expect(f.service.setPassword(current, { password: newPassword, ...googleProof })).rejects.toMatchObject({ code: 'CUSTOMER_PASSWORD_RESULT_UNCONFIRMED' })
    expect(f.writes()).toHaveLength(1)
  })
  it('rejects extra identity fields, missing proof, and an identical replacement', async () => {
    const f = fixture({ passwordSet: true })
    await expect(f.service.setPassword(current, { password: newPassword, tokenHash: 'short' })).rejects.toMatchObject({ code: 'CUSTOMER_INPUT_INVALID' })
    await expect(f.service.setPassword(current, { password: 'short', ...googleProof })).rejects.toMatchObject({ code: 'CUSTOMER_INPUT_INVALID' })
    await expect(f.service.changePassword(current, { password: oldPassword, currentPassword: oldPassword })).rejects.toMatchObject({ code: 'CUSTOMER_INPUT_INVALID' })
    await expect(f.service.changePassword(current, { password: newPassword, currentPassword: oldPassword, id: 'other' })).rejects.toMatchObject({ code: 'CUSTOMER_INPUT_INVALID' })
    expect(f.calls).toHaveLength(0)
  })
})
