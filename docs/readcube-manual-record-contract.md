# Manual records, nested lists, and metadata patches

The published ReadCube web client at `https://app.readcube.com/` supplies the contracts below. Public `chunk-2M5BD7G4.js` contains `bulkPost`, list/item transports, and field definitions; `chunk-T34E3OLF.js` contains bibliography imports, list editing, and metadata editing. No legacy SQLite data is evidence for current library state.

## DOI-less record creation

The bibliography stream importer passes its parsed article/custom metadata to `bulkPost` with `resolve:false`, `skip_resolve:true`, and the selected merge setting. `bulkPost` sends `POST /collections/{library}/bulk` with `{data:[{type:"item",action:"create",id,data}],include_lists:true}`. The implementation fixes `merge:false` and `resolve_files:false`, supplies one fresh exact ID, and accepts only explicitly supplied title/authors/year/journal and date. It never passes identifiers, user data, files, or a list operation.

Preview requires a complete full-record library scan. Exact normalized title/author/year candidates block creation; same-title records with missing author/year evidence also block. This is a conservative duplicate guard, not fuzzy entity resolution. Confirmation repeats the complete scan and dispatches at most once. An exact active attempted-ID readback must match supplied metadata, have no identifiers, files, or lists, and preserve session identity. Explicit conflicting acknowledgement evidence prevents recovery. Transport/schema failure can be reconciled by one exact read, but never by repeating creation. Cached receipts cannot dispatch again. Restart reconciliation is read-only and cannot resolve contradictory response evidence or reactivate approval.

Live acceptance created one explicitly labeled synthetic record with no DOI, files, lists, or identifiers. The service canonicalized article.year from the supplied string to a number. Only publication-year numeric/string equivalence is accepted; no other metadata field is coerced. The initial conservative receipt remained uncertain, and an independent exact read established the canonicalization without another create. An offline regression covers the normal verified receipt with this observed shape.

## Nested lists

The published list editor sends changed `parent_id` alongside `id` and `collection_id` to `dataList.update`; the API transport patches `/collections/{library}/lists/{id}` under a `list` envelope. The `reparent-list` action requires an explicit existing parent ID or explicit null. The full list snapshot establishes parent existence and rejects self-parenting, ancestor cycles, unknown parents, and concurrent projected metadata changes. Readback verifies all projected list metadata, not shallow `item_ids` membership.

The published `mapListData` maps absent parent IDs to null. Live root-list rename omitted a previously explicit null parent. Root absence/null is therefore semantically equivalent; disappearance or change of a non-null parent still fails verification. No list deletion, cross-library move, or implicit list creation is supported by reparenting.

## Bibliographic field patches

The editor's `createItemPatch` separates `article`, `ext_ids`, and `custom_metadata` patches. Its date handler supplies both `article.year` and `custom_metadata.date`; custom bibliographic fields supply strings, and external identifier fields are mapped through their documented `ext_ids` paths. Item update sends `PATCH /collections/{library}/items/{id}` under an `item` envelope. These are field patches, not authority to replace the whole record.

`repair-record-fields` accepts only:

- article: year, volume, issue, pagination, abstract;
- ext_ids: PMID, PMCID, arXiv;
- custom_metadata: date, URL, publisher, short title, language.

Date changes require an explicit matching year and a valid year/month/calendar-date form. Empty strings explicitly clear supported fields; absent input keys are not inferred. Live scoped restoration established that the service removes explicitly cleared keys from article, identifiers, and custom metadata, so the expected snapshot removes only those specified keys. No DOI identity replacement, metadata resolution, merge, arbitrary user fields, or unconfigured collection-defined custom fields is exposed. Unknown existing projected custom metadata and identifiers must survive unchanged. Readback compares the complete projected paper, including organization, files, primary-file state and unrelated metadata.

Live source-client acceptance verified three dedicated list creations, scoped rename and restoration, nesting and restoration, adding memberships, a destination-verified move preserving another membership, and selected membership removal. On the synthetic record, tag addition, selected tag rename/removal, date/year/volume/issue/pages, a clearly synthetic PMID fixture, publisher/URL/language patching all verified. Metadata restoration's initial conservative receipt detected absent-versus-empty representation; independent exact read and read-only reconciliation verified the original article, identifiers, and custom metadata restored exactly, memberships/tags empty, both existing uploaded files and primary state unchanged. No failed write was retried. Dedicated empty test lists and the labeled synthetic record remain; no deletion contract was exercised.

Unit fault cases remain distinct from server acceptance. The tool registrations and release package are integrated by the parent release task; this source change does not itself activate an installed plugin.
