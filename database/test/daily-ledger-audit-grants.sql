-- Run only in an isolated fixture after applying 20261201080000.
DO $$
DECLARE
  actor uuid := '00000000-0000-7000-8000-000000000001';
  other_actor uuid := '00000000-0000-7000-8000-000000000002';
  owner uuid := '00000000-0000-7000-8000-000000000003';
  sid uuid := '00000000-0000-7000-8000-000000000004';
BEGIN
  INSERT INTO auth.users(id) VALUES (actor), (other_actor);
  INSERT INTO auth.sessions(id, user_id) VALUES (sid, actor);
  INSERT INTO orbis_identity.identities(orbis_identity_id, display_id, subject_kind, lifecycle, display_name)
    VALUES (owner, 'ORB-U-23456789', 'person', 'active', 'Audit fixture');
  INSERT INTO orbis_customer.accounts(orbis_identity_id, auth_user_id) VALUES (owner, actor);
  INSERT INTO orbis_customer.daily_ledger_web_grants(owner_id, tier) VALUES (owner, 'Premium');
  ASSERT public.orbis_daily_ledger_audit_grant(actor, sid) IS NULL, 'ordinary access grants audit';
  INSERT INTO orbis_customer.daily_ledger_audit_grants(owner_id, scope_role, expires_at) VALUES (owner, 'admin', now() + interval '1 hour');
  ASSERT public.orbis_daily_ledger_audit_grant(actor, sid)->>'ownerId' = owner::text, 'explicit grant was not issued';
  ASSERT public.orbis_daily_ledger_audit_grant(other_actor, sid) IS NULL, 'cross-user session accepted';
  UPDATE auth.sessions SET not_after = now() - interval '1 minute' WHERE id = sid;
  ASSERT public.orbis_daily_ledger_audit_grant(actor, sid) IS NULL, 'expired session accepted';
  UPDATE auth.sessions SET not_after = NULL WHERE id = sid;
  UPDATE orbis_customer.daily_ledger_audit_grants SET expires_at = now() - interval '1 minute' WHERE owner_id = owner;
  ASSERT public.orbis_daily_ledger_audit_grant(actor, sid) IS NULL, 'expired grant accepted';
  UPDATE orbis_customer.daily_ledger_audit_grants SET expires_at = now() + interval '1 hour', revoked_at = now() WHERE owner_id = owner;
  ASSERT public.orbis_daily_ledger_audit_grant(actor, sid) IS NULL, 'revoked grant accepted';
  ASSERT NOT has_function_privilege('authenticated', 'public.orbis_daily_ledger_audit_grant(uuid,uuid)', 'EXECUTE'), 'public RPC access';
  ASSERT NOT has_table_privilege('service_role', 'orbis_customer.daily_ledger_audit_grants', 'INSERT'), 'issuer can assign its own grants';
END $$;
