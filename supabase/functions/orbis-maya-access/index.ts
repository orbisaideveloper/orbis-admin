import 'jsr:@supabase/functions-js/edge-runtime.d.ts'
import postgres from 'npm:postgres@3.4.7'
import { decideAccess } from './core.mjs'
const json = (status:number, body:unknown) => new Response(JSON.stringify(body), {
  status, headers: {'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'},
})
async function readBody(request:Request) {
  try {
    const reader=request.body?.getReader();if(!reader)return json(400,{error:'invalid_request'})
    const chunks:Uint8Array[]=[];let size=0
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.length;
      if (size > 4096) {
        await reader.cancel();
        return json(413, { error: 'input_too_large' });
      }
      chunks.push(value);
    }
    const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length}
    return {body:JSON.parse(new TextDecoder().decode(bytes)) as unknown}
  }catch{return json(400,{error:'invalid_request'})}
}
Deno.serve(async request => {
  if(request.method!=='POST')return json(405,{error:'method_not_allowed'})
  const key=request.headers.get('x-orbis-service-key')?.trim()
  if(!key)return json(401,{error:'service_key_required'})
  if(!request.headers.get('content-type')?.startsWith('application/json'))return json(400,{error:'json_required'})
  const parsed=await readBody(request)
  if(parsed instanceof Response)return parsed
  const {body}=parsed
  const sessionId=request.headers.get('x-orbis-maya-session')
  if(sessionId!==null && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(sessionId))
    return json(400,{error:'invalid_session'})
  const databaseUrl=Deno.env.get('SUPABASE_DB_URL')
  if(!databaseUrl)return json(503,{error:'policy_unavailable'})
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key))
  const keyHash=[...new Uint8Array(digest)].map(byte=>byte.toString(16).padStart(2,'0')).join('')
  const sql=postgres(databaseUrl,{max:1,prepare:false,idle_timeout:2,connect_timeout:5})
  try {
    const sources=await sql`select source_project_id as project_id, auth_issuer, central_association_access from orbis_membership.maya_service_keys where key_hash=${keyHash} and revoked_at is null limit 1`
    if(sources.length!==1)return json(403,{error:'service_key_not_authorized'})
    const result=await decideAccess(body,sources[0].project_id,async (input:{sourceProjectId:string;authIssuer:string;userId:string;projectId:string;capability:string})=>{
      if(sources[0].auth_issuer!==input.authIssuer)return []
      if(sources[0].central_association_access){
        if(!sessionId)return []
        const matches=await sql`
          select orbis_identity_id from orbis_membership.central_maya_association_access(
            ${keyHash},${input.authIssuer},${input.userId}::uuid,${sessionId}::uuid,${input.capability})`
        return matches.map(row=>row.orbis_identity_id)
      }
      if(!sessionId)await sql`select orbis_membership.enroll_maya_user(${keyHash},${input.authIssuer},${input.userId}::uuid)`
      const rows=await sql`
        select g.orbis_identity_id from orbis_membership.maya_grants g
        join orbis_identity.identities i using(orbis_identity_id)
        where g.source_project_id=${input.sourceProjectId} and g.auth_issuer=${input.authIssuer}
          and g.auth_user_id=${input.userId}::uuid and g.project_id=${input.projectId}
          and g.capability=${input.capability} and g.enabled and g.expires_at>now()
          and i.lifecycle in ('active','provisional') and i.subject_kind='person'
          and exists(select 1 from orbis_identity.product_references p
            where p.orbis_identity_id=g.orbis_identity_id and p.project_id=g.source_project_id
              and p.local_entity_type='user' and p.local_entity_id=g.auth_user_id::text and p.revoked_at is null)
        limit 2`
      if(sessionId){
        if(rows.length!==1 || input.authIssuer!=='https://aqcwhqdzniruvoqwfsij.supabase.co')return []
        const live=await sql`select 1 from auth.sessions s join auth.users u on s.user_id=u.id
          join orbis_customer.accounts a on a.auth_user_id=s.user_id
          where s.id=${sessionId}::uuid and s.user_id=${input.userId}::uuid
          and u.deleted_at is null and (s.not_after is null or s.not_after>now())
          and a.orbis_identity_id=${rows[0].orbis_identity_id}::uuid
          and not exists(select from orbis_customer.maya_closures c where c.identity_id=a.orbis_identity_id)`
        if(live.length!==1)return []
      }
      return rows.map(row=>row.orbis_identity_id)
    })
    if(!result)return json(400,{error:'invalid_request'})
    const responseBody=sessionId && result.allowed ? {...result,sessionId} : result
    return json(200,responseBody)
  }catch{return json(503,{error:'policy_unavailable'})}
  finally{await sql.end({timeout:1})}
})
