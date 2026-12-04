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
  new_email constant text := 'new@example.test';
  google_provider constant text := 'google';
  verified_metadata constant jsonb := jsonb_build_object('provider', google_provider);
  new_subject constant text := '100';
  wrong_subject constant text := '101';
  link_subject constant text := '102';
  subject_key constant text := 'sub';
  user_key constant text := 'userId';
  signup_proof constant text := repeat('b', 64);
  denied constant jsonb := '{}'::jsonb;
BEGIN
  IF has_function_privilege('authenticated', 'public.orbis_customer_google_signup(text,text,text)', 'EXECUTE')
    OR has_function_privilege('anon', 'public.orbis_customer_google_signup_identity(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Signup actions leaked to product roles';
  END IF;
  INSERT INTO auth.users (id,email) VALUES (existing, 'existing@example.test');
  INSERT INTO auth.identities VALUES ('email','existing',existing);

  PERFORM public.orbis_customer_google_challenge(repeat('a',64), NULL);
  IF public.orbis_customer_google_signup(repeat('a',64),new_subject,'EXISTING@example.test') <> denied THEN
    RAISE EXCEPTION 'Existing email was granted signup';
  END IF;

  BEGIN
    INSERT INTO auth.users VALUES (created,new_email,verified_metadata,jsonb_build_object(subject_key, new_subject));
    RAISE EXCEPTION 'Unsolicited signup succeeded';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM public.orbis_customer_google_challenge(signup_proof, NULL);
  IF public.orbis_customer_google_signup(signup_proof,new_subject,new_email) <> '{"signup":true}' THEN
    RAISE EXCEPTION 'New signup blocked';
  END IF;
  IF public.orbis_customer_google_signup(signup_proof,new_subject,new_email) <> denied THEN
    RAISE EXCEPTION 'Challenge replay succeeded';
  END IF;

  BEGIN
    INSERT INTO auth.identities VALUES (google_provider,new_subject,existing);
    RAISE EXCEPTION 'Signup proof attached to existing account';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO auth.users VALUES (created,new_email,verified_metadata,jsonb_build_object(subject_key, wrong_subject));
    RAISE EXCEPTION 'Wrong provider subject was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO auth.users VALUES (created,new_email,verified_metadata,jsonb_build_object(subject_key, new_subject));
    INSERT INTO auth.identities VALUES (google_provider,wrong_subject,created);
    RAISE EXCEPTION 'Mismatched identity was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF EXISTS (SELECT FROM auth.users WHERE id=created) THEN RAISE EXCEPTION 'Partial provisioning remained'; END IF;

  INSERT INTO auth.users VALUES (created,new_email,verified_metadata,jsonb_build_object(subject_key, new_subject));
  INSERT INTO auth.identities VALUES (google_provider,new_subject,created);
  IF public.orbis_customer_google_signup_identity(new_subject)->>user_key IS DISTINCT FROM created::text THEN
    RAISE EXCEPTION 'Signup result did not bind to created account';
  END IF;
  PERFORM public.orbis_customer_google_challenge(repeat('c',64), NULL);
  IF public.orbis_customer_google_signup(repeat('c',64),new_subject,new_email)->>user_key IS DISTINCT FROM created::text THEN
    RAISE EXCEPTION 'Retry did not resolve existing subject';
  END IF;

  PERFORM public.orbis_customer_google_challenge(repeat('d',64), existing);
  IF public.orbis_customer_google_challenge(repeat('d',64),existing,link_subject)->>user_key IS DISTINCT FROM existing::text THEN
    RAISE EXCEPTION 'Explicit linking regressed';
  END IF;
  INSERT INTO auth.identities VALUES (google_provider,link_subject,existing);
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
