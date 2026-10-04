# Document identity and scoped source inspection

`DocumentSourceInspector` supplies reusable read-only `inspect` and `discover`
steps. It does not create records, attach files, log in, bypass access controls,
or call an external model. The integration layer supplies the existing public
DNS resolver and cookie-free, DNS-pinned transport.

## Inputs and approval boundary

- DOI input follows its HTTPS resolver with the entire DOI encoded as one path
  component. Publisher redirects need explicitly approved exact origins.
- URL input inspects an explicitly supplied publisher/repository HTML page.
  Citation metadata and URL identifiers are distinct from body/reference DOI
  candidates. Versioned arXiv identifiers are retained, not equated to a
  published DOI. Multiple identifiers and expected-DOI conflicts stay visible.
- Local PDF input reads a bounded regular non-symlink file into an immutable
  private snapshot, parses it, and invokes an explicitly selected installed
  `pdftotext` executable. File hash, inspected page count, title evidence and
  candidate/reference contexts are returned. No OCR or inferred DOI absence.

All network/page/file/text/page-count/candidate/redirect budgets are explicit.
No timeouts or implicit origins are added. Every redirect is independently
origin-checked and DNS-checked; mixed public/private DNS fails before fetch.
Login/challenge pages, non-HTML responses, access failures and partial budgets
produce explicit inaccessible/failed/incomplete evidence, not an empty-success
inventory. Unapproved redirect origins are reported without their private URL.

Inspection is evidence for a subsequent identity confirmation, not automatic
permission to import. A DOI-less PDF stays unresolved: an explicitly inspected
title and independent metadata evidence must support the DOI-less record path.
Unextractable PDFs do not silently become DOI-less records.

## Discovery and provenance

`discoverDocumentSourcesSchema` requires the exact pages to inspect and their
publisher/repository provenance. Citation PDF metadata, downloadable links and
supporting-information blocks supply scoped candidate files. PDF and non-PDF
roles/types, link evidence and known version evidence are retained. Unlabelled
files remain unknown rather than silently becoming primary documents.

Only inspected response HTML is covered. JavaScript inventories, repository
collections behind linked pages and other publisher files are not enumerated
automatically. `checkedScopeComplete` means all listed pages were checked
without candidate truncation, never that all supplements exist or were found.
`inventoryComplete` separately requires no redacted/unsafe candidate omissions
within that checked scope. Conflicting primary/supplement roles across listed
sources remain unknown, not whichever page was inspected last.
`supplementAbsenceEstablished` is always false. Additional repository pages
can be supplied explicitly in the same reusable step.

`sourceProvenance(URL)` retains only known public PLOS `id` and
`type=printable|supplementary` query parameters. Other query values are redacted
and the complete URL is represented by a SHA-256 digest. Discovery withholds
such redacted URLs from downloadable candidates; callers must provide a safe
canonical source or privately manage an acquisition URL. Acquisition receipts
reuse this helper, so a PLOS supplement's public identifier is not lost when a
download redirects through private signed storage. This helper does not itself
validate outbound URLs; its callers must do so first.

## Public acceptance evidence

The [PLOS publisher page](https://journals.plos.org/plosbiology/article?id=10.1371/journal.pbio.3002238)
for *Relationship between journal impact factor and the thoroughness and
helpfulness of peer reviews* provides matching `citation_doi` metadata and an
explicit supporting-information section. Read-only inspection enumerated 24
supporting links: four PDFs (`s001`–`s004`) and twenty XLSX files (`s005`–`s024`).
This is the page-listed inventory, not a claim about all publisher/repository
files. The primary, S1 File PDF and S1 Data XLSX were separately acquired through
the guarded public downloader and verified locally. Supplemental downloads
redirected to explicitly approved `https://storage.googleapis.com`; signed
redirect parameters were not retained in evidence.

The 3.5 MB S1 Data XLSX expands beyond 30 MB. Its initial explicit 20 MiB
validation budget correctly rejected it; a fresh guarded acquisition with an
explicit 64 MiB budget passed unchanged strict ZIP/CRC/container validation.
This does not claim workbook cell/XML semantic validation. Local paths,
library record IDs and private receipts remain outside this repository.

## Focused validation

Synthetic tests cover ambiguous/conflicting metadata, reference separation,
DOI-less and preprint boundaries, PDF/non-PDF supplement roles, public query
provenance, signed-query withholding, unsafe targets, mixed DNS, origin changes,
access/challenge/non-HTML failures, explicit budgets, DOI suffix path integrity
and bounded local PDF extraction. The local extraction test explicitly skips
when the selected installed executable is unavailable; it never installs one.
