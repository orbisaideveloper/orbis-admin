import { LoginTicket, OAuth2Client, type VerifyIdTokenOptions } from 'google-auth-library'
import { afterEach, expect, it, vi } from 'vitest'
import { googleNonceDigest } from './google.js'
import { createCustomerService } from './service.js'

const clientId = '123-test.apps.googleusercontent.com'
const nonce = 'a'.repeat(43)
const digest = googleNonceDigest(nonce)
const authority = 'https://aqcwhqdzniruvoqwfsij.supabase.co'
const userId = '11111111-1111-4111-8111-111111111111'
const sessionId = '22222222-2222-4222-8222-222222222222'
const stable = '33333333-3333-7333-8333-333333333333'
const access = 'header.' + Buffer.from(JSON.stringify({ sub: userId, iss: authority + '/auth/v1', role: 'authenticated', session_id: sessionId })).toString('base64url') + '.signature'
const input = { nonce, idToken: 'fixture.jwt.signature' }
const binding = { orbisIdentityId: stable, displayId: 'ORB-U-23456789' }
const session = { access_token: access, refresh_token: 'refreshed', expires_in: 3600 }
const providerUser = { id: userId, user_metadata: {} }
const now = Math.floor(Date.now() / 1000)
const verified = { iss: 'https://accounts.google.com', aud: clientId, iat: now, exp: now + 300,
  sub: '1234567', nonce: digest, email: 'fixture@example.test', email_verified: true }
const options = { enabled: true, origin: authority, publicKey: 'publishable', serviceKey: 'fixture-only' }

function setup(...answers: unknown[]) {
  return setupGoogle(false, ...answers)
}

function setupGoogle(googleSignup: boolean, ...answers: unknown[]) {
  const fetchImpl = vi.fn<typeof fetch>()
  for (const value of answers) fetchImpl.mockResolvedValueOnce(Response.json(value))
  return { service: createCustomerService({ ...options, googleClientId: clientId, googleSignup, fetchImpl }), fetchImpl }
}
function verifyAs(payload: typeof verified) {
  const verifier: { verifyIdToken(options: VerifyIdTokenOptions): Promise<LoginTicket> } = OAuth2Client.prototype
  return vi.spyOn(verifier, 'verifyIdToken').mockResolvedValue(new LoginTicket('fixture', payload))
}

afterEach(() => vi.restoreAllMocks())

it('is disabled without configured Google audience and verifies link-session challenge context', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
  const disabled = createCustomerService({ ...options, fetchImpl })
  await expect(disabled.googleChallenge()).rejects.toMatchObject({ code: 'CUSTOMER_GOOGLE_UNAVAILABLE' })
  expect(fetchImpl).not.toHaveBeenCalled()
  const { service, fetchImpl: linked } = setup(providerUser, { issued: true })
  const challenge = await service.googleChallenge(access)
  expect(challenge.nonceDigest).toBe(googleNonceDigest(challenge.nonce))
  expect(JSON.parse(String(linked.mock.calls[1][1]?.body))).toEqual({
    p_digest: challenge.nonceDigest, p_user: userId, p_subject: null,
  })
})

it.each([{ nonce: 'bad' }, { email_verified: false }, { exp: now - 1 }, { sub: 'bad' }])('rejects unusable Google proofs before looking up an account', async overrides => {
  verifyAs({ ...verified, ...overrides })
  const { service, fetchImpl } = setup()
  await expect(service.authenticateGoogle(input)).rejects.toMatchObject({ code: 'CUSTOMER_GOOGLE_TOKEN_INVALID' })
  expect(fetchImpl).not.toHaveBeenCalled()
})

it('does not exchange an unlinked subject even when Google supplies a verified email', async () => {
  const verifier = verifyAs(verified)
  const { service, fetchImpl } = setup({ userId: null })
  await expect(service.authenticateGoogle(input)).rejects.toMatchObject({ code: 'CUSTOMER_GOOGLE_LINK_REQUIRED' })
  expect(verifier).toHaveBeenCalledWith({ idToken: input.idToken, audience: clientId })
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ p_digest: digest, p_user: null, p_subject: verified.sub })
})

it('authenticates a linked Google subject through the existing canonical session', async () => {
  verifyAs(verified)
  const { service, fetchImpl } = setup({ userId }, session, providerUser, binding)
  expect((await service.authenticateGoogle(input)).customer).toEqual(binding)
  expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
    provider: 'google', id_token: input.idToken, nonce,
  })
})

it('links only with a verified ORBIS bearer and rejects conflicts before exchange', async () => {
  verifyAs(verified)
  const conflict = setup(providerUser, {})
  await expect(conflict.service.authenticateGoogle(input, access)).rejects.toMatchObject({ code: 'CUSTOMER_GOOGLE_LINK_REQUIRED' })
  expect(conflict.fetchImpl).toHaveBeenCalledTimes(2)
  const { service, fetchImpl } = setup(providerUser, { userId }, session, providerUser, binding)
  expect((await service.authenticateGoogle(input, access)).customer).toEqual(binding)
  expect(fetchImpl.mock.calls[2][1]?.headers).toMatchObject({ authorization: 'Bearer ' + access })
  expect(JSON.parse(String(fetchImpl.mock.calls[2][1]?.body))).toMatchObject({ link_identity: true })
})


it('provisions a new verified Google account through the same canonical bootstrap', async () => {
  verifyAs(verified)
  const { service, fetchImpl } = setupGoogle(true, { signup: true }, session, { userId }, providerUser, binding)
  expect((await service.authenticateGoogle(input)).customer).toEqual(binding)
  expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
    p_digest: digest, p_subject: verified.sub, p_email: verified.email,
  })
  expect(fetchImpl.mock.calls[1][0]).toContain('grant_type=id_token')
  expect(fetchImpl.mock.calls[2][0]).toContain('orbis_customer_google_signup_identity')
  expect(JSON.parse(String(fetchImpl.mock.calls[4][1]?.body))).toMatchObject({ p_auth_user_id: userId, p_session_id: sessionId })
})

it('stops before token exchange on a signup collision or replay', async () => {
  verifyAs(verified)
  const { service, fetchImpl } = setupGoogle(true, {})
  await expect(service.authenticateGoogle(input)).rejects.toMatchObject({ code: 'CUSTOMER_GOOGLE_LINK_REQUIRED' })
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

it('uses the canonical provider binding on a fresh retry after an interrupted signup', async () => {
  verifyAs(verified)
  const { service, fetchImpl } = setupGoogle(true, { userId }, session, providerUser, binding)
  expect((await service.authenticateGoogle(input)).customer).toEqual(binding)
  expect(fetchImpl.mock.calls[2][0]).toContain('/auth/v1/user')
})

it('rejects a provider session that resolves to a different user than the bound Google subject', async () => {
  verifyAs(verified)
  const { service, fetchImpl } = setupGoogle(true, { signup: true }, session,
    { userId: '44444444-4444-4444-8444-444444444444' }, providerUser)
  await expect(service.authenticateGoogle(input)).rejects.toMatchObject({ code: 'CUSTOMER_GOOGLE_LINK_REQUIRED' })
  expect(fetchImpl).toHaveBeenCalledTimes(4)
})

it('rejects malformed Google input before remote verification', async () => {
  const verifier = verifyAs(verified)
  const { service, fetchImpl } = setup()
  await expect(service.authenticateGoogle([])).rejects.toMatchObject({ code: 'CUSTOMER_INPUT_INVALID' })
  expect(verifier).not.toHaveBeenCalled()
  expect(fetchImpl).not.toHaveBeenCalled()
})

it('fails closed when an anonymous challenge cannot be stored', async () => {
  const { service, fetchImpl } = setup({ issued: false })
  await expect(service.googleChallenge()).rejects.toMatchObject({ code: 'CUSTOMER_GOOGLE_UNAVAILABLE' })
  expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toMatchObject({ p_user: null })
})

it.each([{}, { userId: 'invalid' }])('requires a persisted identity after signup exchange', async bindingResult => {
  verifyAs(verified)
  const { service, fetchImpl } = setupGoogle(true, { signup: true }, session, bindingResult)
  await expect(service.authenticateGoogle(input)).rejects.toMatchObject({ code: 'CUSTOMER_GOOGLE_LINK_REQUIRED' })
  expect(fetchImpl).toHaveBeenCalledTimes(3)
})

it('keeps a different Gmail out of a signed-in ORBIS account when new Security settings are enabled',async()=>{
  verifyAs(verified)
  const fetchImpl=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({...providerUser,email:'other@example.test'}))
  const service=createCustomerService({...options,googleClientId:clientId,customerSecuritySettings:true,fetchImpl})
  await expect(service.authenticateGoogle(input,access)).rejects.toMatchObject({code:'CUSTOMER_GOOGLE_ACCOUNT_SWITCH_REQUIRED'})
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

it('uses the same canonical identity when explicitly linking its matching Google email',async()=>{
  verifyAs(verified)
  const fetchImpl=vi.fn<typeof fetch>()
  for(const result of [{...providerUser,email:verified.email.toUpperCase()},{userId},session,providerUser,binding]){
    fetchImpl.mockResolvedValueOnce(Response.json(result))
  }
  const service=createCustomerService({...options,googleClientId:clientId,customerSecuritySettings:true,fetchImpl})
  await expect(service.authenticateGoogle(input,access)).resolves.toMatchObject({customer:binding})
})
