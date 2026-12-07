import { CustomerError } from './error.js'
import { googleAudience, googleChallenge, googleSubject } from './google.js'

type Actor = {
  id: string; session_id: string; email: string | null; phone: string | null
}
type Options = { enabled?: boolean; origin: string; googleClientId?: string; publicKey?: string; serviceKey?: string; fetchImpl?: typeof fetch }
type Json = Record<string, unknown>

function object(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}
function input(value: unknown, keys: readonly string[]): Json {
  const body = object(value)
  if (!body || Object.keys(body).length !== keys.length || keys.some(key => !Object.hasOwn(body, key))) {
    throw new CustomerError(400, 'CUSTOMER_INPUT_INVALID')
  }
  return body
}
function address(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 254 || /\s/u.test(value)) return false
  const separator = value.indexOf('@')
  if (separator < 1 || separator !== value.lastIndexOf('@')) return false
  // The domain needs a dot between two nonempty parts, without regex backtracking.
  const dot = value.indexOf('.', separator + 2)
  return dot >= 0 && dot < value.length - 1
}
function pass(value: unknown, minimum: number): value is string {
  return typeof value === 'string' && value.length >= minimum && value.length <= 128
}
function proofToken(value: unknown): string {
  const token = object(value)?.access_token
  if (typeof token !== 'string' || !token || token.length > 8192) {
    throw new CustomerError(401, 'CUSTOMER_FRESH_PROOF_REQUIRED')
  }
  return token
}
function parseStatus(value: unknown) {
  const result = object(value)
  if (typeof result?.passwordSet !== 'boolean' || !Array.isArray(result.googleAccounts) || result.googleAccounts.length > 20) {
    throw new CustomerError(503, 'CUSTOMER_SECURITY_STATUS_UNAVAILABLE')
  }
  const googleAccounts = result.googleAccounts.map((item: unknown) => {
    const email = object(item)?.email
    if (email !== null && !address(email)) throw new CustomerError(503, 'CUSTOMER_SECURITY_STATUS_UNAVAILABLE')
    return { email }
  })
  return { version: 'orbis.customer.security.v1', passwordSet: result.passwordSet, googleAccounts }
}

export function createCustomerSecurity(options: Options, verifyActor: (token: string) => Promise<Actor>) {
  async function request(path: string, key: string, params: { method: 'POST' | 'PUT'; body?: unknown; token?: string }) {
    const response = await (options.fetchImpl ?? fetch)(options.origin + path, {
      method: params.method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { apikey: key, authorization: `Bearer ${params.token ?? key}`, 'content-type': 'application/json' },
      body: params.body === undefined ? undefined : JSON.stringify(params.body),
    })
    if (response.status === 429) throw new CustomerError(429, 'CUSTOMER_RATE_LIMITED')
    if (!response.ok) throw new CustomerError(response.status >= 500 ? 503 : 401, 'CUSTOMER_SECURITY_ACTION_FAILED')
    const text = await response.text()
    if (text.length > 65_536) throw new CustomerError(503, 'CUSTOMER_SECURITY_STATUS_UNAVAILABLE')
    try { return text ? JSON.parse(text) as unknown : null }
    catch { throw new CustomerError(503, 'CUSTOMER_SECURITY_STATUS_UNAVAILABLE') }
  }
  async function actorAndStatus(token: string) {
    if (!options.enabled || !options.publicKey || !options.serviceKey) throw new CustomerError(503, 'CUSTOMER_SECURITY_DISABLED')
    const actor = await verifyActor(token)
    const status = parseStatus(await request('/rest/v1/rpc/orbis_customer_security_status', options.serviceKey, {
      method: 'POST', body: { p_auth_user_id: actor.id, p_session_id: actor.session_id },
    }))
    return { actor, status }
  }
  async function expectMode(token: string, expected: boolean) {
    const result = await actorAndStatus(token)
    if (result.status.passwordSet !== expected) throw new CustomerError(409, 'CUSTOMER_PASSWORD_STATE_CHANGED')
    return result.actor
  }
  async function validateAndDiscardProof(value: unknown, actor: Actor, token: string) {
    const fresh = proofToken(value)
    if (fresh === token) throw new CustomerError(401, 'CUSTOMER_FRESH_PROOF_REQUIRED')
    const verified = await verifyActor(fresh)
    if (verified.session_id === actor.session_id) throw new CustomerError(401, 'CUSTOMER_FRESH_PROOF_REQUIRED')
    // Reject if even the short-lived proof session cannot be cleaned up.
    await request('/auth/v1/logout?scope=local', options.publicKey!, { method: 'POST', token: fresh })
    if (verified.id !== actor.id) throw new CustomerError(401, 'CUSTOMER_FRESH_PROOF_REQUIRED')
  }
  async function passwordProof(actor: Actor, digest: string, subject: string | null) {
    return await request('/rest/v1/rpc/orbis_customer_password_google_proof', options.serviceKey!, { method:'POST',
      body:{p_actor:actor.id,p_session:actor.session_id,p_digest:digest,p_subject:subject} }) === true
  }
  async function savePassword(token: string, actor: Actor, password: string, currentPassword?: string) {
    const result = object(await request('/auth/v1/user', options.publicKey!, { method: 'PUT', token,
      body: { password, ...(currentPassword !== undefined && { current_password: currentPassword }) },
    }))
    if (result?.id !== actor.id) throw new CustomerError(503, 'CUSTOMER_PASSWORD_RESULT_UNCONFIRMED')
    return { passwordUpdated: true }
  }
  return {
    async status(token: string) { return (await actorAndStatus(token)).status },
    async googleSetChallenge(token: string) {
      const actor = await expectMode(token, false)
      const clientId = googleAudience(options.googleClientId)
      if (!clientId) throw new CustomerError(503, 'CUSTOMER_GOOGLE_UNAVAILABLE')
      const { nonce, digest } = googleChallenge()
      if (!await passwordProof(actor, digest, null)) throw new CustomerError(401, 'CUSTOMER_FRESH_PROOF_REQUIRED')
      return { nonce, nonceDigest: digest, clientId }
    },
    async setPassword(token: string, value: unknown) {
      const body = input(value, ['password', 'nonce', 'idToken'])
      if (!pass(body.password, 8)) throw new CustomerError(400, 'CUSTOMER_INPUT_INVALID')
      const actor = await expectMode(token, false)
      const audience = googleAudience(options.googleClientId)
      if (!audience) throw new CustomerError(503, 'CUSTOMER_GOOGLE_UNAVAILABLE')
      const proof = await googleSubject({ nonce:body.nonce, idToken:body.idToken }, audience)
      if (!await passwordProof(actor, proof.digest, proof.subject)) throw new CustomerError(401, 'CUSTOMER_FRESH_PROOF_REQUIRED')
      return savePassword(token, await expectMode(token, false), body.password)
    },
    async changePassword(token: string, value: unknown) {
      const body = input(value, ['password', 'currentPassword'])
      if (!pass(body.password, 8) || !pass(body.currentPassword, 1) || body.password === body.currentPassword) {
        throw new CustomerError(400, 'CUSTOMER_INPUT_INVALID')
      }
      const actor = await expectMode(token, true)
      let contact: { email: string } | { phone: string }
      if (address(actor.email)) {
        contact = { email: actor.email }
      } else if (actor.phone && /^\+?\d{7,16}$/u.test(actor.phone)) {
        contact = { phone: actor.phone }
      } else {
        throw new CustomerError(409, 'CUSTOMER_PASSWORD_RECOVERY_CONTACT_REQUIRED')
      }
      const proof = await request('/auth/v1/token?grant_type=password', options.publicKey!, {
        method: 'POST', body: { ...contact, password: body.currentPassword },
      })
      await validateAndDiscardProof(proof, actor, token)
      const current = await expectMode(token, true)
      return savePassword(token, current, body.password, body.currentPassword)
    },
  }
}
