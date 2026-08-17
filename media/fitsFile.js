(function () {
    // @ts-ignore
    const vscode = acquireVsCodeApi();
    const SPEED_OF_LIGHT_M_PER_S = 299792458;

    // Generous, because a first read of a multi-gigabyte file is legitimately slow. The point is
    // that a request which never gets answered ends as an actionable error instead of a spinner
    // that stays up forever.
    const REQUEST_TIMEOUT_MS = 120000;

    function formatDuration(milliseconds) {
        return milliseconds >= 1000 ? `${Math.round(milliseconds / 1000)}s` : `${milliseconds}ms`;
    }

    class RpcClient {
        constructor() {
            this.nextId = 1;
            this.pending = new Map();
            window.addEventListener('message', (event) => {
                const { type, body } = event.data || {};
                if (type !== 'response' || !body) {
                    return;
                }
                const pending = this.pending.get(body.requestId);
                if (!pending) {
                    return;
                }
                this.pending.delete(body.requestId);
                window.clearTimeout(pending.timeoutHandle);
                if (body.error) {
                    pending.reject(new Error(body.error));
                    return;
                }
                pending.resolve(body.result);
            });
        }

        request(method, args, options = {}) {
            const requestId = this.nextId++;
            const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : REQUEST_TIMEOUT_MS;
            return new Promise((resolve, reject) => {
                const timeoutHandle = timeoutMs > 0
                    ? window.setTimeout(() => {
                        this.pending.delete(requestId);
                        reject(new Error(`The ${method} request timed out after ${formatDuration(timeoutMs)}.`));
                    }, timeoutMs)
                    : 0;
                this.pending.set(requestId, { resolve, reject, timeoutHandle });
                vscode.postMessage({
                    type: 'request',
                    requestId,
                    method,
                    args,
                });
            });
        }
    }

    class FitsEditor {
        constructor() {
            this.rpc = new RpcClient();
            this.manifest = null;
            this.config = null;
            this.selectedIndex = -1;
            this.headerCardsCache = new Map();
            this.headerCardsPromises = new Map();
            this.tableStates = new Map();
            this.cubeStates = new Map();
            this.imagePayloadCache = new Map();
            this.imagePayloadPromises = new Map();
            this.rowElements = [];
            this.topCollapsed = false;

            this.titleEl = document.querySelector('.title');
            this.leftContainer = document.querySelector('.left-container');
            this.rightContainer = document.querySelector('.right-container');
            this.bottomMeta = document.querySelector('.data-meta');
            this.dataPlaceholder = document.querySelector('.data-placeholder');
            this.imagePane = document.querySelector('.image-pane');
            this.tablePane = document.querySelector('.table-pane');
            this.topContainer = document.querySelector('.top-container');
            this.dividerHorizontal = document.getElementById('divider-horizontal');
            this.titleEl.setAttribute('title', 'Toggle HDU tree and header');
            this.titleEl.setAttribute('role', 'button');
            this.titleEl.setAttribute('aria-expanded', 'true');
            this.bottomMetaMain = document.createElement('div');
            this.bottomMetaMain.className = 'data-meta-main';
            this.bottomMetaActions = document.createElement('div');
            this.bottomMetaActions.className = 'data-meta-actions hidden';
            this.bottomMeta.innerHTML = '';
            this.bottomMeta.append(this.bottomMetaMain, this.bottomMetaActions);

            if (!window.SimpleFitsImagePreview) {
                throw new Error('SimpleFitsImagePreview is not available.');
            }

            this.imagePreview = new window.SimpleFitsImagePreview({
                root: this.imagePane,
                toolbarHost: this.bottomMetaActions,
                onCursorSample: (sample) => this._handleImageCursorSample(sample),
            });
            this.cubeControlsHost = document.createElement('div');
            this.cubeControlsHost.className = 'cube-controls hidden';
            this.imagePane.insertBefore(this.cubeControlsHost, this.imagePane.firstChild);
            this.spectrumPanel = document.createElement('div');
            this.spectrumPanel.className = 'cube-spectrum-panel hidden';
            this.spectrumPanel.style.height = '180px';
            this.spectrumDivider = document.createElement('div');
            this.spectrumDivider.className = 'cube-spectrum-divider';
            this.spectrumToolbar = document.createElement('div');
            this.spectrumToolbar.className = 'cube-spectrum-toolbar';
            this.spectrumCanvas = document.createElement('canvas');
            this.spectrumCanvas.className = 'cube-spectrum-canvas';
            this.spectrumPanel.append(this.spectrumDivider, this.spectrumToolbar, this.spectrumCanvas);
            this.imagePane.appendChild(this.spectrumPanel);
            this.spectrumCollapseKeyDown = false;
            this.spectrumDrag = null;

            this.titleEl.setAttribute('tabindex', '0');
            this.titleEl.addEventListener('click', () => this.toggleTopPanel());
            this.titleEl.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
                    event.preventDefault?.();
                    this.toggleTopPanel();
                }
            });
            this._registerSplitters();
            this._registerSpectrumEvents();
        }

        async init(initPayload) {
            this.manifest = initPayload.manifest;
            this.config = initPayload.config;

            this._renderSummary();
            this._renderHduList();
            this._hideAllDataPanes();
            this._setHeaderPlaceholder('Select an HDU to inspect its header.');

            const initialIndex = this._getInitialHduIndex();
            this._setTopCollapsed(this._shouldAutoCollapseTopPanel());
            if (initialIndex >= 0) {
                await this.selectHdu(initialIndex);
            }
        }

        async selectHdu(index) {
            if (!this.manifest || !this.manifest.hdus[index]) {
                return;
            }

            this.selectedIndex = index;
            this.rowElements.forEach((row) => {
                const isSelected = Number(row.dataset.index) === index;
                row.classList.toggle('selected', isSelected);
                row.setAttribute('aria-selected', String(isSelected));
                row.setAttribute('tabindex', isSelected ? '0' : '-1');
            });

            await Promise.all([
                this._renderHeader(index),
                this._renderData(index),
            ]);
        }

        _handleHduRowKeyDown(event, index) {
            const key = event.key;
            if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
                event.preventDefault?.();
                void this.selectHdu(index);
                return;
            }

            const offsets = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };
            let target = null;
            if (key in offsets) {
                target = index + offsets[key];
            } else if (key === 'Home') {
                target = 0;
            } else if (key === 'End') {
                target = this.rowElements.length - 1;
            }
            if (target === null) {
                return;
            }

            event.preventDefault?.();
            const clamped = clampInteger(target, 0, Math.max(0, this.rowElements.length - 1));
            void this.selectHdu(clamped);
            const row = this.rowElements[clamped];
            row?.focus?.();
        }

        toggleTopPanel() {
            this._setTopCollapsed(!this.topCollapsed);
        }

        _setTopCollapsed(collapsed) {
            this.topCollapsed = collapsed;
            this.topContainer.classList.toggle('collapsed', this.topCollapsed);
            this.dividerHorizontal.classList.toggle('collapsed', this.topCollapsed);
            this.titleEl.classList.toggle('top-collapsed', this.topCollapsed);
            this.titleEl.setAttribute('aria-expanded', String(!this.topCollapsed));
            this.imagePreview.resize();
        }

        _registerSplitters() {
            const dividerVertical = document.getElementById('divider-vertical');
            const dividerHorizontal = document.getElementById('divider-horizontal');

            let resizingWidth = false;
            dividerVertical.addEventListener('mousedown', () => {
                if (this.topCollapsed) {
                    return;
                }
                resizingWidth = true;
                document.body.style.cursor = 'col-resize';
                document.body.style.userSelect = 'none';
            });

            document.addEventListener('mousemove', (event) => {
                if (!resizingWidth) {
                    return;
                }
                this.leftContainer.style.width = `${Math.max(220, event.clientX - 20)}px`;
                this.imagePreview.resize();
            });

            document.addEventListener('mouseup', () => {
                if (resizingWidth) {
                    document.body.style.cursor = 'default';
                    document.body.style.userSelect = 'auto';
                }
                resizingWidth = false;
            });

            let resizingHeight = false;
            dividerHorizontal.addEventListener('mousedown', () => {
                if (this.topCollapsed) {
                    return;
                }
                resizingHeight = true;
                document.body.style.cursor = 'row-resize';
                document.body.style.userSelect = 'none';
            });

            document.addEventListener('mousemove', (event) => {
                if (!resizingHeight) {
                    return;
                }
                this.topContainer.style.height = `${Math.max(160, event.clientY - 50 - 4)}px`;
                this.imagePreview.resize();
            });

            document.addEventListener('mouseup', () => {
                if (resizingHeight) {
                    document.body.style.cursor = 'default';
                    document.body.style.userSelect = 'auto';
                }
                resizingHeight = false;
            });
        }

        _registerSpectrumEvents() {
            let resizingSpectrum = false;
            this.spectrumDivider.addEventListener('mousedown', () => {
                if (this.spectrumPanel.classList.contains('hidden')) {
                    return;
                }
                resizingSpectrum = true;
                document.body.style.cursor = 'row-resize';
                document.body.style.userSelect = 'none';
            });
            document.addEventListener('mousemove', (event) => {
                if (!resizingSpectrum) {
                    return;
                }
                const paneRect = this.imagePane.getBoundingClientRect ? this.imagePane.getBoundingClientRect() : { bottom: window.innerHeight || 600, height: 600 };
                const nextHeight = clampInteger(paneRect.bottom - event.clientY, 110, Math.max(140, Math.floor(paneRect.height * 0.55)));
                this.spectrumPanel.style.height = `${nextHeight}px`;
                this._drawSpectrum();
                this.imagePreview.resize();
            });
            document.addEventListener('mouseup', () => {
                if (resizingSpectrum) {
                    document.body.style.cursor = 'default';
                    document.body.style.userSelect = 'auto';
                }
                resizingSpectrum = false;
            });

            document.addEventListener('keydown', (event) => {
                // Never swallow shortcuts: plain "c" toggles collapse selection, but Ctrl/Cmd+C
                // must still copy the header text or table cells the user has selected.
                if (isEditableTarget(event.target) || event.ctrlKey || event.metaKey || event.altKey) {
                    return;
                }
                const key = (event.key || '').toLowerCase();
                if (key === 'l' && !event.repeat) {
                    const state = this._getSelectedCubeState();
                    if (state) {
                        event.preventDefault?.();
                        state.spectrumLocked = !state.spectrumLocked;
                        this._updateImageApertureOverlay(state);
                        this._renderSpectrumPanel(this.manifest.hdus[this.selectedIndex], state);
                    }
                    return;
                }
                if (key === 'c') {
                    event.preventDefault?.();
                    this.spectrumCollapseKeyDown = true;
                    this.spectrumPanel.classList.add('selecting-collapse');
                }
            });
            const releaseCollapseKey = () => {
                this.spectrumCollapseKeyDown = false;
                this.spectrumPanel.classList.remove('selecting-collapse');
            };
            document.addEventListener('keyup', (event) => {
                if ((event.key || '').toLowerCase() === 'c') {
                    releaseCollapseKey();
                }
            });
            // A keyup never arrives if focus leaves the webview while "c" is held, which would
            // otherwise leave the panel stuck in collapse-selection mode.
            window.addEventListener?.('blur', releaseCollapseKey);

            this.spectrumCanvas.addEventListener('pointerdown', (event) => {
                const state = this._getSelectedCubeState();
                if (!state || !state.spectrumValues) {
                    return;
                }
                const index = this._spectrumIndexFromEvent(event, state);
                event.preventDefault?.();
                if (!this.spectrumCollapseKeyDown) {
                    const hdu = this.manifest.hdus[this.selectedIndex];
                    this._setSpectrumSlice(hdu, state, index);
                    return;
                }
                state.spectrumSelection = { start: index, end: index };
                this.spectrumDrag = { pointerId: event.pointerId, state };
                this.spectrumCanvas.setPointerCapture?.(event.pointerId);
                this._drawSpectrum();
            });
            this.spectrumCanvas.addEventListener('pointermove', (event) => {
                if (!this.spectrumDrag || this.spectrumDrag.pointerId !== event.pointerId) {
                    this._updateSpectrumHover(event);
                    return;
                }
                const state = this.spectrumDrag.state;
                state.spectrumSelection.end = this._spectrumIndexFromEvent(event, state);
                this._drawSpectrum();
            });
            this.spectrumCanvas.addEventListener('pointerleave', () => {
                const state = this._getSelectedCubeState();
                if (!state) {
                    return;
                }
                state.spectrumHoverIndex = null;
                this._renderSpectrumHoverReadout(state);
                this._drawSpectrum();
            });
            const finishSelection = (event) => {
                if (!this.spectrumDrag || this.spectrumDrag.pointerId !== event.pointerId) {
                    return;
                }
                const state = this.spectrumDrag.state;
                const start = Math.min(state.spectrumSelection.start, state.spectrumSelection.end);
                const end = Math.max(state.spectrumSelection.start, state.spectrumSelection.end);
                state.collapse = {
                    axis: state.spectralAxis,
                    start,
                    end,
                    method: 'sum',
                };
                delete state.slices[state.spectralAxis];
                this.spectrumDrag = null;
                const hdu = this.manifest.hdus[this.selectedIndex];
                this._sanitizeCubeState(hdu, state);
                this._hideCubeControls();
                this._renderSpectrumPanel(hdu, state);
                this._scheduleCubeImageRefresh(hdu, true);
            };
            this.spectrumCanvas.addEventListener('pointerup', finishSelection);
            this.spectrumCanvas.addEventListener('pointercancel', () => {
                this.spectrumDrag = null;
            });
        }

        _renderSummary() {
            const imageCount = this.manifest.hdus.filter((hdu) => hdu.kind === 'image').length;
            const tableCount = this.manifest.hdus.filter((hdu) => hdu.kind === 'table').length;
            const readableSize = humanFileSize(this.manifest.fileSize);
            this.titleEl.innerHTML = `<span class="title-toggle-icon" aria-hidden="true"></span><span class="title-summary">${this.manifest.hduCount} HDU${this.manifest.hduCount !== 1 ? 's' : ''}</span><span id="longtitle">, ${imageCount} image${imageCount !== 1 ? 's' : ''}, ${tableCount} table${tableCount !== 1 ? 's' : ''} <span id="filesize">${readableSize}</span></span>`;
            this.titleEl.setAttribute('title', 'Toggle HDU tree and header');
            this.titleEl.setAttribute('aria-expanded', String(!this.topCollapsed));
            this.titleEl.classList.toggle('top-collapsed', this.topCollapsed);
        }

        _getInitialHduIndex() {
            if (!this.manifest || !this.manifest.hdus.length) {
                return -1;
            }
            const dataHdus = getDataHdus(this.manifest);
            if (dataHdus.length === 1) {
                return dataHdus[0].index;
            }
            // Multi-extension files (JWST/HST products, most notably) carry an empty primary HDU.
            // Landing there shows "No preview is available"; open the first previewable HDU instead.
            const previewable = this.manifest.hdus.find(
                (hdu) => hdu.hasData && (hdu.kind === 'image' || hdu.kind === 'table')
            );
            return previewable ? previewable.index : 0;
        }

        _shouldAutoCollapseTopPanel() {
            if (!this.manifest || !this.manifest.hdus.length) {
                return false;
            }
            return this.manifest.hdus.length === 1 || getDataHdus(this.manifest).length === 1;
        }

        _renderHduList() {
            const table = document.createElement('table');
            const thead = document.createElement('thead');
            const headerRow = document.createElement('tr');

            ['HDU', 'Extension', 'Type', 'Dimensions'].forEach((label) => {
                const th = document.createElement('th');
                th.textContent = label;
                headerRow.appendChild(th);
            });

            thead.appendChild(headerRow);
            table.appendChild(thead);

            table.setAttribute('role', 'grid');
            table.setAttribute('aria-label', 'HDUs in this file');

            const tbody = document.createElement('tbody');
            this.manifest.hdus.forEach((hdu) => {
                const row = document.createElement('tr');
                row.dataset.index = String(hdu.index);
                // Roving tabindex: one stop for the whole list, arrows move within it.
                row.setAttribute('tabindex', hdu.index === 0 ? '0' : '-1');
                row.setAttribute('role', 'row');
                row.setAttribute('aria-selected', 'false');

                const extensionLabel = hdu.index === 0 ? 'PRIMARY' : (hdu.extName || 'EXTENSION');
                const typeLabel = hdu.compressedImage
                    ? 'image (compressed)'
                    : (hdu.kind === 'image' ? 'image' : (hdu.kind === 'table' ? 'table' : hdu.type.toLowerCase()));
                const dimensionsLabel = formatHduDimensions(hdu);

                [hdu.index, extensionLabel, typeLabel, dimensionsLabel].forEach((value) => {
                    const cell = document.createElement('td');
                    cell.textContent = String(value);
                    row.appendChild(cell);
                });

                row.addEventListener('click', () => {
                    void this.selectHdu(hdu.index);
                });
                row.addEventListener('keydown', (event) => {
                    this._handleHduRowKeyDown(event, hdu.index);
                });
                tbody.appendChild(row);
            });

            table.appendChild(tbody);
            this.leftContainer.innerHTML = '';
            this.leftContainer.appendChild(table);
            this.rowElements = Array.from(tbody.querySelectorAll('tr'));
        }

        async _renderHeader(index) {
            this._setHeaderPlaceholder('Loading header...');
            const expectedIndex = index;

            try {
                const cards = await this._ensureHeaderCards(index);
                if (this.selectedIndex !== expectedIndex) {
                    return;
                }
                this.rightContainer.innerHTML = '';
                this._mountHeaderSearch(cards);
            } catch (error) {
                if (this.selectedIndex !== expectedIndex) {
                    return;
                }
                this.headerCardsPromises.delete(index);
                this._setHeaderPlaceholder(error instanceof Error ? error.message : String(error));
            }
        }

        async _renderData(index) {
            const hdu = this.manifest.hdus[index];
            const expectedIndex = index;
            this._renderMeta(hdu);
            this._hideAllDataPanes();

            try {
                if (hdu.compressedImage && !hdu.compressedImage.supported) {
                    const shape = hdu.compressedImage.dimensions.length
                        ? hdu.compressedImage.dimensions.join('x')
                        : 'unknown size';
                    const algorithm = hdu.compressedImage.algorithm || 'an unknown algorithm';
                    this._showPlaceholder(
                        `This is a tile-compressed image (${shape}) using ${algorithm}, which cannot be `
                        + 'decoded yet. RICE_1, GZIP_1, GZIP_2 and PLIO_1 can be previewed. '
                        + 'The header above describes the full image.'
                    );
                } else if (hdu.kind === 'image') {
                    this._showImagePane('Loading image preview...');
                    await this._renderImage(hdu, expectedIndex);
                } else if (hdu.kind === 'table') {
                    this._showPlaceholder('Loading table preview...');
                    await this._renderTable(hdu, expectedIndex);
                } else {
                    this._showPlaceholder('No preview is available for this HDU.');
                }
            } catch (error) {
                if (this.selectedIndex !== expectedIndex) {
                    return;
                }
                this._showPlaceholder(
                    error instanceof Error ? error.message : String(error),
                    () => { void this._renderData(index); }
                );
            }
        }

        _renderMeta(hdu) {
            const extensionLabel = hdu.index === 0 ? 'PRIMARY' : (hdu.extName || 'EXTENSION');
            const dimensionsLabel = hdu.dimensions.length || hdu.compressedImage
                ? formatHduDimensions(hdu)
                : 'no data axes';
            const bitpixLabel = typeof hdu.bitpix === 'number' ? `BITPIX ${hdu.bitpix}` : null;
            const sizeLabel = hdu.hasData ? humanFileSize(hdu.dataByteLength) : 'no payload';
            const items = [
                `HDU ${hdu.index}`,
                extensionLabel,
                hdu.kind,
                dimensionsLabel,
                bitpixLabel,
                sizeLabel,
            ].filter(Boolean);
            this.bottomMetaMain.textContent = items.join(' • ');
            this.bottomMetaActions.classList.toggle('hidden', hdu.kind !== 'image');
        }

        _mountHeaderSearch(cards) {
            const searchBar = document.createElement('div');
            searchBar.className = 'search-bar';

            const input = document.createElement('input');
            input.className = 'search-input';
            input.type = 'search';
            input.placeholder = 'Search header keywords...';
            searchBar.appendChild(input);

            const matchCount = document.createElement('span');
            matchCount.className = 'header-match-count';
            searchBar.appendChild(matchCount);

            let visibleCards = cards;
            const copyButton = createActionButton('Copy', async () => {
                try {
                    await navigator.clipboard.writeText(visibleCards.join('\n'));
                    copyButton.textContent = 'Copied';
                    window.setTimeout(() => { copyButton.textContent = 'Copy'; }, 1200);
                } catch (error) {
                    copyButton.textContent = 'Copy failed';
                    window.setTimeout(() => { copyButton.textContent = 'Copy'; }, 1600);
                }
            });
            copyButton.title = 'Copy the header cards shown below';
            searchBar.appendChild(copyButton);

            const scrollArea = document.createElement('div');
            scrollArea.className = 'header-scroll';
            const pre = document.createElement('pre');
            pre.className = 'header-pre';
            scrollArea.appendChild(pre);

            const renderLines = () => {
                const term = input.value.trim().toLowerCase();
                const filtered = term ? cards.filter((line) => line.toLowerCase().includes(term)) : cards;
                visibleCards = filtered;
                matchCount.textContent = term ? `${filtered.length}/${cards.length}` : `${cards.length} cards`;
                pre.innerHTML = '';
                if (!filtered.length) {
                    pre.textContent = 'No matches.';
                    return;
                }
                filtered.forEach((line, lineIndex) => {
                    appendHighlightedLine(pre, line, term);
                    if (lineIndex < filtered.length - 1) {
                        pre.appendChild(document.createTextNode('\n'));
                    }
                });
            };

            // Re-rendering thousands of cards on every keystroke stalls typing on large headers.
            let renderHandle = 0;
            input.addEventListener('input', () => {
                window.clearTimeout(renderHandle);
                renderHandle = window.setTimeout(renderLines, 120);
            });
            renderLines();

            this.rightContainer.appendChild(searchBar);
            this.rightContainer.appendChild(scrollArea);
        }

        async _renderImage(hdu, expectedIndex, options = {}) {
            const cubeState = isCubeHdu(hdu) ? this._getOrCreateCubeState(hdu) : null;
            const requestToken = cubeState ? ++cubeState.requestToken : 0;
            const imageRequest = cubeState ? this._buildImageRequest(hdu, cubeState) : {};
            if (cubeState) {
                this._hideCubeControls();
                this._renderSpectrumPanel(hdu, cubeState);
            } else {
                this._hideCubeControls();
                this._hideSpectrumPanel();
            }
            if (options.preserveImage) {
                this.imagePreview.setLoading('Loading image slice...');
            }

            const payload = await this._ensureImagePayload(hdu.index, imageRequest);
            if (this.selectedIndex !== expectedIndex) {
                return;
            }
            if (cubeState && cubeState.requestToken !== requestToken) {
                return;
            }
            this.imagePreview.setImage(payload);
            if (cubeState) {
                if (!cubeState.spectrumCursor) {
                    cubeState.spectrumCursor = {
                        x: Math.floor(payload.width / 2),
                        y: Math.floor(payload.height / 2),
                    };
                } else {
                    cubeState.spectrumCursor.x = clampInteger(cubeState.spectrumCursor.x, 0, Math.max(0, payload.width - 1));
                    cubeState.spectrumCursor.y = clampInteger(cubeState.spectrumCursor.y, 0, Math.max(0, payload.height - 1));
                }
                this._updateImageApertureOverlay(cubeState);
                this._scheduleSpectrumPreview(hdu, cubeState, true);
            }
            this.imagePane.classList.remove('hidden');
            this.imagePreview.resize();
        }

        async _renderTable(hdu, expectedIndex) {
            const state = this._getOrCreateTableState(hdu.index);
            state.requestToken += 1;
            const requestToken = state.requestToken;
            const meta = await this._ensureTableMeta(hdu.index);
            if (this.selectedIndex !== expectedIndex || state.requestToken !== requestToken) {
                return;
            }
            state.meta = meta;

            const totalForPaging = state.filterTerm ? (state.totalMatchedRows || meta.totalRows) : meta.totalRows;
            const page = Math.max(0, Math.min(state.page, Math.max(0, Math.ceil(Math.max(1, totalForPaging) / state.pageSize) - 1)));
            const pageResult = await this.rpc.request('getTablePage', {
                hduIndex: hdu.index,
                page,
                pageSize: state.pageSize,
                searchTerm: state.filterTerm,
                sort: state.sort,
            });
            if (this.selectedIndex !== expectedIndex || state.requestToken !== requestToken) {
                return;
            }
            state.page = pageResult.page;
            state.rows = pageResult.rows;
            state.totalRows = pageResult.totalRows;
            state.totalMatchedRows = pageResult.totalMatchedRows;

            this._drawTable(hdu.index);
        }

        _drawTable(index) {
            const state = this.tableStates.get(index);
            if (!state || !state.meta) {
                return;
            }

            this._hideAllDataPanes();
            this.tablePane.classList.remove('hidden');

            const columns = state.meta.columns;
            const visibleTotalRows = state.filterTerm ? state.totalMatchedRows : state.totalRows;
            const pageCount = Math.max(1, Math.ceil(Math.max(1, visibleTotalRows) / state.pageSize));
            const pageRows = state.rows;
            const activeElement = document.activeElement;
            const shouldRestoreFilterFocus = Boolean(activeElement && activeElement.classList && activeElement.classList.contains('search-input') && this.tablePane.contains(activeElement));
            const filterSelectionStart = shouldRestoreFilterFocus ? activeElement.selectionStart : null;
            const filterSelectionEnd = shouldRestoreFilterFocus ? activeElement.selectionEnd : null;

            const wrapper = document.createElement('div');
            wrapper.className = 'table-preview';

            const controls = document.createElement('div');
            controls.className = 'table-controls';

            const filterInput = document.createElement('input');
            filterInput.className = 'search-input';
            filterInput.type = 'search';
            filterInput.placeholder = 'Search all rows...';
            filterInput.value = state.searchInputValue;
            filterInput.addEventListener('input', () => {
                state.searchInputValue = filterInput.value;
                state.page = 0;
                window.clearTimeout(state.searchDebounceHandle);
                state.searchDebounceHandle = window.setTimeout(() => {
                    state.filterTerm = state.searchInputValue.trim().toLowerCase();
                    void this._renderTable(this.manifest.hdus[index], index);
                }, 150);
            });

            const pageSizeSelect = document.createElement('select');
            pageSizeSelect.className = 'scale-select';
            this.config.tablePageSizes.forEach((pageSize) => {
                const option = document.createElement('option');
                option.value = String(pageSize);
                option.textContent = `${pageSize} rows`;
                if (pageSize === state.pageSize) {
                    option.selected = true;
                }
                pageSizeSelect.appendChild(option);
            });
            pageSizeSelect.addEventListener('change', async () => {
                state.pageSize = Number(pageSizeSelect.value);
                state.page = 0;
                await this._renderTable(this.manifest.hdus[index], index);
            });

            const prevButton = createActionButton('<', async () => {
                if (state.page <= 0) {
                    return;
                }
                state.page -= 1;
                await this._renderTable(this.manifest.hdus[index], index);
            });
            prevButton.disabled = state.page <= 0;

            const nextButton = createActionButton('>', async () => {
                if (state.page >= pageCount - 1) {
                    return;
                }
                state.page += 1;
                await this._renderTable(this.manifest.hdus[index], index);
            });
            nextButton.disabled = state.page >= pageCount - 1;

            const summary = document.createElement('div');
            summary.className = 'table-summary';
            const visibleStart = pageRows.length ? state.page * state.pageSize + 1 : 0;
            const visibleEnd = pageRows.length ? state.page * state.pageSize + pageRows.length : 0;
            summary.textContent = state.filterTerm
                ? `Matches ${visibleStart}-${visibleEnd} of ${state.totalMatchedRows} • Page ${state.page + 1}/${pageCount}`
                : `Rows ${visibleStart}-${visibleEnd} of ${state.totalRows} • Page ${state.page + 1}/${pageCount}`;

            const exportButton = createActionButton('Export CSV', async () => {
                if (exportButton.disabled) {
                    return;
                }
                const previousLabel = exportButton.textContent;
                exportButton.disabled = true;
                exportButton.textContent = 'Exporting...';
                try {
                    const outcome = await this.rpc.request('exportTableCsv', {
                        hduIndex: index,
                        searchTerm: state.filterTerm,
                        sort: state.sort,
                    });
                    exportButton.textContent = outcome && outcome.saved
                        ? `Saved ${outcome.rowCount.toLocaleString()} rows`
                        : previousLabel;
                } catch (error) {
                    exportButton.textContent = error instanceof Error ? error.message : 'Export failed';
                } finally {
                    exportButton.disabled = false;
                    window.setTimeout(() => { exportButton.textContent = previousLabel; }, 2500);
                }
            });
            exportButton.classList.add('table-export-button');
            exportButton.title = state.filterTerm
                ? 'Export the matching rows, in the current sort order, as CSV'
                : 'Export all rows, in the current sort order, as CSV';
            exportButton.disabled = !columns.length;

            controls.append(filterInput, summary, prevButton, nextButton, pageSizeSelect, exportButton);
            wrapper.appendChild(controls);

            const scrollArea = document.createElement('div');
            scrollArea.className = 'table-scroll';

            const table = document.createElement('table');
            table.className = 'data-table';

            const thead = document.createElement('thead');
            const headRow = document.createElement('tr');
            columns.forEach((column) => {
                const th = document.createElement('th');
                const label = document.createElement('button');
                label.type = 'button';
                label.className = 'table-sort-button';
                label.setAttribute('aria-label', `Sort by ${column.name}`);
                label.textContent = column.name;
                const isSortedColumn = state.sort?.columnIndex === column.index - 1;
                if (isSortedColumn) {
                    label.classList.add(state.sort.direction === 'asc' ? 'sort-asc' : 'sort-desc');
                    label.setAttribute('aria-sort', state.sort.direction === 'asc' ? 'ascending' : 'descending');
                }
                label.addEventListener('click', () => {
                    const columnIndex = column.index - 1;
                    const nextDirection = state.sort?.columnIndex === columnIndex && state.sort.direction === 'asc'
                        ? 'desc'
                        : 'asc';
                    state.sort = {
                        columnIndex,
                        direction: nextDirection,
                    };
                    state.page = 0;
                    void this._renderTable(this.manifest.hdus[index], index);
                });
                th.appendChild(label);

                if (column.unit) {
                    const unit = document.createElement('span');
                    unit.className = 'unit-label';
                    unit.textContent = column.unit;
                    th.appendChild(unit);
                }

                if (column.format || column.dtype) {
                    const format = document.createElement('span');
                    format.className = 'format-label';
                    format.textContent = column.format || column.dtype;
                    th.appendChild(format);
                }

                headRow.appendChild(th);
            });
            thead.appendChild(headRow);
            table.appendChild(thead);

            const tbody = document.createElement('tbody');
            if (!pageRows.length) {
                const emptyRow = document.createElement('tr');
                const td = document.createElement('td');
                td.colSpan = columns.length;
                td.className = 'no-results';
                td.textContent = state.filterTerm ? 'No matching rows found.' : 'No rows available.';
                emptyRow.appendChild(td);
                tbody.appendChild(emptyRow);
            } else {
                pageRows.forEach((row) => {
                    const tr = document.createElement('tr');
                    row.forEach((cell) => {
                        const td = document.createElement('td');
                        appendHighlightedLine(td, cell || '', state.filterTerm);
                        tr.appendChild(td);
                    });
                    tbody.appendChild(tr);
                });
            }

            table.appendChild(tbody);
            scrollArea.appendChild(table);
            wrapper.appendChild(scrollArea);

            this.tablePane.innerHTML = '';
            this.tablePane.appendChild(wrapper);
            if (shouldRestoreFilterFocus) {
                filterInput.focus();
                const selectionStart = typeof filterSelectionStart === 'number' ? filterSelectionStart : filterInput.value.length;
                const selectionEnd = typeof filterSelectionEnd === 'number' ? filterSelectionEnd : filterInput.value.length;
                filterInput.setSelectionRange(selectionStart, selectionEnd);
            }
        }

        _renderCubeControls(hdu, state) {
            this._sanitizeCubeState(hdu, state);
            const axes = getActiveAxes(hdu);
            this.cubeControlsHost.innerHTML = '';
            this.cubeControlsHost.classList.remove('hidden');

            const axisGroup = document.createElement('div');
            axisGroup.className = 'image-toolbar-group cube-axis-group';

            const xSelect = createAxisSelect(axes, state.xAxis);
            xSelect.addEventListener('change', () => {
                this._setCubeDisplayAxis(hdu, state, 'xAxis', Number(xSelect.value));
            });
            const ySelect = createAxisSelect(axes, state.yAxis);
            ySelect.addEventListener('change', () => {
                this._setCubeDisplayAxis(hdu, state, 'yAxis', Number(ySelect.value));
            });
            axisGroup.append(
                createLabeledControl('X', xSelect),
                createLabeledControl('Y', ySelect),
            );
            this.cubeControlsHost.appendChild(axisGroup);

            const sliceAxes = axes.filter((axis) => axis.index !== state.xAxis && axis.index !== state.yAxis);
            sliceAxes.forEach((axis) => {
                this.cubeControlsHost.appendChild(this._createCubeAxisControl(hdu, state, axis));
            });
        }

        _createCubeAxisControl(hdu, state, axis) {
            const row = document.createElement('div');
            row.className = 'cube-axis-row';

            const axisLabel = document.createElement('span');
            axisLabel.className = 'cube-axis-label';
            axisLabel.textContent = axisDisplayName(axis);

            const modeSelect = document.createElement('select');
            modeSelect.className = 'image-toolbar-select cube-mode-select';
            [
                ['sum', 'Sum'],
                ['slice', 'Slice'],
            ].forEach(([value, label]) => {
                const option = document.createElement('option');
                option.value = value;
                option.textContent = label;
                modeSelect.appendChild(option);
            });
            modeSelect.value = state.collapse?.axis === axis.index ? 'sum' : 'slice';
            modeSelect.addEventListener('change', () => {
                if (modeSelect.value === 'slice') {
                    if (state.collapse?.axis === axis.index) {
                        state.slices[axis.index] = clampInteger(state.collapse.start, 0, axis.size - 1);
                    }
                    state.collapse = null;
                } else {
                    state.collapse = {
                        axis: axis.index,
                        start: 0,
                        end: axis.size - 1,
                        method: 'sum',
                    };
                }
                this._sanitizeCubeState(hdu, state);
                this._renderCubeControls(hdu, state);
                this._scheduleCubeImageRefresh(hdu, true);
            });

            row.append(axisLabel, modeSelect);
            if (state.collapse?.axis === axis.index) {
                row.appendChild(this._createCollapseRangeControls(hdu, state, axis));
            } else {
                row.appendChild(this._createSliceControls(hdu, state, axis));
            }
            return row;
        }

        _createSliceControls(hdu, state, axis) {
            const controls = document.createElement('div');
            controls.className = 'cube-range-controls';
            const value = clampInteger(state.slices[axis.index] ?? 0, 0, axis.size - 1);
            state.slices[axis.index] = value;

            const range = document.createElement('input');
            range.className = 'cube-range-input';
            range.type = 'range';
            range.min = '0';
            range.max = String(axis.size - 1);
            range.step = '1';
            range.value = String(value);

            const number = document.createElement('input');
            number.className = 'cube-number-input';
            number.type = 'number';
            number.min = '0';
            number.max = String(axis.size - 1);
            number.step = '1';
            number.value = String(value);

            const updateValue = (rawValue, immediate) => {
                const next = clampInteger(Number(rawValue), 0, axis.size - 1);
                state.slices[axis.index] = next;
                range.value = String(next);
                number.value = String(next);
                this._scheduleCubeImageRefresh(hdu, immediate);
            };
            range.addEventListener('input', () => updateValue(range.value, false));
            range.addEventListener('change', () => updateValue(range.value, true));
            number.addEventListener('input', () => updateValue(number.value, false));
            number.addEventListener('change', () => updateValue(number.value, true));

            controls.append(range, number);
            return controls;
        }

        _createCollapseRangeControls(hdu, state, axis) {
            const controls = document.createElement('div');
            controls.className = 'cube-range-controls cube-collapse-controls';
            const collapse = state.collapse;

            const startRange = createRangeInput(axis.size, collapse.start);
            const endRange = createRangeInput(axis.size, collapse.end);
            const startNumber = createNumberInput(axis.size, collapse.start);
            const endNumber = createNumberInput(axis.size, collapse.end);

            const sync = () => {
                startRange.value = String(state.collapse.start);
                startNumber.value = String(state.collapse.start);
                endRange.value = String(state.collapse.end);
                endNumber.value = String(state.collapse.end);
            };
            const updateStart = (rawValue, immediate) => {
                const start = clampInteger(Number(rawValue), 0, axis.size - 1);
                state.collapse.start = start;
                if (state.collapse.end < start) {
                    state.collapse.end = start;
                }
                sync();
                this._scheduleCubeImageRefresh(hdu, immediate);
            };
            const updateEnd = (rawValue, immediate) => {
                const end = clampInteger(Number(rawValue), 0, axis.size - 1);
                state.collapse.end = end;
                if (state.collapse.start > end) {
                    state.collapse.start = end;
                }
                sync();
                this._scheduleCubeImageRefresh(hdu, immediate);
            };

            startRange.addEventListener('input', () => updateStart(startRange.value, false));
            startRange.addEventListener('change', () => updateStart(startRange.value, true));
            startNumber.addEventListener('input', () => updateStart(startNumber.value, false));
            startNumber.addEventListener('change', () => updateStart(startNumber.value, true));
            endRange.addEventListener('input', () => updateEnd(endRange.value, false));
            endRange.addEventListener('change', () => updateEnd(endRange.value, true));
            endNumber.addEventListener('input', () => updateEnd(endNumber.value, false));
            endNumber.addEventListener('change', () => updateEnd(endNumber.value, true));

            controls.append(startRange, endRange, startNumber, endNumber);
            return controls;
        }

        _setCubeDisplayAxis(hdu, state, key, axisIndex) {
            const axes = getActiveAxes(hdu);
            const otherKey = key === 'xAxis' ? 'yAxis' : 'xAxis';
            state[key] = axisIndex;
            if (state[key] === state[otherKey]) {
                const replacement = axes.find((axis) => axis.index !== state[key]);
                if (replacement) {
                    state[otherKey] = replacement.index;
                }
            }
            if (state.spectralAxis === state.xAxis || state.spectralAxis === state.yAxis) {
                state.spectralAxis = chooseDefaultSpectralAxis(hdu, state.xAxis, state.yAxis);
            }
            state.spectrumValues = null;
            state.spectrumAxisRange = null;
            state.spectrumAxisRangeUserSet = false;
            state.spectrumHoverIndex = null;
            state.spectrumFrame = null;
            state.spectrumSelection = null;
            this._sanitizeCubeState(hdu, state);
            this._renderCubeControls(hdu, state);
            this._renderSpectrumPanel(hdu, state);
            this._scheduleCubeImageRefresh(hdu, true);
        }

        _scheduleCubeImageRefresh(hdu, immediate) {
            const state = this._getOrCreateCubeState(hdu);
            window.clearTimeout(state.debounceHandle);
            const render = () => {
                if (this.selectedIndex !== hdu.index) {
                    return;
                }
                this.dataPlaceholder.classList.add('hidden');
                this.tablePane.classList.add('hidden');
                this.imagePane.classList.remove('hidden');
                void this._renderImage(hdu, hdu.index, { preserveImage: true }).catch((error) => {
                    if (this.selectedIndex === hdu.index) {
                        this._showPlaceholder(
                            error instanceof Error ? error.message : String(error),
                            () => this._scheduleCubeImageRefresh(hdu, true)
                        );
                    }
                });
            };
            if (immediate) {
                render();
                return;
            }
            state.debounceHandle = window.setTimeout(render, 120);
        }

        _buildImageRequest(hdu, state) {
            this._sanitizeCubeState(hdu, state);
            const slices = {};
            Object.keys(state.slices).forEach((axisKey) => {
                const axis = Number(axisKey);
                if (axis !== state.xAxis && axis !== state.yAxis && axis !== state.collapse?.axis) {
                    slices[axis] = state.slices[axis];
                }
            });
            return {
                xAxis: state.xAxis,
                yAxis: state.yAxis,
                slices,
                collapse: state.collapse ? { ...state.collapse } : null,
            };
        }

        _sanitizeCubeState(hdu, state) {
            const axes = getActiveAxes(hdu);
            const axisIndexes = new Set(axes.map((axis) => axis.index));
            if (!axisIndexes.has(state.xAxis)) {
                state.xAxis = axes[0]?.index ?? 0;
            }
            if (!axisIndexes.has(state.yAxis) || state.yAxis === state.xAxis) {
                state.yAxis = axes.find((axis) => axis.index !== state.xAxis)?.index ?? state.xAxis;
            }
            if (!axisIndexes.has(state.spectralAxis) || state.spectralAxis === state.xAxis || state.spectralAxis === state.yAxis) {
                state.spectralAxis = chooseDefaultSpectralAxis(hdu, state.xAxis, state.yAxis);
            }
            const spectralAxisMeta = axes.find((axis) => axis.index === state.spectralAxis);
            state.spectrumFrame = normalizeSpectrumFrame(state.spectrumFrame, spectralAxisMeta);
            if (state.collapse && (!axisIndexes.has(state.collapse.axis) || state.collapse.axis === state.xAxis || state.collapse.axis === state.yAxis)) {
                state.collapse = null;
            }

            Object.keys(state.slices).forEach((axisKey) => {
                const axis = Number(axisKey);
                if (!axisIndexes.has(axis)) {
                    delete state.slices[axis];
                }
            });
            axes.forEach((axis) => {
                if (axis.index === state.xAxis || axis.index === state.yAxis || axis.index === state.collapse?.axis) {
                    delete state.slices[axis.index];
                    return;
                }
                state.slices[axis.index] = clampInteger(state.slices[axis.index] ?? 0, 0, axis.size - 1);
            });

            if (state.collapse) {
                const axis = axes.find((candidate) => candidate.index === state.collapse.axis);
                if (!axis) {
                    state.collapse = null;
                } else {
                    state.collapse.start = clampInteger(state.collapse.start, 0, axis.size - 1);
                    state.collapse.end = clampInteger(state.collapse.end, 0, axis.size - 1);
                    if (state.collapse.start > state.collapse.end) {
                        state.collapse.end = state.collapse.start;
                    }
                    state.collapse.method = 'sum';
                }
            }
        }

        _getSelectedCubeState() {
            if (!this.manifest || this.selectedIndex < 0) {
                return null;
            }
            const hdu = this.manifest.hdus[this.selectedIndex];
            if (!hdu || !isCubeHdu(hdu)) {
                return null;
            }
            return this._getOrCreateCubeState(hdu);
        }

        _handleImageCursorSample(sample) {
            const state = this._getSelectedCubeState();
            if (!state || state.spectrumLocked) {
                return;
            }
            if (!sample) {
                state.spectrumCursor = null;
                state.spectrumValues = null;
                state.spectrumError = null;
                this._updateImageApertureOverlay(state);
                this._renderSpectrumPanel(this.manifest.hdus[this.selectedIndex], state);
                return;
            }
            const hdu = this.manifest.hdus[this.selectedIndex];
            state.spectrumCursor = {
                x: sample.pixelX,
                y: sample.pixelY,
            };
            this._updateImageApertureOverlay(state);
            this._renderSpectrumPanel(hdu, state);
            this._scheduleSpectrumPreview(hdu, state, false);
        }

        _updateImageApertureOverlay(state) {
            if (!this.imagePreview.setApertureOverlay) {
                return;
            }
            if (!state || !state.spectrumCursor) {
                this.imagePreview.setApertureOverlay(null);
                return;
            }
            this.imagePreview.setApertureOverlay({
                x: state.spectrumCursor.x,
                y: state.spectrumCursor.y,
                radius: state.spectrumRadius,
                locked: state.spectrumLocked,
            });
        }

        _renderSpectrumPanel(hdu, state) {
            this._sanitizeCubeState(hdu, state);
            const axes = getActiveAxes(hdu);
            const spectralAxis = axes.find((axis) => axis.index === state.spectralAxis);
            if (!spectralAxis) {
                this._hideSpectrumPanel();
                return;
            }

            this.spectrumPanel.classList.remove('hidden');
            this.spectrumPanel.classList.toggle('is-locked', Boolean(state.spectrumLocked));
            this.spectrumToolbar.innerHTML = '';

            const axis = state.spectrumAxis || spectralAxis;
            state.spectrumFrame = normalizeSpectrumFrame(state.spectrumFrame, axis);
            const displayAxis = buildSpectrumDisplayAxis(state);
            const axisLabel = document.createElement('span');
            axisLabel.className = 'cube-spectrum-axis-label';
            axisLabel.textContent = spectrumDisplayTitle(displayAxis);
            const frameControls = this._createSpectrumFrameControls(hdu, state, axis);

            const radiusInput = document.createElement('input');
            radiusInput.className = 'cube-number-input cube-spectrum-radius';
            radiusInput.type = 'number';
            radiusInput.min = '0';
            radiusInput.max = '20';
            radiusInput.step = '1';
            radiusInput.value = String(state.spectrumRadius);
            radiusInput.addEventListener('change', () => {
                state.spectrumRadius = clampInteger(Number(radiusInput.value), 0, 20);
                state.spectrumValues = null;
                this._updateImageApertureOverlay(state);
                this._renderSpectrumPanel(hdu, state);
                this._scheduleSpectrumPreview(hdu, state, true);
            });

            const lockButton = createActionButton(state.spectrumLocked ? 'Locked' : 'Lock', () => {
                state.spectrumLocked = !state.spectrumLocked;
                this._updateImageApertureOverlay(state);
                this._renderSpectrumPanel(hdu, state);
            });
            lockButton.classList.add('cube-spectrum-lock');
            lockButton.classList.toggle('is-active', Boolean(state.spectrumLocked));
            lockButton.title = 'Toggle spectrum lock (L)';

            const axisRangeControls = this._createSpectrumAxisRangeControls(state);

            const readout = document.createElement('span');
            readout.className = 'cube-spectrum-readout';
            if (state.spectrumError) {
                readout.textContent = state.spectrumError;
            } else if (state.spectrumLoading) {
                readout.textContent = 'Loading spectrum...';
            } else if (state.spectrumCursor) {
                const samples = state.spectrumSampleCount ? ` • ${state.spectrumSampleCount} px` : '';
                readout.textContent = `x ${state.spectrumCursor.x}, y ${state.spectrumCursor.y}${samples}`;
            } else {
                readout.textContent = 'No cursor';
            }

            const collapseLabel = document.createElement('span');
            collapseLabel.className = 'cube-spectrum-collapse-label';
            if (state.collapse?.axis === state.spectralAxis) {
                collapseLabel.textContent = `${state.collapse.method} slice ID ${state.collapse.start}-${state.collapse.end}`;
            } else if (typeof state.slices[state.spectralAxis] === 'number') {
                collapseLabel.textContent = `slice ID ${state.slices[state.spectralAxis]}`;
            }

            const hoverReadout = document.createElement('span');
            hoverReadout.className = 'cube-spectrum-hover-readout';
            this.spectrumHoverReadout = hoverReadout;
            this._renderSpectrumHoverReadout(state);

            const sliceScrollControls = this._createSpectrumSliceScrollControls(hdu, state);
            const extraAxisControls = this._createExtraAxisControls(hdu, state);

            this.spectrumToolbar.append(
                axisLabel,
                frameControls,
                createLabeledControl('Aperture Radius', radiusInput),
                extraAxisControls,
                axisRangeControls,
                lockButton,
                collapseLabel,
                hoverReadout,
                sliceScrollControls,
                readout,
            );
            this._drawSpectrum();
        }

        _createSpectrumFrameControls(hdu, state, axis) {
            const controls = document.createElement('div');
            controls.className = 'cube-spectrum-frame-controls';
            const frames = getSpectrumFrameOptions(axis);
            const current = normalizeSpectrumFrame(state.spectrumFrame, axis);
            const step = (direction) => {
                if (frames.length <= 1) {
                    return;
                }
                const currentIndex = Math.max(0, frames.indexOf(current));
                state.spectrumFrame = frames[(currentIndex + direction + frames.length) % frames.length];
                state.spectrumAxisRangeUserSet = false;
                state.spectrumHoverIndex = null;
                const displayAxis = buildSpectrumDisplayAxis(state);
                state.spectrumAxisRange = defaultSpectrumAxisRange(displayAxis.values);
                this._renderSpectrumPanel(hdu, state);
            };

            const toggle = createActionButton('λν', () => step(1));
            toggle.classList.add('cube-spectrum-frame-button');
            toggle.title = 'Toggle wavelength/frequency frame';
            toggle.disabled = frames.length <= 1;
            controls.append(toggle);
            return controls;
        }

        /**
         * A 4-D cube has one axis that is neither displayed nor spectral — Stokes, most often.
         * The spectrum panel only owns the spectral axis, so without this control that axis stays
         * pinned to plane 0 and the remaining planes are unreachable.
         */
        _createExtraAxisControls(hdu, state) {
            const controls = document.createElement('div');
            controls.className = 'cube-extra-axis-controls';
            const extraAxes = getActiveAxes(hdu).filter((axis) => (
                axis.index !== state.xAxis
                && axis.index !== state.yAxis
                && axis.index !== state.spectralAxis
                && axis.index !== state.collapse?.axis
            ));
            if (!extraAxes.length) {
                controls.classList.add('hidden');
                return controls;
            }

            extraAxes.forEach((axis) => {
                const value = clampInteger(state.slices[axis.index] ?? 0, 0, axis.size - 1);
                state.slices[axis.index] = value;

                const input = document.createElement('input');
                input.className = 'cube-number-input cube-extra-axis-input';
                input.type = 'number';
                input.min = '0';
                input.max = String(axis.size - 1);
                input.step = '1';
                input.value = String(value);
                input.title = `Plane index along ${axis.ctype || axis.label} (0-${axis.size - 1})`;
                input.addEventListener('change', () => {
                    state.slices[axis.index] = clampInteger(Number(input.value), 0, axis.size - 1);
                    this._renderSpectrumPanel(hdu, state);
                    this._scheduleCubeImageRefresh(hdu, true);
                    this._scheduleSpectrumPreview(hdu, state, true);
                });

                const name = axis.ctype || axis.label || `NAXIS${axis.fitsIndex || axis.index + 1}`;
                controls.appendChild(createLabeledControl(`${name} (0-${axis.size - 1})`, input));
            });
            return controls;
        }

        _createSpectrumSliceScrollControls(hdu, state) {
            const controls = document.createElement('div');
            controls.className = 'cube-spectrum-slice-scroll-controls';
            const size = this._getSpectrumSliceCount(hdu, state);
            const current = this._getCurrentSpectrumSliceIndex(hdu, state);
            const previous = createActionButton('<', () => {
                this._setSpectrumSlice(hdu, state, current - 1);
            });
            previous.classList.add('cube-spectrum-slice-scroll-button');
            previous.title = 'Previous slice ID';
            previous.disabled = current <= 0;
            const next = createActionButton('>', () => {
                this._setSpectrumSlice(hdu, state, current + 1);
            });
            next.classList.add('cube-spectrum-slice-scroll-button');
            next.title = 'Next slice ID';
            next.disabled = current >= size - 1;
            controls.append(previous, next);
            return controls;
        }

        _createSpectrumAxisRangeControls(state) {
            const controls = document.createElement('div');
            controls.className = 'cube-spectrum-axis-range';
            const displayAxis = buildSpectrumDisplayAxis(state);
            const values = displayAxis.values;
            const fallbackSize = state.spectrumValues?.length || 0;
            const firstValue = values?.length ? values[0] : Number.NaN;
            const lastValue = values?.length ? values[values.length - 1] : Number.NaN;
            const hasAxisValues = Number.isFinite(firstValue) && Number.isFinite(lastValue);

            const minInput = document.createElement('input');
            minInput.className = 'cube-number-input cube-spectrum-axis-bound';
            minInput.type = 'number';
            minInput.step = 'any';
            minInput.disabled = !hasAxisValues && fallbackSize <= 0;
            minInput.value = state.spectrumAxisRange ? formatAxisInputValue(state.spectrumAxisRange.min) : '';

            const maxInput = document.createElement('input');
            maxInput.className = 'cube-number-input cube-spectrum-axis-bound';
            maxInput.type = 'number';
            maxInput.step = 'any';
            maxInput.disabled = !hasAxisValues && fallbackSize <= 0;
            maxInput.value = state.spectrumAxisRange ? formatAxisInputValue(state.spectrumAxisRange.max) : '';

            const updateRange = () => {
                const rawMin = Number(minInput.value);
                const rawMax = Number(maxInput.value);
                if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax)) {
                    return;
                }
                state.spectrumAxisRange = {
                    min: Math.min(rawMin, rawMax),
                    max: Math.max(rawMin, rawMax),
                };
                state.spectrumAxisRangeUserSet = true;
                minInput.value = formatAxisInputValue(state.spectrumAxisRange.min);
                maxInput.value = formatAxisInputValue(state.spectrumAxisRange.max);
                state.spectrumHoverIndex = null;
                this._renderSpectrumHoverReadout(state);
                this._drawSpectrum();
            };
            minInput.addEventListener('change', updateRange);
            maxInput.addEventListener('change', updateRange);

            controls.append(
                createLabeledControl('Min', minInput),
                createLabeledControl('Max', maxInput),
            );
            return controls;
        }

        _updateSpectrumHover(event) {
            const state = this._getSelectedCubeState();
            if (!state || !state.spectrumValues) {
                return;
            }
            state.spectrumHoverIndex = this._spectrumIndexFromEvent(event, state);
            this._renderSpectrumHoverReadout(state);
            this._drawSpectrum();
        }

        _renderSpectrumHoverReadout(state) {
            if (!this.spectrumHoverReadout) {
                return;
            }
            if (!state || typeof state.spectrumHoverIndex !== 'number') {
                this.spectrumHoverReadout.textContent = '';
                return;
            }
            const displayAxis = buildSpectrumDisplayAxis(state);
            this.spectrumHoverReadout.textContent = `${displayAxis.symbol} ${formatSpectrumDisplayValue(displayAxis, state.spectrumHoverIndex, true)} • slice ID ${state.spectrumHoverIndex}`;
        }

        _hideSpectrumPanel() {
            this.spectrumPanel.classList.add('hidden');
            this.spectrumToolbar.innerHTML = '';
            this._clearSpectrumCanvas();
        }

        _scheduleSpectrumPreview(hdu, state, immediate) {
            window.clearTimeout(state.spectrumDebounceHandle);
            const request = () => {
                if (this.selectedIndex !== hdu.index) {
                    return;
                }
                void this._requestSpectrumPreview(hdu, state);
            };
            if (immediate) {
                request();
                return;
            }
            state.spectrumDebounceHandle = window.setTimeout(request, 80);
        }

        async _requestSpectrumPreview(hdu, state) {
            this._sanitizeCubeState(hdu, state);
            if (!state.spectrumCursor) {
                state.spectrumValues = null;
                state.spectrumLoading = false;
                this._drawSpectrum();
                return;
            }

            const requestToken = ++state.spectrumRequestToken;
            state.spectrumLoading = true;
            state.spectrumError = null;
            this._renderSpectrumPanel(hdu, state);
            try {
                const result = await this.rpc.request('getSpectrumPreview', this._buildSpectrumRequest(hdu, state));
                if (this.selectedIndex !== hdu.index || state.spectrumRequestToken !== requestToken) {
                    return;
                }
                state.spectrumValues = new Float32Array(result.values);
                state.spectrumAxis = result.axisMeta || resolveAxisMetadata(hdu, result.axis);
                state.spectrumAxisValues = result.axisValues
                    ? new Float64Array(result.axisValues)
                    : buildFallbackAxisValues(state.spectrumValues.length);
                state.spectrumFrame = normalizeSpectrumFrame(state.spectrumFrame, state.spectrumAxis);
                if (!state.spectrumAxisRangeUserSet) {
                    state.spectrumAxisRange = defaultSpectrumAxisRange(buildSpectrumDisplayAxis(state).values);
                }
                state.spectrumSampleCount = result.sampleCount || 0;
                state.spectrumLoading = false;
                state.spectrumError = null;
                this._renderSpectrumPanel(hdu, state);
            } catch (error) {
                if (this.selectedIndex !== hdu.index || state.spectrumRequestToken !== requestToken) {
                    return;
                }
                state.spectrumValues = null;
                state.spectrumLoading = false;
                state.spectrumError = error instanceof Error ? error.message : String(error);
                this._renderSpectrumPanel(hdu, state);
            }
        }

        _buildSpectrumRequest(hdu, state) {
            this._sanitizeCubeState(hdu, state);
            const slices = {};
            Object.keys(state.slices).forEach((axisKey) => {
                const axis = Number(axisKey);
                if (axis !== state.xAxis && axis !== state.yAxis && axis !== state.spectralAxis && axis !== state.collapse?.axis) {
                    slices[axis] = state.slices[axis];
                }
            });
            return {
                hduIndex: hdu.index,
                xAxis: state.xAxis,
                yAxis: state.yAxis,
                spectralAxis: state.spectralAxis,
                x: state.spectrumCursor.x,
                y: state.spectrumCursor.y,
                radius: state.spectrumRadius,
                slices,
            };
        }

        _setSpectrumSlice(hdu, state, index) {
            const size = this._getSpectrumSliceCount(hdu, state);
            const nextIndex = clampInteger(index, 0, Math.max(0, size - 1));
            state.spectrumSelection = null;
            state.collapse = state.collapse?.axis === state.spectralAxis ? null : state.collapse;
            state.slices[state.spectralAxis] = nextIndex;
            this._sanitizeCubeState(hdu, state);
            this._renderSpectrumPanel(hdu, state);
            this._scheduleCubeImageRefresh(hdu, true);
        }

        _getSpectrumSliceCount(hdu, state) {
            return state.spectrumValues?.length
                || state.spectrumAxisValues?.length
                || hdu.dimensions[state.spectralAxis]
                || 1;
        }

        _getCurrentSpectrumSliceIndex(hdu, state) {
            const size = this._getSpectrumSliceCount(hdu, state);
            if (typeof state.slices[state.spectralAxis] === 'number') {
                return clampInteger(state.slices[state.spectralAxis], 0, Math.max(0, size - 1));
            }
            if (state.collapse?.axis === state.spectralAxis) {
                return clampInteger(Math.round((state.collapse.start + state.collapse.end) / 2), 0, Math.max(0, size - 1));
            }
            return 0;
        }

        _drawSpectrum() {
            const state = this._getSelectedCubeState();
            if (!state || this.spectrumPanel.classList.contains('hidden')) {
                return;
            }
            const canvas = this.spectrumCanvas;
            const context = canvas.getContext?.('2d');
            if (!context) {
                return;
            }

            const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
            const cssWidth = Math.max(1, Math.floor(canvas.clientWidth || rect?.width || 600));
            const cssHeight = Math.max(1, Math.floor(canvas.clientHeight || rect?.height || 140));
            const ratio = Math.max(1, window.devicePixelRatio || 1);
            if (canvas.width !== Math.floor(cssWidth * ratio) || canvas.height !== Math.floor(cssHeight * ratio)) {
                canvas.width = Math.floor(cssWidth * ratio);
                canvas.height = Math.floor(cssHeight * ratio);
            }
            context.setTransform?.(ratio, 0, 0, ratio, 0, 0);

            const colors = getThemeColors();
            context.clearRect(0, 0, cssWidth, cssHeight);
            context.fillStyle = colors.background;
            context.fillRect(0, 0, cssWidth, cssHeight);

            const values = state.spectrumValues;
            const displayAxis = buildSpectrumDisplayAxis(state);
            const axisValues = displayAxis.values;
            const left = 58;
            const right = 18;
            const top = 16;
            const bottom = 42;
            const plotWidth = Math.max(1, cssWidth - left - right);
            const plotHeight = Math.max(1, cssHeight - top - bottom);
            const baselineY = top + plotHeight;

            context.strokeStyle = colors.border;
            context.lineWidth = 1;
            context.beginPath();
            context.moveTo(left, top);
            context.lineTo(left, baselineY);
            context.lineTo(left + plotWidth, baselineY);
            context.stroke();

            if (!values || !values.length) {
                context.fillStyle = colors.description;
                context.font = '12px sans-serif';
                context.fillText(state.spectrumLoading ? 'Loading spectrum...' : 'No spectrum', left + 8, top + 18);
                return;
            }

            const visibleRange = getSpectrumVisibleIndexRange(axisValues, state.spectrumAxisRange, values.length);
            const visibleStart = visibleRange.start;
            const visibleEnd = visibleRange.end;
            const visibleCount = visibleEnd - visibleStart + 1;
            let minimum = Infinity;
            let maximum = -Infinity;
            for (let index = visibleStart; index <= visibleEnd; index += 1) {
                const value = values[index];
                if (!Number.isFinite(value)) {
                    continue;
                }
                minimum = Math.min(minimum, value);
                maximum = Math.max(maximum, value);
            }
            if (!Number.isFinite(minimum) || !Number.isFinite(maximum)) {
                context.fillStyle = colors.description;
                context.font = '12px sans-serif';
                context.fillText('No finite values', left + 8, top + 18);
                return;
            }
            if (minimum === maximum) {
                minimum -= 0.5;
                maximum += 0.5;
            }
            if (minimum > 0) {
                minimum = 0;
            }
            if (maximum < 0) {
                maximum = 0;
            }

            const xForEdge = (edgeIndex) => left + (edgeIndex / visibleCount) * plotWidth;
            const xForIndex = (index) => left + ((index - visibleStart + 0.5) / visibleCount) * plotWidth;
            const yForValue = (value) => top + plotHeight - ((value - minimum) / (maximum - minimum)) * plotHeight;
            const drawBand = (start, end, color) => {
                const clippedStart = clampInteger(Math.max(start, visibleStart), visibleStart, visibleEnd);
                const clippedEnd = clampInteger(Math.min(end, visibleEnd), visibleStart, visibleEnd);
                if (clippedStart > clippedEnd || end < visibleStart || start > visibleEnd) {
                    return;
                }
                const startX = xForEdge(clippedStart - visibleStart);
                const endX = xForEdge(clippedEnd - visibleStart + 1);
                context.fillStyle = color;
                context.fillRect(Math.min(startX, endX), top, Math.max(2, Math.abs(endX - startX)), plotHeight);
            };

            if (state.collapse?.axis === state.spectralAxis) {
                drawBand(state.collapse.start, state.collapse.end, colors.selection);
            }
            if (state.spectrumSelection) {
                drawBand(state.spectrumSelection.start, state.spectrumSelection.end, colors.activeSelection);
            } else if (state.slices[state.spectralAxis] !== undefined) {
                const sliceIndex = state.slices[state.spectralAxis];
                if (sliceIndex >= visibleStart && sliceIndex <= visibleEnd) {
                    const markerX = xForIndex(sliceIndex);
                    context.fillStyle = colors.selection;
                    context.fillRect(markerX - 1, top, 2, plotHeight);
                }
            }
            if (typeof state.spectrumHoverIndex === 'number' && state.spectrumHoverIndex >= visibleStart && state.spectrumHoverIndex <= visibleEnd) {
                const markerX = xForIndex(state.spectrumHoverIndex);
                context.fillStyle = colors.activeSelection;
                context.fillRect(markerX - 1, top, 2, plotHeight);
            }

            const yTicks = [minimum, (minimum + maximum) / 2, maximum];
            context.fillStyle = colors.description;
            context.strokeStyle = colors.border;
            context.lineWidth = 1;
            context.font = '11px sans-serif';
            yTicks.forEach((tick) => {
                const y = yForValue(tick);
                context.beginPath();
                context.moveTo(left - 4, y);
                context.lineTo(left + plotWidth, y);
                context.stroke();
                context.fillText(formatCompactNumber(tick), 4, y + 3);
            });

            const tickCount = Math.min(4, visibleCount);
            const usedTickIndexes = new Set();
            for (let tick = 0; tick < tickCount; tick += 1) {
                const index = visibleStart + (tickCount === 1 ? 0 : Math.round((tick / (tickCount - 1)) * (visibleCount - 1)));
                if (usedTickIndexes.has(index)) {
                    continue;
                }
                usedTickIndexes.add(index);
                const x = xForIndex(index);
                context.beginPath();
                context.moveTo(x, baselineY);
                context.lineTo(x, baselineY + 5);
                context.stroke();
                context.fillText(formatSpectrumAxisNumber(axisValues[index]), x - 24, baselineY + 18);
            }

            context.strokeStyle = colors.foreground;
            context.lineWidth = 1.5;
            context.beginPath();
            context.moveTo(xForEdge(0), baselineY);
            for (let index = visibleStart; index <= visibleEnd; index += 1) {
                const value = values[index];
                const edgeIndex = index - visibleStart;
                if (!Number.isFinite(value)) {
                    context.lineTo(xForEdge(edgeIndex), baselineY);
                    context.lineTo(xForEdge(edgeIndex + 1), baselineY);
                    continue;
                }
                const y = yForValue(value);
                context.lineTo(xForEdge(edgeIndex), y);
                context.lineTo(xForEdge(edgeIndex + 1), y);
            }
            context.lineTo(xForEdge(visibleCount), baselineY);
            context.stroke();

            context.fillStyle = colors.description;
            context.font = '11px sans-serif';
            context.fillText(spectrumDisplayTitle(displayAxis), left + Math.max(0, plotWidth / 2 - 52), cssHeight - 7);
            context.save();
            context.translate(12, top + plotHeight / 2 + 18);
            context.rotate(-Math.PI / 2);
            context.fillText('Flux', 0, 0);
            context.restore();
        }

        _formatSpectrumAxisValue(state, index) {
            const displayAxis = buildSpectrumDisplayAxis(state);
            return formatSpectrumDisplayValue(displayAxis, index, false);
        }

        _clearSpectrumCanvas() {
            const context = this.spectrumCanvas.getContext?.('2d');
            if (!context) {
                return;
            }
            context.clearRect(0, 0, this.spectrumCanvas.width || 0, this.spectrumCanvas.height || 0);
        }

        _spectrumIndexFromEvent(event, state) {
            const values = state.spectrumValues;
            const size = values?.length || 1;
            const axisValues = buildSpectrumDisplayAxis(state).values;
            const visibleRange = getSpectrumVisibleIndexRange(axisValues, state.spectrumAxisRange, size);
            const visibleCount = visibleRange.end - visibleRange.start + 1;
            const rect = this.spectrumCanvas.getBoundingClientRect ? this.spectrumCanvas.getBoundingClientRect() : { left: 0, width: this.spectrumCanvas.clientWidth || 1 };
            const left = 58;
            const right = 18;
            const plotWidth = Math.max(1, rect.width - left - right);
            const offset = event.clientX - rect.left - left;
            return visibleRange.start + clampInteger((offset / plotWidth) * visibleCount - 0.5, 0, Math.max(0, visibleCount - 1));
        }

        _hideCubeControls() {
            this.cubeControlsHost.classList.add('hidden');
            this.cubeControlsHost.innerHTML = '';
        }

        _hideAllDataPanes() {
            this.dataPlaceholder.classList.add('hidden');
            this.imagePane.classList.add('hidden');
            this.imagePreview.clear();
            this._hideCubeControls();
            this._hideSpectrumPanel();
            this.tablePane.classList.add('hidden');
        }

        _showPlaceholder(text, retry) {
            this._hideAllDataPanes();
            // Setting textContent first clears any previous retry button.
            this.dataPlaceholder.textContent = text;
            if (typeof retry === 'function') {
                const retryButton = createActionButton('Retry', () => retry());
                retryButton.classList.add('placeholder-retry');
                this.dataPlaceholder.appendChild(retryButton);
            }
            this.dataPlaceholder.classList.remove('hidden');
        }

        _showImagePane(message) {
            this.dataPlaceholder.classList.add('hidden');
            this.tablePane.classList.add('hidden');
            this.imagePane.classList.remove('hidden');
            this.imagePreview.setLoading(message);
        }

        _setHeaderPlaceholder(text) {
            this.rightContainer.innerHTML = '';
            const placeholder = document.createElement('div');
            placeholder.className = 'placeholder header-placeholder';
            placeholder.textContent = text;
            this.rightContainer.appendChild(placeholder);
        }

        _getOrCreateTableState(index) {
            let state = this.tableStates.get(index);
            if (!state) {
                state = {
                    page: 0,
                    pageSize: this.config.defaultTablePageSize,
                    filterTerm: '',
                    searchInputValue: '',
                    searchDebounceHandle: 0,
                    sort: null,
                    requestToken: 0,
                    rows: [],
                    totalRows: 0,
                    totalMatchedRows: 0,
                    meta: null,
                };
                this.tableStates.set(index, state);
            }
            return state;
        }

        _getOrCreateCubeState(hdu) {
            let state = this.cubeStates.get(hdu.index);
            if (!state) {
                const [xAxis, yAxis] = chooseDefaultDisplayAxes(hdu);
                state = {
                    xAxis,
                    yAxis,
                    spectralAxis: chooseDefaultSpectralAxis(hdu, xAxis, yAxis),
                    slices: {},
                    collapse: null,
                    debounceHandle: 0,
                    requestToken: 0,
                    spectrumRadius: 0,
                    spectrumLocked: false,
                    spectrumCursor: null,
                    spectrumValues: null,
                    spectrumAxisValues: null,
                    spectrumAxisRange: null,
                    spectrumAxisRangeUserSet: false,
                    spectrumHoverIndex: null,
                    spectrumAxis: null,
                    spectrumFrame: null,
                    spectrumSampleCount: 0,
                    spectrumRequestToken: 0,
                    spectrumDebounceHandle: 0,
                    spectrumSelection: null,
                    spectrumLoading: false,
                    spectrumError: null,
                };
                this.cubeStates.set(hdu.index, state);
                this._sanitizeCubeState(hdu, state);
            }
            return state;
        }

        async _ensureHeaderCards(index) {
            if (this.headerCardsCache.has(index)) {
                return this.headerCardsCache.get(index);
            }
            if (this.headerCardsPromises.has(index)) {
                return this.headerCardsPromises.get(index);
            }

            const promise = this.rpc.request('getHeaderCards', { hduIndex: index })
                .then((cards) => {
                    this.headerCardsCache.set(index, cards);
                    this.headerCardsPromises.delete(index);
                    return cards;
                })
                .catch((error) => {
                    this.headerCardsPromises.delete(index);
                    throw error;
                });

            this.headerCardsPromises.set(index, promise);
            return promise;
        }

        async _ensureTableMeta(index) {
            const state = this._getOrCreateTableState(index);
            if (state.meta) {
                return state.meta;
            }
            const meta = await this.rpc.request('getTableMeta', { hduIndex: index });
            state.meta = meta;
            state.totalRows = meta.totalRows;
            state.totalMatchedRows = meta.totalRows;
            return meta;
        }

        async _ensureImagePayload(index, request = {}) {
            const cacheKey = buildImageKey(index, request);
            if (this.imagePayloadCache.has(cacheKey)) {
                return this.imagePayloadCache.get(cacheKey);
            }
            if (this.imagePayloadPromises.has(cacheKey)) {
                return this.imagePayloadPromises.get(cacheKey);
            }

            const promise = this.rpc.request('getImagePreview', { hduIndex: index, ...request })
                .then((result) => {
                    const payload = {
                        key: cacheKey,
                        width: result.width,
                        height: result.height,
                        pixels: new Float32Array(result.pixels),
                        scaleModes: result.scaleModes,
                        defaultScaleMode: result.defaultScaleMode,
                        defaultStretch: result.defaultStretch,
                        wcs: result.wcs,
                        displayAxes: result.displayAxes,
                        sliceAxes: result.sliceAxes || [],
                        collapse: result.collapse || null,
                    };
                    this._cacheImagePayload(cacheKey, payload);
                    this.imagePayloadPromises.delete(cacheKey);
                    return payload;
                })
                .catch((error) => {
                    this.imagePayloadPromises.delete(cacheKey);
                    throw error;
                });

            this.imagePayloadPromises.set(cacheKey, promise);
            return promise;
        }

        _cacheImagePayload(cacheKey, payload) {
            if (this.imagePayloadCache.has(cacheKey)) {
                this.imagePayloadCache.delete(cacheKey);
            }
            this.imagePayloadCache.set(cacheKey, payload);
            while (this.imagePayloadCache.size > 6) {
                const oldestKey = this.imagePayloadCache.keys().next().value;
                this.imagePayloadCache.delete(oldestKey);
            }
        }
    }

    function appendHighlightedLine(parent, text, term) {
        const content = text || '';
        if (!term) {
            parent.appendChild(document.createTextNode(content));
            return;
        }
        const lower = content.toLowerCase();
        let lastIndex = 0;
        let matchIndex = lower.indexOf(term);
        while (matchIndex !== -1) {
            if (matchIndex > lastIndex) {
                parent.appendChild(document.createTextNode(content.slice(lastIndex, matchIndex)));
            }
            const mark = document.createElement('mark');
            mark.textContent = content.slice(matchIndex, matchIndex + term.length);
            parent.appendChild(mark);
            lastIndex = matchIndex + term.length;
            matchIndex = lower.indexOf(term, lastIndex);
        }
        if (lastIndex < content.length) {
            parent.appendChild(document.createTextNode(content.slice(lastIndex)));
        }
        if (!content.length) {
            parent.appendChild(document.createTextNode('\u00A0'));
        }
    }

    function createActionButton(label, handler) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'action-button';
        button.textContent = label;
        button.addEventListener('click', () => {
            void handler();
        });
        return button;
    }

    function createAxisSelect(axes, selectedIndex) {
        const select = document.createElement('select');
        select.className = 'image-toolbar-select cube-axis-select';
        axes.forEach((axis) => {
            const option = document.createElement('option');
            option.value = String(axis.index);
            option.textContent = axisDisplayName(axis);
            option.selected = axis.index === selectedIndex;
            select.appendChild(option);
        });
        return select;
    }

    function createLabeledControl(labelText, control) {
        const label = document.createElement('label');
        label.className = 'image-toolbar-label cube-field';
        const text = document.createElement('span');
        text.className = 'image-toolbar-label-text';
        text.textContent = labelText;
        label.append(text, control);
        return label;
    }

    function createRangeInput(size, value) {
        const input = document.createElement('input');
        input.className = 'cube-range-input';
        input.type = 'range';
        input.min = '0';
        input.max = String(size - 1);
        input.step = '1';
        input.value = String(value);
        return input;
    }

    function createNumberInput(size, value) {
        const input = document.createElement('input');
        input.className = 'cube-number-input';
        input.type = 'number';
        input.min = '0';
        input.max = String(size - 1);
        input.step = '1';
        input.value = String(value);
        return input;
    }

    function isCubeHdu(hdu) {
        const activeAxes = getActiveAxes(hdu);
        return hdu.kind === 'image' && activeAxes.length >= 3 && activeAxes.length <= 4;
    }

    function getDataHdus(manifest) {
        return manifest.hdus.filter((hdu) => hdu.hasData);
    }

    // Tile-compressed images live in a BINTABLE whose own NAXIS describes the tile table, not the
    // picture. Report the real image shape from the Z* keywords instead.
    function formatHduDimensions(hdu) {
        if (hdu.compressedImage && hdu.compressedImage.dimensions.length) {
            return hdu.compressedImage.dimensions.join('x');
        }
        return hdu.dimensions.length ? hdu.dimensions.join('x') : '-';
    }

    function getAxes(hdu) {
        if (Array.isArray(hdu.axes) && hdu.axes.length) {
            return hdu.axes;
        }
        return hdu.dimensions.map((size, index) => ({
            index,
            fitsIndex: index + 1,
            size,
            label: `NAXIS${index + 1}`,
        }));
    }

    function getActiveAxes(hdu) {
        return getAxes(hdu).filter((axis) => axis.size > 1);
    }

    function chooseDefaultDisplayAxes(hdu) {
        const axes = getActiveAxes(hdu);
        const raAxis = axes.find((axis) => typeof axis.ctype === 'string' && axis.ctype.toUpperCase().startsWith('RA'));
        const decAxis = axes.find((axis) => typeof axis.ctype === 'string' && axis.ctype.toUpperCase().startsWith('DEC'));
        if (raAxis && decAxis && raAxis.index !== decAxis.index) {
            return [raAxis.index, decAxis.index];
        }
        const spatialAxes = axes.filter((axis) => !isSpectralAxisCtype(axis.ctype));
        if (spatialAxes.length >= 2) {
            return [spatialAxes[0].index, spatialAxes[1].index];
        }
        return [axes[0]?.index ?? 0, axes[1]?.index ?? 1];
    }

    function chooseDefaultSpectralAxis(hdu, xAxis, yAxis) {
        const axes = getActiveAxes(hdu).filter((axis) => axis.index !== xAxis && axis.index !== yAxis);
        const spectralAxis = axes.find((axis) => isSpectralAxisCtype(axis.ctype));
        return (spectralAxis || axes[0] || getActiveAxes(hdu)[0])?.index ?? 0;
    }

    function isSpectralAxisCtype(ctype) {
        if (typeof ctype !== 'string') {
            return false;
        }
        const normalized = ctype.trim().toUpperCase();
        return ['FREQ', 'VRAD', 'VELO', 'VOPT', 'WAVE', 'AWAV', 'ENER', 'WAVN'].some((prefix) => normalized.startsWith(prefix));
    }

    function axisDisplayName(axis) {
        if (axis.label) {
            return `${axis.label} (${axis.size})`;
        }
        return `NAXIS${axis.fitsIndex || axis.index + 1} (${axis.size})`;
    }

    function spectrumAxisTitle(axis) {
        if (!axis) {
            return 'Spectrum';
        }
        const ctype = axis.ctype || axis.label || `NAXIS${axis.fitsIndex || axis.index + 1}`;
        return axis.cunit ? `${ctype} [${axis.cunit}]` : ctype;
    }

    function buildSpectrumDisplayAxis(state) {
        const size = state.spectrumValues?.length || state.spectrumAxisValues?.length || 0;
        const rawValues = state.spectrumAxisValues && state.spectrumAxisValues.length === size
            ? state.spectrumAxisValues
            : buildFallbackAxisValues(size);
        const axis = state.spectrumAxis;
        const frame = normalizeSpectrumFrame(state.spectrumFrame, axis);
        const baseValues = convertSpectrumAxisValues(rawValues, axis, frame);
        const unit = chooseSpectrumDisplayUnit(frame, baseValues, axis);
        const values = new Float64Array(baseValues.length);
        for (let index = 0; index < baseValues.length; index += 1) {
            values[index] = Number.isFinite(baseValues[index])
                ? baseValues[index] / unit.factor
                : Number.NaN;
        }
        return {
            frame,
            values,
            unitLabel: unit.label,
            title: spectrumFrameTitle(frame, axis),
            symbol: spectrumFrameSymbol(frame),
        };
    }

    function getSpectrumFrameOptions(axis) {
        const kind = getSpectrumAxisKind(axis);
        if (kind === 'frequency' || kind === 'wavelength') {
            return ['frequency', 'wavelength'];
        }
        return ['native'];
    }

    function normalizeSpectrumFrame(frame, axis) {
        const options = getSpectrumFrameOptions(axis);
        return options.includes(frame) ? frame : options[0];
    }

    function getSpectrumAxisKind(axis) {
        const ctype = String(axis?.ctype || axis?.label || '').trim().toUpperCase();
        const cunit = normalizeUnit(axis?.cunit);
        if (ctype.startsWith('FREQ') || isFrequencyUnit(cunit)) {
            return 'frequency';
        }
        if (ctype.startsWith('WAVE') || ctype.startsWith('AWAV') || isLengthUnit(cunit)) {
            return 'wavelength';
        }
        if (ctype.startsWith('VELO') || ctype.startsWith('VRAD') || ctype.startsWith('VOPT')) {
            return 'velocity';
        }
        return 'native';
    }

    function convertSpectrumAxisValues(rawValues, axis, frame) {
        const values = new Float64Array(rawValues.length);
        const nativeKind = getSpectrumAxisKind(axis);
        for (let index = 0; index < rawValues.length; index += 1) {
            const rawValue = rawValues[index];
            if (!Number.isFinite(rawValue)) {
                values[index] = Number.NaN;
                continue;
            }
            if (frame === 'frequency') {
                if (nativeKind === 'frequency') {
                    values[index] = rawValue * frequencyUnitFactor(axis?.cunit);
                } else if (nativeKind === 'wavelength') {
                    const meters = rawValue * lengthUnitFactor(axis?.cunit);
                    values[index] = meters > 0 ? SPEED_OF_LIGHT_M_PER_S / meters : Number.NaN;
                } else {
                    values[index] = rawValue;
                }
                continue;
            }
            if (frame === 'wavelength') {
                if (nativeKind === 'wavelength') {
                    values[index] = rawValue * lengthUnitFactor(axis?.cunit);
                } else if (nativeKind === 'frequency') {
                    const hertz = rawValue * frequencyUnitFactor(axis?.cunit);
                    values[index] = hertz > 0 ? SPEED_OF_LIGHT_M_PER_S / hertz : Number.NaN;
                } else {
                    values[index] = rawValue;
                }
                continue;
            }
            values[index] = rawValue;
        }
        return values;
    }

    function chooseSpectrumDisplayUnit(frame, values, axis) {
        if (frame === 'frequency') {
            return chooseUnitByMagnitude(values, [
                { label: 'THz', factor: 1e12 },
                { label: 'GHz', factor: 1e9 },
                { label: 'MHz', factor: 1e6 },
                { label: 'kHz', factor: 1e3 },
                { label: 'Hz', factor: 1 },
            ]);
        }
        if (frame === 'wavelength') {
            return chooseUnitByMagnitude(values, [
                { label: 'm', factor: 1 },
                { label: 'mm', factor: 1e-3 },
                { label: 'um', factor: 1e-6 },
                { label: 'AA', factor: 1e-10 },
            ]);
        }
        if (getSpectrumAxisKind(axis) === 'velocity') {
            const baseUnit = normalizeUnit(axis?.cunit);
            if (baseUnit === 'm/s' || baseUnit === 'ms-1' || baseUnit === 'm s-1') {
                return chooseUnitByMagnitude(values, [
                    { label: 'km/s', factor: 1000 },
                    { label: 'm/s', factor: 1 },
                ]);
            }
        }
        return { label: axis?.cunit || 'pixel', factor: 1 };
    }

    function chooseUnitByMagnitude(values, units) {
        const representative = representativeAbsValue(values);
        if (!Number.isFinite(representative) || representative <= 0) {
            return units[units.length - 1];
        }
        return units.find((unit) => representative / unit.factor >= 1) || units[units.length - 1];
    }

    function representativeAbsValue(values) {
        const finiteValues = [];
        for (const value of values) {
            if (Number.isFinite(value) && value !== 0) {
                finiteValues.push(Math.abs(value));
            }
        }
        if (!finiteValues.length) {
            return Number.NaN;
        }
        finiteValues.sort((left, right) => left - right);
        return finiteValues[Math.floor(finiteValues.length / 2)];
    }

    function spectrumDisplayTitle(displayAxis) {
        return displayAxis.unitLabel
            ? `${displayAxis.title} [${displayAxis.unitLabel}]`
            : displayAxis.title;
    }

    function spectrumFrameTitle(frame, axis) {
        if (frame === 'frequency') {
            return 'Frequency';
        }
        if (frame === 'wavelength') {
            return 'Wavelength';
        }
        return axis?.ctype || axis?.label || 'Spectrum';
    }

    function spectrumFrameSymbol(frame) {
        if (frame === 'frequency') {
            return 'ν';
        }
        if (frame === 'wavelength') {
            return 'λ';
        }
        return 'x';
    }

    function formatSpectrumDisplayValue(displayAxis, index, includeUnit) {
        const values = displayAxis.values;
        const formatted = values && values.length && Number.isFinite(values[index])
            ? formatSpectrumAxisNumber(values[index])
            : String(index);
        return includeUnit && displayAxis.unitLabel
            ? `${formatted} ${displayAxis.unitLabel}`
            : formatted;
    }

    function formatSpectrumAxisNumber(value) {
        if (!Number.isFinite(value)) {
            return 'NaN';
        }
        return value.toFixed(2);
    }

    function normalizeUnit(unit) {
        return String(unit || '').trim().toLowerCase()
            .replace(/µ/g, 'u')
            .replace(/μ/g, 'u')
            .replace(/\s+/g, ' ');
    }

    function isFrequencyUnit(unit) {
        return ['hz', 'khz', 'mhz', 'ghz', 'thz'].includes(unit);
    }

    function isLengthUnit(unit) {
        return ['m', 'meter', 'meters', 'mm', 'um', 'micron', 'microns', 'micrometer', 'micrometers', 'nm', 'aa', 'a', 'angstrom', 'angstroms'].includes(unit);
    }

    function frequencyUnitFactor(unit) {
        switch (normalizeUnit(unit)) {
            case 'thz': return 1e12;
            case 'ghz': return 1e9;
            case 'mhz': return 1e6;
            case 'khz': return 1e3;
            default: return 1;
        }
    }

    function lengthUnitFactor(unit) {
        switch (normalizeUnit(unit)) {
            case 'mm': return 1e-3;
            case 'um':
            case 'micron':
            case 'microns':
            case 'micrometer':
            case 'micrometers':
                return 1e-6;
            case 'nm': return 1e-9;
            case 'aa':
            case 'a':
            case 'angstrom':
            case 'angstroms':
                return 1e-10;
            default: return 1;
        }
    }

    function buildFallbackAxisValues(size) {
        const values = new Float64Array(Math.max(0, size));
        for (let index = 0; index < values.length; index += 1) {
            values[index] = index;
        }
        return values;
    }

    function defaultSpectrumAxisRange(values) {
        if (!values || !values.length) {
            return null;
        }
        const first = values[0];
        const last = values[values.length - 1];
        if (!Number.isFinite(first) || !Number.isFinite(last)) {
            return null;
        }
        return {
            min: Math.min(first, last),
            max: Math.max(first, last),
        };
    }

    function getSpectrumVisibleIndexRange(axisValues, range, size) {
        const lastIndex = Math.max(0, size - 1);
        if (!range || !axisValues || !axisValues.length || !Number.isFinite(range.min) || !Number.isFinite(range.max)) {
            return { start: 0, end: lastIndex };
        }
        let start = -1;
        let end = -1;
        const minimum = Math.min(range.min, range.max);
        const maximum = Math.max(range.min, range.max);
        for (let index = 0; index < size; index += 1) {
            const value = axisValues[index];
            if (Number.isFinite(value) && value >= minimum && value <= maximum) {
                if (start === -1) {
                    start = index;
                }
                end = index;
            }
        }
        if (start === -1) {
            return { start: 0, end: lastIndex };
        }
        return { start, end };
    }

    function formatAxisInputValue(value) {
        if (!Number.isFinite(value)) {
            return '';
        }
        return formatSpectrumAxisNumber(value);
    }

    function resolveAxisMetadata(hdu, axis) {
        if (axis && typeof axis === 'object') {
            return axis;
        }
        if (typeof axis !== 'number' || !Number.isInteger(axis)) {
            return null;
        }
        return getAxes(hdu).find((candidate) => candidate.index === axis) || {
            index: axis,
            fitsIndex: axis + 1,
            size: hdu.dimensions[axis],
            label: `NAXIS${axis + 1}`,
        };
    }

    function clampInteger(value, minimum, maximum) {
        const numeric = Number.isFinite(value) ? Math.round(value) : minimum;
        return Math.min(maximum, Math.max(minimum, numeric));
    }

    function isEditableTarget(target) {
        if (!target || typeof target.tagName !== 'string') {
            return false;
        }
        const tagName = target.tagName.toUpperCase();
        return tagName === 'INPUT' || tagName === 'SELECT' || tagName === 'TEXTAREA' || target.isContentEditable === true;
    }

    function getThemeColors() {
        const style = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(document.body) : null;
        const read = (name, fallback) => {
            const value = style?.getPropertyValue(name)?.trim();
            return value || fallback;
        };
        return {
            background: read('--vscode-editor-background', '#1e1e1e'),
            foreground: read('--vscode-editor-foreground', '#d4d4d4'),
            description: read('--vscode-descriptionForeground', '#9da3ad'),
            border: read('--vscode-editorWidget-border', '#454545'),
            selection: read('--vscode-editor-selectionBackground', 'rgba(80, 120, 180, 0.35)'),
            activeSelection: read('--vscode-list-activeSelectionBackground', 'rgba(90, 140, 220, 0.35)'),
        };
    }

    function formatCompactNumber(value) {
        if (!Number.isFinite(value)) {
            return 'NaN';
        }
        const absolute = Math.abs(value);
        if ((absolute !== 0 && absolute < 0.001) || absolute >= 10000) {
            return value.toExponential(2).replace(/\.?0+e/, 'e');
        }
        return trimTrailingZeros(value.toPrecision(4));
    }

    // Only strip zeros that sit after a decimal point. A blanket /\.?0+$/ turned integers such as
    // 1000 into "1" and 1500 into "15" on the spectrum's flux axis.
    function trimTrailingZeros(text) {
        if (!text.includes('.')) {
            return text;
        }
        return text.replace(/\.?0+$/, '');
    }

    function humanFileSize(bytes) {
        if (!bytes) {
            return '0 B';
        }
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        const exponent = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
        const value = bytes / Math.pow(1024, exponent);
        return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[exponent]}`;
    }

    function buildImageKey(index, request = {}) {
        const slices = request.slices || {};
        const sliceKey = Object.keys(slices)
            .sort((left, right) => Number(left) - Number(right))
            .map((axis) => `${axis}:${slices[axis]}`)
            .join(',');
        const collapse = request.collapse
            ? `${request.collapse.axis}:${request.collapse.start}-${request.collapse.end}:${request.collapse.method}`
            : 'none';
        const xAxis = typeof request.xAxis === 'number' ? request.xAxis : 'auto';
        const yAxis = typeof request.yAxis === 'number' ? request.yAxis : 'auto';
        return `image-hdu-${index}|x=${xAxis}|y=${yAxis}|s=${sliceKey}|c=${collapse}`;
    }

    const editor = new FitsEditor();
    // Exposed for tests: the RPC timeout path has no UI trigger of its own.
    window.__fitsRpc = editor.rpc;

    window.addEventListener('message', async (event) => {
        const { type, body } = event.data || {};
        if (type === 'init') {
            await editor.init(body);
        }
    });

    vscode.postMessage({ type: 'ready' });
}());
