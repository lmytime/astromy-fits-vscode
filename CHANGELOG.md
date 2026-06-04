# Change Log

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com).

## Unreleased

No unreleased changes yet.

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
