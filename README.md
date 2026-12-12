# readcube-mcp

An MCP server that lets an agent in Claude Code or Codex search, read, organize, annotate and export a Papers by ReadCube reference library. It is packaged as a plugin named `readcube` that also contains one skill, `readcube-research-workflows`, which tells the agent which tools to use for a task and in what order. The server is TypeScript, runs locally over stdio, and talks to the same ReadCube web services that the ReadCube web app uses.

## Status and affiliation

This is an unofficial project. It is not affiliated with, endorsed by or supported by ReadCube or Digital Science. The server signs in with your own ReadCube account and calls the web interface that your browser uses (`services.readcube.com` and `sync.readcube.com`). That interface is not a published API and can change without notice; when it does, tools will fail until the code is updated. The request shapes the server relies on, and where each was observed, are recorded in [`docs/readcube-network-observations.md`](docs/readcube-network-observations.md) and the contract documents linked below. You are responsible for checking that your use complies with ReadCube's terms of service.

## How it protects the library

The server registers 85 tools. 59 of them are annotated `readOnlyHint: true` and only read: none of them calls a ReadCube write request. 15 can change the library: every `confirm_*` tool except `confirm_document_acquisition` (which only downloads a file to your disk), plus `resume_document_attachment` and `resume_paper_save`. The remaining tools sign in and out or write files only on your machine (downloads, exports, local text indexes).

Every library change goes through three steps:

1. **Preview.** A `preview_*` tool reads the current state of every record or list the change would touch and returns a plan: a `planToken` (a random UUID), the `before` state it read, the `expected` state after the change, and a `scope` statement of what the change will and will not do. Nothing is written.
2. **Confirm.** A `confirm_*` tool takes only the `planToken` and a fixed confirmation value (for example `confirmation: "apply"`). The change itself is stored inside the server process, so the agent cannot alter it between preview and confirmation. The server consumes the token, re-reads the targets, and refuses to write if they differ from what the preview read. It then sends the write once and reads the targets back. The receipt says `verified` only when the read-back matches `expected`; otherwise it says `outcome-unknown`, and the affected targets are blocked from new previews for the life of the server process.
3. **Reconcile.** A `reconcile_*` tool compares a saved receipt (or, for library-management tools, a journal file) with the library's current state. It is read-only: it never repeats a write, rolls one back, or unblocks a target on its own.

For example, to tag one paper, `preview_organization_change` with `{"kind": "add-tags", "paperId": "...", "tags": ["to-read"]}` returns the paper's current tags and the tags it would have afterward. After you approve, `confirm_organization_change` with that token and `"apply"` re-reads the paper, adds the tag, and reads the paper again. If the paper's tags changed in the meantime, it fails with `organization_precondition_changed` and writes nothing. If the response is lost, the receipt is `outcome-unknown`, and `reconcile_organization_receipt` later shows whether the tag landed.

Plans do not expire on a timer. They exist only in the running server process and are tied to the current sign-in: `connect_readcube`, `disconnect_readcube`, a server restart or an authentication failure discards every open plan, and a confirmation with a discarded token is refused. A plan whose targets changed since the preview is refused as above. In both cases the only way forward is a new preview. Confirming a token a second time never writes again: depending on the tool, it returns the stored receipt or is refused. The library-management tools (tags, list and smart-list management, paper metadata, shared-library settings, cross-library copy) also write each step to a journal under `~/.local/state/readcube-management-journals` before sending it, so an interrupted change can be reconciled after a restart, and a target whose outcome is uncertain stays blocked across restarts.

The server has no tool that deletes, trashes, restores or merges papers, moves papers between libraries, creates libraries, or changes library members, roles or public sharing; `inspect_paper_operation_readiness` and `inspect_library_operation_readiness` report these as unavailable. List deletion is limited to an empty, childless list that is known to be unshared. No tool retries a write whose outcome is uncertain.

The rules for each family of changes are in the contract documents: [organization](plugins/readcube/docs/organization-contract.md) and [its extensions](plugins/readcube/docs/organization-extensions.md), [DOI import](plugins/readcube/docs/doi-import-contract.md), [list and smart-list management](plugins/readcube/docs/list-management-contract.md), [paper management](plugins/readcube/docs/paper-management-contract.md), [shared-library settings](plugins/readcube/docs/library-management-contract.md), [cross-library copy](plugins/readcube/docs/cross-library-contract.md), [reading and notes](docs/reading-write-contract.md), [manual records](docs/readcube-manual-record-contract.md), and [document acquisition and attachment](docs/readcube-attachment-contract.md).

## Requirements

| Requirement | Used for |
| --- | --- |
| Node.js 22.7 or later | Runs the server from the committed bundle in `plugins/readcube/dist`. No `npm install` is needed to use it. |
| [1Password CLI](https://developer.1password.com/docs/cli/) (`op`) on `PATH` | Reads your ReadCube login. The server has no other way to obtain credentials. |
| macOS, or another platform with `op` | On macOS, `connect_readcube` reads a Keychain entry you name (below). On other platforms the Keychain is not used and `op` runs directly; no test covers that path. |
| Poppler (`pdftotext`, `pdftoppm`) | Optional. Only the PDF text, region and index tools need them; you pass the executable path explicitly. |

**Credentials.** Create a Login item in 1Password with your ReadCube e-mail as the username and your ReadCube password as the password. `connect_readcube` takes that item's ID and its vault's ID (two 26-character references, not secrets) and runs `op item get` to read the item. The e-mail and password stay in the server's memory, are sent only to ReadCube's sign-in endpoint, and are never written to a file, logged, or placed on a command line. Session cookies stay in process memory and are dropped by `disconnect_readcube` or a restart.

On macOS, `connect_readcube` also requires `keychainServiceName`: the service name of a Keychain generic-password entry, under your macOS user name as the account, that holds a 1Password [service account](https://developer.1password.com/docs/service-accounts/) token. There is no built-in name; without one, `connect_readcube` fails with `credential_setting_missing` before running any command. To create the entry, choose a name and run the command below; `-w` at the end makes `security` prompt for the token, so it does not appear in your shell history:

```sh
security add-generic-password -a "$USER" -s <name> -w
```

If the entry exists, `op` runs with that token, placed only in `op`'s environment. If no entry with that name exists, `op` falls back to 1Password's desktop approval prompt; to use desktop approval only, pass a name for which you created no entry. Any other Keychain failure, including a denied prompt, stops the sign-in. On other platforms `keychainServiceName` is not read. Whichever way `op` runs, it receives only an allowlist of environment variables (`HOME`, `PATH`, `USER` and a few locale variables), so tokens in your shell environment are not passed to it.

The server depends on no other repository. [`literature-scout`](https://github.com/mlgill/literature-scout) is an optional companion plugin whose literature-discovery skills call these tools.

## macOS and Linux

The server is developed and tested on macOS, where the full test suite passes. CI runs the same suite on Linux (Ubuntu). The server should run on Linux, but it has had no use there beyond the tests. Windows is untested.

Two tools and one helper script call macOS programs. Everything else in `plugins/readcube/src` calls no macOS program and does not check the platform. Off macOS, the `ocr` operation of the OCR helper does not work, and `inspect_local_environment` cannot find a ReadCube installation.

| Part | On macOS | On Linux |
| --- | --- | --- |
| `connect_readcube` | Reads the Keychain entry named by `keychainServiceName` with `/usr/bin/security`, then runs `op` (see the Credentials paragraph under Requirements). | Ignores `keychainServiceName`, skips the Keychain and runs `op` directly. The server passes `op` only a fixed list of environment variables (`HOME`, `PATH`, `USER` and similar), not `OP_SERVICE_ACCOUNT_TOKEN` or a sign-in session, so `op` must be able to authenticate without them. This path is untested. |
| `inspect_local_environment` | Reports whether `/Applications/ReadCube.app` exists, its version (read with `/usr/bin/plutil`), and the legacy databases and configured library paths in `~/Library/Application Support/ReadCube`. | Looks only in those macOS locations, so it reports the app and the folder as absent. |
| OCR helper `plugins/readcube/dist/nitro-ocr.js` (a command-line script, not an MCP tool) | `ocr` drives Nitro PDF Pro through `/usr/bin/osascript` and reads its bundle with `/usr/libexec/PlistBuddy`. `inspect` needs only `pdftotext`. | `ocr` stops with `ocr_macos_required` before running any program. `inspect` runs as on macOS. |

CI runs the suite with Node.js 22.7.0 and the current long-term-support release. On macOS the same commands run it (see Development).

## Install

Claude Code, from your shell:

```sh
claude plugin marketplace add mlgill/readcube-mcp
claude plugin install readcube@readcube-mcp
```

Codex:

```sh
codex plugin marketplace add mlgill/readcube-mcp
codex plugin add readcube@readcube-mcp
```

The first command of each pair adds the marketplace `readcube-mcp` defined in [`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json) or [`.agents/plugins/marketplace.json`](.agents/plugins/marketplace.json); the second installs the plugin `readcube` from it. Start a new session afterward. Installing does not sign in or contact ReadCube. Without an SSH key registered with GitHub, Claude Code prints `SSH clone failed, retrying with HTTPS` when it adds a marketplace; this is expected, and the install continues over HTTPS.

## First use

Ask the agent to run these in order, or call the tools yourself. Library, paper and item IDs below are placeholders.

Without any credential setup, the server starts and `get_status` works, but tools that read or change a library return `authentication_required` until you connect. Connecting to a library requires the 1Password CLI and, on macOS, a Keychain entry name; both are described under [Requirements](#requirements).

1. `get_status` with `{}`. Reports the version, `connected: false`, and the list of implemented tools. It needs no credentials.
2. `connect_readcube` with `{"onePasswordItemId": "<26 characters>", "onePasswordVaultId": "<26 characters>", "keychainServiceName": "<name>"}` (the last is required on macOS). Returns the libraries you can access. Pick one explicitly; the server never picks the first.
3. `search_papers` with `{"libraryId": "<library>", "query": "ribosome", "field": "title", "cursor": null, "pageSize": 50, "maxPages": 2}`. Returns matching papers and `complete`. If `complete` is false the scan stopped at the page budget; continue with the returned `nextCursor`. A partial scan cannot show that a paper is absent.
4. `preview_organization_change` with `{"libraryId": "<library>", "action": {"kind": "add-tags", "paperId": "<paper>", "tags": ["to-read"]}}`. Returns a `planToken` with the `before` and `expected` tags. Do not call `confirm_organization_change`; the plan is discarded when you disconnect.

Step 1 was run against the built server for this README. Steps 2 to 4 need ReadCube credentials and were not run; without a session, steps 3 and 4 return `authentication_required`.

## What the tools cover

The table lists all 85 registered tools. The skill's [`SKILL.md`](plugins/readcube/skills/readcube-research-workflows/SKILL.md) and its `references/` say when to use each one.

| Task | Tools |
| --- | --- |
| Session and setup (4) | `get_status`, `connect_readcube`, `disconnect_readcube`, `inspect_local_environment` |
| Search and read (18) | `list_libraries`, `list_lists`, `list_papers`, `search_papers`, `search_library`, `query_library`, `list_smart_lists`, `get_smart_list_papers`, `get_paper`, `get_browser_selection_reader`, `get_selected_papers`, `resolve_selected_papers`, `format_paper_links`, `build_local_text_index`, `search_local_text_index`, `build_current_text_index`, `search_current_text_index`, `search_current_concept_index` |
| Documents and attachments (12) | `list_documents`, `download_document`, `verify_document_download`, `inspect_document_input`, `discover_document_sources`, `resolve_document_input`, `preview_document_acquisition`, `confirm_document_acquisition`, `preview_document_attachment`, `confirm_document_attachment`, `resume_document_attachment`, `restore_pending_attachment` |
| Organization: lists, tags, smart lists, ratings (16) | `preview_organization_change`, `confirm_organization_change`, `reconcile_organization_receipt`, `preview_smart_list`, `confirm_smart_list`, `inventory_tags`, `preview_tag_consolidation`, `confirm_tag_consolidation`, `reconcile_tag_consolidation`, `preview_tag_restoration`, `preview_list_management`, `confirm_list_management`, `reconcile_list_management`, `preview_smart_list_management`, `confirm_smart_list_management`, `reconcile_smart_list_management` |
| Reading state and annotations (6) | `get_annotations`, `extract_annotation_context`, `read_reading_evidence`, `preview_reading_change`, `confirm_reading_change`, `reconcile_reading_receipt` |
| Import (10) | `normalize_dois`, `preview_doi_import`, `confirm_doi_import`, `preview_manual_record`, `confirm_manual_record`, `reconcile_manual_record_receipt`, `preview_paper_save`, `confirm_paper_save`, `resume_paper_save`, `preview_recommendations` |
| Export (5) | `export_paper_bundle`, `export_list_bibliography`, `export_reading_packet`, `export_reading_region`, `export_bulk_review` |
| Maintenance: metadata, duplicates, shared libraries, copies (14) | `inspect_paper_management`, `find_duplicate_candidates`, `inspect_paper_operation_readiness`, `preview_paper_management`, `confirm_paper_management`, `reconcile_paper_management`, `inspect_shared_library`, `inspect_library_operation_readiness`, `preview_library_settings`, `confirm_library_settings`, `reconcile_library_settings`, `preview_cross_library_copy`, `confirm_cross_library_copy`, `reconcile_cross_library_copy` |

Write-ups of how the read-side tools behave, with their limits, are in [`docs/`](docs/): [library search and local text indexes](docs/readcube-library-search.md), [reading evidence](docs/readcube-reading-evidence.md), [annotation context](docs/readcube-annotation-context.md), [PDF rendering](docs/readcube-rendering.md), [source inspection](docs/readcube-source-inspection.md) and [recommendation previews](docs/readcube-recommendation-preview.md).

## Development

```sh
cd plugins/readcube
npm ci
npm run check   # type check
npm run format:check  # checks Prettier formatting (line width 120) and changes nothing
npm run format        # rewrites files in place to match Prettier; run it only to fix what format:check reports
npm run build   # writes dist/
npm test
```

`npm run format` is the command that modifies files: it rewrites `src/`, `test/`, `scripts/` and the configuration files; it leaves Markdown, the HTML test fixture, `dist/` and `package-lock.json` alone (see `.prettierignore`). CI runs `npm run format:check` on one Ubuntu job. The commit that first applied Prettier is listed in `.git-blame-ignore-revs`; to hide it from `git blame`, run `git config blame.ignoreRevsFile .git-blame-ignore-revs` once in your clone (GitHub's blame view reads the file without configuration).

The tests replace the network, 1Password and the Keychain with fakes and need no credentials.

They do need two tools on the machine: Poppler (`pdftotext`, `pdftoppm`, `pdftocairo`) on `PATH` (`brew install poppler`, or `apt-get install poppler-utils`) and Playwright's Chromium (`npx playwright install chromium`). A missing tool fails the tests; they do not skip. Recent npm versions print `install-scripts` warnings during `npm ci` (for `esbuild` and `fsevents`); they do not affect the build or the tests.

`dist/` is committed because the plugin runs from it: both hosts start `node dist/index.js`, and the build bundles every dependency into each file, so the server does not need `node_modules` (Codex installs the plugin without one). Any change to `src/`, to a script listed in `tsup.config.ts`, or to `package.json` or `package-lock.json` must be followed by `npm run build`, with the rebuilt `dist/` committed in the same change; after a build, `git status` must show nothing further.

`plugins/readcube/scripts/` holds manual live checks that start the built server and call it against a real account: `live-smoke.mjs`, `live-documents-smoke.mjs`, `live-export-smoke.mjs` and `verify-management-readonly.mjs` make no library changes; `live-smart-lists.mjs` creates smart lists in its `apply` mode. Each takes a 1Password item ID, vault ID and Keychain service name, and needs real credentials. `live-acquisition-smoke.mjs` downloads public files without signing in. Each script prints its usage when run without arguments. None runs in `npm test`.

## License

Source-available under [CC BY-NC-SA 4.0](LICENSE): you may use, adapt and share the code for noncommercial purposes, with attribution, under the same license. It is not open source, because the license forbids commercial use. The bundle in `dist/` contains third-party npm packages under their own licenses; [`THIRD_PARTY_NOTICES.md`](plugins/readcube/THIRD_PARTY_NOTICES.md) reproduces their notices. Changes are listed in [`CHANGELOG.md`](CHANGELOG.md).
