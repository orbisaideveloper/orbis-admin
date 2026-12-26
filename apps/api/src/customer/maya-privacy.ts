import type { FastifyInstance, FastifyRequest } from 'fastify'
import { CustomerError } from './error.js'

const version = 'orbis.maya.deletion.v1'
const scope = 'orbis-maya'
const id = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u
const unavailable = () => new CustomerError(503, 'MAYA_PRIVACY_UNAVAILABLE')

function submission(value: unknown) {
  if (!value || typeof value !== 'object' || !('scope' in value) || value.scope !== scope)
    throw new CustomerError(403, 'MAYA_SCOPE_REQUIRED')
  if (Object.keys(value).length !== 4 || !('version' in value) || value.version !== version ||
      !('confirm' in value) || value.confirm !== true || !('requestId' in value) ||
      typeof value.requestId !== 'string' || !id.test(value.requestId))
    throw new CustomerError(400, 'MAYA_DELETION_INVALID')
  return value.requestId
}

function receipt(value: unknown, writing: boolean) {
  if (value === 'reauth') throw new CustomerError(401, 'MAYA_REAUTH_REQUIRED')
  if (value === 'denied') throw new CustomerError(401, 'CUSTOMER_LOGIN_REQUIRED')
  if (value === null && !writing) return null
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' ||
      !id.test(value.id) || !('state' in value) || !['pending','completed'].includes(String(value.state)) ||
      typeof value.state !== 'string') throw unavailable()
  return { id: value.id, state: value.state, clearLocalData: value.state === 'completed' }
}

type Deletion = (token: string, requestId: string | null) => Promise<unknown>
export function registerMayaPrivacy(app: FastifyInstance, deletion?: Deletion, associate?: (token: string) => Promise<unknown>) {
  const path = '/maya/privacy/deletion-requests'
  const page = process.env.ORBIS_MAYA_DELETION_PAGE
  const active = process.env.ORBIS_MAYA_DELETION === 'enabled'
  const origins = new Set((process.env.ORBIS_MAYA_ASSOCIATION_ORIGINS ?? '').split(',').map(item => item.trim()))
  const protocol = 'orbis.maya.association.v1'
  app.post('/maya/association', { bodyLimit: 512 }, async request => {
    if (!active || !deletion || !associate) throw unavailable()
    const {origin, authorization} = request.headers
    if (!origin || !origins.has(origin)) throw new CustomerError(403, 'CUSTOMER_ORIGIN_DENIED')
    if (!authorization?.startsWith('Bearer ')) throw new CustomerError(401, 'CUSTOMER_LOGIN_REQUIRED')
    const body = request.body
    if (!body || typeof body !== 'object' || !('scope' in body) || body.scope !== scope)
      throw new CustomerError(403, 'MAYA_SCOPE_REQUIRED')
    if (request.url.includes('?') || Object.keys(body).length !== 2 || !('version' in body) || body.version !== protocol)
      throw new CustomerError(400, 'MAYA_ASSOCIATION_INVALID')
    const state = await associate(authorization.slice(7))
    if (state === 'closed') throw new CustomerError(409, 'MAYA_CLOSED')
    if (state === 'denied') throw new CustomerError(401, 'CUSTOMER_LOGIN_REQUIRED')
    if (state !== 'associated') throw unavailable()
    return { version: protocol, scope, state }
  })
  app.get('/maya/privacy/delete-account', (_, reply) => {
    if (!active || !deletion || !page || !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\/delete-account$/u.test(page))
      throw unavailable()
    return reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
      .header('Referrer-Policy', 'no-referrer').type('text/html; charset=utf-8')
      .send(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Delete Orbis Astro account</title><h1>Delete your Orbis Astro account</h1><p>Sign in again to request removal of your Astro membership, birth profiles and associated Astro data. Your Central ID, shared profile and other products stay intact. A pending request is not a completed deletion. Return here to check progress. Device copies need separate removal after completion.</p><a href="${page}">Sign in to request deletion or check status</a></html>`)
  })
  async function run(request: FastifyRequest, writing: boolean) {
    if (!active || !deletion) throw unavailable()
    if (!request.headers.origin) throw new CustomerError(403, 'CUSTOMER_ORIGIN_DENIED')
    const auth = request.headers.authorization
    if (!auth?.startsWith('Bearer ')) throw new CustomerError(401, 'CUSTOMER_LOGIN_REQUIRED')
    if (request.url.includes('?')) throw new CustomerError(400, 'MAYA_DELETION_INVALID')
    const result = await deletion(auth.slice(7), writing ? submission(request.body) : null)
    return { version, scope, request: receipt(result, writing) }
  }
  app.get(path, request => run(request, false))
  app.post(path, { bodyLimit: 1024 }, async (request, reply) => {
    const result = await run(request, true)
    return reply.code(result.request?.state === 'pending' ? 202 : 200).send(result)
  })
}
