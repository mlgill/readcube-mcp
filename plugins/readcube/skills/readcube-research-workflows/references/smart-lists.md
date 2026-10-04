# Smart lists and native queries

Use `list_smart_lists` to discover exact IDs, saved rules, search modes and sort settings. Use `get_smart_list_papers` for members: it evaluates the actual saved query twice and rechecks the definition. Supply `fallbackSort` explicitly; this only orders results if no sort is saved. Do not approximate smart membership with local title matching or ordinary `list_ids`.

`query_library` evaluates a native query without creating a list. `preview_smart_list` accepts any native query, a name, explicit sort, explicit `searchMode` and page budgets. Null mode deliberately omits the parameter, using ReadCube's provider default. Preserve an existing mode when reading a list; do not silently choose stemming. Confirm only a user-authorized creation with `confirm_smart_list`. Creation does not add tags to papers. Ordinary same-name lists remain untouched; duplicate smart-list names are rejected case-insensitively. Renaming, editing, sharing and deleting smart lists are not exposed.

Check `complete` and `membershipStable`. Page budgets apply per scan; incomplete or changing results do not prove absence. Relative-date rules are dynamic even when two immediate snapshots agree. A saved definition's `incomplete: true` blocks member reads. Query syntax/permission/service failures remain errors, never zero matches.

For requested tagging of current smart-list members, retain the complete initial IDs and apply separate organization previews only to missing tags. Preserve unrelated tags and metadata. Verify those initial IDs after changes: a rule involving tags can change its own result set. Do not recursively tag new matches or edit the rule unless requested.

## Query construction

ReadCube's [advanced-search documentation](https://about.readcube.com/help-center/advanced-searching-in-library/) and [smart-list introduction](https://about.readcube.com/help-center/introduction-to-smart-lists/) are authoritative. The connector passes queries through unchanged, rather than implementing its own parser or guaranteeing every possible expression.

- Field queries: `tag:chemllm`, `title:"protein language"`, `journal:nature`. Quote multiword values and escape embedded quotes/backslashes when constructing a literal; do not interpolate user text as operators.
- Combine uppercase `AND`, `OR`, `NOT` and parentheses. Whitespace implies AND. Precedence is NOT, AND, then OR; use parentheses to make intent explicit.
- Ranges and dates: `year:[2020 TO 2026]`, `year:>=2020`, `added:>now-7d`. Relative units include `d` (days), `M` (months), `y` (years), `m` (minutes), `s` (seconds).
- Boolean/existence examples: `unread:true`, `flagged:true`, `_exists_:files`, `NOT(_exists_:files)`.
- Documented field families include identifiers, title/abstract/authors/journal, publication data, added/opened dates and counts, notes/highlighted text, tags, rating/color, citekey and reference type. Consult the current documentation for exact names; aliases and search modes may change. Search is case-insensitive, not a promise of exact case-sensitive tag equality.

## Mutation evidence

Plans are session-bound and single-dispatch. Creation verifies the exact returned ID, name, rule, sort/mode and preserved existing definitions. Keep the complete private receipt. An uncertain response may identify candidates but does not prove which object was created; never retry automatically or remove candidates. Reconnect/restart clears process state, not uncertainty: inspect the receipt and current definitions before requesting any new write. Concurrent external changes are not transactionally locked.

Provider contracts are unofficial. Live acceptance of specific expressions does not prove all syntax, permission modes or future service versions. Keep packaged-tool activation distinct from source-only execution.
