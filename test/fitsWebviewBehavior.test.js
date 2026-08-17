const assert = require('assert');
const { readFileSync } = require('fs');
const path = require('path');
const vm = require('vm');

async function run() {
  await testHeaderShowsToggleHint();
  await testSingleDataHduIsSelectedAndTopPanelCollapsed();
  await testSingleHduIsCollapsed();
  await testMultipleDataHdusRemainExpanded();
  await testTableSummaryAndPageSizeSwapPositions();
  await testTableHeaderClickRequestsSort();
  await testCubeSpectrumPanelReplacesTopCubeControls();
  await testSpectrumToolbarUsesRadiusAndAxisRangeOnly();
  await testSpectrumAxisUsesAutoUnitsAndCanSwitchFrame();
  await testSpectrumClickRequestsSelectedSlice();
  await testSpectrumSliceScrollButtonsStepSelectedSlice();
  await testSpectrumHoverShowsAxisValue();
  await testEmptyPrimaryIsSkippedForTheInitialSelection();
  await testCompressedImageHduExplainsItself();
  await testDecodableCompressedImageRendersAsAnImage();
  await testHeaderPanelOffersCopyAndMatchCount();
  await testFourDCubeExposesItsExtraAxis();
  await testFailedPreviewOffersRetry();
  await testStalledRequestEventuallyRejects();
  await testTableOffersCsvExportOfTheCurrentView();
  await testHduTreeIsKeyboardOperable();
  await testCollapseToggleIsKeyboardOperable();
  await testCubeExposesDisplayAxisSelection();
  await testTwoDimensionalImageHasNoAxisControls();
  await testSearchOnAPagedTableFallsBackInsteadOfBreaking();
  await testTableHasAnIndexColumn();
  await testMetaRowOmitsBitpix();
  await testCubeToolbarIsGrouped();
  await testLoadingBarAppearsWhileDataLoads();
  await testHeaderOmitsEmptyCounts();
  await testSelectsAreThemedListboxes();
  await testOptionMousedownDoesNotDismissTheMenu();
}

/**
 * Pressing on an option must not move focus away from the control. It used to: the host blurred,
 * the blur handler closed and detached the menu, and the browser then had no element to deliver
 * the click to -- so every other selection was silently dropped and the user had to click twice.
 */
async function testOptionMousedownDoesNotDismissTheMenu() {
  const harness = createHarness();
  await harness.init({ hdus: [fourDCubeHdu(0)] });

  const select = harness.nodes.imagePane.querySelectorAll('.cube-axis-select')[0];
  const menuOf = () => harness.body.querySelectorAll('div')
    .find((node) => node.classList.contains('app-select-menu'));

  for (const [step, optionIndex, expectedAxis] of [[1, 2, 2], [2, 1, 1], [3, 3, 3]]) {
    select.listeners.keydown({ key: 'ArrowDown', preventDefault() {} });
    const menu = menuOf();
    assert(menu, `step ${step}: the menu should be open`);

    // The press itself must be swallowed, so focus never leaves and the menu stays put.
    let defaultPrevented = false;
    menu.listeners.mousedown({ preventDefault() { defaultPrevented = true; } });
    assert(defaultPrevented, `step ${step}: mousedown inside the menu must be prevented`);
    assert(menuOf(), `step ${step}: the menu must survive the press so the click can land`);

    const before = harness.requests.filter((request) => request.method === 'getImagePreview').length;
    menu.querySelectorAll('div')
      .filter((node) => node.classList.contains('app-select-option'))[optionIndex]
      .listeners.click();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const requests = harness.requests.filter((request) => request.method === 'getImagePreview');
    assert(requests.length > before, `step ${step}: the selection should have taken effect`);
    assert.strictEqual(requests[requests.length - 1].args.xAxis, expectedAxis);
  }
}

// A native <select> has its option list drawn by the platform, so the open menu can never match
// the editor. These are ordinary elements that keep the select API the app relies on.
async function testSelectsAreThemedListboxes() {
  const harness = createHarness();
  await harness.init({ hdus: [fourDCubeHdu(0)] });

  const select = harness.nodes.imagePane.querySelectorAll('.cube-axis-select')[0];
  assert(select, 'expected an axis selector');
  assert.notStrictEqual(select.tagName, 'SELECT', 'the platform widget must not be used');
  assert.strictEqual(select.attributes.role, 'combobox');
  assert.strictEqual(select.attributes['aria-haspopup'], 'listbox');
  assert.strictEqual(select.attributes['aria-expanded'], 'false');
  assert.strictEqual(select.attributes.tabindex, '0', 'it must stay keyboard reachable');

  // Each control opens on its own current value, not simply the first option: the Y selector
  // starts on axis 1.
  const ySelect = harness.nodes.imagePane.querySelectorAll('.cube-axis-select')[1];
  assert.strictEqual(ySelect.value, '1');
  assert.strictEqual(
    ySelect.querySelectorAll('span').find((n) => n.classList.contains('app-select-label')).textContent,
    'DEC--SIN (16)'
  );

  // Opening mounts its own menu on the body, outside the panes that clip overflow.
  assert.strictEqual(
    harness.body.querySelectorAll('div').filter((n) => n.classList.contains('app-select-menu')).length,
    0,
    'no menu should be mounted before one is opened'
  );
  select.listeners.keydown({ key: 'ArrowDown', preventDefault() {} });
  assert.strictEqual(select.attributes['aria-expanded'], 'true');

  const menus = harness.body.querySelectorAll('div')
    .filter((node) => node.classList.contains('app-select-menu'));
  assert.strictEqual(menus.length, 1, 'the menu should be mounted outside the clipped panes');
  const options = menus[0].querySelectorAll('div')
    .filter((node) => node.classList.contains('app-select-option'));
  assert(options.length >= 2, `expected an option per axis, saw ${options.length}`);
  assert.strictEqual(options.filter((o) => o.classList.contains('is-selected')).length, 1);

  // Closing takes it back out, so rebuilding the toolbar cannot leave menus behind.
  select.listeners.keydown({ key: 'Escape', preventDefault() {} });
  assert.strictEqual(select.attributes['aria-expanded'], 'false');
  assert.strictEqual(
    harness.body.querySelectorAll('div').filter((n) => n.classList.contains('app-select-menu')).length,
    0
  );

  // Choosing an option drives the app, the same as picking one in a native select would.
  select.listeners.keydown({ key: 'ArrowDown', preventDefault() {} });
  const openMenu = harness.body.querySelectorAll('div')
    .find((node) => node.classList.contains('app-select-menu'));
  const menuOptions = openMenu.querySelectorAll('div')
    .filter((node) => node.classList.contains('app-select-option'));
  const before = harness.requests.filter((request) => request.method === 'getImagePreview').length;

  menuOptions[2].listeners.click();
  await new Promise((resolve) => setTimeout(resolve, 20));

  const imageRequests = harness.requests.filter((request) => request.method === 'getImagePreview');
  assert(imageRequests.length > before, 'picking an option should re-request the slice');
  assert.strictEqual(imageRequests[imageRequests.length - 1].args.xAxis, 2);
  assert.strictEqual(select.value, '2');

  // The select API the rest of the app uses still holds: assigning `value` moves the selection
  // and repaints the label, without firing change (as with a native select).
  select.value = '0';
  assert.strictEqual(select.value, '0');
  assert.strictEqual(
    select.querySelectorAll('span').find((n) => n.classList.contains('app-select-label')).textContent,
    'RA---SIN (16)',
    'setting value should update the visible label'
  );
}

// "0 tables" is noise; the summary should only mention what the file actually holds.
async function testHeaderOmitsEmptyCounts() {
  const imagesOnly = createHarness();
  await imagesOnly.init({ hdus: [imageHdu(0, true), imageHdu(1, true)] });
  let title = imagesOnly.nodes.title.innerHTML;
  assert(title.includes('2 images'), `expected the image count; got: ${title}`);
  assert(!title.includes('table'), `no table count should appear; got: ${title}`);

  const tablesOnly = createHarness();
  await tablesOnly.init({ hdus: [tableHdu(0)] });
  title = tablesOnly.nodes.title.innerHTML;
  assert(title.includes('1 table'), `expected the table count; got: ${title}`);
  assert(!title.includes('image'), `no image count should appear; got: ${title}`);

  const mixed = createHarness();
  await mixed.init({ hdus: [imageHdu(0, true), tableHdu(1)] });
  title = mixed.nodes.title.innerHTML;
  assert(title.includes('1 image') && title.includes('1 table'), `expected both; got: ${title}`);
}

// An Excel-style row number, taken from the file rather than the page, so it still identifies
// the record once the view is sorted or filtered.
async function testTableHasAnIndexColumn() {
  const harness = createHarness();
  await harness.init({ hdus: [tableHdu(0)] });

  const headerCells = harness.nodes.tablePane.querySelectorAll('th');
  assert.strictEqual(headerCells[0].textContent, '#', 'the first column should be the row number');
  assert(headerCells[0].classList.contains('row-index-header'));

  const indexCells = harness.nodes.tablePane.querySelectorAll('td')
    .filter((cell) => cell.classList.contains('row-index-cell'));
  // The harness serves file rows 4 and 2, so the column shows 5 and 3 -- not 1 and 2, which is
  // what a page-position counter would give.
  assert.deepStrictEqual(indexCells.map((cell) => cell.textContent), ['5', '3']);

  // Every body row gains exactly one index cell, so the header and rows stay aligned.
  const bodyRows = harness.nodes.tablePane.querySelectorAll('tr')
    .filter((row) => row.querySelectorAll('td').length);
  for (const row of bodyRows) {
    assert.strictEqual(
      row.querySelectorAll('td').length,
      headerCells.length,
      'each row must have a cell for every header, index column included'
    );
  }
}

async function testMetaRowOmitsBitpix() {
  const harness = createHarness();
  await harness.init({ hdus: [imageHdu(0, true)] });

  const meta = collectText(harness.nodes.bottomMeta);
  assert(!meta.includes('BITPIX'), `the info row should not carry BITPIX; got: ${meta}`);
  assert(meta.includes('HDU 0'), 'but it should still identify the HDU');
}

// The cube controls are split into labelled groups over two rows rather than one long strip.
async function testCubeToolbarIsGrouped() {
  const harness = createHarness();
  await harness.init({ hdus: [fourDCubeHdu(0)] });

  const controls = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-controls');
  const readouts = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-readouts');
  assert.strictEqual(controls.length, 1, 'controls belong on their own row');
  assert.strictEqual(readouts.length, 1, 'readouts belong on their own row');

  const groups = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-group')
    .filter((group) => !group.classList.contains('hidden'));
  assert(groups.length >= 3, `expected the controls to be grouped, saw ${groups.length}`);

  // The current slice reads from the stepper, between its arrows.
  const position = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-slice-position')[0];
  assert(position && /slice \d+ \/ \d+/.test(position.textContent), `unexpected: ${position?.textContent}`);
}

async function testLoadingBarAppearsWhileDataLoads() {
  const harness = createHarness();
  await harness.init({ hdus: [tableHdu(0)] });

  // The bar lives in the table pane and is absolutely positioned: in the info row it pushed
  // the header down every time a request started.
  const findBar = () => harness.nodes.tablePane.querySelectorAll('div')
    .find((node) => node.classList.contains('loading-bar'));
  assert.strictEqual(
    harness.nodes.bottomMeta.querySelectorAll('div')
      .filter((node) => node.classList.contains('loading-bar')).length,
    0,
    'the info row must not contain the loading bar'
  );

  // A completed load leaves the bar in place but hidden.
  const bar = findBar();
  assert(bar, 'a loading bar should be mounted in the table pane');
  assert(bar.classList.contains('hidden'), 'it must be hidden once loading finishes');

  // While a read is in flight it is visible and announced.
  harness.editor._setDataLoading(true, 'Loading table rows');
  assert(!findBar().classList.contains('hidden'));
  assert.strictEqual(findBar().attributes.role, 'progressbar');
  assert.strictEqual(findBar().attributes['aria-label'], 'Loading table rows');

  harness.editor._setDataLoading(false);
  assert(findBar().classList.contains('hidden'));
}

// Very large tables are paged from disk and cannot be filtered or sorted. Attempting it must
// drop back to plain paging with an explanation, not lose the table.
async function testSearchOnAPagedTableFallsBackInsteadOfBreaking() {
  const harness = createHarness({ failWhen: (request) => (
    request.method === 'getTablePage' && Boolean(request.args.searchTerm || request.args.sort)
  ), failMessage: 'This table is too large to search or sort in the preview.' });
  await harness.init({ hdus: [tableHdu(0)] });

  const sortButton = harness.nodes.tablePane.querySelectorAll('button')
    .find((button) => button.classList.contains('table-sort-button'));
  assert(sortButton, 'expected a sortable header');
  sortButton.listeners.click({ currentTarget: sortButton });
  await new Promise((resolve) => setTimeout(resolve, 30));

  const notice = harness.nodes.tablePane.querySelectorAll('div')
    .find((node) => node.classList.contains('table-notice') && !node.classList.contains('hidden'));
  assert(notice, 'the fallback should be explained');
  assert.match(notice.textContent, /too large to search or sort/);

  // The table itself is still on screen.
  assert(!harness.nodes.tablePane.classList.contains('hidden'));
  assert(harness.nodes.tablePane.querySelectorAll('td').length > 0, 'rows should still be rendered');
}

// Choosing which axes are on screen -- a position-velocity cut, say -- was unreachable: the
// controls existed but nothing ever rendered them.
async function testCubeExposesDisplayAxisSelection() {
  const harness = createHarness();
  await harness.init({ hdus: [fourDCubeHdu(0)] });

  const selects = harness.nodes.imagePane.querySelectorAll('.cube-axis-select');
  assert.strictEqual(selects.length, 2, 'a cube should offer an X and a Y axis selector');

  const before = harness.requests.filter((request) => request.method === 'getImagePreview').length;
  selects[0].value = '2';
  selects[0].listeners.change();
  await new Promise((resolve) => setTimeout(resolve, 20));

  const imageRequests = harness.requests.filter((request) => request.method === 'getImagePreview');
  assert(imageRequests.length > before, 'changing the display axis should re-request the slice');
  assert.strictEqual(imageRequests[imageRequests.length - 1].args.xAxis, 2);
}

// A plain 2-D image has no axis choice to make, so it must not grow cube controls.
async function testTwoDimensionalImageHasNoAxisControls() {
  const harness = createHarness();
  await harness.init({ hdus: [imageHdu(0, true)] });
  assert.strictEqual(harness.nodes.imagePane.querySelectorAll('.cube-axis-select').length, 0);
}

// The HDU tree was mouse-only: rows could not be reached or activated from the keyboard.
async function testHduTreeIsKeyboardOperable() {
  const harness = createHarness();
  await harness.init({ hdus: [imageHdu(0, true), imageHdu(1, true), imageHdu(2, true)] });

  const rows = harness.nodes.leftContainer.querySelectorAll('tr').filter((row) => row.dataset.index !== undefined);
  assert.strictEqual(rows.length, 3);

  // Exactly one row is a tab stop, and it is the selected one.
  const tabStops = rows.filter((row) => row.attributes.tabindex === '0');
  assert.strictEqual(tabStops.length, 1, 'the tree should be a single tab stop');
  assert.strictEqual(tabStops[0].dataset.index, '0');
  assert.strictEqual(rows[0].attributes['aria-selected'], 'true');

  rows[0].listeners.keydown({ key: 'ArrowDown', preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.strictEqual(selectedHduIndex(harness), 1, 'ArrowDown moves to the next HDU');
  assert.strictEqual(rows[1].attributes.tabindex, '0');
  assert.strictEqual(rows[0].attributes.tabindex, '-1');

  rows[1].listeners.keydown({ key: 'End', preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.strictEqual(selectedHduIndex(harness), 2, 'End jumps to the last HDU');

  rows[2].listeners.keydown({ key: 'Enter', preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.strictEqual(selectedHduIndex(harness), 2, 'Enter activates the focused HDU');
}

async function testCollapseToggleIsKeyboardOperable() {
  const harness = createHarness();
  await harness.init({ hdus: [imageHdu(0, true), imageHdu(1, true)] });

  const title = harness.nodes.title;
  assert.strictEqual(title.attributes.tabindex, '0', 'the toggle claims role=button, so it must be focusable');
  assert.strictEqual(title.attributes['aria-expanded'], 'true');

  title.listeners.keydown({ key: 'Enter', preventDefault() {} });
  assert(harness.nodes.topContainer.classList.contains('collapsed'));
  assert.strictEqual(title.attributes['aria-expanded'], 'false');

  title.listeners.keydown({ key: ' ', preventDefault() {} });
  assert(!harness.nodes.topContainer.classList.contains('collapsed'));
}

// A failed preview used to leave a bare error string with no way forward.
async function testFailedPreviewOffersRetry() {
  const harness = createHarness({ failMethods: ['getImagePreview'] });
  await harness.init({ hdus: [imageHdu(0, true)] });

  assert(
    harness.nodes.dataPlaceholder.textContent.includes('getImagePreview failed'),
    'the error should be shown'
  );
  const retry = harness.nodes.dataPlaceholder.querySelectorAll('button')
    .find((button) => button.textContent === 'Retry');
  assert(retry, 'a failed preview should offer a Retry button');

  const before = harness.requests.filter((request) => request.method === 'getImagePreview').length;
  retry.listeners.click({ currentTarget: retry });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const after = harness.requests.filter((request) => request.method === 'getImagePreview').length;
  assert(after > before, 'Retry should re-issue the request');
}

// A response that never arrives must not leave the pane spinning forever. getTablePage is
// stalled rather than a method init depends on, so the editor still starts up normally.
async function testStalledRequestEventuallyRejects() {
  const harness = createHarness({ stallMethods: ['getTablePage'] });
  await harness.init({ hdus: [imageHdu(0, true)] });

  // A watchdog rather than assert.rejects: a promise that never settles would otherwise let the
  // process exit cleanly with the assertion never running, so the test would pass vacuously.
  const NEVER_SETTLED = Symbol('never settled');
  const outcome = await Promise.race([
    harness.rpcRequest('getTablePage', { hduIndex: 0, page: 0, pageSize: 50 }, { timeoutMs: 20 })
      .then(() => 'resolved', (error) => error),
    new Promise((resolve) => setTimeout(() => resolve(NEVER_SETTLED), 2000)),
  ]);

  assert.notStrictEqual(outcome, NEVER_SETTLED, 'an unanswered request must not hang forever');
  // The webview runs in its own vm realm, so its Error is not this realm's Error.
  assert(outcome && typeof outcome.message === 'string', `expected a rejection, got ${String(outcome)}`);
  assert.match(outcome.message, /timed out/);
}

async function testTableOffersCsvExportOfTheCurrentView() {
  const harness = createHarness();
  await harness.init({ hdus: [tableHdu(0)] });

  const exportButton = harness.nodes.tablePane.querySelectorAll('button')
    .find((button) => button.textContent === 'Export CSV');
  assert(exportButton, 'the table pane should offer a CSV export');

  exportButton.listeners.click({ currentTarget: exportButton });
  await new Promise((resolve) => setTimeout(resolve, 10));

  const exportRequest = harness.requests.find((request) => request.method === 'exportTableCsv');
  assert(exportRequest, 'clicking export should ask the host to write the file');
  assert.strictEqual(exportRequest.args.hduIndex, 0);
  // The export must follow the view, so the active filter and sort travel with it.
  assert.strictEqual(exportRequest.args.searchTerm, '');
  assert.strictEqual(exportRequest.args.sort, null);
}

// Without a control for the 4th (usually Stokes) axis, planes 1..n of that axis are unreachable:
// _sanitizeCubeState pins it to 0 and the spectrum panel only owns the spectral axis.
async function testFourDCubeExposesItsExtraAxis() {
  const harness = createHarness();
  await harness.init({ hdus: [fourDCubeHdu(0)] });

  const inputs = harness.nodes.imagePane.querySelectorAll('.cube-extra-axis-input');
  assert.strictEqual(inputs.length, 1, 'expected one control for the non-display, non-spectral axis');
  assert.strictEqual(inputs[0].max, '3', 'the Stokes axis has 4 planes');

  const field = harness.nodes.imagePane.querySelectorAll('.cube-field')
    .find((node) => collectText(node).includes('STOKES'));
  assert(field, 'the extra axis control should be labelled with its CTYPE');

  inputs[0].value = '2';
  inputs[0].listeners.change();
  await new Promise((resolve) => setTimeout(resolve, 10));

  const imageRequests = harness.requests.filter((request) => request.method === 'getImagePreview');
  const latest = imageRequests[imageRequests.length - 1];
  assert.strictEqual(latest.args.slices['3'], 2, 'changing the control must re-request that plane');
}

// A multi-extension file (JWST/HST style) starts with an empty primary HDU. Selecting it would
// greet the user with "No preview is available".
async function testEmptyPrimaryIsSkippedForTheInitialSelection() {
  const harness = createHarness();
  await harness.init({
    hdus: [
      imageHdu(0, false),
      imageHdu(1, true),
      imageHdu(2, true),
    ],
  });

  assert.strictEqual(selectedHduIndex(harness), 1);
  assert(!harness.nodes.topContainer.classList.contains('collapsed'));
}

async function testCompressedImageHduExplainsItself() {
  const harness = createHarness();
  const compressed = tableHdu(1);
  // HCOMPRESS_1 has no decoder, so the pane must say so rather than showing a blank preview.
  compressed.compressedImage = {
    dimensions: [4200, 4100], bitpix: -32, algorithm: 'HCOMPRESS_1', supported: false,
  };
  await harness.init({ hdus: [imageHdu(0, false), compressed] });

  const text = harness.nodes.dataPlaceholder.textContent;
  assert(text.includes('tile-compressed'), `expected a compressed-image notice, got: ${text}`);
  assert(text.includes('4200x4100'), 'the real image shape should be reported');
  assert(text.includes('HCOMPRESS_1'), 'the compression algorithm should be reported');
  assert(!harness.nodes.dataPlaceholder.classList.contains('hidden'));

  // The HDU tree should show the image shape too, not the tile table's own NAXIS.
  const rows = harness.nodes.leftContainer.querySelectorAll('tr');
  const compressedRow = rows.find((row) => row.querySelectorAll('td')[0]?.textContent === '1');
  const cells = compressedRow.querySelectorAll('td').map((cell) => cell.textContent);
  assert.strictEqual(cells[2], 'image (compressed)');
  assert.strictEqual(cells[3], '4200x4100');
}

// A codec we can decode must go down the normal image path, not the "cannot decode" notice.
async function testDecodableCompressedImageRendersAsAnImage() {
  const harness = createHarness();
  const compressed = imageHdu(1, true);
  compressed.compressedImage = {
    dimensions: [1, 1], bitpix: -32, algorithm: 'RICE_1', supported: true,
  };
  await harness.init({ hdus: [imageHdu(0, false), compressed] });

  assert(harness.nodes.dataPlaceholder.classList.contains('hidden'), 'no placeholder for a decodable HDU');
  assert(!harness.nodes.imagePane.classList.contains('hidden'), 'the image pane should be shown');
  assert(
    harness.requests.some((request) => request.method === 'getImagePreview' && request.args.hduIndex === 1),
    'a decodable compressed HDU should request an image preview'
  );
}

async function testHeaderPanelOffersCopyAndMatchCount() {
  const harness = createHarness();
  await harness.init({ hdus: [imageHdu(0, true)] });

  const buttons = harness.nodes.rightContainer.querySelectorAll('button');
  assert(buttons.some((button) => button.textContent === 'Copy'), 'header panel should offer a Copy action');
  const counters = harness.nodes.rightContainer.querySelectorAll('span')
    .filter((node) => node.classList.contains('header-match-count'));
  assert.strictEqual(counters.length, 1);
  assert.strictEqual(counters[0].textContent, '1 cards');
}

async function testHeaderShowsToggleHint() {
  const harness = createHarness();
  await harness.init({
    hdus: [imageHdu(0, true)],
  });

  assert(harness.nodes.title.innerHTML.includes('title-toggle-icon'));
  assert.strictEqual(harness.nodes.title.attributes.title, 'Toggle HDU tree and header');
}

async function testSingleDataHduIsSelectedAndTopPanelCollapsed() {
  const harness = createHarness();
  await harness.init({
    hdus: [
      imageHdu(0, false),
      imageHdu(1, true),
    ],
  });

  assert(harness.nodes.topContainer.classList.contains('collapsed'));
  assert(harness.nodes.dividerHorizontal.classList.contains('collapsed'));
  assert.strictEqual(selectedHduIndex(harness), 1);
}

async function testSingleHduIsCollapsed() {
  const harness = createHarness();
  await harness.init({
    hdus: [imageHdu(0, true)],
  });

  assert(harness.nodes.topContainer.classList.contains('collapsed'));
  assert.strictEqual(selectedHduIndex(harness), 0);
}

async function testMultipleDataHdusRemainExpanded() {
  const harness = createHarness();
  await harness.init({
    hdus: [
      imageHdu(0, true),
      imageHdu(1, true),
    ],
  });

  assert(!harness.nodes.topContainer.classList.contains('collapsed'));
  assert.strictEqual(selectedHduIndex(harness), 0);
}

async function testTableSummaryAndPageSizeSwapPositions() {
  const harness = createHarness();
  await harness.init({
    hdus: [tableHdu(0)],
  });

  const controls = harness.nodes.tablePane.querySelectorAll('.table-controls')[0];
  assert(controls, 'Expected table controls to render');
  assert.strictEqual(controls.children[1].className, 'table-summary');
  // Identified by class rather than tag: the page-size control is a themed listbox now, because
  // a native select's option list is drawn by the platform and cannot be styled.
  assert(
    controls.children[4].classList.contains('scale-select'),
    `expected the page-size control after the pager, got ${controls.children[4].className}`
  );
}

async function testTableHeaderClickRequestsSort() {
  const harness = createHarness();
  await harness.init({
    hdus: [tableHdu(0)],
  });

  const headerButton = harness.nodes.tablePane.querySelectorAll('.table-sort-button')[1];
  assert(headerButton, 'Expected sortable table header button to render');
  headerButton.click();
  await new Promise((resolve) => setTimeout(resolve, 10));

  const tablePageRequests = harness.requests.filter((request) => request.method === 'getTablePage');
  const latestRequest = tablePageRequests[tablePageRequests.length - 1];
  assert.deepStrictEqual(JSON.parse(JSON.stringify(latestRequest.args.sort)), {
    columnIndex: 1,
    direction: 'asc',
  });

  headerButton.click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const nextTablePageRequests = harness.requests.filter((request) => request.method === 'getTablePage');
  const nextRequest = nextTablePageRequests[nextTablePageRequests.length - 1];
  assert.deepStrictEqual(JSON.parse(JSON.stringify(nextRequest.args.sort)), {
    columnIndex: 1,
    direction: 'desc',
  });
}

async function testCubeSpectrumPanelReplacesTopCubeControls() {
  const harness = createHarness();
  await harness.init({
    hdus: [cubeHduWithSingletonAxis(0)],
  });

  // The top dimension row was replaced by the bottom spectrum panel; it should not exist at all.
  assert.strictEqual(harness.nodes.imagePane.querySelectorAll('.cube-controls').length, 0);
  assert.strictEqual(harness.nodes.imagePane.querySelectorAll('.cube-axis-row').length, 0);

  const spectrumPanel = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-panel')[0];
  assert(spectrumPanel, 'Expected cube spectrum panel to render');
  assert(!spectrumPanel.classList.contains('hidden'), 'Expected cube spectrum panel to be visible');

  const spectrumRequests = harness.requests.filter((request) => request.method === 'getSpectrumPreview');
  assert(spectrumRequests.length > 0, 'Expected cube preview to request a spectrum');
  const latestRequest = spectrumRequests[spectrumRequests.length - 1];
  assert.strictEqual(latestRequest.args.spectralAxis, 3);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(latestRequest.args.slices, '2'), false);
}

async function testSpectrumToolbarUsesRadiusAndAxisRangeOnly() {
  const harness = createHarness();
  await harness.init({
    hdus: [cubeHduWithSingletonAxis(0)],
  });

  assert.strictEqual(harness.nodes.imagePane.querySelectorAll('.cube-spectrum-mode').length, 0);
  assert.strictEqual(harness.nodes.imagePane.querySelectorAll('.cube-spectrum-collapse-method').length, 0);
  const radiusInput = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-radius')[0];
  assert(radiusInput, 'Expected spectrum radius input');
  assert.strictEqual(radiusInput.min, '0');
  const radiusField = harness.nodes.imagePane.querySelectorAll('.cube-field')
    .find((field) => collectText(field).includes('Aperture Radius'));
  assert(radiusField, 'Expected Aperture Radius label');
  const rangeInputs = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-axis-bound');
  assert.strictEqual(rangeInputs.length, 2);
  assert.strictEqual(rangeInputs[0].value, '228.00');
  assert.strictEqual(rangeInputs[1].value, '233.00');
}

async function testSpectrumAxisUsesAutoUnitsAndCanSwitchFrame() {
  const harness = createHarness();
  await harness.init({
    hdus: [cubeHduWithSingletonAxis(0)],
  });

  const axisLabel = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-axis-label')[0];
  assert(axisLabel, 'Expected spectrum axis label');
  assert.strictEqual(axisLabel.textContent, 'Frequency [GHz]');

  const canvas = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-canvas')[0];
  assert(canvas.drawnTexts.includes('Frequency [GHz]'), `Expected GHz canvas label, got ${canvas.drawnTexts.join(', ')}`);

  const frameButtons = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-frame-button');
  assert.strictEqual(frameButtons.length, 1);
  assert.strictEqual(frameButtons[0].textContent, 'λν');
  frameButtons[0].click();

  const nextAxisLabel = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-axis-label')[0];
  assert.strictEqual(nextAxisLabel.textContent, 'Wavelength [mm]');
  const rangeInputs = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-axis-bound');
  assert.strictEqual(rangeInputs[0].value, '1.29');
  assert.strictEqual(rangeInputs[1].value, '1.31');
}

async function testSpectrumClickRequestsSelectedSlice() {
  const harness = createHarness();
  await harness.init({
    hdus: [cubeHduWithSingletonAxis(0)],
  });

  const spectrumCanvas = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-canvas')[0];
  assert(spectrumCanvas, 'Expected spectrum canvas to render');
  spectrumCanvas.listeners.pointerdown({
    clientX: 280,
    pointerId: 1,
    preventDefault() {},
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const imageRequests = harness.requests.filter((request) => request.method === 'getImagePreview');
  const latestImageRequest = imageRequests[imageRequests.length - 1];
  assert.strictEqual(latestImageRequest.args.slices['3'], 5);
  assert.strictEqual(latestImageRequest.args.collapse, null);

  // The current slice is shown between the stepper's arrows.
  const slicePosition = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-slice-position')[0];
  assert.strictEqual(slicePosition.textContent, 'slice 5 / 5');
}

async function testSpectrumSliceScrollButtonsStepSelectedSlice() {
  const harness = createHarness();
  await harness.init({
    hdus: [cubeHduWithSingletonAxis(0)],
  });

  const spectrumCanvas = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-canvas')[0];
  spectrumCanvas.listeners.pointerdown({
    clientX: 280,
    pointerId: 1,
    preventDefault() {},
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  let scrollButtons = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-slice-scroll-button');
  assert.strictEqual(scrollButtons.length, 2);
  scrollButtons[0].click();
  await new Promise((resolve) => setTimeout(resolve, 20));

  const imageRequests = harness.requests.filter((request) => request.method === 'getImagePreview');
  const previousImageRequest = imageRequests[imageRequests.length - 1];
  assert.strictEqual(previousImageRequest.args.slices['3'], 4);
  let slicePosition = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-slice-position')[0];
  assert.strictEqual(slicePosition.textContent, 'slice 4 / 5');

  scrollButtons = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-slice-scroll-button');
  assert.strictEqual(scrollButtons.length, 2);
  scrollButtons[1].click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  slicePosition = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-slice-position')[0];
  assert.strictEqual(slicePosition.textContent, 'slice 5 / 5');
}

async function testSpectrumHoverShowsAxisValue() {
  const harness = createHarness();
  await harness.init({
    hdus: [cubeHduWithSingletonAxis(0)],
  });

  const spectrumCanvas = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-canvas')[0];
  spectrumCanvas.listeners.pointermove({
    clientX: 150,
    pointerId: 1,
  });

  const hoverReadout = harness.nodes.imagePane.querySelectorAll('.cube-spectrum-hover-readout')[0];
  assert(hoverReadout, 'Expected spectrum hover readout');
  assert(hoverReadout.textContent.includes('230.00 GHz'), `Unexpected hover readout: ${hoverReadout.textContent}`);
  assert(hoverReadout.textContent.includes('slice ID 2'), `Unexpected hover readout: ${hoverReadout.textContent}`);
}

function createHarness(options = {}) {
  const listeners = new Map();
  const requests = [];
  // Methods listed here answer with an error, or never answer at all.
  const failMethods = new Set(options.failMethods || []);
  const stallMethods = new Set(options.stallMethods || []);
  const failWhen = typeof options.failWhen === 'function' ? options.failWhen : () => false;
  const nodes = {
    title: new TestElement('div', 'title'),
    leftContainer: new TestElement('div', 'left-container'),
    rightContainer: new TestElement('div', 'right-container'),
    bottomMeta: new TestElement('div', 'data-meta'),
    dataPlaceholder: new TestElement('div', 'data-placeholder'),
    imagePane: new TestElement('div', 'image-pane'),
    tablePane: new TestElement('div', 'table-pane'),
    topContainer: new TestElement('div', 'top-container'),
    dividerHorizontal: new TestElement('div', null, 'divider-horizontal'),
    dividerVertical: new TestElement('div', null, 'divider-vertical'),
  };
  const document = {
    body: new TestElement('body'),
    createElement: (tagName) => new TestElement(tagName),
    createTextNode: (text) => new TestTextNode(text),
    querySelector: (selector) => {
      switch (selector) {
        case '.title': return nodes.title;
        case '.left-container': return nodes.leftContainer;
        case '.right-container': return nodes.rightContainer;
        case '.data-meta': return nodes.bottomMeta;
        case '.data-placeholder': return nodes.dataPlaceholder;
        case '.image-pane': return nodes.imagePane;
        case '.table-pane': return nodes.tablePane;
        case '.top-container': return nodes.topContainer;
        default: return null;
      }
    },
    getElementById: (id) => {
      switch (id) {
        case 'divider-horizontal': return nodes.dividerHorizontal;
        case 'divider-vertical': return nodes.dividerVertical;
        default: return null;
      }
    },
    addEventListener: () => {},
  };
  const window = {
    SimpleFitsImagePreview: class {
      clear() {}
      resize() {}
      setImage() {}
      setLoading() {}
    },
    addEventListener: (type, handler) => {
      const existing = listeners.get(type) || [];
      existing.push(handler);
      listeners.set(type, existing);
    },
    clearTimeout,
    setTimeout,
  };
  const vscode = {
    postMessage(message) {
      if (message.type !== 'request') {
        return;
      }
      requests.push(message);
      if (stallMethods.has(message.method)) {
        return;
      }
      setTimeout(() => {
        if (failMethods.has(message.method) || failWhen(message)) {
          const error = failMethods.has(message.method)
            ? `${message.method} failed`
            : (options.failMessage || `${message.method} failed`);
          dispatchWindowMessage(listeners, {
            data: { type: 'response', body: { requestId: message.requestId, error } },
          });
          return;
        }
        const result = buildRpcResult(message);
        dispatchWindowMessage(listeners, {
          data: {
            type: 'response',
            body: {
              requestId: message.requestId,
              result,
            },
          },
        });
      }, 0);
    },
  };

  const context = {
    acquireVsCodeApi: () => vscode,
    document,
    window,
    console,
    setTimeout,
    clearTimeout,
    Float32Array,
    Float64Array,
    ArrayBuffer,
    Number,
  };
  context.global = context;
  vm.createContext(context);
  // controls.js defines the shared listbox and must run first, as it does in the webview.
  vm.runInContext(
    readFileSync(path.join(__dirname, '..', 'media', 'controls.js'), 'utf8'),
    context,
    { filename: 'controls.js' }
  );
  const source = readFileSync(path.join(__dirname, '..', 'media', 'fitsFile.js'), 'utf8');
  vm.runInContext(source, context, { filename: 'fitsFile.js' });

  return {
    nodes,
    requests,
    // Direct access to the webview's RPC client, for timeout behaviour that has no UI trigger.
    // The select menus mount on document.body, outside the panes that clip overflow.
    get body() { return context.document.body; },
    rpcRequest: (method, args, requestOptions) =>
      context.window.__fitsRpc.request(method, args, requestOptions),
    get editor() { return context.window.__fitsEditor; },
    init: async ({ hdus }) => {
      await dispatchWindowMessage(listeners, {
        data: {
          type: 'init',
          body: {
            manifest: {
              fileSize: 1024,
              hduCount: hdus.length,
              hdus,
            },
            config: {
              defaultTablePageSize: 50,
              tablePageSizes: [50],
            },
          },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
  };
}

async function dispatchWindowMessage(listeners, event) {
  const handlers = listeners.get('message') || [];
  await Promise.all(handlers.map((handler) => handler(event)));
}

function buildRpcResult(message) {
  switch (message.method) {
    case 'getHeaderCards':
      return ['SIMPLE  =                    T'];
    case 'getTableMeta':
      return {
        columns: [
          { index: 1, name: 'ID', unit: '', format: '', dtype: 'int32' },
          { index: 2, name: 'Flux', unit: 'microJansky', format: '', dtype: 'float32' },
        ],
        totalRows: 2,
      };
    case 'getTablePage':
      return {
        rows: [['2', '0.2'], ['1', '1.5']],
        // Deliberately not 0 and 1: the index column must show the row's place in the file,
        // not its position on the page.
        rowIndices: [4, 2],
        page: message.args.page,
        pageSize: message.args.pageSize,
        totalRows: 8,
        totalMatchedRows: 8,
      };
    case 'getSpectrumPreview':
      return {
        axis: message.args.spectralAxis,
        axisMeta: { index: message.args.spectralAxis, size: 6, label: `NAXIS${message.args.spectralAxis + 1} FREQ [Hz]`, ctype: 'FREQ', cunit: 'Hz' },
        axisValues: new Float64Array([228e9, 229e9, 230e9, 231e9, 232e9, 233e9]).buffer,
        values: new Float32Array([1, 2, 3, 4, 5, 6]).buffer,
        x: message.args.x,
        y: message.args.y,
        mode: message.args.mode,
        radius: message.args.radius,
        sampleCount: 1,
      };
    default:
      return {
        width: 1,
        height: 1,
        pixels: new Float32Array([1]).buffer,
        scaleModes: { zscale: [0, 1] },
        defaultScaleMode: 'zscale',
        defaultStretch: 'linear',
        wcs: null,
      };
  }
}

function selectedHduIndex(harness) {
  const selected = harness.nodes.leftContainer.querySelectorAll('tr')
    .find((row) => row.classList.contains('selected'));
  return selected ? Number(selected.dataset.index) : -1;
}

function imageHdu(index, hasData) {
  return {
    index,
    type: index === 0 ? 'PRIMARY' : 'IMAGE',
    kind: 'image',
    extName: index === 0 ? undefined : `EXT${index}`,
    dimensions: hasData ? [1, 1] : [],
    axes: hasData
      ? [
        { index: 0, fitsIndex: 1, size: 1, label: 'NAXIS1' },
        { index: 1, fitsIndex: 2, size: 1, label: 'NAXIS2' },
      ]
      : [],
    bitpix: hasData ? -32 : undefined,
    hasData,
    dataByteLength: hasData ? 4 : 0,
  };
}

function tableHdu(index) {
  return {
    index,
    type: index === 0 ? 'PRIMARY' : 'BINTABLE',
    kind: 'table',
    extName: index === 0 ? undefined : `EXT${index}`,
    dimensions: [8, 2],
    axes: [],
    bitpix: 8,
    hasData: true,
    dataByteLength: 16,
  };
}

function fourDCubeHdu(index) {
  return {
    index,
    type: index === 0 ? 'PRIMARY' : 'IMAGE',
    kind: 'image',
    extName: index === 0 ? undefined : `EXT${index}`,
    dimensions: [16, 16, 8, 4],
    axes: [
      { index: 0, fitsIndex: 1, size: 16, label: 'NAXIS1', ctype: 'RA---SIN' },
      { index: 1, fitsIndex: 2, size: 16, label: 'NAXIS2', ctype: 'DEC--SIN' },
      { index: 2, fitsIndex: 3, size: 8, label: 'NAXIS3', ctype: 'FREQ', cunit: 'Hz' },
      { index: 3, fitsIndex: 4, size: 4, label: 'NAXIS4', ctype: 'STOKES' },
    ],
    bitpix: -32,
    hasData: true,
    dataByteLength: 16 * 16 * 8 * 4 * 4,
  };
}

function cubeHduWithSingletonAxis(index) {
  return {
    index,
    type: index === 0 ? 'PRIMARY' : 'IMAGE',
    kind: 'image',
    extName: index === 0 ? undefined : `EXT${index}`,
    dimensions: [4, 5, 1, 6],
    axes: [
      { index: 0, fitsIndex: 1, size: 4, label: 'NAXIS1', ctype: 'RA---TAN' },
      { index: 1, fitsIndex: 2, size: 5, label: 'NAXIS2', ctype: 'DEC--TAN' },
      { index: 2, fitsIndex: 3, size: 1, label: 'NAXIS3' },
      { index: 3, fitsIndex: 4, size: 6, label: 'NAXIS4', ctype: 'FREQ' },
    ],
    bitpix: -32,
    hasData: true,
    dataByteLength: 4 * 5 * 6 * 4,
  };
}

class TestClassList {
  constructor(owner, initialClassName = '') {
    this.owner = owner;
    this.names = new Set(initialClassName ? initialClassName.split(/\s+/).filter(Boolean) : []);
  }

  add(...names) {
    names.forEach((name) => this.names.add(name));
    this._sync();
  }

  remove(...names) {
    names.forEach((name) => this.names.delete(name));
    this._sync();
  }

  toggle(name, force) {
    const shouldAdd = typeof force === 'boolean' ? force : !this.names.has(name);
    if (shouldAdd) {
      this.names.add(name);
    } else {
      this.names.delete(name);
    }
    this._sync();
    return shouldAdd;
  }

  contains(name) {
    return this.names.has(name);
  }

  setFromString(value) {
    this.names = new Set(value ? value.split(/\s+/).filter(Boolean) : []);
    this._sync();
  }

  _sync() {
    this.owner._className = Array.from(this.names).join(' ');
  }
}

class TestElement {
  constructor(tagName, className = '', id = '') {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this.listeners = {};
    this.value = '';
    this.type = '';
    this.disabled = false;
    this.clientWidth = 300;
    this.clientHeight = 160;
    this._className = className || '';
    this.id = id;
    this.classList = new TestClassList(this, this._className);
    this._textContent = '';
    this._innerHTML = '';
  }

  get className() {
    return this._className;
  }

  set className(value) {
    this.classList.setFromString(value);
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(value) {
    this._innerHTML = String(value);
    this.children = [];
  }

  get textContent() {
    return this._textContent;
  }

  set textContent(value) {
    this._textContent = String(value);
  }

  get firstChild() {
    return this.children[0] || null;
  }

  append(...children) {
    children.forEach((child) => this.appendChild(child));
  }

  appendChild(child) {
    // Re-appending an existing child moves it, as the DOM does; without this a node mounted
    // twice would appear twice.
    this.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) {
      this.children.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }

  remove() {
    this.parentNode?.removeChild(this);
  }

  insertBefore(child, reference) {
    child.parentNode = this;
    const index = this.children.indexOf(reference);
    if (index === -1) {
      this.children.push(child);
    } else {
      this.children.splice(index, 0, child);
    }
    return child;
  }

  addEventListener(type, handler) {
    this.listeners[type] = handler;
  }

  getBoundingClientRect() {
    return {
      left: 0,
      right: this.clientWidth,
      top: 0,
      bottom: this.clientHeight,
      width: this.clientWidth,
      height: this.clientHeight,
    };
  }

  click() {
    if (this.listeners.click) {
      this.listeners.click({ currentTarget: this });
    }
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  contains(target) {
    if (!target) {
      return false;
    }
    if (target === this) {
      return true;
    }
    return this.children.some((child) => child instanceof TestElement && child.contains(target));
  }

  querySelectorAll(selector) {
    const matches = [];
    const visit = (node) => {
      if (node instanceof TestElement) {
        if (
          selector === node.tagName.toLowerCase() ||
          (selector.startsWith('.') && node.classList.contains(selector.slice(1)))
        ) {
          matches.push(node);
        }
        node.children.forEach(visit);
      }
    };
    this.children.forEach(visit);
    return matches;
  }

  getContext() {
    if (this.tagName !== 'CANVAS') {
      return null;
    }
    if (!this.context2d) {
      this.drawnTexts = [];
      this.context2d = {
        clearRect: () => {},
        fillRect: () => {},
        strokeRect: () => {},
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        stroke: () => {},
        save: () => {},
        restore: () => {},
        translate: () => {},
        rotate: () => {},
        setTransform: () => {},
        fillText: (text) => {
          this.drawnTexts.push(String(text));
        },
      };
    }
    this.drawnTexts = [];
    return this.context2d;
  }
}

class TestTextNode {
  constructor(text) {
    this.textContent = String(text);
  }
}

function collectText(node) {
  if (!node) {
    return '';
  }
  const ownText = node.textContent || '';
  const childText = Array.isArray(node.children)
    ? node.children.map((child) => collectText(child)).join('')
    : '';
  return `${ownText}${childText}`;
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
