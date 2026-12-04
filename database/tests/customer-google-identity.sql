-- Run against a fresh disposable PostgreSQL database as its owner.
\set ON_ERROR_STOP on
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE SCHEMA auth;
CREATE TABLE auth.identities (
  provider text NOT NULL, provider_id text NOT NULL, user_id uuid NOT NULL,
  PRIMARY KEY (provider, provider_id)
);
\ir ../migrations/20261204115400_customer_google_identity.sql

DO $$
DECLARE
  account uuid := '00000000-0000-4000-8000-000000000001';
  other uuid := '00000000-0000-4000-8000-000000000002';
  challenge_signature constant text := 'public.orbis_customer_google_challenge(text,uuid,text)';
  execute_privilege constant text := 'EXECUTE';
  provider_google constant text := 'google';
  subject_primary constant text := '1234';
  link_proof constant text := repeat('a', 64);
  denied constant jsonb := '{}'::jsonb;
  user_key constant text := 'userId';
BEGIN
  IF has_function_privilege('anon', challenge_signature, execute_privilege)
    OR has_function_privilege('authenticated', challenge_signature, execute_privilege)
    OR NOT has_function_privilege('service_role', challenge_signature, execute_privilege) THEN
    RAISE EXCEPTION 'Incorrect Google challenge permissions';
  END IF;
  INSERT INTO auth.identities VALUES ('email', 'password-user', account);
  BEGIN
    INSERT INTO auth.identities VALUES (provider_google, subject_primary, account);
    RAISE EXCEPTION 'Google identity attached without approval';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM public.orbis_customer_google_challenge(link_proof, account);
  IF public.orbis_customer_google_challenge(link_proof, other, subject_primary) <> denied THEN
    RAISE EXCEPTION 'Another account redeemed the challenge';
  END IF;
  IF public.orbis_customer_google_challenge(link_proof, account, subject_primary)->>user_key IS DISTINCT FROM account::text THEN
    RAISE EXCEPTION 'Explicit identity link rejected';
  END IF;
  IF public.orbis_customer_google_challenge(link_proof, account, subject_primary) <> denied THEN
    RAISE EXCEPTION 'Challenge replay succeeded';
  END IF;
  INSERT INTO auth.identities VALUES (provider_google, subject_primary, account);
  PERFORM public.orbis_customer_google_challenge(repeat('b', 64), NULL);
  IF public.orbis_customer_google_challenge(repeat('b', 64), NULL, subject_primary)->>user_key IS DISTINCT FROM account::text THEN
    RAISE EXCEPTION 'Existing Google login failed to resolve account';
  END IF;
  PERFORM public.orbis_customer_google_challenge(repeat('c', 64), other);
  IF public.orbis_customer_google_challenge(repeat('c', 64), other, subject_primary) <> denied THEN
    RAISE EXCEPTION 'Cross-account link succeeded';
  END IF;
  PERFORM public.orbis_customer_google_challenge(repeat('d', 64), account);
  IF public.orbis_customer_google_challenge(repeat('d', 64), account, '5678') <> denied THEN
    RAISE EXCEPTION 'Second Google identity authorized for this account';
  END IF;
  BEGIN
    UPDATE auth.identities SET user_id = other WHERE provider = provider_google;
    RAISE EXCEPTION 'Google identity moved without approval';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;
