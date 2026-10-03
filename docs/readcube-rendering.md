# Native PDF rendering geometry

The renderer emits native PDF annotation dictionaries in default PDF user space.
It retains the source page's rotation and crop box. A PDF viewer applies those
page properties to both content and annotations; rotating or subtracting the
crop origin from the annotation coordinates would apply the transform twice.

Supported pages have a zero-origin media box, a valid crop box intersecting that
media box, and a rotation that is an integer multiple of 90 degrees. Source
highlight rectangles, freehand paths, and note positions remain unchanged.
Bounds checks use the media box, not the visible crop: a mark can straddle the
crop boundary, and normal viewer clipping determines which portion is visible.
A mark wholly outside the crop can therefore be stored but invisible. Rendering
counts mean native objects were saved and read back, not that every object is
visible in the cropped view. No geometry is silently clipped or translated.

The existing live evidence establishes `html5` highlights and `pspdfios` ink as
PDF-space coordinates on unrotated, zero-origin pages. Rotation/crop support is
an inference from that convention and native PDF semantics, verified with
synthetic files; it has not been validated against a rotated or cropped live
ReadCube record. Offset media boxes remain unsupported because the ReadCube
coordinate origin on those pages has not been established. Unknown renderers,
invalid page boxes, unsupported rotations, invalid geometry, and multi-page
marks remain explicit skips, with their source records preserved in bundle JSON.

Colors remain the explicitly normalized yellow highlights/red ink style. The
public app bundles inspected on October 3, 2026 did not establish the viewer's
source palette, so this change does not claim exact ReadCube colors.

Synthetic tests cover all right-angle rotations (including negative and
equivalent angles), crop offsets, marks crossing crop boundaries, inherited
page properties, exact saved rectangle/quad/path coordinates, original byte
preservation, duplicate avoidance, malformed boxes, and invalid geometry.
An independent Poppler rasterization of four cropped pages at 0/90/180/270
degrees also confirmed that highlights follow their source text and ink overlays
the corresponding source line after the viewer applies each page transform.

References: [pdf-lib page boxes and rotation](https://pdf-lib.js.org/docs/api/classes/pdfpage),
[PDF specification archive](https://pdfa.org/resource/pdf-specification-archive/),
and the public [ReadCube app](https://app.readcube.com/) bundles
`main-PFF2HK6X.js` and its 44 reachable JavaScript modules.
