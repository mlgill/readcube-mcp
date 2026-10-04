# Guarded reading and note changes

## Published contracts

Inspected the current public [web client](https://app.readcube.com/main-PFF2HK6X.js), its `chunk-2M5BD7G4.js` service and `chunk-T34E3OLF.js` library UI, and [viewer-core 13.7.0](https://pkg.readcube.com/@readcube/viewer-core@13.7.0/index.umd.js). These are observed client contracts, not a claim that ReadCube publishes a stable supported API.

- `updateNotes(collection,item,notes)` posts `{notes}` to `/collections/{collection}/items/{item}/set_notes`. The notes panel saves nonempty text or explicit `null` to clear. Live `null` clearing persists a null key: it does **not** reproduce an originally absent key.
- `bulkViewSetUnread` chooses `view` or `unview`. `bulkPatch` posts `{type:"item",action_name,data:[{id,data:{}}],include_lists:true}` to `/collections/{collection}/bulk_single`. This is not a guessed `user_data.unread` PATCH.
- `patchAnnotation(collection,item,annotation,body)` PATCHes the direct body to `/collections/{collection}/items/{item}/annotations/{annotation}`. Viewer note editing emits `{note}`; highlight/underline/strikethrough note editing emits `{note,has_note}`. No geometry or stored-quote editing is exposed here.
- `bulkCreateAnnotations` posts `{type:"item",action_name:"add_annotation",data:[{id:itemId,data:annotation}]}` to `bulk_single`. The public Mendeley importer supplies an explicit annotation UUID, type, PDF hash, page, note, color and position. Viewer note serialization establishes `renderer:"pdfjs",source:"reader",type:"note"` and a zero-based source page. `toSyncPoint` stores `[x,originalHeight-y]`: bottom-left PDF space. The implementation creates notes only, not highlights/freehand or deletion.

## Preconditions, receipts and boundaries

Every change requires an explicit action, preview token, confirmation and fresh full current record/annotation inventory. Raw unknown fields, ownership fields, tombstones, files, primary identity and metadata participate in private preservation checks; raw snapshots are not returned by tools. Public receipts contain action, hashes, explicit before/after server-effect metadata and sanitized failure codes. A consumed token never writes twice; contradictory acknowledgements remain uncertain even when readback happens to match. Reconciliation is read-only, including across process restarts.

Record/annotation `modified` timestamps are server effects. `seq` must retain its presence and be a safe nonnegative integer that does not decrease; receipt reports before/after revisions. Annotation `last_annotated` is allowed only for the selected annotation action and must equal that exact persisted annotation's valid `modified` timestamp, not an inferred clock window. All other fields remain exact. New notes retain original-state digest proof plus exact attempted UUID and submitted fields; server-generated ownership/time fields can be accepted only on that new row, with every old annotation preserved.

The public client does not establish general reading-history formulas. Live validation established two restricted shapes, exposed explicitly in preview:

- First view: original unread=true, `last_read`, `last_read_total`, `view_count` all explicitly null and `view_count_total=0`; after read, both timestamps equal the exact persisted record modification timestamp and both counts are1.
- Undo that single view: original unread=false, both read timestamps the same valid string and both counts1; after unread, timestamps and per-user count are null and total count0.

Other history shapes are blocked before dispatch. Exact known read-state no-ops remain available without changing counters. These restrictions are not a claim of support for arbitrary previous reading histories or shared-reader counters.

Create-note page/file association is verified against the current attached PDF descriptor and known page count. Position is **explicitly user-confirmed** PDF-space geometry supported by stated evidence; the tool does not independently open a local PDF, measure page dimensions or certify that the point lies inside its bounds. Do not invent coordinates from stored quotes or printed page labels.

## Scoped live acceptance

Production source workflow, not a newly packaged release, was tested only on a dedicated synthetic record. Normal corrected record-note set/clear, supported read/unread, note creation and selected note-text edit/restore verified exact readback, cached receipt replay and fresh-instance read-only reconciliation. Three attached files and the original primary remained unchanged. Two clearly labeled test notes remain intentionally; no annotation deletion contract was used.

Initial conservative receipts caught previously unmodeled revision, annotation timestamp and reading-counter effects; those uncertain receipts were retained, not silently upgraded or retried. A subsequent deliberately scoped create validated the corrected normal creation path. Record notes originally absent could only be cleared to null through the proven endpoint: semantic empty was restored, **not** exact original key absence. Later corrected note set/restore returned to that explicit null baseline; reading state/history returned exactly to its prior state, apart from reported modification/revision metadata. No user research notes, unrelated records or files were changed.
