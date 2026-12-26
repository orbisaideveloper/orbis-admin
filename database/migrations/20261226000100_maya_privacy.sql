-- Local review only. Central database. Requires the established customer, membership and Auth schemas.
begin;
create table orbis_customer.maya_closures(
 identity_id uuid primary key references orbis_identity.identities(orbis_identity_id),
 receipt uuid not null unique default gen_random_uuid(),
 submitted_at timestamptz not null default clock_timestamp(),
 completed_at timestamptz,
 purge_proof uuid unique,
 check ((completed_at is null) = (purge_proof is null))
);
alter table orbis_customer.maya_closures enable row level security;
alter table orbis_customer.maya_closures force row level security;
revoke all on orbis_customer.maya_closures from public,anon,authenticated,service_role;

-- The birth RPC takes this same lock. Guard future writes even through automatic enrollment.
create function orbis_customer.guard_maya_closed() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 perform pg_advisory_xact_lock(hashtextextended('maya-birth-profiles:'||new.orbis_identity_id::text,0));
 if exists(select from orbis_customer.maya_closures where identity_id=new.orbis_identity_id)
 then raise exception 'MAYA_CLOSED'; end if;
 return new;
end $$;
revoke all on function orbis_customer.guard_maya_closed() from public,anon,authenticated,service_role;
create trigger maya_birth_closed before insert or update on orbis_customer.maya_birth_profiles
 for each row execute function orbis_customer.guard_maya_closed();
create trigger maya_binding_closed before insert or update on orbis_customer.product_bindings
 for each row when(new.project_id='orbis-maya' and new.disabled_at is null)
 execute function orbis_customer.guard_maya_closed();
create trigger maya_grant_closed before insert or update on orbis_membership.maya_grants
 for each row when(new.project_id='orbis-maya' and new.enabled)
 execute function orbis_customer.guard_maya_closed();

-- Explicit Astro lifecycle association only. No legacy local user, entitlement or AI grant.
create table orbis_customer.maya_associations(
 identity_id uuid primary key references orbis_identity.identities(orbis_identity_id)
);
alter table orbis_customer.maya_associations enable row level security;
alter table orbis_customer.maya_associations force row level security;
revoke all on orbis_customer.maya_associations from public,anon,authenticated,service_role;

-- Shared session validation and identity lock. Only callable by the owning definer functions.
create function orbis_customer.lock_maya_session(p_user uuid,p_session uuid)
returns table(identity_id uuid,session_created_at timestamptz)
language plpgsql security invoker set search_path=pg_catalog as $$
begin
 select a.orbis_identity_id,s.created_at into identity_id,session_created_at
 from auth.sessions s join auth.users u on u.id=s.user_id
 join orbis_customer.accounts a on a.auth_user_id=u.id
 join orbis_identity.identities i using(orbis_identity_id)
 where s.id=p_session and s.user_id=p_user and u.deleted_at is null
 and (s.not_after is null or s.not_after>clock_timestamp())
 and i.subject_kind='person' and i.lifecycle in ('active','provisional')
 for share of s,u,a,i;
 if found then
  perform pg_advisory_xact_lock(hashtextextended('maya-birth-profiles:'||identity_id::text,0));
  return next;
 end if;
end $$;
revoke all on function orbis_customer.lock_maya_session(uuid,uuid) from public,anon,authenticated,service_role;

create function public.orbis_maya_associate(p_user uuid,p_session uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare ident uuid;
begin
 select m.identity_id into ident
 from orbis_customer.lock_maya_session(p_user,p_session) m;
 if not found then return '"denied"'::jsonb; end if;
 if exists(select from orbis_customer.maya_closures where identity_id=ident)
 then return '"closed"'::jsonb; end if;
 insert into orbis_customer.maya_associations(identity_id) values(ident) on conflict do nothing;
 return '"associated"'::jsonb;
end $$;
revoke all on function public.orbis_maya_associate(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.orbis_maya_associate(uuid,uuid) to service_role;

create function orbis_customer.maya_deletion(p_user uuid,p_session uuid,p_request uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare ident uuid; signed_at timestamptz; ticket orbis_customer.maya_closures;
begin
 select m.identity_id,m.session_created_at into ident,signed_at
 from orbis_customer.lock_maya_session(p_user,p_session) m;
 if not found then return '"denied"'::jsonb; end if;
 select * into ticket from orbis_customer.maya_closures where identity_id=ident;
 if not found then
  if p_request is null then return null; end if;
  -- Allow former members to remove remaining data, but never close an unrelated Central account.
  if not exists(select from orbis_customer.product_bindings where orbis_identity_id=ident and project_id='orbis-maya')
     and not exists(select from orbis_membership.maya_grants where orbis_identity_id=ident and project_id='orbis-maya')
     and not exists(select from orbis_customer.maya_associations where identity_id=ident)
     and not exists(select from orbis_customer.maya_birth_profiles where orbis_identity_id=ident)
    then return '"denied"'::jsonb; end if;
  if signed_at is null or signed_at not between clock_timestamp()-interval '5 minutes' and clock_timestamp()
    then return '"reauth"'::jsonb; end if;
  -- One immutable operation per Central identity. No client identifier is used as an authority.
  insert into orbis_customer.maya_closures(identity_id) values(ident) returning * into ticket;
  update orbis_customer.product_bindings set disabled_at=clock_timestamp()
   where orbis_identity_id=ident and project_id='orbis-maya' and disabled_at is null;
  update orbis_membership.maya_grants set enabled=false
   where orbis_identity_id=ident and project_id='orbis-maya' and enabled;
 end if;
 return jsonb_build_object('id',ticket.receipt,'state',case when ticket.completed_at is null then 'pending' else 'completed' end);
end $$;
revoke all on function orbis_customer.maya_deletion(uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function orbis_customer.maya_deletion(uuid,uuid,uuid) to service_role;
create function public.orbis_maya_deletion(p_user uuid,p_session uuid,p_request uuid)
returns jsonb language sql security invoker set search_path=pg_catalog as $$
 select orbis_customer.maya_deletion(p_user,p_session,p_request)
$$;
revoke all on function public.orbis_maya_deletion(uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.orbis_maya_deletion(uuid,uuid,uuid) to service_role;

-- Restricted operator only, never exposed to API service_role. Check external purge evidence independently.
create function orbis_customer.finish_maya_deletion(p_receipt uuid,p_purge_proof uuid)
returns void language plpgsql security invoker set search_path=pg_catalog as $$
declare ticket orbis_customer.maya_closures;
begin
 select * into strict ticket from orbis_customer.maya_closures where receipt=p_receipt for update;
 if p_purge_proof is null then raise exception 'PURGE_EVIDENCE_REQUIRED'; end if;
 if ticket.completed_at is not null then
   if ticket.purge_proof<>p_purge_proof then raise exception 'PROOF_CONFLICT'; end if;
   return;
 end if;
 perform pg_advisory_xact_lock(hashtextextended('maya-birth-profiles:'||ticket.identity_id::text,0));
 delete from orbis_customer.maya_associations where identity_id=ticket.identity_id;
 delete from orbis_customer.maya_birth_profiles where orbis_identity_id=ticket.identity_id;
 delete from orbis_customer.product_bindings where orbis_identity_id=ticket.identity_id and project_id='orbis-maya';
 delete from orbis_membership.maya_grants where orbis_identity_id=ticket.identity_id and project_id='orbis-maya';
 update orbis_customer.maya_closures set completed_at=clock_timestamp(),purge_proof=p_purge_proof where receipt=p_receipt;
end $$;
revoke all on function orbis_customer.finish_maya_deletion(uuid,uuid) from public,anon,authenticated,service_role;
commit;
