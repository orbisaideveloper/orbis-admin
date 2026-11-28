import { CustomerError } from './error.js'
import type { OwnerBinding } from '../security/owner.js'

const capability = 'orbis-admin:production:daily-ledger-web.manage'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u

function tier(value: unknown): value is 'Plus' | 'Premium' {
  return value === 'Plus' || value === 'Premium'
}

export function requireDailyLedgerGrantManager(owner: OwnerBinding) {
  if (!owner.sessionId || !owner.capabilities.includes(capability)) {
    throw new CustomerError(403, 'DAILY_LEDGER_GRANT_DENIED')
  }
  return owner.sessionId
}

function expiry(value: unknown): value is string | null {
  if (value === null) return true
  if (typeof value !== 'string' || !utc.test(value)) return false
  const date = new Date(value)
  return !Number.isNaN(date.valueOf()) && date.toISOString() === value
}

export function dailyLedgerGrantInput(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CustomerError(400, 'DAILY_LEDGER_GRANT_INPUT_INVALID')
  }
  const input = value as Record<string, unknown>
  if (Object.keys(input).some(key => !['ownerId', 'requestId', 'action', 'tier', 'expiresAt'].includes(key)) ||
      typeof input.ownerId !== 'string' || !uuid.test(input.ownerId) || input.ownerId[14] !== '7' ||
      typeof input.requestId !== 'string' || !uuid.test(input.requestId)) {
    throw new CustomerError(400, 'DAILY_LEDGER_GRANT_INPUT_INVALID')
  }
  const ids = { ownerId: input.ownerId, requestId: input.requestId }
  if (input.action === 'revoke' && Object.keys(input).length === 3) {
    return { ...ids, action: input.action, tier: null, expiresAt: null }
  }
  if (input.action === 'grant' && tier(input.tier) && expiry(input.expiresAt)) {
    return { ...ids, action: input.action, tier: input.tier, expiresAt: input.expiresAt }
  }
  throw new CustomerError(400, 'DAILY_LEDGER_GRANT_INPUT_INVALID')
}

export function dailyLedgerCustomerGrant(value: unknown, ownerId: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const grant = value as Record<string, unknown>
  if (grant.version !== 'orbis.daily-ledger.web.v1' || grant.ownerId !== ownerId ||
      grant.capability !== 'webLedger' || !tier(grant.tier) || grant.active !== true || grant.certified !== true) {
    return undefined
  }
  return { version: grant.version, ownerId, capability: grant.capability,
    tier: grant.tier, active: grant.active, certified: grant.certified }
}
