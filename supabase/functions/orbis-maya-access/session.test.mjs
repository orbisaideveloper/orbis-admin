import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
import {runInNewContext} from 'node:vm'
import {decideAccess} from './core.mjs'

const source=stripTypeScriptTypes(readFileSync(new URL('./index.ts',import.meta.url),'utf8').replace(/^import .*$/gm,''))
const userId='11111111-1111-4111-8111-111111111111'
const sessionId='33333333-3333-4333-8333-333333333333'
const identity='22222222-2222-7222-8222-222222222222'
const authIssuer='https://aqcwhqdzniruvoqwfsij.supabase.co'
const body={version:'maya.access.v1',sourceProjectId:'orbis-foundation',userId,authIssuer,projectId:'orbis-maya',capability:'general.chat'}
async function exercise(session,live,grants=[{orbis_identity_id:identity}],issuer=authIssuer,requestBody=body,policy={}) {
 let handler
 const queries=[]
 const sql=async(strings,...args)=>{
  const statement=strings.join('?')
  queries.push(statement)
  if(statement.includes('maya_service_keys'))return policy.missingKey?[]:[{project_id:requestBody.sourceProjectId??body.sourceProjectId,auth_issuer:issuer,central_association_access:policy.association===true}]
  if(statement.includes('central_maya_association_access')){
   assert.equal(args[1],authIssuer)
   assert.equal(args[2],requestBody.userId)
   assert.equal(args[3],session)
   assert.equal(args[4],requestBody.capability)
   return policy.matches??[]
  }
  if(statement.includes('maya_grants'))return grants
  if(statement.includes('auth.sessions')){
   assert.deepEqual(args,[sessionId,userId,identity])
   assert.match(statement,/maya_closures/)
   return live
  }
  return []
 }
 sql.end=async()=>{}
 runInNewContext(source,{Deno:{serve:fn=>{handler=fn},env:{get:()=> 'fixture'}},postgres:()=>sql,
   decideAccess,TextDecoder,TextEncoder,Uint8Array,crypto,Response})
 const response=await handler(new Request('https://fixture.invalid/',{method:'POST',
  headers:{'content-type':'application/json','x-orbis-service-key':'fixture',...(session?{'x-orbis-maya-session':session}:{})},
  body:JSON.stringify({...requestBody,authIssuer:issuer})}))
 return {result:await response.json(),queries}
}
test('strict reporting session requires one matching active customer without enrollment',async()=>{
 const allowed=await exercise(sessionId,[{}])
 assert.equal(allowed.result.sessionId,sessionId)
 assert.equal(allowed.result.allowed,true)
 assert.equal(allowed.queries.some(q=>q.includes('enroll_maya_user')),false)
 for(const data of [await exercise(sessionId,[]),await exercise(sessionId,[{}],[]),await exercise(sessionId,[{}],undefined,'https://other.invalid')]){
  assert.equal(data.result.allowed,false)
  assert.equal('sessionId' in data.result,false)
 }
 assert.equal((await exercise('invalid',[])).result.error,'invalid_session')
})
test('legacy access does not require or expose session extension',async()=>{
 const data=await exercise(null,[])
 assert.equal(data.result.allowed,true)
 assert.equal('sessionId' in data.result,false)
 assert.ok(data.queries.some(q=>q.includes('enroll_maya_user')))
})

test('a valid JSON object missing required access fields is rejected',async()=>{
 const data=await exercise(sessionId,[{}],undefined,authIssuer,{version:'invalid'})
 assert.equal(data.result.error,'invalid_request')
 assert.equal(data.queries.some(q=>q.includes('maya_grants')),false)
})


test('Central association mode allows each eligible account without a grant or enrollment',async()=>{
 const central={...body,sourceProjectId:'orbis-admin'}
 const other='44444444-4444-4444-8444-444444444444'
 const secondIdentity='55555555-5555-7555-8555-555555555555'
 for(const [user,person] of [[userId,identity],[other,secondIdentity]]){
  for(const capability of ['general.chat','dream.analysis','astro.interpretation']){
   const request={...central,userId:user,capability}
   const data=await exercise(sessionId,[],[],authIssuer,request,{association:true,matches:[{orbis_identity_id:person}]})
   assert.equal(data.result.allowed,true)
   assert.equal(data.result.orbisIdentityId,person)
   assert.equal(data.result.sessionId,sessionId)
   assert.equal(data.queries.some(q=>q.includes('enroll_maya_user')||q.includes('maya_grants')),false)
  }
 }
})
test('Central association mode fails closed without session, key, exact unique association',async()=>{
 const central={...body,sourceProjectId:'orbis-admin'}
 const match={orbis_identity_id:identity}
 for(const policy of [{association:true,matches:[]},{association:true,matches:[match,match]}]){
  const data=await exercise(sessionId,[{}],[match],authIssuer,central,policy)
  assert.equal(data.result.allowed,false)
  assert.equal(data.queries.some(q=>q.includes('enroll_maya_user')||q.includes('maya_grants')),false)
 }
 const noSession=await exercise(null,[{}],[match],authIssuer,central,{association:true,matches:[match]})
 assert.equal(noSession.result.allowed,false)
 assert.equal(noSession.queries.some(q=>q.includes('central_maya_association_access')||q.includes('enroll_maya_user')),false)
 const noKey=await exercise(sessionId,[],[],authIssuer,central,{missingKey:true})
 assert.equal(noKey.result.error,'service_key_not_authorized')
})
