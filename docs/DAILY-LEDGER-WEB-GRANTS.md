# Daily Ledger Web grant release
Admin grants access only via the authenticated server operation. The grant
changes neither account login nor billing. A registered central user must
be entitled to Plus or Premium under the approved policy.
- Central Admin: migrate with flags off, verify the precise resulting schema.
- Provision the approved operator's exact auth UUID and canonical UUIDv7.
  The same owner binding needs orbis-admin:production:daily-ledger-web.manage.
- Enable ORBIS_DAILY_LEDGER_WEB_GRANTS only once the service and migration match.
- Use POST /api/v1/admin/daily-ledger/web-grants with the verified Admin bearer
  session. A grant includes ownerId, requestId, action="grant", tier and expiresAt
  (UTC ISO timestamp or null). A revoke includes ownerId, requestId and action.
  Reuse the same requestId on ambiguous acknowledgement, never change its payload.
- Khata: apply the approved storage migration, bind only the restricted login
  to the gateway role, then publish the verified Edge revision. A normal Khata
  credential must never substitute. Read and save use the scoped Central service.
- Grant, save, sign in again, revoke and verify both read and write denial using
  a designated authorized test account before handing over the Render deploy.
- If release is paused, turn off Khata server/UI flags and Central grant flags,
  preserve the audit and ledger records, and use an ordinary code revert if needed.
