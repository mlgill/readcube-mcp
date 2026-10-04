# Guarded paper management

## Evidence and limits

Public ReadCube client inspected read-only on October 4, 2026:

- `https://app.readcube.com/chunk-2M5BD7G4.js`, SHA-256 `5eb6f9d5e10e046be01e28d14f94ece5a92c4568cabd269297d7668619f7e52e`.
- `https://app.readcube.com/chunk-T34E3OLF.js`, SHA-256 `84106f6db84c9d9004f3aad17c1edda37705674507bdd369fb25dd43d5bb3933`.

This unofficial client contract is not a provider API guarantee. The implementation and synthetic tests do not constitute live acceptance or installed-package verification. No live destructive or external-notification test is authorized by implementation scope.

The first chunk's item `patch` wraps the patch in `item` and PATCHes sync `/collections/{library}/items/{paper}`. The second chunk, offsets 1605503 and 1605683, submits `user_data.star` boolean and `user_data.color` hex string/null. Published color palette: `#fe3018`, `#fe8e23`, `#fed12f`, `#00d127`, `#1ea4fc`, `#fd8afc`, `#bfbfbf`.

DOI editor definitions map to `ext_ids.doi`; second chunk offset 1582004 builds only dirty property-path patches. Narrow DOI correction does not invoke the separate metadata-resolution endpoint or merge. It requires the exact original DOI (or explicit null), nonempty evidence and explicit same-work confirmation. Syntax validation does not prove registration, title identity, or evidence truth. A complete stable two-pass scan rejects an existing destination DOI; confirmation repeats it. Concurrent server writes can still race final checks because no conditional/atomic server contract is established.

Second chunk offset 1592519 places collection-defined fields in `custom_metadata`. Definitions are read from services `/collections/{library}` response `collection.custom_fields`; `field`, `type` and optional `lookups` are observed. This release accepts only declared `text` or `textarea` fields with nonempty string values. Array, array-lookup, number, bool, date, lookup, clearing and unrecognized types remain unsupported until their normalization and independent readback are verified. Unknown existing metadata is preserved. Field names cannot be prototype keys.

Permission is explicitly `collection.user.can_create_item`, not inferred from visibility, ownership or a role label. Evidence: second chunk offsets 1531085 and 1592867, which gate metadata management and custom-field controls on that capability. Context includes the authenticated account ID, exact library ID, active status, current capability booleans and field definitions; missing/null permissions deny writes.

## Read-only workflows

Duplicate discovery performs two complete stable scans. It reports exact normalized DOI groups and exact normalized-title groups while preserving all record IDs, including DOI-less records. Same title with differing DOI or preprint indicators is a possible version relationship. Same DOI is never authority to merge. Preprint inference is deliberately incomplete; differently titled versions and missing metadata may not be detected. No automatic merge occurs.

Generic readiness returns `ready:false` and `dispatchAllowed:false` for deletion, merge, cross-library copy/move and paper restore; it does not accept a destination or dispatch changes. Copy is implemented separately through `preview_cross_library_copy` and its confirmation/reconciliation tools: see [cross-library contract](cross-library-contract.md). Source establishes item DELETE and POST item `/merge` with `{into:targetId}`, but not complete preservation, deletion readback, recovery or reversibility. No paper restore contract was found; collection archive restore is not paper restore. Library administration is handled by the separate settings module.

## Confirmation and durable receipts

Each session-bound preview stores exact before/expected raw paper and annotation snapshots. Confirmation requires explicit `apply`, unchanged account, library capabilities/field definitions and record content. It writes only its narrow requested patch. Independent readback compares every returned record/annotation property, including unknown fields, files, notes, tags and membership. Only record-level `modified`, `user_data.modified`, and a nondecreasing numeric `seq` are allowed to change. This is returned-content verification, not proof of unreturned server data preservation.

A private existing receipt directory is required. The shared durable journal exclusively reserves the token and account/library/paper target, fsyncs intent and before/expected per-item digest proofs before dispatch, and records outcomes. Raw provider snapshots remain process-local: unknown raw fields, signed URLs and credentials are never persisted in the journal. Proofs contain only exact identity, canonical content hash and numeric revision. Finished verified outcomes release target locks; uncertain or interrupted operations retain locks. Reusing a consumed token returns its cached receipt without another mutation. Concurrent confirmation is blocked. The same configured journal directory must be retained across restarts; choosing a different directory is not reconciliation and must not bypass locks.

A lost acknowledgment or HTTP/schema failure remains uncertain even when a diagnostic read matches expected state. Receipts expose sanitized reasons. Read-only reconciliation compares current exact state against saved before/expected snapshots and never repeats a mutation or upgrades contradictory acknowledgment evidence to success. It cannot restore consumed plans. Unknown outcomes and interrupted journals require investigation and separately approved recovery; no automatic rollback or blind retry is performed.
