# ReadCube network observations

Observed read-only on 2026-08-30 using the authenticated ReadCube 5.4 web application. No credentials, headers, response bodies, paper titles, or signed URLs are retained in this repository.

## Current service shape

The web application loads current library data from `sync.readcube.com` rather than the legacy local SQLite database.

Relevant read endpoints observed:

- `GET /collections/{collection_id}/lists`
  - Response fields: `status`, `lists`
  - List records include `id`, `collection_id`, `name`, `item_ids`, timestamps, and deletion state.
- `GET /collections/{collection_id}/items`
  - Request supports sorting and page size parameters.
  - Response fields: `status`, `items`, `scroll_id`, `total`.
  - A page contained 50 items and supplied a scroll identifier for pagination.
  - Item records include `id`, `collection_id`, `article`, `ext_ids`, `files`, `list_ids`, `user_data`, and deletion state.
- `GET /collections/{collection_id}/items/tags`
  - Response fields: `status`, `tags`.
- `GET /search/editor_config`
  - Describes searchable metadata fields.

Current file records observed on the first item page included:

- `name`
- `file_type`
- `type`
- `sha256`
- `size`
- `pages`
- `source_url`
- creation and ownership metadata

The observed `source_url` values were direct public sources such as arXiv, bioRxiv, and author-hosted PDFs. This does not yet establish how ReadCube serves privately uploaded, annotated, or subscription documents.

## Authentication boundary

The requests are authenticated by the existing browser session. No authorization header was visible in ordinary request metadata, which suggests browser-managed cookies or equivalent session state. The MCP must not extract or emit browser cookies.

A supported local authentication design remains unresolved. Candidate approaches must be evaluated without reading the Chrome or ReadCube cookie stores directly:

1. A dedicated user-visible login session owned by the MCP.
2. A supported ReadCube authorization mechanism, if one is discovered.
3. Browser-assisted operations retained outside the MCP until a safe session mechanism exists.

## Next read-only checks

1. Confirm pagination semantics for library and list queries.
2. Identify lookup by DOI or external identifier.
3. Observe document retrieval for an explicitly chosen open-access test paper.
4. Determine how primary, supplemental, and annotated files are represented.
5. Record only schemas and sanitized endpoint patterns; never persist credentials or signed URLs.
