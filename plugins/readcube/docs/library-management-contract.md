# Shared-library administration: inspection and settings

## Established source contract

Read-only public-client evidence, October 4, 2026:

- `https://app.readcube.com/chunk-2M5BD7G4.js`, SHA-256 `5eb6f9d5e10e046be01e28d14f94ece5a92c4568cabd269297d7668619f7e52e`.
- `https://app.readcube.com/chunk-T34E3OLF.js`, SHA-256 `84106f6db84c9d9004f3aad17c1edda37705674507bdd369fb25dd43d5bb3933`.

First chunk's collection API uses services `GET /collections/{id}` and `GET /collections/{id}/members`; both return a `collection` envelope. Detail includes the current user's `user.can_*` flags. Editable detail includes `members` and `role_settings`. Neither a visible collection nor a role label alone proves write access. Inventory output retains only allowed capability booleans, member identity/name/email/type/role and boolean role settings; unknown raw provider fields remain process-local.

Second chunk offset 1665680 shows General Settings submitting exactly `{name,description}` to `dataCollection.update(id,payload)`. The first chunk's update transport is services `PATCH /collections/{id}` with that raw body, not a `collection` request envelope. General Settings access checks owner/admin and active licence at offset 1863892; `can_manage_collection` also guards library/custom-field administration. This implementation requires the explicit capability true, owner/admin role, and an active shared collection. The provider can still reject subscription/authorization; failed responses remain uncertain, not successful writes.

Only rename and description changes are enabled. Action fields are explicit: null means leave unchanged; an empty description clears it. Both current projections must expose matching string name/description; null or absent fields are an unsupported projection, never silently coerced. The transport sends both effective strings, matching the observed UI. A complete, stable two-pass accessible-library inventory checks exact identity and normalized name collisions before a rename and again at confirmation. Partial inventories cannot prove absence.

## Preservation and recovery

Preview/confirmation retain full raw collection and editable/member snapshots process-locally. Confirmation rechecks account, session, capability, role, target identity and all content. Readback must preserve all returned members, roles, permissions, unknown fields and public-sharing state. Only observed top-level `updated_at` timestamps may vary. This does not establish preservation of hidden server data or completeness of an undocumented member pagination contract.

The existing private journal directory is mandatory and must remain canonical across restarts. Each plan and account/library target is exclusively reserved. Digest-only before/expected proofs are fsynced before any network dispatch; raw provider fields, member details, signed URLs and credentials are not persisted. Receipts contain the requested settings action, sanitized failure reasons and notification intent. Only verified outcomes release the target lock. Interrupted or uncertain journals retain it. Simultaneous confirmation and token replay cannot resend writes.

Lost acknowledgments remain uncertain even if diagnostic readback matches. Reconciliation is read-only: it compares canonical digest proofs against exact current state and does not authorize retry, reactivate plans, release unresolved locks or imply rollback. No notification fields are sent for settings, and receipts explicitly state `notificationsRequested:false`; this is not a claim that the provider has no independent notification behavior.

## Explicitly unimplemented mutations

The public client shows collection creation, membership invitations/additions/removals, role settings, public enable/disable, archive/restore and delete endpoints. Those operations are not exposed as mutations here. Readiness returns `ready:false`/`dispatchAllowed:false` with remaining verification gaps. In particular:

- Exact invitation recipients, `send_email` behavior and role changes need separate approved actions and complete independent membership/notification verification.
- Library creation returns a server-selected identity; a lost acknowledgment is not safe to retry.
- Public-sharing URL/capability and state transitions need independent verification without exposing signed secrets.
- Library archive restore is unrelated to restoring a deleted paper.

Tests are synthetic and source-contract backed. No live library settings, collaborators, permissions, sharing, invitations or lifecycle state were changed during implementation. Packaged and installed verification remain separate release gates.
