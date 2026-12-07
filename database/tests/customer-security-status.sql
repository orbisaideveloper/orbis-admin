-- Execute only in a fresh disposable cluster. psql -X -f database/tests/customer-security-status.sql
\set ON_ERROR_STOP on
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE SCHEMA auth;
CREATE SCHEMA orbis_customer;
CREATE SCHEMA orbis_identity;
CREATE TABLE auth.users (id uuid PRIMARY KEY, encrypted_password text, deleted_at timestamptz);
CREATE TABLE auth.sessions (id uuid PRIMARY KEY, user_id uuid, not_after timestamptz);
CREATE TABLE auth.identities (id uuid PRIMARY KEY, user_id uuid, provider text, provider_id text, identity_data jsonb);
CREATE TABLE orbis_customer.accounts (auth_user_id uuid PRIMARY KEY, orbis_identity_id uuid);
CREATE TABLE orbis_identity.identities (orbis_identity_id uuid PRIMARY KEY, subject_kind text, lifecycle text);
\ir ../migrations/20261207120000_customer_security_status.sql

DO $$
DECLARE
  one uuid := '10000000-0000-4000-8000-000000000001';
  two uuid := '10000000-0000-4000-8000-000000000002';
  live uuid := '20000000-0000-4000-8000-000000000001';
  other_session uuid := '20000000-0000-4000-8000-000000000002';
  expired uuid := '20000000-0000-4000-8000-000000000003';
  function_name constant text := 'public.orbis_customer_security_status(uuid,uuid)';
  execute_privilege constant text := 'EXECUTE';
  google_provider constant text := 'google';
  result jsonb;
BEGIN
  IF has_function_privilege('anon',function_name,execute_privilege) OR has_function_privilege('authenticated',function_name,execute_privilege)
     OR NOT has_function_privilege('service_role',function_name,execute_privilege) THEN
    RAISE EXCEPTION 'Unexpected execute permissions';
  END IF;
  INSERT INTO auth.users VALUES (one,'',NULL), (two,'synthetic-hash-must-not-leave-db',NULL);
  INSERT INTO auth.sessions VALUES (live,one,NULL), (other_session,two,NULL), (expired,one,now()-interval '1 minute');
  INSERT INTO orbis_customer.accounts VALUES (one,one), (two,two);
  INSERT INTO orbis_identity.identities VALUES (one,'person','provisional'), (two,'person','active');
  INSERT INTO auth.identities VALUES
    ('30000000-0000-4000-8000-000000000001',one,google_provider,'234','{"email":"trusted@example.test","email_verified":true,"sub":"private"}'),
    ('30000000-0000-4000-8000-000000000002',one,google_provider,'456','{"email":"untrusted@example.test","email_verified":false}'),
    ('30000000-0000-4000-8000-000000000003',two,google_provider,'777','{"email":"other@example.test","email_verified":true}'),
    ('30000000-0000-4000-8000-000000000004',one,'other','999','{"email":"excluded@example.test","email_verified":true}');
  result := public.orbis_customer_security_status(one,live);
  IF result IS DISTINCT FROM '{"passwordSet":false,"googleAccounts":[{"email":"trusted@example.test"},{"email":null}]}'::jsonb THEN
    RAISE EXCEPTION 'Projection returned missing or unrelated data: %', result;
  END IF;
  IF public.orbis_customer_security_status(two,other_session) IS DISTINCT FROM
      '{"passwordSet":true,"googleAccounts":[{"email":"other@example.test"}]}'::jsonb THEN
    RAISE EXCEPTION 'Configured password not reported or hash escaped';
  END IF;
  IF public.orbis_customer_security_status(two,live) IS NOT NULL OR public.orbis_customer_security_status(one,expired) IS NOT NULL THEN
    RAISE EXCEPTION 'Cross-account or expired session was accepted';
  END IF;
  IF NOT public.orbis_customer_password_google_proof(one,live,repeat('a',64),NULL)
    OR public.orbis_customer_password_google_proof(one,other_session,repeat('a',64),'234')
    OR public.orbis_customer_password_google_proof(one,live,repeat('a',64),'777')
    OR public.orbis_customer_password_google_proof(one,live,repeat('a',64),'234') THEN
    RAISE EXCEPTION 'Wrong user/session accepted or mismatched challenge not consumed';
  END IF;
  IF NOT public.orbis_customer_password_google_proof(one,live,repeat('b',64),NULL)
    OR NOT public.orbis_customer_password_google_proof(one,live,repeat('b',64),'234')
    OR public.orbis_customer_password_google_proof(one,live,repeat('b',64),'234')
    OR public.orbis_customer_password_google_proof(two,other_session,repeat('c',64),NULL) THEN
    RAISE EXCEPTION 'Linked proof failed, replayed, or set-password mode improperly allowed';
  END IF;
  UPDATE orbis_identity.identities SET lifecycle='disabled' WHERE orbis_identity_id=one;
  IF public.orbis_customer_security_status(one,live) IS NOT NULL THEN RAISE EXCEPTION 'Disabled account accepted'; END IF;
  UPDATE orbis_identity.identities SET lifecycle='active' WHERE orbis_identity_id=one;
  UPDATE auth.users SET deleted_at=now() WHERE id=one;
  IF public.orbis_customer_security_status(one,live) IS NOT NULL THEN RAISE EXCEPTION 'Deleted provider user accepted'; END IF;
END;
$$;

SET ROLE service_role;
DO $$ BEGIN
  IF NOT (public.orbis_customer_security_status('10000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002') ->> 'passwordSet')::boolean THEN
    RAISE EXCEPTION 'Service role could not read authorized projection';
  END IF;
END $$;
RESET ROLE;
