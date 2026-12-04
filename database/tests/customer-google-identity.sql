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
BEGIN
  IF has_function_privilege('anon', 'public.orbis_customer_google_challenge(text,uuid,text)', 'EXECUTE')
    OR has_function_privilege('authenticated', 'public.orbis_customer_google_challenge(text,uuid,text)', 'EXECUTE')
    OR NOT has_function_privilege('service_role', 'public.orbis_customer_google_challenge(text,uuid,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Incorrect Google challenge permissions';
  END IF;
  INSERT INTO auth.identities VALUES ('email', 'password-user', account);
  BEGIN
    INSERT INTO auth.identities VALUES ('google', '1234', account);
    RAISE EXCEPTION 'Google identity attached without approval';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM public.orbis_customer_google_challenge(repeat('a', 64), account);
  IF public.orbis_customer_google_challenge(repeat('a', 64), other, '1234') <> '{}' THEN
    RAISE EXCEPTION 'Another account redeemed the challenge';
  END IF;
  IF public.orbis_customer_google_challenge(repeat('a', 64), account, '1234')->>'userId' IS DISTINCT FROM account::text THEN
    RAISE EXCEPTION 'Explicit identity link rejected';
  END IF;
  IF public.orbis_customer_google_challenge(repeat('a', 64), account, '1234') <> '{}' THEN
    RAISE EXCEPTION 'Challenge replay succeeded';
  END IF;
  INSERT INTO auth.identities VALUES ('google', '1234', account);
  PERFORM public.orbis_customer_google_challenge(repeat('b', 64), NULL);
  IF public.orbis_customer_google_challenge(repeat('b', 64), NULL, '1234')->>'userId' IS DISTINCT FROM account::text THEN
    RAISE EXCEPTION 'Existing Google login failed to resolve account';
  END IF;
  PERFORM public.orbis_customer_google_challenge(repeat('c', 64), other);
  IF public.orbis_customer_google_challenge(repeat('c', 64), other, '1234') <> '{}' THEN
    RAISE EXCEPTION 'Cross-account link succeeded';
  END IF;
  PERFORM public.orbis_customer_google_challenge(repeat('d', 64), account);
  IF public.orbis_customer_google_challenge(repeat('d', 64), account, '5678') <> '{}' THEN
    RAISE EXCEPTION 'Second Google identity authorized for this account';
  END IF;
  BEGIN
    UPDATE auth.identities SET user_id = other WHERE provider = 'google';
    RAISE EXCEPTION 'Google identity moved without approval';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;
