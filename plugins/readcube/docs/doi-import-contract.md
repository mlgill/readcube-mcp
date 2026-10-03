# DOI import contract and limits

Observed from the public ReadCube web client on October 3, 2026:

- `https://app.readcube.com/chunk-2M5BD7G4.js`: `dataItem.bulkPost` sends POST to `https://sync.readcube.com/collections/{collectionId}/bulk` with `{data: [{type: "item", action: "create", id, data: item}], include_lists: true}`. It projects result rows with `saved`, `object`, and optional `merged`.
- `shared.addToLibrary` builds items with `ext_ids`, `resolve: true`, `resolve_files: false`, and an explicit merge flag. The MCP uses `merge: false`, requests no list actions and supplies a generated ID for exact readback. `dataItem.get` reads `/collections/{collectionId}/items/{id}`.

This is an unofficial, published client contract, not a supported public API guarantee or evidence of a successful live import. No production library writes were performed during implementation. Runtime response schema, returned identity, and a separate exact-ID/DOI readback must all pass before reporting an import verified. Metadata resolution happens on creation; DOI shape validation is not resolver validation.

Preview requires an explicit accessible active library, input normalization and a complete selected-library scan using the explicit page budget. Duplicate DOI records retain their separate IDs. Confirm requires approval plus the exact process-local token, consumes the token before work and rechecks the complete library before each create. A record removed after preview is not recreated under that plan.

Receipts and uncertainty blocks stay in process memory; no credentials, private library IDs or durable library snapshots are stored. Repeating a consumed token returns its receipt. A lost write response or failed readback is uncertain and stops remaining creates. A new plan does not clear uncertainty. Restart clears process state: preserve the receipt and inspect each exact attempted ID and the complete selected library before any manually authorized retry. This workflow makes no claim of cross-process or server-side idempotency.

There is no atomic duplicate-check-and-create endpoint in the observed contract. Concurrent external writes can race the final check; this workflow never merges existing records to hide that race. Libraries exceeding the explicit scan budget fail closed. Authentication changes invalidate existing plans.
