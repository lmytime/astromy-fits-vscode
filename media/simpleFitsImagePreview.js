(function () {
    class SimpleFitsImagePreview {
        constructor(options) {
            this.root = options.root;
            this.toolbarHost = options.toolbarHost || null;
            this.onCursorSample = typeof options.onCursorSample === 'function' ? options.onCursorSample : null;
            this.imageState = null;
            this.offscreenCanvas = document.createElement('canvas');
            this.offscreenContext = this.offscreenCanvas.getContext('2d');
            this.canvas = document.createElement('canvas');
            this.context = this.canvas.getContext('2d');
            this.devicePixelRatio = Math.max(1, window.devicePixelRatio || 1);
            this.scaleMode = 'zscale';
            this.stretchMode = 'linear';
            this.colorMap = 'gray';
            this.invertColorMap = false;
            this.zoom = 1;
            this.offsetX = 0;
            this.offsetY = 0;
            this.fitMode = true;
            this.dragState = null;
            this.cursorSample = null;
            this.lastWorld = null;
            this.apertureOverlay = null;
            this.sexagesimal = false;
            this.bayerMode = 'color';

            this._build();
            this._bindEvents();
        }

        setLoading(message) {
            this.loadingOverlay.textContent = '';
            const label = document.createElement('div');
            label.textContent = message;
            const bar = document.createElement('div');
            bar.className = 'loading-bar';
            this.loadingOverlay.append(label, bar);
            this.loadingOverlay.classList.remove('hidden');
        }

        clear(message) {
            this.imageState = null;
            this.cursorSample = null;
            this.lastWorld = null;
            this.apertureOverlay = null;
            this.primaryStatusEl.textContent = '';
            this.secondaryStatusEl.textContent = '';
            this.scaleSelect.value = 'zscale';
            this.stretchSelect.value = 'linear';
            this.colorSelect.value = 'gray';
            this.invertColorMap = false;
            this.invertButton.classList.remove('is-active');
            this.bayerMode = 'color';
            this._syncBayerControls();
            this.toolbar.classList.add('hidden');
            this._resizeCanvas();
            this._clearCanvas();
            if (message) {
                this.setLoading(message);
            } else {
                this.loadingOverlay.classList.add('hidden');
            }
        }

        setImage(payload) {
            const pixels = payload.pixels instanceof Float32Array
                ? payload.pixels
                : new Float32Array(payload.pixels);
            const previousState = this.imageState;
            const preserveView = Boolean(
                previousState &&
                previousState.width === payload.width &&
                previousState.height === payload.height
            );

            this.imageState = {
                key: payload.key,
                width: payload.width,
                height: payload.height,
                pixels,
                scaleModes: payload.scaleModes,
                wcs: payload.wcs || null,
                bunit: payload.bunit || '',
                bayer: payload.bayer || null,
                downsample: Math.max(1, payload.downsample || 1),
            };

            if (!preserveView) {
                // A demosaiced frame is a picture, not a measurement to stretch: zscale clips
                // the highlights out of it, so colour frames start at Min/Max.
                this.scaleMode = this.imageState.bayer
                    ? 'minmax'
                    : (payload.defaultScaleMode || 'zscale');
                this.stretchMode = payload.defaultStretch || 'linear';
                this.colorMap = payload.defaultColorMap || 'gray';
                this.invertColorMap = false;
                this.invertButton.classList.remove('is-active');
            } else if (!this.imageState.scaleModes[this.scaleMode]) {
                this.scaleMode = payload.defaultScaleMode || 'zscale';
            }
            if (!preserveView) {
                // Default a colour frame to colour; a mono frame never has the control at all.
                this.bayerMode = 'color';
            }
            this.scaleSelect.value = this.scaleMode;
            this.stretchSelect.value = this.stretchMode;
            this.colorSelect.value = this.colorMap;
            this.invertButton.classList.toggle('is-active', this.invertColorMap);
            this._syncBayerControls();
            this.cursorSample = null;
            this.lastWorld = null;
            this.loadingOverlay.classList.add('hidden');
            this.toolbar.classList.remove('hidden');
            this._rebuildRaster();
            if (preserveView) {
                this._render();
            } else {
                this.fitToView();
            }
            this._renderStatus();
        }

        /** True when the current frame is a Bayer mosaic and the user is viewing it in colour. */
        _isBayerColor() {
            return Boolean(this.imageState && this.imageState.bayer) && this.bayerMode === 'color';
        }

        /**
         * Bayer controls appear only for Bayer frames, and the colormap controls disappear while
         * such a frame is shown in colour, where they have nothing to act on.
         */
        _syncBayerControls() {
            const isBayer = Boolean(this.imageState && this.imageState.bayer);
            this.bayerSelect.classList.toggle('hidden', !isBayer);
            this.bayerSelect.value = this.bayerMode;

            const hideColorMap = isBayer && this.bayerMode === 'color';
            this.colorSelect.classList.toggle('hidden', hideColorMap);
            this.invertButton.classList.toggle('hidden', hideColorMap);
        }

        setApertureOverlay(overlay) {
            this.apertureOverlay = overlay || null;
            this._render();
        }

        fitToView() {
            if (!this.imageState) {
                return;
            }
            const viewportWidth = this.viewport.clientWidth;
            const viewportHeight = this.viewport.clientHeight;
            if (!viewportWidth || !viewportHeight) {
                return;
            }

            const scale = Math.min(
                viewportWidth / this.imageState.width,
                viewportHeight / this.imageState.height,
            );

            this.zoom = Math.max(scale, 0.01);
            this.offsetX = (viewportWidth - this.imageState.width * this.zoom) / 2;
            this.offsetY = (viewportHeight - this.imageState.height * this.zoom) / 2;
            this.fitMode = true;
            this._render();
            this._renderStatus();
        }

        zoomIn() {
            this._zoomBy(1.25);
        }

        zoomOut() {
            this._zoomBy(0.8);
        }

        zoomToActual() {
            if (!this.imageState) {
                return;
            }
            const viewportWidth = this.viewport.clientWidth;
            const viewportHeight = this.viewport.clientHeight;
            this.zoom = 1;
            this.offsetX = (viewportWidth - this.imageState.width) / 2;
            this.offsetY = (viewportHeight - this.imageState.height) / 2;
            this.fitMode = false;
            this._render();
            this._renderStatus();
        }

        resize() {
            if (!this.imageState) {
                this._resizeCanvas();
                this._clearCanvas();
                return;
            }
            if (this.fitMode) {
                this.fitToView();
            } else {
                this._render();
            }
        }

        _build() {
            this.root.innerHTML = '';
            if (this.toolbarHost) {
                this.toolbarHost.innerHTML = '';
            }

            this.toolbar = document.createElement('div');
            this.toolbar.className = 'image-toolbar hidden';

            const zoomGroup = document.createElement('div');
            zoomGroup.className = 'image-toolbar-group';

            this.fitButton = createToolbarButton('Fit', 'Fit the image to the viewport');
            this.oneToOneButton = createToolbarButton('100%', 'Show the image at actual size');
            this.zoomOutButton = createToolbarButton('-', 'Zoom out');
            this.zoomInButton = createToolbarButton('+', 'Zoom in');
            zoomGroup.append(this.fitButton, this.oneToOneButton, this.zoomOutButton, this.zoomInButton);

            const controlsGroup = document.createElement('div');
            controlsGroup.className = 'image-toolbar-group';

            this.scaleSelect = createToolbarSelect([
                ['zscale', 'ZScale'],
                ['pct90', '90%'],
                ['pct95', '95%'],
                ['pct99', '99%'],
                ['pct995', '99.5%'],
                ['pct999', '99.9%'],
                ['pct9995', '99.95%'],
                ['pct9999', '99.99%'],
                ['minmax', 'Min/Max'],
            ], 'Display scale limits');
            this.stretchSelect = createToolbarSelect([
                ['linear', 'Linear'],
                ['sqrt', 'Sqrt'],
                ['log', 'Log'],
                ['asinh', 'Asinh'],
            ], 'Stretch function');
            this.colorSelect = createToolbarSelect([
                ['gray', 'Gray'],
                ['viridis', 'Viridis'],
                ['plasma', 'Plasma'],
                ['inferno', 'Inferno'],
                ['magma', 'Magma'],
                ['cividis', 'Cividis'],
                ['cubehelix', 'Cubehelix'],
                ['coolwarm', 'CoolWarm'],
            ], 'Colormap');
            this.invertButton = createToolbarButton('Invert', 'Invert the colormap');

            // Only shown for colour-filter-array frames; a normal image never sees it.
            this.bayerSelect = createToolbarSelect([
                ['color', 'Bayer color'],
                ['mono', 'Mono'],
            ], 'Bayer rendering mode');
            this.bayerSelect.classList.add('image-toolbar-bayer', 'hidden');

            controlsGroup.append(
                this.scaleSelect,
                this.stretchSelect,
                this.bayerSelect,
                this.colorSelect,
                this.invertButton,
            );
            this.toolbar.append(zoomGroup, controlsGroup);

            this.viewport = document.createElement('div');
            this.viewport.className = 'image-viewport';
            this.viewport.setAttribute('tabindex', '0');
            this.viewport.setAttribute('role', 'img');
            this.viewport.setAttribute(
                'aria-label',
                'FITS image. Arrow keys pan, plus and minus zoom, F fits to view, 1 shows actual size.'
            );
            this.canvas.className = 'image-canvas';
            this.loadingOverlay = document.createElement('div');
            this.loadingOverlay.className = 'image-loading hidden';
            this.viewport.append(this.canvas, this.loadingOverlay);

            const status = document.createElement('div');
            status.className = 'image-status';
            this.primaryStatusEl = document.createElement('div');
            this.primaryStatusEl.className = 'image-status-primary';
            this.secondaryStatusEl = document.createElement('div');
            this.secondaryStatusEl.className = 'image-status-secondary';
            status.append(this.primaryStatusEl, this.secondaryStatusEl);

            if (this.toolbarHost) {
                this.toolbarHost.appendChild(this.toolbar);
            } else {
                this.root.appendChild(this.toolbar);
            }
            this.root.append(this.viewport, status);
        }

        _bindEvents() {
            this.fitButton.addEventListener('click', () => this.fitToView());
            this.oneToOneButton.addEventListener('click', () => this.zoomToActual());
            this.zoomInButton.addEventListener('click', () => this.zoomIn());
            this.zoomOutButton.addEventListener('click', () => this.zoomOut());

            this.scaleSelect.addEventListener('change', () => {
                if (!this.imageState) {
                    return;
                }
                this.scaleMode = this.scaleSelect.value;
                this._rebuildRaster();
                this._render();
                this._renderStatus();
            });

            this.stretchSelect.addEventListener('change', () => {
                if (!this.imageState) {
                    return;
                }
                this.stretchMode = this.stretchSelect.value;
                this._rebuildRaster();
                this._render();
                this._renderStatus();
            });

            this.colorSelect.addEventListener('change', () => {
                if (!this.imageState) {
                    return;
                }
                this.colorMap = this.colorSelect.value;
                this._rebuildRaster();
                this._render();
            });

            this.secondaryStatusEl.addEventListener('click', () => {
                this.sexagesimal = !this.sexagesimal;
                this._renderStatus();
            });

            this.bayerSelect.addEventListener('change', () => {
                if (!this.imageState) {
                    return;
                }
                this.bayerMode = this.bayerSelect.value;
                this._syncBayerControls();
                this._rebuildRaster();
                this._render();
            });

            this.invertButton.addEventListener('click', () => {
                if (!this.imageState) {
                    return;
                }
                this.invertColorMap = !this.invertColorMap;
                this.invertButton.classList.toggle('is-active', this.invertColorMap);
                this._rebuildRaster();
                this._render();
            });

            this.viewport.addEventListener('wheel', (event) => {
                if (!this.imageState) {
                    return;
                }
                event.preventDefault();
                const factor = event.deltaY < 0 ? 1.15 : 0.87;
                this._zoomBy(factor, event.offsetX, event.offsetY);
            }, { passive: false });

            this.viewport.addEventListener('pointerdown', (event) => {
                if (!this.imageState) {
                    return;
                }
                this.dragState = {
                    pointerId: event.pointerId,
                    startX: event.clientX,
                    startY: event.clientY,
                    offsetX: this.offsetX,
                    offsetY: this.offsetY,
                };
                this.viewport.setPointerCapture(event.pointerId);
            });

            this.viewport.addEventListener('pointermove', (event) => {
                if (this.dragState && this.dragState.pointerId === event.pointerId) {
                    this.fitMode = false;
                    this.offsetX = this.dragState.offsetX + (event.clientX - this.dragState.startX);
                    this.offsetY = this.dragState.offsetY + (event.clientY - this.dragState.startY);
                    this._render();
                }
                this._handleCursorMove(event.offsetX, event.offsetY);
            });

            const clearPointer = () => {
                this.dragState = null;
            };

            this.viewport.addEventListener('pointerup', clearPointer);
            this.viewport.addEventListener('pointercancel', clearPointer);
            this.viewport.addEventListener('pointerleave', () => {
                this.cursorSample = null;
                this.lastWorld = null;
                if (this.onCursorSample) {
                    this.onCursorSample(null);
                }
                this._renderStatus();
            });

            this.viewport.addEventListener('keydown', (event) => this._handleKeyDown(event));

            if (window.ResizeObserver) {
                this.resizeObserver = new ResizeObserver(() => this.resize());
                this.resizeObserver.observe(this.viewport);
            } else {
                window.addEventListener('resize', () => this.resize());
            }
        }

        _handleKeyDown(event) {
            if (!this.imageState || event.ctrlKey || event.metaKey || event.altKey) {
                return;
            }
            // Pan by a tenth of the viewport, or a single screen pixel with Shift held.
            const step = event.shiftKey ? 1 : Math.max(16, Math.round(this.viewport.clientWidth / 10));
            const pan = (dx, dy) => {
                this.offsetX += dx;
                this.offsetY += dy;
                this.fitMode = false;
                this._render();
                this._renderStatus();
            };

            switch (event.key) {
                case 'ArrowLeft': pan(step, 0); break;
                case 'ArrowRight': pan(-step, 0); break;
                case 'ArrowUp': pan(0, step); break;
                case 'ArrowDown': pan(0, -step); break;
                case '+':
                case '=': this.zoomIn(); break;
                case '-':
                case '_': this.zoomOut(); break;
                case '0':
                case 'f':
                case 'F': this.fitToView(); break;
                case '1': this.zoomToActual(); break;
                default: return;
            }
            event.preventDefault?.();
        }

        _handleCursorMove(offsetX, offsetY) {
            if (!this.imageState) {
                return;
            }
            const imageX = (offsetX - this.offsetX) / this.zoom;
            const imageYFromTop = (offsetY - this.offsetY) / this.zoom;
            const { pixelX, pixelY, pixelYFromTop, xCoord, yCoord } =
                toFitsCoordinates(imageX, imageYFromTop, this.imageState.height);
            // The readout is in original-image pixels even when the view is decimated.
            const sourceScale = this.imageState.downsample;

            if (
                pixelX < 0 ||
                pixelYFromTop < 0 ||
                pixelX >= this.imageState.width ||
                pixelYFromTop >= this.imageState.height
            ) {
                this.cursorSample = null;
                this.lastWorld = null;
                if (this.onCursorSample) {
                    this.onCursorSample(null);
                }
                this._renderStatus();
                return;
            }

            const pixelIndex = pixelY * this.imageState.width + pixelX;
            this.cursorSample = {
                pixelX: pixelX * sourceScale,
                pixelY: pixelY * sourceScale,
                xCoord: (xCoord - 1) * sourceScale + 1,
                yCoord: (yCoord - 1) * sourceScale + 1,
                value: this.imageState.pixels[pixelIndex],
            };
            this.lastWorld = computeWorldCoordinates(this.imageState.wcs, xCoord, yCoord);
            if (this.onCursorSample) {
                this.onCursorSample(this.cursorSample);
            }
            this._renderStatus();
        }

        _zoomBy(factor, anchorX, anchorY) {
            if (!this.imageState) {
                return;
            }

            const viewportWidth = this.viewport.clientWidth;
            const viewportHeight = this.viewport.clientHeight;
            const anchorViewportX = typeof anchorX === 'number' ? anchorX : viewportWidth / 2;
            const anchorViewportY = typeof anchorY === 'number' ? anchorY : viewportHeight / 2;

            const imageAnchorX = (anchorViewportX - this.offsetX) / this.zoom;
            const imageAnchorY = (anchorViewportY - this.offsetY) / this.zoom;
            const nextZoom = clamp(this.zoom * factor, 0.05, 64);

            this.offsetX = anchorViewportX - imageAnchorX * nextZoom;
            this.offsetY = anchorViewportY - imageAnchorY * nextZoom;
            this.zoom = nextZoom;
            this.fitMode = false;
            this._render();
            this._renderStatus();
        }

        _rebuildRaster() {
            if (!this.imageState) {
                return;
            }

            const limits = this.imageState.scaleModes[this.scaleMode] || this.imageState.scaleModes.zscale;
            const [low, high] = normalizeLimits(limits);
            const span = high - low || 1;
            const width = this.imageState.width;
            const height = this.imageState.height;
            const pixels = this.imageState.pixels;
            const imageData = new ImageData(width, height);
            const target = imageData.data;
            // Resolve the colormap once into a 256-entry lookup table. Calling sampleColorMap per
            // pixel allocated two short-lived arrays for each of up to 32 million pixels, which
            // froze the UI for seconds on every stretch/colormap/scale change.
            if (this._isBayerColor()) {
                // Superpixel output is half size in each direction; _render stretches the
                // offscreen canvas across the image extent, so a block shows as a 2x2 square and
                // pixel coordinates, WCS and overlays all stay in original image space.
                const superpixels = this._rebuildBayerRaster(low, span);
                this.offscreenCanvas.width = superpixels.width;
                this.offscreenCanvas.height = superpixels.height;
                this.offscreenContext.putImageData(superpixels, 0, 0);
                return;
            }

            const lut = buildDisplayLut(this.colorMap, this.invertColorMap, this.stretchMode);

            for (let displayY = 0; displayY < height; displayY += 1) {
                const sourceY = height - 1 - displayY;
                const sourceRow = sourceY * width;
                const targetRow = displayY * width;
                for (let x = 0; x < width; x += 1) {
                    const targetIndex = (targetRow + x) * 4;
                    const value = pixels[sourceRow + x];
                    if (!Number.isFinite(value)) {
                        // Blank pixels are left transparent so the viewport shows through. They
                        // used to render as the colormap's darkest entry, indistinguishable from
                        // the faintest real signal -- and roughly half of a typical ALMA cube
                        // plane is blank.
                        target[targetIndex + 3] = 0;
                        continue;
                    }
                    const normalized = (value - low) / span;
                    const level = normalized <= 0
                        ? 0
                        : normalized >= 1
                            ? LUT_LAST
                            : (normalized * LUT_LAST) | 0;
                    const lutIndex = level * 3;
                    target[targetIndex] = lut[lutIndex];
                    target[targetIndex + 1] = lut[lutIndex + 1];
                    target[targetIndex + 2] = lut[lutIndex + 2];
                    target[targetIndex + 3] = 255;
                }
            }

            this.offscreenCanvas.width = width;
            this.offscreenCanvas.height = height;
            this.offscreenContext.putImageData(imageData, 0, 0);
        }

        /**
         * Merge each 2x2 mosaic cell into one colour pixel: red and blue from their own sensels,
         * green from the average of the two. This is the superpixel demosaic -- it halves the
         * resolution but every output pixel is measured rather than interpolated, so there is no
         * colour fringing on sharp edges and no invented detail, which matters when the pixels
         * are the measurement.
         *
         * The mosaic is indexed in FITS array coordinates, where row 0 is the first row stored
         * and therefore the bottom of the displayed image.
         */
        _rebuildBayerRaster(low, span) {
            const { width, height, pixels, bayer } = this.imageState;
            const stretchMode = this.stretchMode;
            const offsetX = bayer.xOffset || 0;
            const offsetY = bayer.yOffset || 0;
            const pattern = BAYER_LAYOUTS[bayer.pattern] || BAYER_LAYOUTS.RGGB;

            // Channel of the pixel at FITS coordinates (x, y): 0 = red, 1 = green, 2 = blue.
            const channelAt = (x, y) => pattern[((y + offsetY) & 1) * 2 + ((x + offsetX) & 1)];
            // Blocks start on the pattern boundary so each one holds exactly one red, one blue
            // and two green sensels.
            const originX = offsetX & 1;
            const originY = offsetY & 1;
            const blockWidth = Math.max(1, Math.floor((width - originX) / 2));
            const blockHeight = Math.max(1, Math.floor((height - originY) / 2));

            const balance = this._bayerChannelBalance(channelAt);
            const toByte = (value, count, channel) => {
                if (!count || !Number.isFinite(value)) {
                    return 0;
                }
                const balanced = (value / count) * balance[channel].gain + balance[channel].offset;
                let normalized = (balanced - low) / span;
                normalized = normalized < 0 ? 0 : normalized > 1 ? 1 : normalized;
                return Math.round(applyStretch(normalized, stretchMode) * 255);
            };

            const imageData = new ImageData(blockWidth, blockHeight);
            const target = imageData.data;
            const totals = [0, 0, 0];
            const counts = [0, 0, 0];

            for (let blockY = 0; blockY < blockHeight; blockY += 1) {
                // Blocks are laid out bottom-up in FITS order and drawn top-down.
                const baseY = originY + blockY * 2;
                const targetRow = (blockHeight - 1 - blockY) * blockWidth;
                for (let blockX = 0; blockX < blockWidth; blockX += 1) {
                    const baseX = originX + blockX * 2;
                    totals[0] = totals[1] = totals[2] = 0;
                    counts[0] = counts[1] = counts[2] = 0;

                    for (let dy = 0; dy < 2; dy += 1) {
                        const y = baseY + dy;
                        const rowStart = y * width;
                        for (let dx = 0; dx < 2; dx += 1) {
                            const value = pixels[rowStart + baseX + dx];
                            if (Number.isFinite(value)) {
                                const channel = channelAt(baseX + dx, y);
                                totals[channel] += value;
                                counts[channel] += 1;
                            }
                        }
                    }

                    const targetIndex = (targetRow + blockX) * 4;
                    if (!counts[0] && !counts[1] && !counts[2]) {
                        target[targetIndex + 3] = 0;
                        continue;
                    }
                    target[targetIndex] = toByte(totals[0], counts[0], 0);
                    target[targetIndex + 1] = toByte(totals[1], counts[1], 1);
                    target[targetIndex + 2] = toByte(totals[2], counts[2], 2);
                    target[targetIndex + 3] = 255;
                }
            }

            return imageData;
        }

        /**
         * Per-channel auto-levels. Raw sensels are not colour balanced: green pixels are twice as
         * numerous and usually the most sensitive, so an unbalanced demosaic renders everything
         * green. Match each channel's background *and* its signal level to the average of the
         * three, which neutralises a tint in the sky and in the subject independently -- matching
         * medians alone does nothing for a bright subject on a dark background, because every
         * channel's median is just the background.
         *
         * Computed once per frame from a bounded sample of the mosaic.
         */
        _bayerChannelBalance(channelAt) {
            if (this.imageState.bayerBalance) {
                return this.imageState.bayerBalance;
            }

            const { width, height, pixels } = this.imageState;
            const samples = [[], [], []];
            const step = Math.max(1, Math.floor(Math.sqrt((width * height) / 30000)));
            // An even stride would only ever land on one phase of the 2x2 mosaic.
            const stride = step % 2 === 0 ? step + 1 : step;
            for (let y = 0; y < height; y += stride) {
                for (let x = 0; x < width; x += stride) {
                    const value = pixels[y * width + x];
                    if (Number.isFinite(value)) {
                        samples[channelAt(x, y)].push(value);
                    }
                }
            }

            const identity = [{ offset: 0, gain: 1 }, { offset: 0, gain: 1 }, { offset: 0, gain: 1 }];
            const levels = samples.map((values) => {
                if (values.length < 16) {
                    return null;
                }
                values.sort((left, right) => left - right);
                const background = values[Math.floor(values.length * 0.5)];
                const signal = values[Math.floor(values.length * 0.98)];
                return { background, span: signal - background };
            });

            if (levels.some((level) => !level || !(level.span > 0))) {
                this.imageState.bayerBalance = identity;
                return identity;
            }

            const targetBackground = levels.reduce((total, level) => total + level.background, 0) / 3;
            const targetSpan = levels.reduce((total, level) => total + level.span, 0) / 3;
            const balance = levels.map((level) => {
                const gain = targetSpan / level.span;
                return { gain, offset: targetBackground - level.background * gain };
            });

            this.imageState.bayerBalance = balance;
            return balance;
        }

        _resizeCanvas() {
            const width = Math.max(1, this.viewport.clientWidth);
            const height = Math.max(1, this.viewport.clientHeight);
            const backingWidth = Math.floor(width * this.devicePixelRatio);
            const backingHeight = Math.floor(height * this.devicePixelRatio);
            // Assigning canvas.width/height reallocates the backing store and resets context
            // state, so skip it when nothing changed — _render() runs on every pan and zoom frame.
            if (this.canvas.width === backingWidth && this.canvas.height === backingHeight) {
                return;
            }
            this.canvas.width = backingWidth;
            this.canvas.height = backingHeight;
            this.canvas.style.width = `${width}px`;
            this.canvas.style.height = `${height}px`;
        }

        _render() {
            this._resizeCanvas();
            this._clearCanvas();

            if (!this.imageState) {
                return;
            }

            this.context.save();
            this.context.setTransform(this.devicePixelRatio, 0, 0, this.devicePixelRatio, 0, 0);
            this.context.imageSmoothingEnabled = false;
            if ('webkitImageSmoothingEnabled' in this.context) {
                this.context.webkitImageSmoothingEnabled = false;
            }
            if ('mozImageSmoothingEnabled' in this.context) {
                this.context.mozImageSmoothingEnabled = false;
            }
            if ('msImageSmoothingEnabled' in this.context) {
                this.context.msImageSmoothingEnabled = false;
            }
            // Fill the image footprint first: blank pixels are transparent, so this is what
            // shows through, and it must differ from both the colormap and the viewport.
            const left = Math.round(this.offsetX);
            const top = Math.round(this.offsetY);
            const drawWidth = Math.round(this.imageState.width * this.zoom);
            const drawHeight = Math.round(this.imageState.height * this.zoom);
            this.context.fillStyle = BLANK_PIXEL_COLOR;
            this.context.fillRect(left, top, drawWidth, drawHeight);
            this.context.drawImage(this.offscreenCanvas, left, top, drawWidth, drawHeight);
            this._drawApertureOverlay();
            this.context.restore();
        }

        _drawApertureOverlay() {
            if (!this.imageState || !this.apertureOverlay) {
                return;
            }
            const overlay = this.apertureOverlay;
            const pixelX = Math.floor(overlay.x);
            const pixelY = Math.floor(overlay.y);
            const radius = Math.max(0, Math.round(overlay.radius || 0));
            const drawCell = (x, y) => {
                if (x < 0 || y < 0 || x >= this.imageState.width || y >= this.imageState.height) {
                    return;
                }
                const displayY = this.imageState.height - 1 - y;
                const left = this.offsetX + x * this.zoom;
                const top = this.offsetY + displayY * this.zoom;
                const size = Math.max(1, this.zoom);
                this.context.fillRect(left, top, size, size);
                this.context.strokeRect(left + 0.5, top + 0.5, Math.max(1, size - 1), Math.max(1, size - 1));
            };

            this.context.save();
            this.context.fillStyle = overlay.locked ? 'rgba(0, 255, 80, 0.22)' : 'rgba(0, 255, 80, 0.28)';
            this.context.strokeStyle = overlay.locked ? 'rgba(190, 255, 110, 0.95)' : 'rgba(0, 255, 80, 0.95)';
            this.context.lineWidth = Math.max(1, Math.min(2, this.zoom * 0.12));
            if (radius > 0) {
                for (let dy = -radius; dy <= radius; dy += 1) {
                    for (let dx = -radius; dx <= radius; dx += 1) {
                        if (dx * dx + dy * dy <= radius * radius) {
                            drawCell(pixelX + dx, pixelY + dy);
                        }
                    }
                }
            } else {
                drawCell(pixelX, pixelY);
            }
            this.context.restore();
        }

        _clearCanvas() {
            this.context.save();
            this.context.setTransform(1, 0, 0, 1, 0, 0);
            this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
            this.context.fillStyle = getViewerBackgroundColor();
            this.context.fillRect(0, 0, this.canvas.width, this.canvas.height);
            this.context.restore();
        }

        _renderStatus() {
            if (!this.imageState) {
                this.primaryStatusEl.textContent = '';
                this.secondaryStatusEl.textContent = '';
                return;
            }

            const zoomPercent = `${Math.round(this.zoom * 100)}%`;
            // Say so when the frame was too large to show at full resolution, rather than
            // letting the pixel readout quietly skip values.
            const sampling = this.imageState.downsample > 1
                ? ` · every ${ordinal(this.imageState.downsample)} pixel`
                : '';
            this.primaryStatusEl.textContent = `Zoom ${zoomPercent}${sampling}`;

            if (!this.cursorSample) {
                this.secondaryStatusEl.textContent = '';
                return;
            }

            const unitSuffix = this.imageState.bunit ? ` ${this.imageState.bunit}` : '';
            const primaryParts = [
                `Zoom ${zoomPercent}${sampling}`,
                `x, y = ${formatCursorCoordinate(this.cursorSample.xCoord)}, ${formatCursorCoordinate(this.cursorSample.yCoord)}`,
                `value ${formatSampleValue(this.cursorSample.value)}${unitSuffix}`,
            ];
            this.primaryStatusEl.textContent = primaryParts.join(' · ');

            if (this.lastWorld) {
                const frame = this.lastWorld.frame ? ` ${this.lastWorld.frame}` : '';
                this.secondaryStatusEl.textContent = this.sexagesimal
                    ? `RA, Dec${frame} = ${formatRaSexagesimal(this.lastWorld.raDeg)}, ${formatDecSexagesimal(this.lastWorld.decDeg)}`
                    : `RA, Dec${frame} (deg) = ${formatDegrees(this.lastWorld.raDeg)}, ${formatDegrees(this.lastWorld.decDeg)}`;
                this.secondaryStatusEl.title = 'Click to switch between degrees and sexagesimal';
                return;
            }
            this.secondaryStatusEl.textContent = '';
            this.secondaryStatusEl.title = '';
        }
    }

    function createToolbarButton(label, accessibleName) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'image-toolbar-button';
        button.textContent = label;
        if (accessibleName) {
            // "-", "+" and "100%" are not names a screen reader can make sense of on their own.
            button.setAttribute('aria-label', accessibleName);
            button.title = accessibleName;
        }
        return button;
    }

    function createToolbarSelect(options, accessibleName) {
        const select = document.createElement('select');
        select.className = 'image-toolbar-select';
        if (accessibleName) {
            select.setAttribute('aria-label', accessibleName);
            select.title = accessibleName;
        }
        options.forEach(([value, label]) => {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            select.appendChild(option);
        });
        return select;
    }

    function createToolbarLabel(labelText, control) {
        const label = document.createElement('label');
        label.className = 'image-toolbar-label';

        const text = document.createElement('span');
        text.className = 'image-toolbar-label-text';
        text.textContent = labelText;

        label.append(text, control);
        return label;
    }

    // The log stretch is very steep near zero, so a coarse table bands the faint end badly:
    // at 4096 levels the first step already moves 3% of the colour range. 65536 keeps the
    // worst-case error at roughly one 8-bit count for every stretch we offer.
    const LUT_LEVELS = 65536;
    const LUT_LAST = LUT_LEVELS - 1;
    const DISPLAY_LUT_CACHE = new Map();

    /**
     * Fold the stretch curve and the colormap into one table indexed by the normalized pixel
     * value. The per-pixel loop then costs a multiply, a clamp and three byte writes instead of
     * a transcendental call plus two array allocations.
     */
    function buildDisplayLut(colorMap, inverted, stretchMode) {
        const cacheKey = `${colorMap}|${inverted ? 1 : 0}|${stretchMode}`;
        const cached = DISPLAY_LUT_CACHE.get(cacheKey);
        if (cached) {
            return cached;
        }
        const lut = new Uint8ClampedArray(LUT_LEVELS * 3);
        for (let index = 0; index < LUT_LEVELS; index += 1) {
            const stretched = applyStretch(index / LUT_LAST, stretchMode);
            const [red, green, blue] = sampleColorMap(stretched, colorMap, inverted);
            lut[index * 3] = red;
            lut[index * 3 + 1] = green;
            lut[index * 3 + 2] = blue;
        }
        DISPLAY_LUT_CACHE.set(cacheKey, lut);
        // Each table is 192 KB; keep only a few recently used combinations.
        while (DISPLAY_LUT_CACHE.size > 4) {
            DISPLAY_LUT_CACHE.delete(DISPLAY_LUT_CACHE.keys().next().value);
        }
        return lut;
    }

    function sampleColorMap(value, colorMap, inverted) {
        const stops = COLOR_MAPS[colorMap] || COLOR_MAPS.gray;
        const normalized = clamp(inverted ? 1 - value : value, 0, 1);
        if (normalized <= 0) {
            return stops[0];
        }
        if (normalized >= 1) {
            return stops[stops.length - 1];
        }
        const scaled = normalized * (stops.length - 1);
        const lowerIndex = Math.floor(scaled);
        const upperIndex = Math.min(stops.length - 1, lowerIndex + 1);
        const mix = scaled - lowerIndex;
        return interpolateColor(stops[lowerIndex], stops[upperIndex], mix);
    }

    function interpolateColor(from, to, mix) {
        return [
            Math.round(from[0] + (to[0] - from[0]) * mix),
            Math.round(from[1] + (to[1] - from[1]) * mix),
            Math.round(from[2] + (to[2] - from[2]) * mix),
        ];
    }

    function applyStretch(value, mode) {
        switch (mode) {
            case 'sqrt':
                return Math.sqrt(value);
            case 'log':
                return Math.log10(1 + 1000 * value) / Math.log10(1001);
            case 'asinh':
                return Math.asinh(10 * value) / Math.asinh(10);
            case 'linear':
            default:
                return value;
        }
    }

    function normalizeLimits(limits) {
        const low = Number.isFinite(limits && limits[0]) ? limits[0] : 0;
        const high = Number.isFinite(limits && limits[1]) ? limits[1] : 1;
        if (high > low) {
            return [low, high];
        }
        const span = Math.abs(low) || 1;
        return [low - span * 0.5, high + span * 0.5];
    }

    function formatSampleValue(value) {
        if (!Number.isFinite(value)) {
            return 'NaN';
        }
        return Math.abs(value) >= 1000 || Math.abs(value) < 0.001
            ? value.toExponential(4)
            : value.toFixed(6).replace(/\.?0+$/, '');
    }

    function ordinal(value) {
        if (value % 100 >= 11 && value % 100 <= 13) {
            return `${value}th`;
        }
        return `${value}${['th', 'st', 'nd', 'rd'][value % 10] || 'th'}`;
    }

    function formatDegrees(value) {
        if (!Number.isFinite(value)) {
            return 'NaN';
        }
        return value.toFixed(6);
    }

    function formatRaSexagesimal(degrees) {
        if (!Number.isFinite(degrees)) {
            return 'NaN';
        }
        // Carry rounding up through the sexagesimal places so 23:59:59.9999 never prints as
        // "23:59:60.000".
        let totalSeconds = (((degrees % 360) + 360) % 360) / 15 * 3600;
        totalSeconds = Math.round(totalSeconds * 1000) / 1000;
        if (totalSeconds >= 86400) {
            totalSeconds -= 86400;
        }
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds - hours * 3600) / 60);
        const seconds = totalSeconds - hours * 3600 - minutes * 60;
        return `${pad2(hours)}:${pad2(minutes)}:${padSeconds(seconds, 3)}`;
    }

    function formatDecSexagesimal(degrees) {
        if (!Number.isFinite(degrees)) {
            return 'NaN';
        }
        // Take the sign before splitting: a declination of -0.5 deg is "-00:30:00.00", and
        // deriving the sign from the (zero) degree part would silently drop it.
        const sign = degrees < 0 ? '-' : '+';
        let totalArcseconds = Math.round(Math.abs(degrees) * 3600 * 100) / 100;
        const wholeDegrees = Math.floor(totalArcseconds / 3600);
        const arcminutes = Math.floor((totalArcseconds - wholeDegrees * 3600) / 60);
        const arcseconds = totalArcseconds - wholeDegrees * 3600 - arcminutes * 60;
        return `${sign}${pad2(wholeDegrees)}:${pad2(arcminutes)}:${padSeconds(arcseconds, 2)}`;
    }

    function pad2(value) {
        return String(value).padStart(2, '0');
    }

    function padSeconds(value, digits) {
        const text = value.toFixed(digits);
        return value < 10 ? `0${text}` : text;
    }

    function formatCursorCoordinate(value) {
        if (!Number.isFinite(value)) {
            return 'NaN';
        }
        return value.toFixed(2);
    }

    function clamp(value, minimum, maximum) {
        return Math.min(maximum, Math.max(minimum, value));
    }

    /**
     * Map a position in display-image space (x rightwards, y downwards from the top, both in
     * units of one image pixel) to array indices and to FITS pixel coordinates.
     *
     * FITS rows run bottom-up and its coordinates are 1-based and refer to pixel *centres*, so
     * the centre of array element 0 is coordinate 1.0 — display position 0.5, not 0.
     */
    function toFitsCoordinates(imageX, imageYFromTop, height) {
        const pixelYFromTop = Math.floor(imageYFromTop);
        return {
            pixelX: Math.floor(imageX),
            pixelYFromTop,
            pixelY: height - 1 - pixelYFromTop,
            xCoord: imageX + 0.5,
            yCoord: height - imageYFromTop + 0.5,
        };
    }

    function computeWorldCoordinates(wcs, xCoord, yCoord) {
        if (!wcs) {
            return null;
        }

        let dx = xCoord - wcs.crpix[0];
        let dy = yCoord - wcs.crpix[1];
        if (wcs.sip) {
            // SIP corrects the pixel offsets before the linear transform, not after it.
            const correctedX = dx + evaluateSipPolynomial(wcs.sip.a, wcs.sip.aOrder, dx, dy);
            const correctedY = dy + evaluateSipPolynomial(wcs.sip.b, wcs.sip.bOrder, dx, dy);
            dx = correctedX;
            dy = correctedY;
        }
        const xiDeg = wcs.cd[0][0] * dx + wcs.cd[0][1] * dy;
        const etaDeg = wcs.cd[1][0] * dx + wcs.cd[1][1] * dy;

        if (wcs.projection === 'TAN') {
            return projectTan(wcs.crval[0], wcs.crval[1], xiDeg, etaDeg, wcs.frame);
        }

        const zenithal = projectZenithal(wcs.projection, wcs.crval[0], wcs.crval[1], xiDeg, etaDeg, wcs.frame);
        if (zenithal) {
            return zenithal;
        }

        // Unrecognised projection: fall back to a tangent-plane approximation. RA degrees are
        // compressed by cos(dec), so the offset has to be divided by it — adding xi straight to
        // RA is wrong by (1/cos(dec) - 1) across the whole field.
        const decDeg = wcs.crval[1] + etaDeg;
        const cosDec = Math.cos(decDeg * (Math.PI / 180));
        return {
            raDeg: normalizeDegrees(wcs.crval[0] + (Math.abs(cosDec) > 1e-9 ? xiDeg / cosDec : xiDeg)),
            decDeg,
            frame: wcs.frame || 'ICRS',
            unit: 'deg',
            approximate: true,
        };
    }

    /** Sum of coefficients[p][q] * u^p * v^q over the triangle p + q <= order. */
    function evaluateSipPolynomial(coefficients, order, u, v) {
        let total = 0;
        let uPower = 1;
        for (let p = 0; p <= order; p += 1) {
            const row = coefficients[p];
            if (row) {
                let vPower = 1;
                for (let q = 0; q <= order - p; q += 1) {
                    const coefficient = row[q];
                    if (coefficient) {
                        total += coefficient * uPower * vPower;
                    }
                    vPower *= v;
                }
            }
            uPower *= u;
        }
        return total;
    }

    function projectTan(ra0Deg, dec0Deg, xiDeg, etaDeg, frame) {
        const ra0 = ra0Deg * (Math.PI / 180);
        const dec0 = dec0Deg * (Math.PI / 180);
        const xi = xiDeg * (Math.PI / 180);
        const eta = etaDeg * (Math.PI / 180);
        const denominator = Math.cos(dec0) - eta * Math.sin(dec0);
        const ra = ra0 + Math.atan2(xi, denominator);
        const dec = Math.atan2(
            Math.sin(dec0) + eta * Math.cos(dec0),
            Math.sqrt(denominator * denominator + xi * xi),
        );

        return {
            raDeg: normalizeDegrees(ra * (180 / Math.PI)),
            decDeg: dec * (180 / Math.PI),
            frame: frame || 'ICRS',
            unit: 'deg',
        };
    }

    // Native latitude as a function of the radial distance from the reference point, per
    // Calabretta & Greisen (2002). Each of these zenithal projections has a closed-form inverse.
    const ZENITHAL_INVERSE_RADIUS = {
        SIN: (radius) => (radius <= 1 ? Math.acos(radius) : Number.NaN),
        ARC: (radius) => Math.PI / 2 - radius,
        STG: (radius) => Math.PI / 2 - 2 * Math.atan(radius / 2),
        ZEA: (radius) => (radius <= 2 ? Math.PI / 2 - 2 * Math.asin(radius / 2) : Number.NaN),
        AZP: null,
    };

    function projectZenithal(projection, ra0Deg, dec0Deg, xiDeg, etaDeg, frame) {
        const inverse = ZENITHAL_INVERSE_RADIUS[projection];
        if (typeof inverse !== 'function') {
            return null;
        }

        const toRadians = Math.PI / 180;
        const xi = xiDeg * toRadians;
        const eta = etaDeg * toRadians;
        const radius = Math.hypot(xi, eta);
        const theta = inverse(radius);
        if (!Number.isFinite(theta)) {
            return null;
        }

        // Native longitude, measured from the -eta axis. The rotation to celestial coordinates
        // is taken relative to the native pole, which for zenithal projections sits at
        // LONPOLE = 180 deg whenever the reference point is not the celestial pole.
        const phi = radius === 0 ? 0 : Math.atan2(xi, -eta);
        const deltaPhi = phi - Math.PI;
        const dec0 = dec0Deg * toRadians;
        const sinTheta = Math.sin(theta);
        const cosTheta = Math.cos(theta);
        const cosDeltaPhi = Math.cos(deltaPhi);

        const dec = Math.asin(sinTheta * Math.sin(dec0) + cosTheta * Math.cos(dec0) * cosDeltaPhi);
        const ra = ra0Deg * toRadians + Math.atan2(
            -cosTheta * Math.sin(deltaPhi),
            sinTheta * Math.cos(dec0) - cosTheta * Math.sin(dec0) * cosDeltaPhi,
        );

        return {
            raDeg: normalizeDegrees(ra / toRadians),
            decDeg: dec / toRadians,
            frame: frame || 'ICRS',
            unit: 'deg',
        };
    }

    function normalizeDegrees(value) {
        const normalized = value % 360;
        return normalized < 0 ? normalized + 360 : normalized;
    }

    function getViewerBackgroundColor() {
        const styles = getComputedStyle(document.body);
        return styles.getPropertyValue('--vscode-editor-background').trim() || styles.backgroundColor || '#1e1e1e';
    }

    // Shown through blank (NaN or BLANK) pixels. Deliberately a desaturated blue-grey: it sits
    // outside every colormap here, so it cannot be mistaken for data at either end of the scale.
    const BLANK_PIXEL_COLOR = 'rgb(52, 58, 70)';

    // Channel of each cell in the repeating 2x2 mosaic, read left to right then top to bottom in
    // FITS array order: 0 = red, 1 = green, 2 = blue.
    const BAYER_LAYOUTS = {
        RGGB: [0, 1, 1, 2],
        BGGR: [2, 1, 1, 0],
        GRBG: [1, 0, 2, 1],
        GBRG: [1, 2, 0, 1],
    };

    const COLOR_MAPS = {
        gray: [
            [0, 0, 0],
            [255, 255, 255],
        ],
        viridis: [
            [68, 1, 84],
            [59, 82, 139],
            [33, 145, 140],
            [94, 201, 98],
            [253, 231, 37],
        ],
        plasma: [
            [13, 8, 135],
            [84, 3, 160],
            [182, 55, 121],
            [251, 136, 97],
            [240, 249, 33],
        ],
        inferno: [
            [0, 0, 4],
            [66, 10, 104],
            [147, 38, 103],
            [221, 81, 58],
            [252, 255, 164],
        ],
        magma: [
            [0, 0, 4],
            [73, 15, 109],
            [182, 54, 121],
            [251, 136, 97],
            [252, 253, 191],
        ],
        cividis: [
            [0, 34, 78],
            [66, 78, 108],
            [101, 120, 112],
            [170, 170, 110],
            [253, 234, 69],
        ],
        cubehelix: [
            [0, 0, 0],
            [20, 54, 72],
            [33, 108, 92],
            [94, 166, 112],
            [182, 214, 146],
            [255, 255, 255],
        ],
        coolwarm: [
            [59, 76, 192],
            [120, 150, 220],
            [221, 221, 221],
            [230, 132, 110],
            [180, 4, 38],
        ],
    };

    window.SimpleFitsImagePreview = SimpleFitsImagePreview;
    // Exposed for tests: the coordinate math is the part worth checking against a reference
    // implementation, and it is otherwise unreachable from outside the class.
    window.__fitsCoordinates = {
        toFitsCoordinates,
        computeWorldCoordinates,
        formatRaSexagesimal,
        formatDecSexagesimal,
    };
}());
