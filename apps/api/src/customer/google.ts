import { createHash, randomBytes } from 'node:crypto'
import { OAuth2Client } from 'google-auth-library'
import { CustomerError } from './error.js'

const google = new OAuth2Client()
const audiencePattern = /^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/u
const noncePattern = /^[A-Za-z0-9_-]{43}$/u

export function googleAudience(configured: string | undefined) {
  return configured && audiencePattern.test(configured) ? configured : undefined
}

export function googleChallenge() {
  const nonce = randomBytes(32).toString('base64url')
  return { nonce, digest: googleNonceDigest(nonce) }
}

export function googleNonceDigest(nonce: string) {
  return createHash('sha256').update(nonce).digest('hex')
}

export async function googleSubject(body: unknown, audience: string) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 2 || !('nonce' in body) || typeof body.nonce !== 'string' ||
      !noncePattern.test(body.nonce) || !('idToken' in body) || typeof body.idToken !== 'string' ||
      !body.idToken || body.idToken.length > 8192) {
    throw new CustomerError(400, 'CUSTOMER_INPUT_INVALID')
  }
  const { idToken, nonce } = body
  const digest = googleNonceDigest(nonce)
  try {
    const payload = (await google.verifyIdToken({ idToken, audience })).getPayload()
    if (!payload || payload.nonce !== digest || payload.email_verified !== true ||
        typeof payload.email !== 'string' || payload.email.length > 254 || !/^[^\s@]+@[^\s@]+$/u.test(payload.email) ||
        !/^\d{1,255}$/u.test(payload.sub) || payload.exp <= Date.now() / 1000) {
      throw new Error('Invalid Google claims')
    }
    return { subject: payload.sub, email: payload.email.toLowerCase(), digest, idToken, nonce }
  } catch {
    throw new CustomerError(401, 'CUSTOMER_GOOGLE_TOKEN_INVALID')
  }
}
