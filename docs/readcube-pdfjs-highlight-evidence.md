# PDF.js highlight coordinates

One previously unsupported current ReadCube highlight used `renderer: pdfjs`
and `source: reader`. Its seven rectangles were checked against the original
PDF's independent Poppler word bounding boxes on the source page. The stored
zero-based page index selected the correct fifth physical page.

The source page was unrotated with matching zero-origin media and crop boxes.
Rectangles use `x, y, width, height` in bottom-left PDF user space. Converting
Poppler's top-left word centers to bottom-left coordinates selected 90 words
across the seven lines (2, 16, 13, 15, 17, 13, 14). The normalized selected text
matched the recorded selection exactly after removing one leading character:
the first rectangle begins within a word, whereas Poppler exposes whole-word
boxes. Interpreting the same coordinates as top-left selected only 55 words and
did not match the source selection. The derived highlight was also checked by
independently rasterizing its original page with Poppler.

This establishes the rectangle convention for the observed PDF.js highlight,
not all geometry emitted under that renderer name. The renderer therefore
accepts PDF.js highlights only. PDF.js ink and note positions continue to return
`unverified_coordinate_renderer`; source annotation records remain preserved.
All existing page/rectangle validation still applies. Colors retain normalized
yellow highlight styling, not an asserted source palette.

As with the existing renderer, support on rotated or cropped zero-origin pages
follows native PDF-space semantics and synthetic verification; live PDF.js
evidence was limited to an unrotated, uncropped page. Offset media boxes remain
unsupported. See [native geometry scope](readcube-rendering.md).

Synthetic fixtures verify bottom-left rectangle/quad coordinates and zero-based
page selection without including private library identities or annotation text.
The source inspection and visual evidence remain local, outside the repository.
