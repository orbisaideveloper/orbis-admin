-- DISPOSABLE PostgreSQL only. Synthetic Auth and identity fixture; real
-- membership/closure schema and new reviewed migration. Never run on live DB.
\set ON_ERROR_STOP on
create role anon; create role authenticated; create role service_role;
create schema auth; create schema orbis_customer; create schema orbis_identity;
create table auth.users(id uuid primary key, deleted_at timestamptz, banned_until timestamptz);
create table auth.sessions(id uuid primary key, user_id uuid, created_at timestamptz default now(), not_after timestamptz);
create table orbis_identity.identities(orbis_identity_id uuid primary key, subject_kind text, lifecycle text);
create table orbis_identity.product_references(orbis_identity_id uuid,project_id text,local_entity_type text,local_entity_id text,revoked_at timestamptz);
create table orbis_customer.accounts(auth_user_id uuid primary key,orbis_identity_id uuid unique);
create table orbis_customer.product_bindings(orbis_identity_id uuid,project_id text,disabled_at timestamptz);
create table orbis_customer.maya_birth_profiles(orbis_identity_id uuid);
\ir ../control/maya-membership.sql
\ir ../control/maya-astro-capability.sql
\ir ../control/maya-service-keys.schema-snapshot.sql
\ir ../migrations/20261226000100_maya_privacy.sql
-- Pre-existing legacy key remains default-off after upgrade.
insert into orbis_membership.maya_service_keys(service_key_id,source_project_id,key_hash,label,auth_issuer,enroll_users)
values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','orbis-foundation',repeat('a',64),'legacy fixture','https://legacy.example',true);
\ir ../migrations/20261228000100_maya_central_association_access.sql
insert into orbis_membership.maya_service_keys(service_key_id,source_project_id,key_hash,label,auth_issuer,central_association_access)
values ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','orbis-admin',repeat('b',64),'central fixture','https://aqcwhqdzniruvoqwfsij.supabase.co',true);
insert into auth.users(id) values ('11111111-1111-4111-8111-111111111111'),('22222222-2222-4222-8222-222222222222');
insert into auth.sessions(id,user_id) values
 ('33333333-3333-4333-8333-333333333333','11111111-1111-4111-8111-111111111111'),
 ('44444444-4444-4444-8444-444444444444','22222222-2222-4222-8222-222222222222');
insert into orbis_identity.identities values
 ('55555555-5555-7555-8555-555555555555','person','active'),
 ('66666666-6666-7666-8666-666666666666','person','provisional');
insert into orbis_customer.accounts values
 ('11111111-1111-4111-8111-111111111111','55555555-5555-7555-8555-555555555555'),
 ('22222222-2222-4222-8222-222222222222','66666666-6666-7666-8666-666666666666');
insert into orbis_identity.product_references values
 ('55555555-5555-7555-8555-555555555555','orbis-admin','user','11111111-1111-4111-8111-111111111111',null),
 ('66666666-6666-7666-8666-666666666666','orbis-admin','user','22222222-2222-4222-8222-222222222222',null);
-- An unrelated logged-in account still has no Astro association.
select public.orbis_maya_associate('11111111-1111-4111-8111-111111111111','33333333-3333-4333-8333-333333333333');

do $$
declare
 issuer constant text := 'https://aqcwhqdzniruvoqwfsij.supabase.co';
 usr constant uuid := '11111111-1111-4111-8111-111111111111';
 other_user constant uuid := '22222222-2222-4222-8222-222222222222';
 sid constant uuid := '33333333-3333-4333-8333-333333333333';
 other_sid constant uuid := '44444444-4444-4444-8444-444444444444';
 person constant uuid := '55555555-5555-7555-8555-555555555555';
 other_person constant uuid := '66666666-6666-7666-8666-666666666666';
 cap text;
begin
 if exists(select from orbis_membership.maya_service_keys where key_hash=repeat('a',64) and central_association_access) then raise exception 'legacy default changed'; end if;
 begin
  update orbis_membership.maya_service_keys set central_association_access=true where key_hash=repeat('a',64);
  raise exception 'legacy key was allowed to expand policy';
 exception when check_violation then null; end;
 foreach cap in array array['general.chat','dream.analysis','astro.interpretation'] loop
  if (select orbis_identity_id from orbis_membership.central_maya_association_access(repeat('b',64),issuer,usr,sid,cap)) is distinct from person then raise exception 'associated user denied %',cap; end if;
 end loop;
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),issuer,other_user,other_sid,'general.chat')) then raise exception 'unassociated identity allowed'; end if;
 perform public.orbis_maya_associate(other_user,other_sid);
 if (select orbis_identity_id from orbis_membership.central_maya_association_access(repeat('b',64),issuer,other_user,other_sid,'general.chat')) is distinct from other_person then raise exception 'new user requires explicit grant'; end if;
 if exists(select from orbis_membership.maya_grants) then raise exception 'grant rows manufactured'; end if;
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),issuer,usr,other_sid,'general.chat')) then raise exception 'cross-account session'; end if;
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),issuer,usr,null,'general.chat')) then raise exception 'no session'; end if;
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),'https://wrong.example',usr,sid,'general.chat')) then raise exception 'wrong issuer'; end if;
 if exists(select from orbis_membership.central_maya_association_access(repeat('a',64),issuer,usr,sid,'general.chat')) then raise exception 'legacy key'; end if;
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),issuer,usr,sid,'admin.deploy')) then raise exception 'out-of-scope capability'; end if;
 update auth.sessions set not_after=now()-interval '1 second' where id=sid;
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),issuer,usr,sid,'general.chat')) then raise exception 'expired session'; end if;
 update auth.sessions set not_after=null where id=sid;
 update auth.users set deleted_at=now() where id=usr;
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),issuer,usr,sid,'general.chat')) then raise exception 'deleted auth user'; end if;
 update auth.users set deleted_at=null where id=usr;
 update auth.users set banned_until=now()+interval '1 day' where id=usr;
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),issuer,usr,sid,'general.chat')) then raise exception 'banned auth user'; end if;
 update auth.users set banned_until=null where id=usr;
 update orbis_identity.product_references set revoked_at=now() where local_entity_id=usr::text;
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),issuer,usr,sid,'general.chat')) then raise exception 'revoked reference'; end if;
 update orbis_identity.product_references set revoked_at=null where local_entity_id=usr::text;
 update orbis_identity.identities set lifecycle='suspended' where orbis_identity_id=person;
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),issuer,usr,sid,'general.chat')) then raise exception 'inactive identity'; end if;
 update orbis_identity.identities set lifecycle='active' where orbis_identity_id=person;
 insert into orbis_membership.maya_grants(source_project_id,auth_issuer,auth_user_id,orbis_identity_id,capability,enabled,expires_at)
 values('orbis-admin',issuer,usr,person,'general.chat',false,now()+interval '1 day');
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),issuer,usr,sid,'general.chat')) then raise exception 'explicit disabled grant overridden'; end if;
 update orbis_membership.maya_grants set enabled=true,expires_at=now()-interval '1 second'
 where source_project_id='orbis-admin' and auth_issuer=issuer and auth_user_id=usr and project_id='orbis-maya' and capability='general.chat';
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),issuer,usr,sid,'general.chat')) then raise exception 'expired grant overridden'; end if;
 update orbis_membership.maya_grants set expires_at=now()+interval '1 day',orbis_identity_id=other_person
 where source_project_id='orbis-admin' and auth_issuer=issuer and auth_user_id=usr and project_id='orbis-maya' and capability='general.chat';
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),issuer,usr,sid,'general.chat')) then raise exception 'foreign identity grant'; end if;
 delete from orbis_membership.maya_grants
 where source_project_id='orbis-admin' and auth_issuer=issuer and auth_user_id=usr and project_id='orbis-maya' and capability='general.chat';
 if (select orbis_identity_id from orbis_membership.central_maya_association_access(repeat('b',64),issuer,usr,sid,'general.chat')) is distinct from person then raise exception 'scoped fixture cleanup did not restore association policy'; end if;
 insert into orbis_customer.maya_closures(identity_id) values(person);
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),issuer,usr,sid,'general.chat')) then raise exception 'closed account'; end if;
 if (select orbis_identity_id from orbis_membership.central_maya_association_access(repeat('b',64),issuer,other_user,other_sid,'general.chat')) is distinct from other_person then raise exception 'unrelated account impacted'; end if;
 update orbis_membership.maya_service_keys set revoked_at=now() where key_hash=repeat('b',64);
 if exists(select from orbis_membership.central_maya_association_access(repeat('b',64),issuer,other_user,other_sid,'general.chat')) then raise exception 'revoked service key allowed'; end if;
 if has_function_privilege('anon','orbis_membership.central_maya_association_access(text,text,uuid,uuid,text)','EXECUTE') or
 has_function_privilege('authenticated','orbis_membership.central_maya_association_access(text,text,uuid,uuid,text)','EXECUTE') or
 has_function_privilege('service_role','orbis_membership.central_maya_association_access(text,text,uuid,uuid,text)','EXECUTE') then raise exception 'private policy exposed'; end if;
 if (select count(*) from orbis_customer.accounts)<>2 or (select count(*) from orbis_identity.identities)<>2 then raise exception 'identity mutated'; end if;
end;
$$;
select 'Maya Central association policy: PASS; no duplicate identity, legacy unchanged, fail-closed' as result;
