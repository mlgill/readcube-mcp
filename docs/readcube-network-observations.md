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

## Desktop assisted verification, 2026-10-01

The current authenticated desktop interface supported a scoped title search, record selection, Files panel, and More > Download for an original open-access PDF. The save action used a signed cloud download URL, not the public `source_url` recorded in August. Its signing/query values are not retained here. The resulting local file parsed as PDF, matched the record title and displayed page count, and rendered correctly on page one.

This establishes a UI-assisted original-download workflow, not a reusable service endpoint or authentication mechanism. Native UI observations did not establish current pagination, complete structured item schemas, or access to annotated/supplemental files. See [the plan](readcube-plan.md) for remaining gates.

## Direct-service observations, 2026-10-03

The following were checked through a normal account login using a 1Password credential retained only in process memory. No browser cookie store was read.

- `POST https://services.readcube.com/authentication/login`: form fields `client`, `api`, `client_version`, `email`, `password`. The successful response has `user` and `auth_token`, plus secure ReadCube-domain cookies. It does not contain `status: ok`. Neither token nor cookies are exposed by the MCP.
- `GET https://services.readcube.com/collections`: response has `collections`; personal-library `name` can be null. The old sync-host `/collections/` route redirects here.
- Existing sync-host collection `lists`, `items`, and `items/{item_id}` reads worked. Items pagination accepts `size`, `sort[]=title,asc`, and `scroll_id`. Two pages contained distinct records; full-library completeness is a separate test.
- Item records contain nullable metadata, including file names/page counts, author lists and star values. Keep absent/null metadata distinguishable from supplied values.
- The published web bundle's `getFilesWithURLs` method uses `GET /collections/{collection_id}/items/files_with_urls?item_ids[]={item_id}`. This was checked live. Its response maps item IDs to file descriptor arrays with `download_url` plus name, size, SHA-256 and type metadata. The URL is a signed CDN locator, not returned to the assistant.
- The observed download host is `d182ef1scqaxcz.cloudfront.net`. The client uses an exact-host allowlist with no cookies or automatic redirect following. New hosts require inspection, not silent widening.

The [unofficial Python client](https://github.com/YusukeKimata-Moo/readcube-papers-skill) supplied the initial login lead; its credential-storage and default-library patterns were not adopted. Current endpoint behavior was verified independently. These service interfaces remain unofficial and may change.

## Annotation and supplemental-file observations, 2026-10-03

- The published web client's `annotations` method uses `GET https://sync.readcube.com/collections/{collection_id}/items/{item_id}/annotations`. Live responses contain `status: ok` and an `annotations` array.
- Annotation `item_id` uses `{collection_id}:{item_id}`, not a bare item ID. Records include IDs, file SHA-256, type, text, note/has-note fields, source page values, rectangles or freehand paths, styling and timestamps. Ownership fields are present upstream and intentionally excluded by the MCP.
- Twenty read-only samples returned highlights and freehand marks. Missing and null geometry/note values remain distinct. Annotation pages include zero, but source values are preserved without guessing printed page labels or coordinate conversion.
- Attached files explicitly marked `type: supplement` use the already verified file-download route. One PDF supplement passed exact size/hash verification and a separate six-page parsing/identity check. This does not establish annotated-PDF export, non-PDF live coverage or completeness of publisher-hosted supplements.
