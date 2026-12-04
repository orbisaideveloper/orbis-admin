# ORBIS WORK · Central Google identity continuation

Execution source: CODEX CLOUD. Task ORBIS-KHATA-DL-AUTH-20261204. Start: 4 December 2026, 17:20:44 IST (attachment receipt). Admin local branch work, main base `6d7f0859eac58e93b8e1fb59863400f6fd9921c6`. Remote checkpoint commit, tree and end time are recorded in the final handover.

## Implementation

High risk: authentication, provider linking and central identity. The password/customer contract is unchanged. Two additive customer endpoints request a five-minute challenge and exchange Google proof. Google Auth Library verifies the signed token against the configured Web audience and trusted issuer, including expiry. The signed token must carry the challenge SHA-256 digest and verified email status plus a valid stable subject. PostgreSQL consumes the challenge once and binds link challenges to the authenticated central user. Google login requires an existing provider subject mapping before exchange. Link requires an existing verified central bearer and uses Supabase's authenticated ID-token linking operation. The session response is verified against the expected provider user and goes through the existing canonical ORBIS bootstrap.

The migration is part of the safety boundary. It prevents unapproved insertion or reassignment of Google identities in auth.identities, including Supabase automatic email-based linking attempts, and locks competing links for one account. It leaves password/other providers alone. New users use existing registration and then explicitly link Google in Account Settings. No parallel identity store or product account is created. Google Drive authorization is separate.

## Files and evidence

Changed: apps/api/package.json, package-lock.json, apps/api/src/customer/google.ts, apps/api/src/customer/google.test.ts, apps/api/src/customer/service.ts, apps/api/src/routes/customer.ts, database/migrations/20261204115400_customer_google_identity.sql, database/tests/customer-google-identity.sql, and this handover.

- `npm run type-check`, `npm run build` and `npm run lint` passed. Existing Admin web chunk-size warning.
- `node_modules/.bin/vitest run apps/api/src/customer/google.test.ts apps/api/src/customer/service.test.ts apps/api/src/index.test.ts`: 70 passed. Google verifier and provider calls were simulated. Tests cover challenge binding, unverified/expired/incorrect nonce claims, unlinked subject, conflict, explicit bearer and canonical ID.
- `psql -v ON_ERROR_STOP=1 -f database/tests/customer-google-identity.sql` against an isolated PostgreSQL 16 fixture (migration inlined for container stdin) passed access grants, rejection of unsolicited link/reassignment, one-time challenge, repeat-login resolution and cross-account conflict. Concurrent redemption from two separate client connections yielded one authorized response and one rejected replay.
- `npm audit --audit-level=high`: zero reports. `npm run check:deadcode:ci` and `npm run check:duplicates:ci` passed with zero clones. `git diff --check` passed.

## External activation and rollback

Keep `ORBIS_CUSTOMER_GOOGLE_CLIENT_ID` unset until the actual managed Supabase runtime and Google provider are validated in a separate, approved test environment. Set it to the owner-provided current Web client ID. Supabase Google provider needs that same allowed client ID, server-side provider secret where required by Supabase, ID-token nonce validation enabled and manual identity linking enabled. Keep the existing Customer CORS rules scoped to the exact approved Web origin and Android origin. The code uses Google ID tokens and does not use an OAuth redirect callback. If the Supabase provider console requires one for its configuration, use the exact callback URL it displays and verify the use case before entering it. Keep secrets in provider settings. Verify the Web origin, actual Play App Signing SHA-1, customer identity retention and branding requirements separately. Existing public homepage, privacy and deletion links remain in place. Terms URL approval is still outstanding if needed for branding.

After separate authorization, confirm migration ownership/trigger support on a managed non-production auth schema, deploy the additive Admin endpoints, validate with isolated customers, then enable the Khata flag only when the client release is linked to the tested backend. The migration and provider changes were not applied to production. To roll back, disable Google on both client and server, keep password login available, and leave linked identities in place. Keep the trigger enforcing explicit linking while Google is enabled in Supabase. Never remove it as a shortcut to restore Google access.

DL-012 and DL-013 are PARTIAL: source and fixture tests are complete for the supplied design. Real Google credentials, hosted Supabase provider integration and Android compile/device/certificate acceptance remain unverified. No main push or production deployment. Google Drive sync was not performed.
