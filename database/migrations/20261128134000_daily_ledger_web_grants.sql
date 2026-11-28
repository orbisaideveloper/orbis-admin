BEGIN;

CREATE TABLE orbis_customer.daily_ledger_web_operators (
  auth_user_id uuid PRIMARY KEY REFERENCES auth.users(id),
  orbis_identity_id uuid NOT NULL UNIQUE REFERENCES orbis_identity.identities(orbis_identity_id),
  revoked_at timestamptz
);
CREATE TABLE orbis_customer.daily_ledger_web_grants (
  owner_id uuid PRIMARY KEY REFERENCES orbis_customer.accounts(orbis_identity_id),
  tier text NOT NULL CHECK (tier IN ('Plus', 'Premium')),
  expires_at timestamptz,
  revoked_at timestamptz
);
CREATE TABLE orbis_customer.daily_ledger_web_grant_audit (
  request_id uuid PRIMARY KEY,
  actor_auth_user_id uuid NOT NULL REFERENCES auth.users(id),
  actor_identity_id uuid NOT NULL REFERENCES orbis_identity.identities(orbis_identity_id),
  owner_id uuid NOT NULL REFERENCES orbis_customer.accounts(orbis_identity_id),
  action text NOT NULL CHECK (action IN ('grant', 'revoke')),
  tier text CHECK (tier IN ('Plus', 'Premium')),
  expires_at timestamptz,
  occurred_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK ((action = 'grant' AND tier IS NOT NULL) OR
         (action = 'revoke' AND tier IS NULL AND expires_at IS NULL))
);
ALTER TABLE orbis_customer.daily_ledger_web_operators ENABLE ROW LEVEL SECURITY;
ALTER TABLE orbis_customer.daily_ledger_web_operators FORCE ROW LEVEL SECURITY;
ALTER TABLE orbis_customer.daily_ledger_web_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE orbis_customer.daily_ledger_web_grants FORCE ROW LEVEL SECURITY;
ALTER TABLE orbis_customer.daily_ledger_web_grant_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE orbis_customer.daily_ledger_web_grant_audit FORCE ROW LEVEL SECURITY;
REVOKE ALL ON orbis_customer.daily_ledger_web_operators, orbis_customer.daily_ledger_web_grants,
  orbis_customer.daily_ledger_web_grant_audit FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.orbis_daily_ledger_web_grant(p_auth_user_id uuid, p_session_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  WITH live_customer_session AS (
    SELECT u.id AS auth_user_id
    FROM auth.sessions s
    JOIN auth.users u ON u.id = s.user_id
    WHERE s.id = p_session_id AND u.id = p_auth_user_id
      AND u.deleted_at IS NULL AND (u.banned_until IS NULL OR u.banned_until <= now())
      AND (s.not_after IS NULL OR s.not_after > now())
  )
  SELECT jsonb_build_object('version', 'orbis.daily-ledger.web.v1', 'ownerId', g.owner_id,
    'capability', 'webLedger', 'tier', g.tier, 'active', true, 'certified', true)
  FROM live_customer_session s
  JOIN orbis_customer.accounts a ON a.auth_user_id = s.auth_user_id
  JOIN orbis_identity.identities i ON i.orbis_identity_id = a.orbis_identity_id
  JOIN orbis_customer.daily_ledger_web_grants g ON g.owner_id = a.orbis_identity_id
  WHERE i.subject_kind = 'person' AND i.lifecycle IN ('active', 'provisional')
    AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now());
$$;

CREATE FUNCTION public.orbis_admin_set_daily_ledger_web_grant(
  p_actor uuid, p_actor_identity uuid, p_session uuid, p_owner uuid, p_action text, p_tier text,
  p_expires_at timestamptz, p_request_id uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE previous orbis_customer.daily_ledger_web_grant_audit;
BEGIN
  IF NOT EXISTS (
    SELECT FROM auth.sessions s JOIN auth.users u ON u.id = s.user_id
    JOIN orbis_customer.daily_ledger_web_operators o ON o.auth_user_id = u.id
    JOIN orbis_identity.identities i ON i.orbis_identity_id = o.orbis_identity_id
    WHERE s.id = p_session AND u.id = p_actor AND u.deleted_at IS NULL
      AND o.orbis_identity_id = p_actor_identity AND o.revoked_at IS NULL
      AND i.subject_kind = 'person' AND i.lifecycle = 'active'
      AND (u.banned_until IS NULL OR u.banned_until <= now())
      AND (s.not_after IS NULL OR s.not_after > now())
  ) THEN RAISE EXCEPTION 'ADMIN_LIVE_SESSION_REQUIRED' USING ERRCODE = '42501'; END IF;

  IF p_owner IS NULL OR p_request_id IS NULL OR p_action IS NULL OR p_action NOT IN ('grant', 'revoke')
    OR (p_action = 'grant' AND (p_tier IS NULL OR p_tier NOT IN ('Plus', 'Premium')))
    OR (p_action = 'revoke' AND (p_tier IS NOT NULL OR p_expires_at IS NOT NULL))
  THEN RAISE EXCEPTION 'DAILY_LEDGER_GRANT_INVALID' USING ERRCODE = '22023'; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('daily-ledger-grant-request:' || p_request_id::text, 0));
  SELECT * INTO previous FROM orbis_customer.daily_ledger_web_grant_audit WHERE request_id = p_request_id;
  IF FOUND THEN
    IF previous.actor_auth_user_id <> p_actor OR previous.actor_identity_id <> p_actor_identity
       OR previous.owner_id <> p_owner OR previous.action <> p_action
       OR previous.tier IS DISTINCT FROM p_tier OR previous.expires_at IS DISTINCT FROM p_expires_at
    THEN RAISE EXCEPTION 'DAILY_LEDGER_GRANT_REQUEST_CONFLICT' USING ERRCODE = '23505'; END IF;
    RETURN jsonb_build_object('requestId', p_request_id, 'ownerId', p_owner, 'action', p_action);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('daily-ledger-grant-owner:' || p_owner::text, 0));
  IF p_action = 'grant' THEN
    IF (p_expires_at IS NOT NULL AND p_expires_at <= now()) OR NOT EXISTS (
      SELECT FROM orbis_customer.accounts a JOIN auth.users u ON u.id = a.auth_user_id
      JOIN orbis_identity.identities i ON i.orbis_identity_id = a.orbis_identity_id
      WHERE a.orbis_identity_id = p_owner AND i.subject_kind = 'person'
        AND i.lifecycle IN ('active', 'provisional') AND u.deleted_at IS NULL
        AND (u.banned_until IS NULL OR u.banned_until <= now())
    ) THEN RAISE EXCEPTION 'DAILY_LEDGER_GRANT_TARGET_INVALID' USING ERRCODE = '22023'; END IF;
    INSERT INTO orbis_customer.daily_ledger_web_grants (owner_id, tier, expires_at)
      VALUES (p_owner, p_tier, p_expires_at)
      ON CONFLICT (owner_id) DO UPDATE
        SET tier = EXCLUDED.tier, expires_at = EXCLUDED.expires_at, revoked_at = NULL;
  ELSE
    UPDATE orbis_customer.daily_ledger_web_grants SET revoked_at = statement_timestamp()
      WHERE owner_id = p_owner AND revoked_at IS NULL;
  END IF;

  INSERT INTO orbis_customer.daily_ledger_web_grant_audit
    (request_id, actor_auth_user_id, actor_identity_id, owner_id, action, tier, expires_at)
    VALUES (p_request_id, p_actor, p_actor_identity, p_owner, p_action, p_tier, p_expires_at);
  RETURN jsonb_build_object('requestId', p_request_id, 'ownerId', p_owner, 'action', p_action);
END;
$$;

REVOKE ALL ON FUNCTION public.orbis_daily_ledger_web_grant(uuid,uuid),
  public.orbis_admin_set_daily_ledger_web_grant(uuid,uuid,uuid,uuid,text,text,timestamptz,uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.orbis_daily_ledger_web_grant(uuid,uuid),
  public.orbis_admin_set_daily_ledger_web_grant(uuid,uuid,uuid,uuid,text,text,timestamptz,uuid)
  TO service_role;

COMMIT;
