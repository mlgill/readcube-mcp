---
name: readcube-research-workflows
description: Coordinate ReadCube library, document-retrieval, DOI-import, organization, recommendation, and export workflows. Use for Papers by ReadCube tasks; combine other source connectors without treating them as part of ReadCube itself.
---

# ReadCube Research Workflows

Use the ReadCube MCP for ReadCube capabilities. Use other connectors, such as Fastmail and scite, directly when a workflow spans systems.

## Priorities

Prefer capabilities in this order unless the user asks otherwise:

1. Read the current library and its records.
2. Retrieve original PDFs, annotated PDFs, supplemental files, and figures.
3. Import records by DOI and repair metadata.
4. Manage lists, ratings, flags, and explicit interest signals.
5. Triage recommendations from any source.
6. Export verified local bundles and synchronize DOI collections.

## Invariants

- Treat DOI as the canonical cross-system identifier. Normalize it before comparison while retaining the original value in provenance.
- Do not read from or write to legacy ReadCube SQLite databases as a source of current library state.
- Prefer current, structured service data over scraping visible text. Use UI automation when no supported structured path exists.
- Start new capabilities read-only. Separate previews from mutations and read back every mutation.
- Do not delete a library record merely because the user dismisses a recommendation. Removing it from a review list is a different action.
- Do not expose session cookies, authorization headers, signed URLs, or other credentials in tool output or logs.

## Documents

Distinguish primary articles from supplemental files using ReadCube metadata, not file extensions. Preserve original supplement names and types, prevent collisions with deterministic numbering, and report inaccessible files.

For complete exports, prefer one directory per DOI-bearing paper. Keep originals, annotated versions, supplements, figures, notes, citation metadata, and a manifest distinguishable. Verify expected and exported file counts and checksums.

## Recommendations

Keep recommendation intake source-agnostic. Normalize each recommendation into a candidate DOI plus provenance and, when present, a trigger DOI and relationship.

For scite citation emails, the followed paper is the trigger and the citing paper is the candidate. The trigger commonly already exists in ReadCube; use it as context rather than importing it again. Deduplicate candidates while retaining every recommendation reason.

Use ReadCube lists and explicit ratings as interest signals. Synchronize them to scite collections additively by default; exact-mirror removal is opt-in.
