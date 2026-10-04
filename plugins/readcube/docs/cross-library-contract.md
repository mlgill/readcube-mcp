# Guarded cross-library copy

## Request contract

The public ReadCube client `https://app.readcube.com/chunk-2M5BD7G4.js`, inspected read-only on October 4, 2026, implements `bulkCopy` near character offset 2435816. It POSTs to the destination collection's `/bulk_single` endpoint. A single-copy request has this shape:

```json
{
  "type": "item",
  "action_name": "create_copy",
  "data": [{
    "data": {
      "from_collection_id": "SOURCE_LIBRARY_ID",
      "item_id": "SOURCE_PAPER_ID",
      "copy_user_data": true,
      "copy_files": "all",
      "resolve": false,
      "skip_resolve": true,
      "merge": false
    }
  }]
}
```

The source client selects `copy_files: "all"` when its import option includes all files (near offset 2892205). Its response handling consumes `result` entries with `saved`, `object`, and `merged`. There is no client-selected destination record ID in this contract. The guarded transport requires exactly one saved result, an explicit null/false merge result, an active item in the requested destination, and a new returned record ID. It rejects a missing/contradictory acknowledgement. Only the returned ID can identify the created record; DOI, title, and post-write candidates cannot substitute for it.

The connector sends no subsequent list-addition or tag-edit request. It never deletes or alters the source as part of copying. Move and merge remain separate unsupported operations.

## Preview and authority

The input names one source library, one source paper, a different destination library, explicit scan budgets, and `destinationMembershipPolicy: "none"`. Source `can_copy_item` and destination `can_create_item` must both be explicitly true in current active-library contexts. Both contexts must belong to the same authenticated account. The preview discloses whether the destination is shared when the provider supplies that fact; absent visibility information remains unknown.

Two complete, stable destination scans check exact normalized DOI and normalized-title collisions. Same-title preprint/publication relationships are blocked for review, not merged. The existing destination IDs are retained individually; the tool cannot adopt a preexisting record as a successful copy. This collision check does not claim exhaustive semantic duplicate detection.

The source's full returned record and annotation snapshots must agree before a plan is issued. Confirmation repeats permissions, account/session identity, source state, destination inventory, and collision checks. Another process cannot dispatch a competing copy into the same destination while its durable reservation is unresolved. External clients are not transactionally locked.

Copying exposes the copied content to readers of the destination library. Exact user approval of the preview is required before confirmation. Implementation and testing authority alone does not authorize a real copy.

## Preservation policy

The server is asked to copy user metadata and all files. After creation, the connector independently reads the exact returned record and its annotations twice. Verification compares every returned content field, including unknown fields and ownership values. It checks:

- Bibliographic fields, identifiers, custom metadata, tags, notes, flags, and other user metadata.
- All file descriptors, sizes, hashes, roles, and the primary-file binding.
- Annotation cardinality, text, notes, geometry, styling, file bindings, and unknown content fields.
- The source's complete returned state before and after destination verification.
- Existing destination records' projected state and the single expected new destination identity.

The comparison permits only specified identity/server-metadata differences: top-level record `id`, `collection_id`, `seq`, `created`, and `modified`; user-data `created` and `modified`; annotation `id`, `item_id`, `seq`, `created`, and `modified`. The known bulk-response `type: "item"` discriminator is an envelope marker. Other type values are not discarded. Ownership values are not normalized.

File lists, tags, and annotation collections are compared without relying on their response order; duplicate cardinality and every content value still matter. Annotation geometry order is preserved. Unknown field changes fail verification.

Ordinary-list IDs belong to their source library. Source memberships stay unchanged and the new destination record must have an empty `list_ids` array. No equivalent destination folders are inferred or created. This exception is part of the preview, not a claim that folder memberships were carried across libraries.

File verification uses the provider's descriptors, sizes, hashes, and primary binding. It does not download destination bytes independently. Existing destination preservation covers the scan's projected fields, not unreturned fields or all existing annotations. These boundaries appear in the preview and receipt.

## Durable recovery

MCP confirmation uses the canonical private management-journal directory. Intent and attempted-dispatch evidence are persisted before the one provider write. Journals store exact IDs, canonical content digests, projected-inventory digests, and outcomes. Raw snapshots, signed URLs, and provider secret fields stay process-local.

Once an acknowledgement supplies an exact destination ID, a durable checkpoint records that ID before validating the returned metadata or making further service reads. A separate checkpoint records accepted or contradictory metadata. An interruption after the identity checkpoint can be reconciled against the exact record, but cannot promote an unvalidated acknowledgment to success. An interruption before it cannot recover identity by finding a matching DOI or title.

Public receipts distinguish requested behavior (`sourceRemovalRequested: false`, `requestedDestinationListIds: []`) from observations. `sourceUnchanged` and `observedDestinationListIds` remain unknown when readback cannot establish them; a requested empty list set is never reported as an observed result.

Lost or contradictory responses remain `outcome-unknown`, even when diagnostic reads match the proposed content. The receipt can list newly observed candidate IDs for manual investigation; those IDs do not prove ownership. No candidate is adopted, removed, or retried. A failed verification can leave a partial copy in the destination, with the source retained. There is no automatic cleanup or rollback.

Read-only reconciliation checks stored digest proofs and current exact source/destination identities. It does not replay the copy, upgrade a failed acknowledgement, release unresolved locks, or authorize source deletion. Write-capability revocation does not prevent reconciliation when current read access remains available. A different account, changing session, or inconsistent scope blocks reconciliation.

## Verification status

Synthetic tests cover positive copy preservation, source retention, source/destination permissions, account and session changes, incomplete/unstable scans, DOI/title/version collisions, preexisting-ID rejection, lost and contradictory acknowledgements, field/file/annotation/geometry loss, concurrent changes, competing tokens, restart locks, durable returned-ID checkpoints, and exclusion of raw secrets from public results and journals.

No real copy was performed to establish this feature. The provider request is source-backed; preservation and failure handling are synthetically tested. Successful live acceptance, installed-package activation, and any future move workflow require separate evidence. This feature does not establish that the provider copies every source annotation or unknown field; it refuses to report success when its readback cannot prove the requested preservation.
