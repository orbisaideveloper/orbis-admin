-- Run only on a fresh disposable PostgreSQL database.
\set ON_ERROR_STOP on
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE SCHEMA auth;
CREATE TABLE auth.users (
  id uuid PRIMARY KEY, email text UNIQUE,
  raw_app_meta_data jsonb DEFAULT '{}', raw_user_meta_data jsonb DEFAULT '{}'
);
CREATE TABLE auth.identities (
  provider text NOT NULL, provider_id text NOT NULL, user_id uuid NOT NULL REFERENCES auth.users,
  PRIMARY KEY (provider, provider_id)
);
\ir ../migrations/20261204115400_customer_google_identity.sql
\ir ../migrations/20261204122100_customer_google_signup.sql

DO $$
DECLARE
  existing uuid := '00000000-0000-4000-8000-000000000001';
  created uuid := '00000000-0000-4000-8000-000000000002';
BEGIN
  IF has_function_privilege('authenticated', 'public.orbis_customer_google_signup(text,text,text)', 'EXECUTE')
    OR has_function_privilege('anon', 'public.orbis_customer_google_signup_identity(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Signup actions leaked to product roles';
  END IF;
  INSERT INTO auth.users (id,email) VALUES (existing, 'existing@example.test');
  INSERT INTO auth.identities VALUES ('email','existing',existing);

  PERFORM public.orbis_customer_google_challenge(repeat('a',64), NULL);
  IF public.orbis_customer_google_signup(repeat('a',64),'100','EXISTING@example.test') <> '{}' THEN
    RAISE EXCEPTION 'Existing email was granted signup';
  END IF;

  BEGIN
    INSERT INTO auth.users VALUES (created,'new@example.test','{"provider":"google"}','{"sub":"100"}');
    RAISE EXCEPTION 'Unsolicited signup succeeded';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM public.orbis_customer_google_challenge(repeat('b',64), NULL);
  IF public.orbis_customer_google_signup(repeat('b',64),'100','new@example.test') <> '{"signup":true}' THEN
    RAISE EXCEPTION 'New signup blocked';
  END IF;
  IF public.orbis_customer_google_signup(repeat('b',64),'100','new@example.test') <> '{}' THEN
    RAISE EXCEPTION 'Challenge replay succeeded';
  END IF;

  BEGIN
    INSERT INTO auth.identities VALUES ('google','100',existing);
    RAISE EXCEPTION 'Signup proof attached to existing account';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO auth.users VALUES (created,'new@example.test','{"provider":"google"}','{"sub":"101"}');
    RAISE EXCEPTION 'Wrong provider subject was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO auth.users VALUES (created,'new@example.test','{"provider":"google"}','{"sub":"100"}');
    INSERT INTO auth.identities VALUES ('google','101',created);
    RAISE EXCEPTION 'Mismatched identity was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF EXISTS (SELECT FROM auth.users WHERE id=created) THEN RAISE EXCEPTION 'Partial provisioning remained'; END IF;

  INSERT INTO auth.users VALUES (created,'new@example.test','{"provider":"google"}','{"sub":"100"}');
  INSERT INTO auth.identities VALUES ('google','100',created);
  IF public.orbis_customer_google_signup_identity('100')->>'userId' IS DISTINCT FROM created::text THEN
    RAISE EXCEPTION 'Signup result did not bind to created account';
  END IF;
  PERFORM public.orbis_customer_google_challenge(repeat('c',64), NULL);
  IF public.orbis_customer_google_signup(repeat('c',64),'100','new@example.test')->>'userId' IS DISTINCT FROM created::text THEN
    RAISE EXCEPTION 'Retry did not resolve existing subject';
  END IF;

  PERFORM public.orbis_customer_google_challenge(repeat('d',64), existing);
  IF public.orbis_customer_google_challenge(repeat('d',64),existing,'102')->>'userId' IS DISTINCT FROM existing::text THEN
    RAISE EXCEPTION 'Explicit linking regressed';
  END IF;
  INSERT INTO auth.identities VALUES ('google','102',existing);
  IF (SELECT count(*) FROM auth.users) <> 2 THEN RAISE EXCEPTION 'Unexpected duplicate user'; END IF;
END;
$$;

-- A copied profile/subject cannot complete a previously committed user insert.
SELECT public.orbis_customer_google_challenge(repeat('e',64), NULL);
SELECT public.orbis_customer_google_signup(repeat('e',64),'103','abandoned@example.test');
INSERT INTO auth.users VALUES ('00000000-0000-4000-8000-000000000003','abandoned@example.test','{"provider":"google"}','{"sub":"103"}');
DO $$
BEGIN
  BEGIN
    INSERT INTO auth.identities VALUES ('google','103','00000000-0000-4000-8000-000000000003');
    RAISE EXCEPTION 'Signup proof crossed the auth transaction boundary';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
