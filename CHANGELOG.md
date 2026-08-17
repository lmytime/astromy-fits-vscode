# Change Log

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com).

## [0.6.0] - 2026-08-17

This release is a correctness pass over the FITS reader and a rebuild of the interface.

Header, table and WCS parsing were checked against real archive data and, where a reference
exists, against astropy: the tile-compression decoder and the pixel-to-sky transform both agree
with it exactly on every file tested. Tile-compressed images, Bayer colour frames and CSV export
are new. Files larger than the preview budget are now sampled down or paged from disk rather
than refused, and the controls are drawn by the extension instead of the platform.

### Added
- Decode tile-compressed images (`ZIMAGE = T`) so they preview as the images they are, rather
  than as the tile tables they are stored as. RICE_1, GZIP_1, GZIP_2, PLIO_1 and uncompressed
  tiles are supported, with per-tile dequantization; HCOMPRESS_1 reports that it cannot be
  decoded. Verified against astropy across every readable compressed HDU in `exampleFiles/`.
- Render Bayer colour-filter-array frames (`BAYERPAT`) in colour, merging each 2x2 mosaic cell
  into one pixel. The mode control appears only for mosaic frames, offers colour or mono, and
  hides the colormap controls while colour is active.
- Export a table to CSV, following the active filter and sort, via the standard save dialog.
- Preview images larger than the pixel budget by decimating them instead of refusing, and page
  tables larger than the memory budget straight from disk.
- Apply SIP distortion (`A_p_q`/`B_p_q`) to the coordinate readout.
- Make the HDU tree, panel toggle and image viewer keyboard-operable.
- Detect tile-compressed images (`ZIMAGE = T`). The HDU tree now shows the real image shape and
  compression algorithm, and the data pane explains that decompression is not supported yet,
  instead of presenting the tile table as an unrelated binary table.
- Show `BUNIT` next to the pixel value in the image status bar.
- Toggle the RA/Dec readout between decimal degrees and sexagesimal by clicking it.
- Add a `Copy` button and a match counter to the header panel.
- Add `test/runTests.js` and point `npm test` at it; the script previously referenced a runner
  that did not exist.
- Add `test/fitsParserFormat.test.js` covering quoted-value parsing, `CONTINUE` cards, exact
  Min/Max limits, `P`/`Q`/`X` column alignment, NUL-padded character columns, `TBCOL` ASCII
  tables, compressed-image detection, transposed slice reads, `TSCAL`/`TZERO` scaling,
  `NAXISn = 0`, and the buffered reader's window refill.
- Add `test/wcsCoordinates.test.js`, asserting the pixel-to-sky transform for TAN/SIN/ARC/STG/ZEA
  against values generated with astropy 6.0.1, plus the pixel-centre convention and sexagesimal
  formatting edge cases.

### Changed
- Stop dropping every other dropdown selection. Pressing on an option moved focus off the
  control, and the resulting blur closed and detached the menu before the browser could deliver
  the click, so the choice was silently lost and the user had to click twice.
- Stop the view jumping the first time a dropdown opens. The active option was scrolled into
  view before the menu had been positioned, so the browser scrolled the page to reach it.
- Replace the dropdowns with a themed listbox (`media/controls.js`). A native `<select>` has its
  option list drawn by the operating system, so the open menu arrived in the platform's font and
  colours no matter how the closed control was styled. The replacement keeps the `value`,
  `disabled` and `change` API the app used, is operable by mouse and keyboard (arrows, Home/End,
  Enter, Escape, type-through Tab), and mounts its menu outside the panes that clip overflow.
- Restyle every control -- buttons, selects, search fields, number fields and the range slider --
  from one set of tokens, so they share a height, radius, border and focus ring. Left native they
  rendered at three different heights with three different corner radii and ignored the editor
  theme. Selects draw their own chevron; number fields drop the platform spinners.
- Replace the loading bar with a two-segment sweep animated purely with `transform`, and move it
  out of the info row: as an in-flow element it pushed the header down whenever a request
  started. It now overlays the top edge of the table pane and takes no part in layout.
- Leave blank (NaN) pixels fully transparent, rather than painting a ground colour behind them.
- Omit zero counts from the file summary: a file with no tables no longer reads "0 tables".
- Group the cube spectrum toolbar into labelled sections over two rows -- axes, sampling, and
  visible range on top, readouts underneath -- and show the current slice inside the stepper
  rather than as a separate label. Axis selectors now show the `CTYPE` rather than the full
  `NAXISn CTYPE [unit]` label, which was taking most of the row.
- Add an Excel-style row number as the first table column. It is the row's number in the file,
  so it still identifies the record once the view is sorted or filtered.
- Drop `BITPIX` from the HDU info row.
- Show a progress bar while an image or table page is being read.
- Hand files that are not FITS back to the normal text editor. `.cat` in particular is claimed by
  this editor but is usually plain text, and opening one showed an empty preview with no way out.
- Rewrite `.vscodeignore` as an allowlist. The published `0.4.0` and `0.5.0` packages shipped
  `.npm-cache/` and `.history/` — 307 files and 37.7 MB uncompressed, of which roughly 1 MB was
  the extension. The package is now 11 files and 0.26 MB.
- Give `.eslintrc.json` an `extends` block. Without one it applied six rules and reported almost
  nothing; `eslint:recommended` plus the TypeScript recommended set now run clean.

### Performance
- Hoist the `DataView` and the `BSCALE`/`BZERO`/`BLANK` lookups out of the pixel decode loop.
  Loading a 4216x4243 float image dropped from ~1510 ms to ~250 ms.
- Serve the non-contiguous slice, collapse and spectrum reads from a sliding window instead of one
  syscall per pixel, and walk the display axis with the larger storage stride on the outside.
  Swapping the X/Y axes of a 500x500x86 ALMA cube dropped from ~5150 ms to ~85 ms, and a
  position-velocity cut from ~860 ms to ~33 ms.
- Skip the canvas backing-store reallocation on every pan/zoom frame when the viewport size has
  not changed.
- Debounce header search rendering so typing stays responsive on large headers.
- Fold the stretch curve and colormap into a single lookup table instead of calling the colormap
  sampler (and allocating two arrays) per pixel. Rebuilding the raster for a 17.9 Mpx image —
  which happens on every stretch, colormap, invert and scale-mode change — went from ~15.4 s to
  ~1.5 s, with at most a 1/255 per-channel difference from the previous output.

### Fixed
- Stop splitting header cards on a `/` that sits inside a quoted string. Values such as
  `BUNIT = 'Jy/beam'` and `CUNIT3 = 'm/s'` were being truncated to `'Jy` and `'m`, which broke
  brightness units and spectral-axis unit handling for radio and spectral data.
- Support the OGIP `CONTINUE` long-string convention so header values longer than one card are
  reassembled instead of being cut off at the `&`.
- Ignore a `=` that appears past column 10, so a comment containing `=` is no longer mistaken for
  a value indicator.
- Make the `Min/Max` display scaling exact. It was estimated from a strided sample of at most
  16384 pixels and could be wrong by orders of magnitude (a 4216x4243 HST frame reported a maximum
  of 0.79 against a true maximum of 167.4).
- Give binary-table columns their correct row footprint: variable-length array descriptors
  (`P` = 8 bytes, `Q` = 16 bytes), bit arrays (`X` = ceil(repeat/8) bytes), and complex values
  (`C` = 8 bytes, `M` = 16 bytes). Previously every column after a `P`/`Q` field was misaligned,
  which corrupted Chandra `.rmf`/`.arf` tables and LSST-style catalogues.
- Render `P`/`Q` and `X` columns as an element count and a bit string rather than `[unsupported]`.
- Position ASCII table fields with `TBCOL` instead of packing `TFORM` widths end to end.
- Strip NUL padding from character columns so values no longer show trailing `\0` bytes.
- Only apply `BLANK` to integer `BITPIX`; the keyword has no meaning for floating point images.
- Report the reference frame the header actually declares (`RADESYS`/`RADECSYS`, falling back to
  `EQUINOX`) instead of labelling every WCS as ICRS, and show it in the coordinate readout.
- Correct the pixel and RA/Dec readout, which was off by half a pixel. FITS coordinates refer to
  pixel centres, so the centre of array element 0 is coordinate 1.0.
- Scale the off-diagonal terms of the `PC` + `CDELT` fallback matrix by row, matching
  `CDi_j = CDELTi * PCi_j`.
- Reject out-of-range HDU indexes in `getImagePreview` and `getSpectrumPreview` with a clear
  message instead of throwing on undefined.
- Stop the cube collapse hotkey from swallowing `Ctrl`/`Cmd`+`C`, so header text and table cells
  can be copied again. Collapse-selection mode also resets when the webview loses focus.
- Fix flux-axis tick labels on the spectrum panel, where trailing-zero trimming turned `1000` into
  `1`, `1500` into `15`, and `1020` into `102`.
- Open multi-extension files on the first HDU that actually has previewable data instead of
  landing on an empty primary HDU with "No preview is available".
- Correct the footer, which read `MyFilter` instead of `MyFits`.
- Deproject non-TAN celestial WCS properly. Every projection other than TAN was reduced to a plain
  linear RA offset, dropping the `1/cos(dec)` term; on the shipped `RA---SIN` examples the RA
  readout was off by up to 53 arcsec. SIN, ARC, STG and ZEA now use their exact inverses and agree
  with `astropy.wcs` to under a microarcsecond; anything still unrecognised gets the `cos(dec)`
  correction and is marked approximate.
- Stop clipping the image status bar and the whole cube spectrum panel out of view in short editor
  panes. `.image-pane` had a hard 320px floor inside an `overflow: hidden` container, so at a
  460px editor height the readout rendered 209px past the visible area while the code still
  believed it was on screen.
- Give 4-D cubes a control for the axis that is neither displayed nor spectral (Stokes, usually).
  It was pinned to plane 0 with no way to reach the other planes.
- Honour `TSCALn`/`TZEROn` on binary-table columns. This is how FITS encodes unsigned integers, so
  unsigned columns were displaying as negative numbers.
- Treat `NAXISn = 0` as "no data unit", per the standard. Clamping the axis to length 1 invented a
  phantom data block and pushed every following HDU offset out of alignment.
- Move the `.hidden` rule to the end of the stylesheet. It ties on specificity with the toolbar
  rules that declare `display: ... !important`, so source order decided, and while it sat above
  them adding the class did nothing -- which is why the Bayer, colormap and Invert controls kept
  appearing when they should have been hidden.
- Replace `color-mix()` in the loading overlay, which the declared minimum VS Code version
  predates.

### Security
- Drop `unsafe-eval`, `wasm-unsafe-eval`, and the `blob:`/`connect-src`/`worker-src`/`child-src`
  allowances from the webview CSP. They were left over from the removed JS9 integration; the
  current webview only needs its two nonce'd scripts.

## [0.5.0] - 2026-06-04

This release introduces the first FITS DataCube preview workflow. Cube preview is still under heavy development and should be treated as experimental while the UI, performance model, and scientific inspection tools continue to evolve.

### Added
- Add 3-D and 4-D FITS image cube preview support for image HDUs.
- Add automatic singleton-axis handling so cube dimensions with length `1` are ignored in the cube UI and default slice requests.
- Add default cube axis inference that prefers celestial RA/Dec display axes when available, then chooses a spectral axis from common FITS `CTYPE` values such as `FREQ`, `WAVE`, `VELO`, `VRAD`, and related variants.
- Add arbitrary 2-D slice extraction for non-default cube axis combinations.
- Add range collapse support in the image preview request pipeline, including sum, mean, and median parser support.
- Add a QFitsView-inspired bottom spectrum panel for cube inspection.
- Add spectrum sampling from the image cursor, with `L` to lock the current sampled position.
- Add image overlay highlighting for the sampled pixel or circular aperture.
- Add aperture-radius sampling, where radius `0` is a single pixel and larger radii sum the highlighted aperture pixels.
- Add histogram-style spectrum plotting.
- Add click-to-slice behavior on the spectrum canvas.
- Add `C` + drag spectrum range selection for sum-collapse image previews.
- Add spectral-axis Min/Max display range inputs.
- Add automatic spectral-axis display unit selection for common frequency and wavelength units, including `GHz`, `MHz`, `um`, `mm`, and `AA`.
- Add frequency/wavelength frame toggling for convertible spectral axes.
- Add live spectrum hover readout that shows the displayed wavelength/frequency value and the raw slice ID.
- Add slice ID display and toolbar buttons to step backward/forward through spectral slices.
- Add table column sorting by clicking table headers.
- Add fixed table headers that stay pinned while vertically scrolling table content.
- Add HDU tree/header collapse hints and click affordance in the top summary header.
- Add automatic HDU tree/header collapse for files with a single data-bearing HDU.
- Add focused parser and Webview behavior tests for cube slicing, collapse, spectrum sampling, table sorting, sticky headers, and cube UI interactions.

### Changed
- Replace the earlier top cube dimension-control row with the bottom spectrum-focused cube workflow.
- Simplify visible cube collapse controls to sum-based collapse in the UI.
- Preserve the current image view state where possible while loading new cube slice payloads.
- Keep previous cube image content visible while requesting a new slice or collapsed image.
- Move table controls so page status appears before page-size selection.
- Refine table header hover styling so sortable headers only change the cursor.
- Format displayed spectral Min/Max values, spectrum hover values, and spectrum x-axis tick labels with two decimal places.
- Rename the spectrum sampling control from `R` to `Aperture Radius`.
- Replace separate spectrum frame previous/next controls with a single `lambda/nu` toggle button.
- Show raw slice IDs for the active slice instead of showing WCS-converted values as the slice label.

### Performance
- Add chunked cube slice reading paths so the preview avoids reading entire cubes for ordinary slice views.
- Add row-segment reads for common spectrum aperture sampling paths when the sampled x-axis is contiguous in FITS storage.
- Sum aperture pixels directly for spectrum extraction instead of doing circular-aperture sub-sampling.
- Add image payload caching for recent cube slice requests.

### Fixed
- Keep table headers visually fixed during vertical scrolling.
- Keep the 2-D image viewer stable when replacing a same-size cube payload.
- Prevent singleton cube axes from appearing as user-selectable dimensions in cube preview.
- Avoid showing RA/Dec WCS readout for non-celestial cube display axis pairs.

## [0.4.0] - 2026-04-02
### Added
- Add a lightweight built-in FITS image viewer with pixel-preserving zoom, pan, colormap switching, invert, percentile and Min/Max scale presets.
- Add real-time local WCS readout in the image status bar with RA/Dec shown in ICRS degrees.
- Add fast table pagination with global row search and fixed non-scrolling table controls.

### Changed
- Rework the preview pipeline to load FITS manifests first and fetch image/table payloads on demand.
- Move image preview to an extension-host fast path so small image HDUs open much faster.
- Move table preview to a local parser/cache path, making small tables load quickly and making global search responsive.
- Refine the bottom preview layout, metadata bar, footer, and table/image styling to better match the rest of the extension UI.

### Removed
- Remove the old JS9-based image preview path and the unused Pyodide/Astropy worker pipeline.
- Remove vendored JS9/Pyodide assets, obsolete helper scripts, and other dead code/resources that were no longer used at runtime.

## [0.3.1] - 2026-01-21
### Fixed
- Fixing the bug of image blinking.

## [0.3.0] - 2025-11-09
### Added
- Add new functions to preview image and table data.
- Allow searching in header.
- Update README for new functions.

## [0.2.1] - 2024-10-27
### Changed
- Resubmit adding change log.
- add an example screenshot in the readme.

## [0.2.0] - 2024-10-27
### Fixed
- Fixed bug that only part of headers are shown.
### Added
- Add a new feature to resize the divider bar.
- Add a new feature to show the file size.

## [0.1.3] - 2023-03-25
### Fixed
- Fixed bug when extension have no name.


## [0.1.2] - 2023-03-25
### Fixed
- Fixed the logo loading issue: remove logo temporarily.


## [0.1.1] - 2023-03-25
### Changed
- Update the readme and changelog.
- remove some debug info and unused comments.


## [0.1.0] - 2023-03-25
### Added
- Add the UI pape!

### Changed
- Change the color configuration.


## [0.0.2] - 2023-03-11
### Added
- Add logo for the extension, which is a galaxy-like logo. This logo is tentatively as the key logo of AstroMy project.
- Add this CHANGELOG.md file to take notes for the development of this extension.

### Changed
- Change the text color from cyan to the complementary colours of the background.

### Removed
- Remove the default helloworld command in the package.json file.


## [0.0.1] - 2023-03-01
### Added
- This is the first release of Myfits -- VSCode extension to preview the astronomy fits files.
- Only with the function of displaying headers.
