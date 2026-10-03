# DOI import contract and limits

Observed from the public ReadCube web client on October 3, 2026:

- `https://app.readcube.com/chunk-2M5BD7G4.js`: `dataItem.bulkPost` sends POST to `https://sync.readcube.com/collections/{collectionId}/bulk` with `{data: [{type: "item", action: "create", id, data: item}], include_lists: true}`. It projects result rows with `saved`, `object`, and optional `merged`.
- `shared.addToLibrary` builds items with `ext_ids`, `resolve: true`, `resolve_files: false`, and an explicit merge flag. The MCP uses `merge: false`, requests no list actions and supplies a generated ID for exact readback. `dataItem.get` reads `/collections/{collectionId}/items/{id}`.

This is an unofficial, published client contract, not a supported public API guarantee or evidence of a successful live import. No production library writes were performed during initial implementation. Every dispatch receives one independent exact-ID/DOI readback. A transport, HTTP or schema failure can be reconciled only by an active record in the unchanged session with the exact attempted library, record ID and normalized DOI. Explicit merge, unsaved-result or response-identity conflicts remain uncertain even if the diagnostic read matches. A recovered receipt reports `exact_id_and_doi_readback_verified_after_write_failure` and retains the sanitized `writeFailureReason`; the response schema remains unchanged. Metadata resolution happens on creation; DOI shape validation is not resolver validation.

Preview requires an explicit accessible active library, input normalization and a complete selected-library scan using the explicit page budget. Duplicate DOI records retain their separate IDs. Confirm requires approval plus the exact process-local token, consumes the token before work and rechecks the complete library before each create. A record removed after preview is not recreated under that plan.

Receipts and uncertainty blocks stay in process memory; no credentials, private library IDs or durable library snapshots are stored. Repeating a consumed token returns its receipt. Failed readback remains uncertain; failed write responses stop remaining creates even if the exact record is subsequently verified. No POST is retried. A new plan does not clear uncertainty. Restart clears process state: preserve the receipt and inspect each exact attempted ID and the complete selected library before any manually authorized retry. This workflow makes no claim of cross-process or server-side idempotency.

There is no atomic duplicate-check-and-create endpoint in the observed contract. Concurrent external writes can race the final check; this workflow never merges existing records to hide that race. Libraries exceeding the explicit scan budget fail closed. Authentication changes invalidate existing plans.

## Observed no-merge response, 0.6.2

One explicitly authorized instrumented import on 0.6.1 captured HTTP 200 with one saved item, matching library/record/DOI identity, an active record, all required full-paper fields, and `merged: null`. The boolean-only optional merge schema rejected that null value. The observation retained only allowlisted structural paths/types and equality flags, not private response contents.

Version 0.6.2 changes only the merge field's accepted no-merge values to include null alongside false and omission. The full paper response schema stays unchanged. Unsupported merge value types remain nonrecoverable conflicts so strings, numbers, arrays or objects cannot hide a merge behind generic schema recovery. Exact independent readback is still required. Offline regressions verify ordinary import and continued approved-batch execution for null, explicit merge conflicts, and safe diagnostic paths. This patch does not dispatch another server create; post-fix live import acceptance remains separate from the captured pre-fix evidence.
