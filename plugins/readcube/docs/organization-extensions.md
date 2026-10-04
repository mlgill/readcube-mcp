# Selected organization changes and bibliography exports

The published ReadCube client (`https://app.readcube.com/chunk-2M5BD7G4.js`) exposes these narrow contracts:

- List `patch(e)` sends `PATCH /collections/{e.collection_id}/lists/{e.id}` with `{list:e}`. The rename transport supplies only the explicit ID, collection ID and new name; confirmation verifies parent and other projected list metadata remained unchanged.
- List `removeItems(e,r,n)` sends `POST /collections/{e}/lists/{r}/remove_items` with `{item_ids:n}`.
- Item `setTags(e,r,n)` sends `POST /collections/{e}/items/{r}/set_tags` with `{tags:n}`. Selected-record tag removal/rename constructs the preserved full tag array from approved live preconditions, rather than invoking the client's library-global rename endpoint.

These unofficial client contracts establish implementation payloads, not live acceptance of new operations. Nested-list reparenting and broader identifier/date/custom-metadata repair remain out of scope because their update/preservation semantics have not been established here.

Moves add the destination, verify exact projected paper state, then remove only explicitly named source memberships. Each stage rechecks the affected paper and list metadata. A failed acknowledgement stops subsequent stages even if its independent readback matches. Receipts include the approved before/expected state, attempted and unattempted paper IDs, per-stage results and each selected record's final projected state. They never authorize rollback or retry. No library record is deleted.

`reconcileOrganizationReceipt` is read-only and usable after a process restart with a saved receipt. It compares exact current targets to the approved expected/before state; it neither restores a consumed plan nor performs/resumes writes. Partial or externally changed state requires investigation and a fresh, separately authorized preview. A matching list name cannot establish ownership after an unacknowledged creation.

`exportListBibliography` requires an explicit selected library/list, format, fresh absolute output directory and scan budget. Membership comes from paper `list_ids`, never shallow list `item_ids`. Two complete bounded scans plus a list metadata reread must agree. The output includes the member count, library count, citation keys, missing-field/normalization problems and original projected bibliographic data in a manifest. This is a stable observed snapshot, not server-side transactional isolation.

Formats are BibTeX, RIS, CSL JSON and a human-readable plain paper list. Citation keys encode the exact record ID, so duplicate DOIs and DOI-less records remain distinct. Generic publication types and literal author names avoid inferring unsupported metadata. Citation controls/newlines are normalized and reported; BibTeX structural characters are escaped. RIS only splits supported numeric/alphanumeric start/end pages; other pagination remains in the manifest with a warning. CSL JSON uses literal names rather than guessing given/family names.

Exports create a new directory with mode 0700 and files with mode 0600, never overwrite, and read the saved bibliography and manifest back byte-for-byte before reporting complete. Local publication failures leave an explicitly partial recoverable directory. CSV is not offered, avoiding spreadsheet formula-injection and ambiguous cell semantics. Source and filesystem fault tests do not establish successful live organization writes.

Integration exports for the server are `bibliographyInputSchema`, `exportListBibliography`, and `reconcileOrganizationReceipt`; existing organization preview/confirm tools expose the additional action variants. Release manifests, bundle and coordinating workflow instructions are updated separately by the integration owner.
