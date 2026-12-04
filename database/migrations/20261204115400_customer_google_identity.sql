BEGIN;
CREATE SCHEMA IF NOT EXISTS orbis_google_private;
REVOKE ALL ON SCHEMA orbis_google_private FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE orbis_google_private.challenge (
  digest text PRIMARY KEY CHECK (digest ~ '^[a-f0-9]{64}$'),
  user_id uuid,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '5 minutes',
  used boolean NOT NULL DEFAULT false,
  link_subject text
);
CREATE INDEX ON orbis_google_private.challenge (expires_at);
REVOKE ALL ON orbis_google_private.challenge FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.orbis_customer_google_challenge(p_digest text, p_user uuid, p_subject text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE resolved uuid;
BEGIN
  DELETE FROM orbis_google_private.challenge WHERE expires_at <= now();
  IF p_subject IS NULL THEN
    INSERT INTO orbis_google_private.challenge (digest, user_id) VALUES (p_digest, p_user);
    RETURN '{"issued":true}'::jsonb;
  END IF;
  IF p_subject !~ '^[0-9]{1,255}$' THEN RETURN '{}'::jsonb; END IF;
  UPDATE orbis_google_private.challenge SET used = true, link_subject = CASE WHEN p_user IS NOT NULL THEN p_subject END
    WHERE digest = p_digest AND NOT used AND user_id IS NOT DISTINCT FROM p_user AND expires_at > now();
  IF NOT FOUND THEN RETURN '{}'::jsonb; END IF;
  SELECT user_id INTO resolved FROM auth.identities WHERE provider = 'google' AND provider_id = p_subject;
  IF p_user IS NULL THEN RETURN jsonb_build_object('userId', resolved); END IF;
  IF (resolved IS NOT NULL AND resolved <> p_user) OR EXISTS (
    SELECT FROM auth.identities WHERE provider = 'google' AND user_id = p_user AND provider_id <> p_subject
  ) THEN
    UPDATE orbis_google_private.challenge SET link_subject = NULL WHERE digest = p_digest;
    RETURN '{}'::jsonb;
  END IF;
  RETURN jsonb_build_object('userId', p_user);
END;
$$;
REVOKE ALL ON FUNCTION public.orbis_customer_google_challenge(text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.orbis_customer_google_challenge(text, uuid, text) TO service_role;

CREATE FUNCTION orbis_google_private.require_explicit_google_link()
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
    WHERE used AND expires_at > now() AND user_id = NEW.user_id AND link_subject = NEW.provider_id
    ORDER BY expires_at DESC LIMIT 1 FOR UPDATE;
  IF proof IS NULL THEN RAISE EXCEPTION 'Explicit Google account linking required' USING ERRCODE = '42501'; END IF;
  UPDATE orbis_google_private.challenge SET link_subject = NULL WHERE digest = proof;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION orbis_google_private.require_explicit_google_link() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER orbis_customer_explicit_google_link
  BEFORE INSERT OR UPDATE OF user_id, provider, provider_id ON auth.identities FOR EACH ROW
  EXECUTE FUNCTION orbis_google_private.require_explicit_google_link();
COMMIT;
