import Fastify from 'fastify'
import {afterEach, expect, it, vi} from 'vitest'
import {createCustomerService} from '../customer/service'
import {registerCustomerRoutes} from './customer'

const origin='https://localhost'
const issuer='https://aqcwhqdzniruvoqwfsij.supabase.co'
const sub='11111111-1111-4111-8111-111111111111'
const sid='22222222-2222-4222-8222-222222222222'
const id='33333333-3333-4333-8333-333333333333'
const url='/api/v1/customer/maya/privacy/deletion-requests'
const page='/api/v1/customer/maya/privacy/delete-account'
const payload={version:'orbis.maya.deletion.v1',scope:'orbis-maya',requestId:sid,confirm:true}
const token=(patch={})=>'Bearer header.'+Buffer.from(JSON.stringify({iss:issuer+'/auth/v1',role:'authenticated',sub,session_id:sid,exp:Date.now()/1000+300,...patch})).toString('base64url')+'.fixture'
function setup(result:unknown=null,enabled=true){
 vi.stubEnv('ORBIS_MAYA_DELETION',enabled?'enabled':'')
 const mock=vi.fn(async (path:RequestInfo|URL,_options?:RequestInit)=>Response.json(String(path).endsWith('/user')?{id:sub}:result))
 const service=createCustomerService({enabled:true,origin:issuer,publicKey:'fixture',serviceKey:'fixture',fetchImpl:mock})
 const app=Fastify()
 registerCustomerRoutes(app,service,[origin])
 return {app,mock}
}
afterEach(()=>vi.unstubAllEnvs())
const headers={origin,authorization:token()}
it('verifies session and reuses the canonical receipt without trusting body identifiers',async()=>{
 const {app,mock}=setup({state:'pending',id,secret:'not returned'})
 const post=()=>app.inject({method:'POST',url,headers,payload})
 for(const response of [await post(),await post()]){
  expect(response.statusCode).toBe(202)
  expect(response.json()).toEqual({version:payload.version,scope:payload.scope,request:{id,state:'pending',clearLocalData:false}})
 }
 expect(JSON.parse(String(mock.mock.calls[1][1]?.body))).toEqual({p_user:sub,p_session:sid,p_request:sid})
 expect(mock.mock.calls[1][0]).toBe(issuer+'/rest/v1/rpc/orbis_maya_deletion')
 expect((await setup().app.inject({url,headers})).json().request).toBeNull()
 const done=await setup({state:'completed',id}).app.inject({method:'POST',url,headers,payload})
 expect(done.statusCode).toBe(200)
 expect(done.json().request.clearLocalData).toBe(true)
})
it('denies invalid auth, issuer, sub, expiry, origin and scope before persistence',async()=>{
 const {app,mock}=setup()
 for(const patch of [{iss:'wrong'},{sub:id},{session_id:'bad'},{exp:1},{exp:null}])
  expect((await app.inject({url,headers:{origin,authorization:token(patch)}})).statusCode).toBe(401)
 expect(mock.mock.calls.every(([path])=>String(path).endsWith('/user'))).toBe(true)
 for(const [h,status] of [[{origin},401],[{...headers,origin:'https://other.test'},403],[{authorization:token()},403]] as const)
  expect((await app.inject({url,headers:h})).statusCode).toBe(status)
 expect((await app.inject({url:url+'?owner=1',headers})).statusCode).toBe(400)
 for(const body of [{},'bad',{...payload,scope:'central'},{...payload,confirm:false},{...payload,version:'no'},{...payload,requestId:1},{...payload,requestId:'invalid'},{...payload,userId:sub},{...payload,requestId:undefined,x:1},{...payload,confirm:undefined,x:1},{...payload,version:undefined,x:1}])
  expect([400,403]).toContain((await app.inject({method:'POST',url,headers:{...headers,'content-type':'application/json'},payload:JSON.stringify(body)})).statusCode)
})
it('fails closed on bad upstream data, revocation and disabled setup',async()=>{
 expect((await setup(null,false).app.inject({url,headers})).statusCode).toBe(503)
 for(const value of [null,1,{}, {id:1},{id:'invalid'},{id},{id,state:['pending']},{id,state:'erased'},'reauth','denied']){
  const response=await setup(value).app.inject({method:'POST',url,headers,payload})
  expect(response.statusCode).toBe(typeof value==='string'?401:503)
 }
})
it('only links to configured HTTPS customer page and never echoes query parameters',async()=>{
 for(const target of ['', 'https://bad.test/delete-account?redirect=evil','https://astro.example/delete-account']){
  vi.stubEnv('ORBIS_MAYA_DELETION_PAGE',target)
  const response=await setup().app.inject({url:page+'?email=secret'})
  expect(response.statusCode).toBe(target.endsWith('/delete-account')?200:503)
  expect(response.body).not.toContain('secret')
 }
})

const association='/api/v1/customer/maya/association'
const body={version:'orbis.maya.association.v1',scope:'orbis-maya'}
const join={method:'POST' as const,url:association,headers,payload:body}
it('associates the verified Central session only and accepts safe retries',async()=>{
 vi.stubEnv('ORBIS_MAYA_ASSOCIATION_ORIGINS',origin)
 const {app,mock}=setup('associated')
 for(const response of [await app.inject(join),await app.inject(join)]){
  expect(response.statusCode).toBe(200)
  expect(response.json()).toEqual({...body,state:'associated'})
 }
 expect(mock.mock.calls[1][0]).toBe(issuer+'/rest/v1/rpc/orbis_maya_associate')
 expect(JSON.parse(String(mock.mock.calls[1][1]?.body))).toEqual({p_user:sub,p_session:sid})
})
it('matches complete configured origins after trimming and deduplication',async()=>{
 vi.stubEnv('ORBIS_MAYA_ASSOCIATION_ORIGINS',` https://other.test , ${origin} , ${origin} `)
 expect((await setup('associated').app.inject(join)).statusCode).toBe(200)
 vi.stubEnv('ORBIS_MAYA_ASSOCIATION_ORIGINS',`${origin}.invalid`)
 const denied=setup('associated')
 expect((await denied.app.inject(join)).statusCode).toBe(403)
 expect(denied.mock).not.toHaveBeenCalled()
})
it('rejects unapproved origins, identities, input, sessions and unavailable configuration',async()=>{
 vi.stubEnv('ORBIS_MAYA_ASSOCIATION_ORIGINS',undefined)
 expect((await setup().app.inject(join)).statusCode).toBe(403)
 vi.stubEnv('ORBIS_MAYA_ASSOCIATION_ORIGINS',origin)
 expect((await setup(null,false).app.inject(join)).statusCode).toBe(503)
 const {app,mock}=setup()
 expect((await app.inject({...join,headers:{origin}})).statusCode).toBe(401)
 expect((await app.inject({...join,headers:{authorization:token()}})).statusCode).toBe(403)
 for(const payload of [false,{}, {scope:'other'},'bad'])
  expect((await app.inject({...join,payload:JSON.stringify(payload),headers:{...headers,'content-type':'application/json'}})).statusCode).toBe(403)
 for(const payload of [{...body,userId:id},{...body,version:'other'},{scope:body.scope,grant:true}])
  expect((await app.inject({...join,payload})).statusCode).toBe(400)
 expect((await app.inject({...join,url:association+'?id=1'})).statusCode).toBe(400)
 expect(mock).not.toHaveBeenCalled()
 for(const claims of [{sub:id},{iss:'other'},{exp:0}])
  expect((await app.inject({...join,headers:{origin,authorization:token(claims)}})).statusCode).toBe(401)
 expect(mock).toHaveBeenCalledTimes(3)
})
it('preserves closure status and rejects a missing or denied association',async()=>{
 vi.stubEnv('ORBIS_MAYA_ASSOCIATION_ORIGINS',origin)
 const closed=await setup('closed').app.inject(join)
 expect(closed.statusCode).toBe(409)
 expect(closed.json()).toEqual({error:'MAYA_CLOSED'})
 expect((await setup('denied').app.inject(join)).statusCode).toBe(401)
 expect((await setup().app.inject(join)).statusCode).toBe(503)
})
