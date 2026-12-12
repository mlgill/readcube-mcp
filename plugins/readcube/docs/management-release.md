# ReadCube management tools

The server includes 26 management tools for library-wide tags, lists, smart lists, paper metadata, duplicates, shared libraries, cross-library copy and bulk review. Implementation, synthetic testing, live acceptance, and installation are separate statuses; this document records what each management area includes, what it does not, and what was and was not verified live.

## Included

| Area | Included | Boundary |
| --- | --- | --- |
| Tags | Stable library-wide inventory; explicit consolidation; receipt-based restoration | Unknown tag metadata remains unknown; no inferred taxonomy changes |
| Ordinary lists | Explicit reparent/flatten mappings; empty-childless-unshared deletion | No nonempty/cascade deletion or guaranteed undo; unknown sharing state blocks deletion |
| Smart lists | Rename, query/sort/mode edits, deletion, public sharing | Query membership checked before/after; disclosure requires separate approval; unknown sharing blocks deletion/sharing |
| Paper metadata | Flag, palette color, evidence-backed same-work DOI correction, declared text/textarea fields | No resolver/merge; other field types and clearing unsupported |
| Duplicates | Exact DOI/title candidate groups with version warnings | Read-only; does not establish semantic identity or merge permission |
| Shared libraries | Permission/member inspection; guarded name/description edits | Active owner/admin capability required; rename blocked without complete inventory evidence |
| Cross-library copy | Single-record no-merge copy, exact-ID checkpoint, content/annotation/file-manifest checks | No move/source deletion; no inferred folders; file bytes not independently downloaded |
| Bulk review | Private offline HTML selection, editable JSON proposals, per-item receipt snapshot | No live progress, direct writes, or universal undo |
| Recovery | Fixed private directory; exclusive target reservations; write-ahead intent, outcomes and copy checkpoints | Uncertain locks survive restart; reconciliation never retries or releases them automatically |

See the [list](list-management-contract.md), [paper](paper-management-contract.md), [library](library-management-contract.md), [copy](cross-library-contract.md), and [workflow](../skills/readcube-research-workflows/references/management.md) contracts.

## Verification

- The type check, the production build and the automated tests pass. The production dependency audit reports no known vulnerabilities. Tests cover real child-process interruption, restart reservations, conflicting acknowledgments, permission/session changes, scope drift, partial batches, preservation and secret exclusion.
- Standalone MCP tests verify tool registration, explicit confirmation, fixed recovery directory, authentication boundaries, version/manifest consistency and exact status/tool-list agreement.
- The workflow skill passes its frontmatter/scaffold validator; management guidance routes to a dedicated reference and preserves the distinction between source-backed, live-tested and installed capabilities.
- Independent review of copy/transport/recovery found and fixed contradictory acknowledgments, late identity checkpoints, and requested-policy versus observed-result reporting.
- Read-only live checks against one personal library covered the tag inventory, a consolidation preview, no-op ordinary-list and smart-list previews, a flag preview and duplicate-candidate grouping. No confirmations were sent. Counts from those runs depend on the library and are not recorded here.
- Both accessible shared libraries were archived at final verification. Settings previews and live copy tests were not performed; no library was reactivated. An earlier read-only run inspected active shared-library permissions/member shapes before that user-driven state change.
- Bulk-review escaping, private output permissions, selection/edit/export behavior and invalid-JSON rejection are tested. Browser visual acceptance remains unverified because the browser security policy disallowed the local-file preview. No workaround was attempted.
- No live management deletion, public sharing, DOI correction, copy, or library-settings mutation was used as a test. Earlier approved ordinary tag edits do not establish acceptance of these new workflows.

## Not implemented or not released as working mutations

Paper trash/deletion, paper restore, duplicate merging, cross-library moves, library creation, invitations/removals/role changes, library public sharing and library lifecycle changes remain blocked. The readiness tools explain missing contracts and preservation/recovery evidence; they are not placeholder write implementations. Numeric/date/lookup/custom-field clearing, nonempty-list deletion, live-progress UI and general undo also remain unfinished.

Installed activation is not established by a commit, merge, build or source-process check. A running older chat remains on its existing connector until refreshed. These tools do not enable scheduling, discovery runs, broader indexing, or background changes.
