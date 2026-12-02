# Daily Ledger audit grants

Central issues the audit capability only from the existing key-protected,
non-cacheable Khata service verification endpoint. Supabase verifies the
customer token first. The service-only SQL function then checks the live
session, authenticated account, active identity, current Premium entitlement
and a separate unexpired, unrevoked audit grant. Both roles are scoped to
the identity's own personal ledger. No cross-owner administrator access is
introduced.

Apply the Central audit migration after the Central Web grants migration,
with separately approved deployment access. Leave
`ORBIS_DAILY_LEDGER_AUDIT_GRANTS` disabled until the migration and operator
review are complete. Grant assignment requires a privileged Central database
operator. The runtime service role can look up grants but cannot insert them.
Missing tables, lookup errors and invalid responses omit the audit capability.
Disabling the flag stops issuance without removing records. Revocation is
checked on the next request, including subsequent pages.
