BEGIN;

-- Assigned by the Central security administrator. This is a distinct grant,
-- not a subscription entitlement and not permission to inspect other owners.
CREATE TABLE orbis_customer.daily_ledger_audit_grants (
  owner_id uuid PRIMARY KEY REFERENCES orbis_customer.accounts(orbis_identity_id),
  scope_role text NOT NULL CHECK (scope_role IN ('owner', 'admin')),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
ALTER TABLE orbis_customer.daily_ledger_audit_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE orbis_customer.daily_ledger_audit_grants FORCE ROW LEVEL SECURITY;
REVOKE ALL ON orbis_customer.daily_ledger_audit_grants FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.orbis_daily_ledger_audit_grant(p_auth_user_id uuid, p_session_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  WITH live_customer_identity AS (
    SELECT a.orbis_identity_id
    FROM auth.sessions s
    JOIN auth.users u ON u.id = s.user_id
    JOIN orbis_customer.accounts a ON a.auth_user_id = u.id
    JOIN orbis_identity.identities i ON i.orbis_identity_id = a.orbis_identity_id
    WHERE s.id = p_session_id AND u.id = p_auth_user_id
      AND u.deleted_at IS NULL AND (u.banned_until IS NULL OR u.banned_until <= now())
      AND (s.not_after IS NULL OR s.not_after > now())
      AND i.subject_kind = 'person' AND i.lifecycle = 'active'
  )
  SELECT jsonb_build_object('version', 'orbis.daily-ledger.audit.v1', 'ownerId', g.owner_id,
    'capability', 'auditLedger', 'role', g.scope_role, 'tier', w.tier, 'active', true, 'certified', true)
  FROM live_customer_identity i
  JOIN orbis_customer.daily_ledger_web_grants w ON w.owner_id = i.orbis_identity_id
  JOIN orbis_customer.daily_ledger_audit_grants g ON g.owner_id = i.orbis_identity_id
  WHERE w.tier = 'Premium' AND w.revoked_at IS NULL AND (w.expires_at IS NULL OR w.expires_at > now())
    AND g.revoked_at IS NULL AND g.expires_at > now();
$$;
REVOKE ALL ON FUNCTION public.orbis_daily_ledger_audit_grant(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.orbis_daily_ledger_audit_grant(uuid, uuid) TO service_role;

COMMIT;
