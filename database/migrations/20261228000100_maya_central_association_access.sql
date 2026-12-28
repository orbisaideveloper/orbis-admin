-- Additive, default-off policy for a newly registered Maya-only Central service key.
-- Existing legacy/service-grant behavior remains unchanged. No keys or grants seeded.
begin;
alter table orbis_membership.maya_service_keys
 add column central_association_access boolean not null default false,
 add constraint maya_service_key_central_association_scope check (
   not central_association_access or
   (source_project_id='orbis-admin' and auth_issuer is not null
    and auth_issuer='https://aqcwhqdzniruvoqwfsij.supabase.co' and not enroll_users)
 );

-- Called only by the private Edge database connection, never by the client.
-- A Central account must have a live session, explicit Astro association, active
-- identity and active exact reference; a closure or explicit negative grant wins.
create function orbis_membership.central_maya_association_access(
 p_key_hash text, p_issuer text, p_user_id uuid, p_session_id uuid, p_capability text
) returns table(orbis_identity_id uuid)
language sql stable security invoker set search_path=pg_catalog as $$
 select a.orbis_identity_id
 from auth.sessions s
 join auth.users u on u.id=s.user_id
 join orbis_customer.accounts a on a.auth_user_id=u.id
 join orbis_identity.identities i on i.orbis_identity_id=a.orbis_identity_id
 join orbis_customer.maya_associations m on m.identity_id=a.orbis_identity_id
 where s.id=p_session_id and s.user_id=p_user_id
 and u.deleted_at is null and (u.banned_until is null or u.banned_until<=now())
 and (s.not_after is null or s.not_after>now())
 and i.subject_kind='person' and i.lifecycle in ('active','provisional')
 and p_issuer='https://aqcwhqdzniruvoqwfsij.supabase.co'
 and p_capability in ('general.chat','dream.analysis','astro.interpretation')
 and exists(select from orbis_membership.maya_service_keys k
   where k.key_hash=p_key_hash and k.revoked_at is null and k.central_association_access
     and k.source_project_id='orbis-admin' and k.auth_issuer=p_issuer and not k.enroll_users)
 and exists(select from orbis_identity.product_references r
   where r.orbis_identity_id=a.orbis_identity_id and r.project_id='orbis-admin'
     and r.local_entity_type='user' and r.local_entity_id=p_user_id::text and r.revoked_at is null)
 and not exists(select from orbis_customer.maya_closures c where c.identity_id=a.orbis_identity_id)
 and not exists(select from orbis_membership.maya_grants g
   where g.source_project_id='orbis-admin' and g.auth_issuer=p_issuer
     and g.auth_user_id=p_user_id and g.project_id='orbis-maya' and g.capability=p_capability
     and (not g.enabled or g.expires_at<=now() or g.orbis_identity_id<>a.orbis_identity_id))
 limit 2
$$;
revoke all on function orbis_membership.central_maya_association_access(text,text,uuid,uuid,text)
 from public,anon,authenticated,service_role;
commit;
