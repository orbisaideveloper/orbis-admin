BEGIN;
-- A read-only, service-only projection: never expose password hashes or OAuth subjects.
CREATE FUNCTION public.orbis_customer_security_status(p_auth_user_id uuid, p_session_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'passwordSet', nullif(u.encrypted_password, '') IS NOT NULL,
    'googleAccounts', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('email',
        CASE WHEN g.identity_data -> 'email_verified' = 'true'::jsonb
               AND pg_catalog.jsonb_typeof(g.identity_data -> 'email') = 'string'
               AND pg_catalog.length(g.identity_data ->> 'email') <= 254
             THEN g.identity_data ->> 'email' END
      ) ORDER BY g.id)
      FROM auth.identities g WHERE g.user_id = u.id AND g.provider = 'google'
    ), '[]'::jsonb)
  )
  FROM auth.users u
  JOIN auth.sessions s ON s.user_id = u.id AND s.id = p_session_id
  JOIN orbis_customer.accounts a ON a.auth_user_id = u.id
  JOIN orbis_identity.identities i ON i.orbis_identity_id = a.orbis_identity_id
  WHERE u.id = p_auth_user_id AND u.deleted_at IS NULL
    AND (s.not_after IS NULL OR s.not_after > pg_catalog.now())
    AND i.subject_kind = 'person' AND i.lifecycle IN ('active', 'provisional');
$$;
REVOKE ALL ON FUNCTION public.orbis_customer_security_status(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.orbis_customer_security_status(uuid, uuid) TO service_role;

CREATE SCHEMA IF NOT EXISTS orbis_password_private;
REVOKE ALL ON SCHEMA orbis_password_private FROM PUBLIC, anon, authenticated, service_role;
CREATE TABLE orbis_password_private.google_proof (
  actor uuid PRIMARY KEY, active_session uuid NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'), expires_at timestamptz NOT NULL
);
CREATE INDEX ON orbis_password_private.google_proof(expires_at);
REVOKE ALL ON orbis_password_private.google_proof FROM PUBLIC, anon, authenticated, service_role;

-- A different namespace and purpose from the existing Google login/link challenge.
CREATE FUNCTION public.orbis_customer_password_google_proof(
  p_actor uuid, p_session uuid, p_digest text, p_subject text DEFAULT NULL
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF (public.orbis_customer_security_status(p_actor,p_session) ->> 'passwordSet') IS DISTINCT FROM 'false'
      OR p_digest IS NULL OR p_digest !~ '^[a-f0-9]{64}$' THEN
    RETURN false;
  END IF;
  IF p_subject IS NULL THEN
    IF NOT EXISTS (SELECT 1 FROM auth.identities WHERE user_id=p_actor AND provider='google') THEN RETURN false; END IF;
    DELETE FROM orbis_password_private.google_proof WHERE expires_at <= pg_catalog.now();
    INSERT INTO orbis_password_private.google_proof VALUES
      (p_actor,p_session,p_digest,pg_catalog.now() + interval '5 minutes')
    ON CONFLICT (actor) DO UPDATE SET
      active_session=excluded.active_session, digest=excluded.digest, expires_at=excluded.expires_at;
    RETURN true;
  END IF;
  DELETE FROM orbis_password_private.google_proof
    WHERE actor=p_actor AND active_session=p_session AND digest=p_digest AND expires_at > pg_catalog.now();
  RETURN FOUND AND EXISTS (SELECT 1 FROM auth.identities
    WHERE user_id=p_actor AND provider='google' AND provider_id=p_subject);
END;
$$;
REVOKE ALL ON FUNCTION public.orbis_customer_password_google_proof(uuid,uuid,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.orbis_customer_password_google_proof(uuid,uuid,text,text) TO service_role;
COMMIT;
