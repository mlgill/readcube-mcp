# Annotation quote, PDF text and region evidence

`annotationContextSchema` and `extractAnnotationContext(source,input)` supply a
read-only, file-specific annotation interpretation step. The integration layer
registers the tool separately. A local build is not an activated release.

Inputs select an exact current library/record/attached PDF hash and absolute
local path. The caller supplies an installed `pdftotext` path and explicit file,
page, extraction-byte, word, annotation, context-character and output-byte
budgets, geometry tolerance and region padding. No executable installation,
OCR, external model, browser credential extraction, library edit or timeout is
performed. The result records the extraction policy, not silent defaults.

## Identity and source stability

The local regular non-symlink PDF is captured immutably and matched against the
current descriptor's exact byte count and SHA-256. The PDF is parsed before text
extraction. Two current record and file-filtered annotation reads must agree on
identity, descriptors, title and annotation contents; a changed session or
source fails instead of returning stale matches. This is bounded observed
stability, not a server-side snapshot transaction.

Annotation page indices stay visible in `sourcePageStart`; `physicalPage` is
one-based and is not the printed page label. A truncated annotation scan or an
out-of-budget page remains explicit. The context tool selects one linked file;
unlinked annotations cannot be mapped to it. Retrieve those separately through
`get_annotations` with `fileSha256:null`, rather than silently attributing them
to a primary PDF. Record notes are a separate record field.

## Selection evidence, not invented character extraction

Each result distinguishes:

- `storedText` / `storedSelectedText`: the exact string returned by the service,
  not proof that the current PDF glyphs agree with the quote;
- `selectedWordCandidateText`: independent PDF words at the selection geometry;
- `selectedText`: the candidate only when whole-word advance bounds are enclosed
  within the explicit tolerance, with the perpendicular word center inside the
  selection band; this is not character-level exactness;
- `storedQuoteMatchesPdfCandidate`: explicit mismatch evidence, never silently
  repaired by adopting one source;
- `note` and `hasNote`: separate annotation comment fields, not selected text;
- `segments`: separate Poppler layout-block contexts with bounded punctuation-
  based sentence windows and visible paragraph truncation.

Words preserve extracted spelling and punctuation; whitespace is reconstructed.
Context blocks are not guaranteed author-defined paragraphs. Separate columns
are never concatenated as one contextual paragraph. A boundary cutting through
a word remains uncertain because Poppler word bounds cannot identify selected
characters. Independently rotated long-word boxes require full enclosure rather
than treating an internal vertical slice as a whole word. Missing extractable
text stays unavailable, with OCR explicitly absent. These outputs are evidence
for human/agent interpretation, not a semantic explanation of the annotation.

## Coordinates and drawings

`pdf-geometry.ts` converts native PDF user-space rectangles to displayed,
rotated CropBox top-left points. Actual Poppler checks establish the transform
for all four right-angle page rotations and offset crop boxes. Poppler bbox XML
reports unrotated CropBox page dimensions although word bounds are rotated;
the helper validates those dimensions independently. Source annotation origins
on offset MediaBoxes remain unverified and are refused. Unknown renderers,
multi-page geometry, invalid/outside-box marks and missing geometry stay
uncertain instead of being heuristically converted.

Highlights and underlines use the published sync rectangle contract. In the
[ReadCube viewer-core 13.7.0 implementation](https://pkg.readcube.com/@readcube/viewer-core@13.7.0/index.umd.js),
`fromSyncRects` converts bottom-left sync rectangles to top-left viewer bounds;
`toSyncRects` performs the inverse. Highlight and underline creation both store
those rectangles. `_underline_rect` clones the rectangle and draws only its
bottom one-unit edge; that display edge is not the stored text selection band.
The renderer field is `pdfjs`, with source page index minus one.

`render.ts` therefore supports native underlines using unchanged PDF rectangles
and a normalized red appearance. Existing yellow highlights/red ink are
unchanged. This does not claim source-exact colors or establish arbitrary
PDF.js freehand geometry. The synthetic underline PDF was rendered and visually
checked; no live user underline was created to test it.

Freehand/circle marks return only a grounded bounding region. Even if words lie
inside it, no selected-text or figure/table-intent claim is made. `region`
contains displayed CropBox points and page dimensions. The separate explicit
reading-region exporter converts these points with `DPI/72`, rounds outward,
verifies current attached bytes, and writes a real PNG plus manifest. Until that
step is performed, this result honestly retains `cropExported:false`. Neither a
bounding-box crop nor its text proves the user's intended interpretation.

## Read-only acceptance and limitations

Fresh current-library reads checked two representative attached PDFs: 79 and
15 pages, with 38 and 35 annotations respectively. Exact local sizes/hashes and
two current record/annotation reads agreed. Most highlights remained uncertain
because selection boundaries cut word boxes or cached quote strings differed
from the extracted candidate; the strings and contextual evidence remain
separate. An explicitly selected one-point geometry tolerance also produced a
corroborated quote on each PDF, with representative source-page crops visually
checked. This is not blanket proof that every highlight's character substring
can be recovered geometrically.

Two freehand regions were exported through the production reading-region API
and visually checked. They contain the source headings “Materials and Methods”
and “Supplementary Figures”; drawing intent remains uncertain. Private IDs,
notes, receipts, document paths and PNGs stay outside the repository. No library
data was changed.

Synthetic tests cover partial words, adjacent-line ascent overlap, independently
vertical words, rotated advance axes, multi-column block separation, cropped
pages, blank/scanned-like pages, unsupported geometry, quote mismatch, explicit
budgets, local-file identity, changed source annotations and normalized native
underline bounds. OCR, exact character slicing, semantic figure/table detection
and source-exact visual styling remain unsupported.
