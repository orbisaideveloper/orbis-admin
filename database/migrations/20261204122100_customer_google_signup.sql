BEGIN;
ALTER TABLE orbis_google_private.challenge
  ADD COLUMN signup_email text,
  ADD COLUMN signup_user uuid,
  ADD COLUMN signup_xid xid8;

CREATE FUNCTION public.orbis_customer_google_signup(p_digest text, p_subject text, p_email text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE state jsonb;
BEGIN
  IF p_subject IS NULL OR p_subject !~ '^[0-9]{1,255}$'
      OR p_email IS NULL OR length(p_email) > 254 OR p_email !~ '^[^[:space:]@]+@[^[:space:]@]+$' THEN
    RETURN '{}'::jsonb;
  END IF;
  state := public.orbis_customer_google_challenge(p_digest, NULL, p_subject);
  IF NOT (state ? 'userId') OR state->>'userId' IS NOT NULL THEN RETURN state; END IF;
  IF EXISTS (SELECT FROM auth.users WHERE lower(email) = lower(p_email)) THEN RETURN '{}'::jsonb; END IF;
  UPDATE orbis_google_private.challenge SET link_subject = p_subject, signup_email = lower(p_email)
    WHERE digest = p_digest AND used AND user_id IS NULL AND expires_at > now();
  IF NOT FOUND THEN RETURN '{}'::jsonb; END IF;
  RETURN '{"signup":true}'::jsonb;
END;
$$;
REVOKE ALL ON FUNCTION public.orbis_customer_google_signup(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.orbis_customer_google_signup(text, text, text) TO service_role;

CREATE FUNCTION orbis_google_private.authorize_new_google_user()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE proof text;
BEGIN
  IF NEW.raw_app_meta_data->>'provider' IS DISTINCT FROM 'google' THEN RETURN NEW; END IF;
  -- GoTrue inserts the new auth user and provider identity inside one transaction.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('orbis-google-email:' || lower(NEW.email), 0));
  IF EXISTS (SELECT FROM auth.users WHERE lower(email) = lower(NEW.email)) THEN
    RAISE EXCEPTION 'Existing account requires explicit linking' USING ERRCODE = '42501';
  END IF;
  SELECT digest INTO proof FROM orbis_google_private.challenge
    WHERE used AND user_id IS NULL AND signup_user IS NULL AND expires_at > now()
      AND signup_email = lower(NEW.email) AND link_subject = NEW.raw_user_meta_data->>'sub'
    ORDER BY expires_at, digest LIMIT 1 FOR UPDATE;
  IF proof IS NULL THEN RAISE EXCEPTION 'Verified Google signup required' USING ERRCODE = '42501'; END IF;
  UPDATE orbis_google_private.challenge SET signup_user = NEW.id, signup_xid = pg_catalog.pg_current_xact_id()
    WHERE digest = proof;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION orbis_google_private.authorize_new_google_user() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER orbis_customer_authorize_google_signup
  BEFORE INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION orbis_google_private.authorize_new_google_user();

CREATE OR REPLACE FUNCTION orbis_google_private.require_explicit_google_link()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE proof text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.provider <> 'google' AND NEW.provider <> 'google' THEN RETURN NEW; END IF;
    IF (NEW.user_id, NEW.provider, NEW.provider_id) IS NOT DISTINCT FROM (OLD.user_id, OLD.provider, OLD.provider_id) THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'Google identity reassignment requires administrative migration' USING ERRCODE = '42501';
  END IF;
  IF NEW.provider <> 'google' THEN RETURN NEW; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('orbis-google:' || NEW.user_id::text, 0));
  IF EXISTS (SELECT FROM auth.identities WHERE provider = 'google' AND user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'Google identity already recorded' USING ERRCODE = '42501';
  END IF;
  SELECT digest INTO proof FROM orbis_google_private.challenge
    WHERE used AND expires_at > now() AND link_subject = NEW.provider_id
      AND (user_id = NEW.user_id OR (signup_user = NEW.user_id AND signup_xid = pg_catalog.pg_current_xact_id()))
    ORDER BY expires_at, digest LIMIT 1 FOR UPDATE;
  IF proof IS NULL THEN RAISE EXCEPTION 'Explicit Google account authorization required' USING ERRCODE = '42501'; END IF;
  UPDATE orbis_google_private.challenge SET link_subject = NULL WHERE digest = proof;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.orbis_customer_google_signup_identity(p_subject text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('userId', (
    SELECT user_id FROM auth.identities WHERE provider = 'google' AND provider_id = p_subject
  ));
$$;
REVOKE ALL ON FUNCTION public.orbis_customer_google_signup_identity(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.orbis_customer_google_signup_identity(text) TO service_role;
COMMIT;
