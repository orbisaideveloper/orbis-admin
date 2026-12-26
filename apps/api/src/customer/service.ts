import { googleAudience, googleChallenge, googleSubject } from './google.js'
import { directoryResult } from './directory.js'
import type { OwnerBinding } from '../security/owner.js'
import { profileInput, profileResult } from './profile.js'
import { CustomerError } from './error.js'
import { productScope, productBinding } from './product.js'
import { customerInput, passwordCredentials } from './input.js'
import { createCustomerSecurity } from './security-settings.js'

import { dailyLedgerCustomerGrant, dailyLedgerGrantInput, requireDailyLedgerGrantManager } from './daily-ledger-web.js'

const AUTHORITY = 'https://aqcwhqdzniruvoqwfsij.supabase.co'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const identity = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
export { CustomerError } from './error.js'
type ObjectValue = Record<string, unknown>
function record(value: unknown): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CustomerError(503, 'CUSTOMER_SERVICE_UNAVAILABLE')
  return value as ObjectValue
}

function customerResponseError(path: string, status: number) {
  if (path === '/rest/v1/rpc/orbis_admin_set_daily_ledger_web_grant') {
    if (status === 409) return new CustomerError(409, 'DAILY_LEDGER_GRANT_REQUEST_CONFLICT')
    if (status === 400) return new CustomerError(400, 'DAILY_LEDGER_GRANT_TARGET_INVALID')
    if (status === 403) return new CustomerError(403, 'DAILY_LEDGER_GRANT_DENIED')
  }
  if (status === 429) return new CustomerError(429, 'CUSTOMER_RATE_LIMITED')
  if (status === 400 || status === 401 || status === 422) return new CustomerError(401, 'CUSTOMER_AUTH_FAILED')
  return new CustomerError(503, 'CUSTOMER_SERVICE_UNAVAILABLE')
}

function auditGrant(input: unknown, ownerId: string) {
  if (!input || typeof input !== 'object') return undefined
  const value = input as ObjectValue
  if (value.version !== 'orbis.daily-ledger.audit.v1' || value.ownerId !== ownerId ||
      value.capability !== 'auditLedger' || value.tier !== 'Premium' || value.active !== true ||
      value.certified !== true || (value.role !== 'owner' && value.role !== 'admin')) return undefined
  return { version: value.version, ownerId, capability: value.capability, tier: value.tier,
    active: true, certified: true, role: value.role }
}

export type CustomerServiceOptions = {
  customerSecuritySettings?: boolean;
  googleClientId?: string; googleSignup?: boolean; enabled?: boolean; dailyLedgerWebGrants?: boolean; dailyLedgerAuditGrants?: boolean; origin?: string; publicKey?: string; serviceKey?: string; fetchImpl?: typeof fetch
}
export function createCustomerService(options: CustomerServiceOptions) {
  const request = async (path: string, key: string, body?: unknown, bearer?: string) => {
    const response = await (options.fetchImpl ?? fetch)(AUTHORITY + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { apikey: key, authorization: `Bearer ${bearer ?? key}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw customerResponseError(path, response.status)
    const text = await response.text()
    if (text.length > 65_536) throw new CustomerError(503, 'CUSTOMER_SERVICE_UNAVAILABLE')
    return JSON.parse(text) as unknown
  }
  const ready = () => {
    if (!options.enabled || options.origin !== AUTHORITY || !options.publicKey || !options.serviceKey) {
      throw new CustomerError(503, 'CUSTOMER_AUTH_NOT_CONFIGURED')
    }
  }
  const verify = async (accessToken: string) => {
    if (!accessToken || accessToken.length > 8192) throw new CustomerError(401, 'CUSTOMER_LOGIN_REQUIRED')
    const user = record(await request('/auth/v1/user', options.publicKey!, undefined, accessToken))
    if (typeof user.id !== 'string' || !uuid.test(user.id)) throw new CustomerError(401, 'CUSTOMER_LOGIN_REQUIRED')
    let claims: ObjectValue
    try { claims = record(JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString())) } catch {
      throw new CustomerError(401, 'CUSTOMER_LOGIN_REQUIRED')
    }
    if (claims.sub !== user.id || claims.iss !== AUTHORITY + '/auth/v1' || claims.role !== 'authenticated' ||
        typeof claims.session_id !== 'string' || !uuid.test(claims.session_id)) throw new CustomerError(401, 'CUSTOMER_LOGIN_REQUIRED')
    return { ...user, id: user.id, session_id: claims.session_id,
      email: typeof user.email === 'string' ? user.email : null,
      phone: typeof user.phone === 'string' ? user.phone : null }
  }
  const account = async (user: ObjectValue) => {
    // Auth metadata can supply a display name; it never supplies IDs, roles or access.
    const metadata = record(user.user_metadata ?? {})
    const result = record(await request('/rest/v1/rpc/orbis_customer_bootstrap', options.serviceKey!, {
      p_auth_user_id: user.id,
      p_session_id: user.session_id,
      p_name: typeof metadata.display_name === 'string' ? metadata.display_name.slice(0, 120) : 'Orbis customer',
    }))
    if (typeof result.orbisIdentityId !== 'string' || !identity.test(result.orbisIdentityId) ||
        typeof result.displayId !== 'string' || !/^ORB-U-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/u.test(result.displayId)) {
      throw new CustomerError(503, 'CUSTOMER_IDENTITY_UNAVAILABLE')
    }
    return { orbisIdentityId: result.orbisIdentityId, displayId: result.displayId }
  }
  const sessionResult = async (value: unknown, expectedUser?: string) => {
    const session = record(value)
    if (typeof session.access_token !== 'string' || typeof session.refresh_token !== 'string' ||
        !session.refresh_token || typeof session.expires_in !== 'number' ||
        !Number.isFinite(session.expires_in) || session.expires_in <= 0) {
      throw new CustomerError(503, 'CUSTOMER_SESSION_UNAVAILABLE')
    }
    const user = await verify(session.access_token)
    if (expectedUser && user.id !== expectedUser) throw new CustomerError(401, 'CUSTOMER_GOOGLE_LINK_REQUIRED')
    const customer = await account(user)
    return { version: 'orbis.customer.v1', customer,
      session: { accessToken: session.access_token, refreshToken: session.refresh_token, expiresIn: session.expires_in } }
  }
  async function mayaUser(accessToken: string) {
      ready()
      const user = await verify(accessToken)
      const claims = record(JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString()))
      if (typeof claims.exp !== 'number' || claims.exp <= Date.now() / 1000)
        throw new CustomerError(401, 'CUSTOMER_LOGIN_REQUIRED')
      return user
  }

  async function verifiedSession(accessToken: string, requestedProduct?: string) {
    ready()
    const user = await verify(accessToken)
    const customer = await account(user)
    const session = { version: 'orbis.customer.v1', customer }
    if (requestedProduct !== 'orbis-khata') return session
    const argumentsForGrant = { p_auth_user_id: user.id, p_session_id: user.session_id }
    const [web, audit] = await Promise.all([
      options.dailyLedgerWebGrants
        ? request('/rest/v1/rpc/orbis_daily_ledger_web_grant', options.serviceKey!, argumentsForGrant).catch(() => null)
        : null,
      options.dailyLedgerAuditGrants
        ? request('/rest/v1/rpc/orbis_daily_ledger_audit_grant', options.serviceKey!, argumentsForGrant).catch(() => null)
        : null,
    ])
    const dailyLedger = dailyLedgerCustomerGrant(web, customer.orbisIdentityId)
    const dailyLedgerAudit = auditGrant(audit, customer.orbisIdentityId)
    return { ...session, ...(dailyLedger && { dailyLedger }), ...(dailyLedgerAudit && { dailyLedgerAudit }) }
  }

  function requireGoogle() {
    ready()
    const audience = googleAudience(options.googleClientId)
    if (!audience) throw new CustomerError(503, 'CUSTOMER_GOOGLE_UNAVAILABLE')
    return audience
  }
  const googleState = (digest: string, userId: string | null, subject?: string) =>
    request('/rest/v1/rpc/orbis_customer_google_challenge', options.serviceKey!, {
      p_digest: digest, p_user: userId, p_subject: subject ?? null,
    })
  return {
    security: createCustomerSecurity({ enabled: options.customerSecuritySettings, origin: AUTHORITY, publicKey: options.publicKey,
      serviceKey: options.serviceKey, googleClientId: options.googleClientId, fetchImpl: options.fetchImpl }, async token => { ready(); return verify(token) }),
    available() { return Boolean(options.enabled && options.origin === AUTHORITY && options.publicKey && options.serviceKey) },
    async googleChallenge(accessToken?: string) {
      const clientId = requireGoogle()
      const user = accessToken ? await verify(accessToken) : undefined
      const challenge = googleChallenge()
      const result = record(await googleState(challenge.digest, user?.id ?? null))
      if (result.issued !== true) throw new CustomerError(503, 'CUSTOMER_GOOGLE_UNAVAILABLE')
      return { clientId, nonce: challenge.nonce, nonceDigest: challenge.digest }
    },
    async authenticateGoogle(body: unknown, accessToken?: string) {
      const audience = requireGoogle()
      const user = accessToken ? await verify(accessToken) : undefined
      const proof = await googleSubject(body, audience)
      // New security settings keep Gmail-based identity switching separate from linking.
      if(options.customerSecuritySettings && user?.email && user.email.toLowerCase()!==proof.email){
        throw new CustomerError(409,'CUSTOMER_GOOGLE_ACCOUNT_SWITCH_REQUIRED')
      }
      const signup = !user && options.googleSignup === true
      const state = record(signup
        ? await request('/rest/v1/rpc/orbis_customer_google_signup', options.serviceKey!, {
          p_digest: proof.digest, p_subject: proof.subject, p_email: proof.email,
        })
        : await googleState(proof.digest, user?.id ?? null, proof.subject))
      const newAccount = signup && state.signup === true
      if (!newAccount && (typeof state.userId !== 'string' || !uuid.test(state.userId) || (user && user.id !== state.userId))) {
        throw new CustomerError(401, 'CUSTOMER_GOOGLE_LINK_REQUIRED')
      }
      const session = await request('/auth/v1/token?grant_type=id_token', options.publicKey!,
        { provider: 'google', id_token: proof.idToken, nonce: proof.nonce, ...(user && { link_identity: true }) }, accessToken)
      const signedIn = newAccount
        ? record(await request('/rest/v1/rpc/orbis_customer_google_signup_identity', options.serviceKey!, { p_subject: proof.subject }))
        : state
      if (typeof signedIn.userId !== 'string' || !uuid.test(signedIn.userId)) {
        throw new CustomerError(401, 'CUSTOMER_GOOGLE_LINK_REQUIRED')
      }
      return sessionResult(session, signedIn.userId)
    },
    async authenticate(body: unknown, signup: boolean) {
      ready()
      const input = customerInput(body, signup)
      const credentials = input && passwordCredentials(input)
      if (!input || !credentials) throw new CustomerError(400, 'CUSTOMER_INPUT_INVALID')
      if (signup) {
        const settings = record(await request('/auth/v1/settings', options.publicKey!))
        const external = record(settings.external)
        const phone = 'phone' in credentials
        if (settings.disable_signup === true || external[phone ? 'phone' : 'email'] !== true || settings[phone ? 'phone_autoconfirm' : 'mailer_autoconfirm'] !== true) {
          throw new CustomerError(503, 'CUSTOMER_PASSWORD_SIGNUP_NOT_READY')
        }
      }
      return sessionResult(await request(signup ? '/auth/v1/signup' : '/auth/v1/token?grant_type=password',
        options.publicKey!, { ...credentials, ...(signup ? { data: { display_name: input.name } } : {}) }))
    },
    async refresh(body: unknown) {
      ready()
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new CustomerError(400, 'CUSTOMER_INPUT_INVALID')
      const input = body as ObjectValue
      if (Object.keys(input).length !== 1 || typeof input.refreshToken !== 'string' ||
          !input.refreshToken || input.refreshToken.length > 8192) throw new CustomerError(400, 'CUSTOMER_INPUT_INVALID')
      return sessionResult(await request('/auth/v1/token?grant_type=refresh_token', options.publicKey!, { refresh_token: input.refreshToken }))
    },
    async directory(owner: OwnerBinding, cursor: string | null) {
      ready()
      return directoryResult(await request('/rest/v1/rpc/orbis_customer_directory', options.serviceKey!, {
        p_auth_user_id: owner.authUserId, p_session_id: owner.sessionId, p_after: cursor,
      }))
    },
    async profile(accessToken: string, patch?: unknown) {
      ready()
      const changes = patch === undefined ? null : profileInput(patch)
      const user = await verify(accessToken)
      const customer = await account(user)
      const value = await request('/rest/v1/rpc/orbis_customer_profile', options.serviceKey!, {
        p_auth_user_id: user.id, p_session_id: user.session_id, p_patch: changes,
      })
      return { version: 'orbis.customer.profile.v1', customer, profile: profileResult(value),
        contact: { email: typeof user.email === 'string' ? user.email : null, phone: typeof user.phone === 'string' ? user.phone : null } }
    },
    async product(accessToken: string, project: string, environment: string) {
      ready()
      const scope = productScope(project, environment)
      const user = await verify(accessToken)
      const customer = await account(user)
      const value = await request('/rest/v1/rpc/orbis_customer_product_binding', options.serviceKey!, {
        p_auth_user_id: user.id, p_session_id: user.session_id,
        p_project_id: scope.projectId, p_environment: scope.environment,
      })
      return productBinding(value, { ...scope, orbisIdentityId: customer.orbisIdentityId })
    },
    async mayaAssociation(accessToken: string) {
      const user = await mayaUser(accessToken)
      return request('/rest/v1/rpc/orbis_maya_associate', options.serviceKey!, {
        p_user: user.id, p_session: user.session_id,
      })
    },
    async mayaDeletion(accessToken: string, requestId: string | null) {
      const user = await mayaUser(accessToken)
      return request('/rest/v1/rpc/orbis_maya_deletion', options.serviceKey!, {
        p_user: user.id, p_session: user.session_id, p_request: requestId,
      })
    },
    current(accessToken: string) { return verifiedSession(accessToken) },
    verifiedSession,
    async setDailyLedgerWebGrant(owner: OwnerBinding, body: unknown) {
      ready()
      const sessionId = requireDailyLedgerGrantManager(owner)
      if (!options.dailyLedgerWebGrants) throw new CustomerError(503, 'DAILY_LEDGER_GRANTS_DISABLED')
      const input = dailyLedgerGrantInput(body)
      const result = record(await request('/rest/v1/rpc/orbis_admin_set_daily_ledger_web_grant', options.serviceKey!, {
        p_actor: owner.authUserId, p_actor_identity: owner.orbisIdentityId,
        p_session: sessionId, p_owner: input.ownerId, p_action: input.action,
        p_tier: input.tier, p_expires_at: input.expiresAt, p_request_id: input.requestId,
      }))
      if (result.ownerId !== input.ownerId || result.requestId !== input.requestId || result.action !== input.action) {
        throw new CustomerError(503, 'DAILY_LEDGER_GRANT_RECEIPT_INVALID')
      }
      return { requestId: input.requestId, ownerId: input.ownerId, action: input.action }
    },
    async logout(accessToken: string) {
      ready(); await verify(accessToken)
      // Supabase logout returns an empty response, so do not parse it as JSON.
      const response = await (options.fetchImpl ?? fetch)(AUTHORITY + '/auth/v1/logout?scope=local', {
        method: 'POST', redirect: 'error', headers: { apikey: options.publicKey!, authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) throw new CustomerError(503, 'CUSTOMER_SERVICE_UNAVAILABLE')
      return { signedOut: true }
    },
  }
}
