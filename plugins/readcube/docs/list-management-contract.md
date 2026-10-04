# Guarded ordinary and smart-list management

## Provider evidence

The public ReadCube client at `https://app.readcube.com/chunk-2M5BD7G4.js` was inspected read-only on October 4, 2026. The response contained 3,108,505 JavaScript characters. These source contracts are unofficial and do not establish successful live mutations:

| Operation | Source request |
| --- | --- |
| Ordinary-list detail | GET `/collections/{library}/lists/{id}` |
| Ordinary-list deletion | DELETE `/collections/{library}/lists/{id}`, returning `list` |
| Ordinary-list parent update | PATCH `/collections/{library}/lists/{id}`, `{list: fields}` |
| Smart-list update | PATCH `/collections/{library}/smartlists/{id}`, `{smartlist: fields}` |
| Smart-list deletion | DELETE `/collections/{library}/smartlists/{id}`, returning `smartlist` |
| Enable public smart list | POST `/collections/{library}/enable_public?type=smartlist&id={id}`, `{}`, returning `object` |
| Disable public smart list | POST `/collections/{library}/disable_public?type=smartlist&id={id}`, `{}`, returning `object` |

The ordinary-list API appears near character offset 2440500, the smart-list API near 2443758, and the common public-sharing API at 2419886. The smart-list mapper forwards supplied fields and converts UI sort fields into the provider's `sort` array. Its public-state field is `public_id`.

ReadCube's collection capability fields are inspected separately. Management uses explicit current capabilities and authenticated account identity. Missing or false capability values block writes. Shared-library visibility alone grants nothing.

The public client treats list and smart-list inventories as unpaginated whole arrays. Each API `query` issues one GET without size or cursor parameters; `createResult` maps the returned array directly. Ordinary-list `getAllByCollectionId` (offset 2450100) caches that complete-array query, and both data services refresh the array after provider change notifications. Neither path consumes a pagination cursor. Live inventory responses can omit `total`; absence must not be replaced with an invented count. Management completeness evidence can therefore be the inspected unpaginated client contract plus two agreeing snapshots, provided the response matches the approved envelope and contains no pagination indicators. A supplied total must still agree with the returned array. This is a source-client contract, not a server-side transaction or an independent enumeration proof.

## Ordinary lists

`preview_list_management` accepts either `delete-empty-list` with one exact list ID, or `reparent-lists` with explicit list/parent-ID mappings. A null parent is an explicit request to move a list to the top level. The workflow does not invent temporary parents or rename colliding siblings.

Deletion requires an empty, childless list whose `public_id` is explicitly null. Missing public state remains unknown and blocks deletion. Membership is established from complete paper scans using `list_ids`; shallow list `item_ids` cannot prove emptiness. A nonempty, nested, or publicly shared list is outside this deletion scope. Provider cascade and list-restoration semantics remain unverified.

Reorganization validates the final hierarchy and every intermediate parent change. Cycles, missing parents, duplicate mapping IDs, and case-insensitive sibling-name collisions block the plan. Operations are ordered so approved changes can proceed without transient cycles. If no such ordering exists, the workflow stops. Missing public state can remain missing during reparenting; no sharing change is inferred.

## Smart lists

`preview_smart_list_management` separates three actions:

- `edit-smart-list`: rename or change explicit query, sort, and search-mode fields.
- `delete-smart-list`: remove one exact saved definition, provided it is explicitly unshared.
- `share-smart-list`: enable or disable public sharing as a separate approved action.

Updates preserve every unrequested projected field, including absent fields. An explicit null search mode is sent as null; no mode is chosen silently. Empty, absent, or null saved sort uses the caller's explicit fallback for query-preview ordering without rewriting the saved sort.

The provider evaluates both existing and proposed queries. Two complete membership reads must agree, and confirmation repeats that check. Query errors and incomplete results are not empty membership. Relative-date queries can change between observations; there is no transaction lock. A smart-list edit or deletion does not change paper tags, ordinary memberships, or paper records.

Unknown public state blocks sharing changes and deletion, but does not block unrelated editing. Enabling public sharing exposes content externally. The provider assigns the public ID, so verification checks a nonempty returned ID and preserved unrelated state. Disabling a public link cannot recall content already disclosed. No live sharing mutation was performed for this implementation.

## Confirmation and recovery

Both workflows bind a process-local preview token to the account, library, session generation, current capabilities, exact targets, and observed content. Confirmation consumes the token before dispatch. Whole-scope paper and list snapshots must still match; each reparent step repeats preconditions. Successful acknowledgement and independent expected-state readback are both required for `verified`.

Management tools use the fixed private directory `~/.local/state/readcube-management-journals`. Callers cannot select a different recovery directory through MCP. The shared journal exclusively reserves both the token and account/library/target keys. It persists intent and a per-item attempted marker before dispatch, then records outcomes. Unknown outcomes retain target reservations across process restarts. No uncertain write is retried automatically.

A lost or contradictory acknowledgement stays `outcome-unknown` even if current state matches the expected result. The batch stops and reports attempted and unattempted IDs. Read-only reconciliation compares current state with the journal; it does not release locks, authorize retries, or perform rollback. Deletion has no guaranteed undo. A reverse parent or rule change needs a fresh preview and approval.

Preservation checks cover fields returned by the management adapters. They do not establish preservation of provider fields omitted by those adapters. Smart-list verification permits the target definition's server-managed `modified` timestamp to change; unrelated definition and paper content must remain stable.

## Verification status

Source and synthetic tests cover exact identity/account scope, missing and revoked permissions, complete/stable scans, membership preservation, name collisions, hierarchy cycles and transition ordering, query stability, sharing state, lost acknowledgements, readback failure, partial batches, concurrent confirmations, competing tokens, and restart reconciliation. Raw transport regression tests reject contradictory same-ID response bodies.

These tests do not establish live deletion, rule editing, hierarchy changes, or sharing acceptance. Installed-package activation and any explicitly approved live tests must be reported separately. Missing `public_id` or inventory-completeness evidence can leave destructive actions unavailable for a real library even though the guarded implementation passes synthetic tests.
