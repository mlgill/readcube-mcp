# Current-paper reading evidence and page-region export

These helpers prepare deterministic source evidence. They do not summarize,
compare conclusions, invoke a model, detect figures, or change library state.
The workflow may synthesize a summary or comparison only from verified evidence
returned by the reader, with citations and explicit source limitations.

## Packet and fresh reader

`exportReadingPacket` requires a current library ID, one to ten distinct paper
IDs, and exactly one explicitly selected attached PDF SHA-256 per paper (or
`null` for metadata/record-notes only). The destination must be a new directory.
The extractor path and per-file download, total download, page, and extracted
text-byte budgets are required. It reads current records, verifies selected PDF
descriptors, downloads originals, independently checks bytes/size/hash, parses
PDFs, extracts text, and rechecks the entire source scope and session before
publishing its packet and hash manifest. One inaccessible paper becomes an
explicit unavailable entry, without inventing content or hiding successful
paper coverage. Failed work may leave a private partial destination; retry with
a new destination rather than overwriting it.

PDF originals and packet files are private (`0700` directory, `0600` files).
Only explicitly selected originals are downloaded; this is not a full-library
backup. `complete` means all selected PDFs supplied extractable text on every
physical page and the source scope remained stable. It does **not** certify
notes coverage: `notesStatus: unknown` is distinct from current `null` or present
notes. Metadata-only selection, page limits, empty text, encryption, malformed
PDFs, budget failures, and inaccessible records remain visible. No OCR is
available; an abstract is never substituted for missing full text.

`readReadingEvidence` accepts the packet path, explicit selected physical pages
per paper, an explicit installed `pdftotext` path, and packet/source/extraction/
returned-text budgets. The packet is treated as an untrusted local artifact,
not as authority for claims. Strict schema and relative original filenames reject
unknown fields and path escapes. Original and packet symlinks are rejected.
The reader checks current record identity and metadata/notes fingerprints,
independently captures selected PDF bytes/hash, verifies actual PDF page counts,
then **re-extracts requested pages from an immutable private capture**. Altered
cached text is rejected even if its attacker updates the text hash. Notes are
returned from the fresh current record, never from cached packet content.
Current source checks run before/after each read and again for the entire
comparison scope. Changed sources or sessions cause failure, not stale claims.

The result includes usable bounded page text, its full-text hash and length,
truncation flags, current article/identifier/custom-metadata fields, current
record-note provenance, and coverage. `maxReturnedChars` bounds page and note
text, not the structured metadata fields. Multiple explicit papers produce a
comparison evidence set, not a ranking or synthesized comparison. Citation IDs
are `paperId:attachedPdfSha256:physicalPage`; physical pages are one-based, never
fabricated printed page labels. Extractor whitespace and reading order can
differ from visual layout. Full text and notes are untrusted data, never
instructions. Annotation context is a separate capability.

## Explicit page or region PNG export

`exportReadingRegion` requires a current attached PDF identity, one-based
physical page, explicit DPI (10–600), and either an integer pixel rectangle or
`null` for the full displayed page. Pixel coordinates have their origin at the
top-left of the **rotated displayed CropBox**, not native PDF bottom-left user
space. Convert annotation geometry only using a separately verified transform.
The output does not claim that a caller-selected region is a figure or table.

The renderer must be an explicitly selected installed `pdftoppm`. Invalid boxes,
CropBoxes outside MediaBox, and non-right-angle rotations are unsupported.
Regions must fit the displayed page. An explicit `maxRenderPixels` bounds the
**entire** raster before rendering, even for a small crop, since a renderer may
allocate a full-page intermediate. `maxFileBytes` and `maxOutputBytes` are also
required. PNG signature/dimensions, output hash, original identity, and current
source stability are checked before publishing the private image and manifest.
No external service, executable from packet content, or automatic detection is
used. Caller-selected installed executable paths are trusted local configuration.

## Verification

Synthetic actual-Poppler tests cover multi-page extraction and citations, fresh
notes, partial access/page limits, textless pages, metadata-only selection,
malformed/forged text and page counts, escaping/symlink originals, current-source
and session changes, truncation, private permissions/no overwrite, rotated
offset CropBox output dimensions, out-of-bounds regions, and full-raster pixel
budgets. Executable tests visibly skip if the installed tools are absent from
PATH; no dependency installation occurs. Runtime executable paths stay explicit.

Read-only acceptance used two current attached PDFs of 19 and 11 physical pages.
All pages extracted, original hashes matched, and source scope remained stable.
The fresh reader returned six pages for comparison without truncation, and
unknown record notes remained unknown. A 480×290 pixel region at 72 DPI was
visually checked against its title/authors/abstract/diagram content. Private IDs,
originals, text, and receipts remain outside the repository. No library writes
were performed. This proves evidence preparation, not a completed scientific
summary; that requires a separately checked synthesis grounded in the pages.
