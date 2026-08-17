// Tests for how media/simpleFitsImagePreview.js turns pixels into a raster: colour-filter-array
// (Bayer) rendering, and blank-pixel handling.
//
// Bayer mode merges each 2x2 mosaic cell into one colour pixel, so the raster it produces is
// half the size of the image in each direction; _render stretches it back across the image
// extent. The mosaic is indexed in FITS array coordinates, where row 0 is the first row stored
// and therefore the bottom of the displayed image. Getting that convention wrong still produces
// a picture, just one with the colours wrong and a fine checkerboard through it, so the phase is
// asserted explicitly here.
const assert = require('assert');
const { readFileSync } = require('fs');
const path = require('path');
const vm = require('vm');

function run() {
  const viewer = loadViewer();

  testPatternsMapToTheRightChannels(viewer);
  testSuperpixelAveragesTheTwoGreens(viewer);
  testPatternPhaseFollowsFitsRowOrder(viewer);
  testOffsetsShiftTheMosaic(viewer);
  testMonoModeIgnoresTheMosaic(viewer);
  testChannelBalanceNeutralisesACast(viewer);
  testControlsAppearOnlyForBayerFrames(viewer);
  testBayerFramesDefaultToMinMax(viewer);
  testBlankPixelsAreFullyTransparent(viewer);
}

// NaN and BLANK pixels are left fully transparent so the viewport shows through, rather than
// taking the colormap's darkest entry, where they were indistinguishable from faint real data.
function testBlankPixelsAreFullyTransparent(viewer) {
  const width = 4;
  const height = 2;
  const pixels = new Float32Array([
    1, Number.NaN, 3, 4,
    5, 6, Number.NaN, 8,
  ]);

  const instance = Object.create(viewer.window.SimpleFitsImagePreview.prototype);
  instance.imageState = { width, height, pixels, scaleModes: { minmax: [0, 8] }, bayer: null };
  instance.scaleMode = 'minmax';
  instance.stretchMode = 'linear';
  instance.colorMap = 'gray';
  instance.invertColorMap = false;
  instance.bayerMode = 'color';

  let captured = null;
  instance.offscreenCanvas = { width: 0, height: 0 };
  instance.offscreenContext = { putImageData: (data) => { captured = data; } };
  instance._rebuildRaster();

  const alphaAt = (x, displayY) => captured.data[(displayY * width + x) * 4 + 3];
  // FITS row 1 is the top display row, so its NaN is at display (2, 0).
  assert.strictEqual(alphaAt(2, 0), 0, 'a blank pixel must be fully transparent');
  assert.strictEqual(alphaAt(1, 1), 0, 'and so must the one in the other row');
  assert.strictEqual(alphaAt(0, 0), 255, 'real data stays opaque');
  assert.strictEqual(alphaAt(3, 1), 255);
}

// zscale is built for measuring faint structure against sky; on a demosaiced colour frame it
// clips the highlights. Colour frames start at Min/Max instead, and mono frames are unaffected.
function testBayerFramesDefaultToMinMax(viewer) {
  const setUp = (bayer) => {
    const instance = Object.create(viewer.window.SimpleFitsImagePreview.prototype);
    const node = () => {
      const element = { classes: new Set(), value: '' };
      element.classList = {
        add: (name) => element.classes.add(name),
        remove: (name) => element.classes.delete(name),
        toggle: (name, force) => (force ? element.classes.add(name) : element.classes.delete(name)),
        contains: (name) => element.classes.has(name),
      };
      return element;
    };
    instance.scaleSelect = node();
    instance.stretchSelect = node();
    instance.colorSelect = node();
    instance.invertButton = node();
    instance.bayerSelect = node();
    instance.loadingOverlay = node();
    instance.toolbar = node();
    instance.offscreenCanvas = { width: 0, height: 0 };
    instance.offscreenContext = { putImageData() {} };
    instance._rebuildRaster = () => {};
    instance._render = () => {};
    instance.fitToView = () => {};
    instance._renderStatus = () => {};
    instance.imageState = null;
    instance.bayerMode = 'color';

    instance.setImage({
      width: 4,
      height: 4,
      pixels: new Float32Array(16),
      scaleModes: { zscale: [0, 1], minmax: [0, 400] },
      defaultScaleMode: 'zscale',
      defaultStretch: 'linear',
      bayer,
    });
    return instance;
  };

  assert.strictEqual(setUp({ pattern: 'RGGB', xOffset: 0, yOffset: 0 }).scaleMode, 'minmax');
  assert.strictEqual(setUp(null).scaleMode, 'zscale', 'a mono frame keeps the usual default');
}

// A 4x4 frame whose red, green and blue sites each hold a distinct constant. Every channel is
// then flat, so the auto-levels balance is the identity and the raw values survive to the output.
function renderMosaic(viewer, { pattern, values, width = 4, height = 4, xOffset = 0, yOffset = 0, mode = 'color' }) {
  const pixels = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      pixels[y * width + x] = values(x, y);
    }
  }

  const instance = Object.create(viewer.window.SimpleFitsImagePreview.prototype);
  instance.imageState = {
    width,
    height,
    pixels,
    scaleModes: { minmax: [0, 400] },
    bayer: { pattern, xOffset, yOffset },
    bunit: '',
  };
  instance.scaleMode = 'minmax';
  instance.stretchMode = 'linear';
  instance.colorMap = 'gray';
  instance.invertColorMap = false;
  instance.bayerMode = mode;

  let captured = null;
  instance.offscreenCanvas = { width: 0, height: 0 };
  instance.offscreenContext = { putImageData: (data) => { captured = data; } };
  instance._rebuildRaster();

  return {
    width: captured.width,
    height: captured.height,
    // Sample the produced raster by its own (superpixel) display coordinates, top-down.
    at: (x, displayY) => {
      const index = (displayY * captured.width + x) * 4;
      return [captured.data[index], captured.data[index + 1], captured.data[index + 2]];
    },
  };
}

const CHANNEL_VALUES = [300, 200, 100];

/** Channel of each cell of the 2x2 mosaic, in FITS array order. */
const LAYOUTS = {
  RGGB: [0, 1, 1, 2],
  BGGR: [2, 1, 1, 0],
  GRBG: [1, 0, 2, 1],
  GBRG: [1, 2, 0, 1],
};

function testPatternsMapToTheRightChannels(viewer) {
  for (const [pattern, layout] of Object.entries(LAYOUTS)) {
    const channelAt = (x, y) => layout[(y & 1) * 2 + (x & 1)];
    const rendered = renderMosaic(viewer, {
      pattern,
      values: (x, y) => CHANNEL_VALUES[channelAt(x, y)],
    });

    assert.strictEqual(rendered.width, 2, `${pattern}: a 4x4 mosaic merges into 2x2 superpixels`);
    assert.strictEqual(rendered.height, 2);

    const [red, green, blue] = rendered.at(0, 0);
    assert.deepStrictEqual(
      [red, green, blue],
      [191, 128, 64],
      `${pattern}: each channel's own sensels should reach its output channel`
    );
  }
}

// Every output channel comes from a real sensel: the two greens are averaged, not interpolated
// from a neighbouring block.
function testSuperpixelAveragesTheTwoGreens(viewer) {
  const rendered = renderMosaic(viewer, {
    pattern: 'RGGB',
    width: 2,
    height: 2,
    // FITS row 0 is R,G and row 1 is G,B for RGGB. Give the two greens different values.
    values: (x, y) => {
      if (y === 0) {
        return x === 0 ? 300 : 100;
      }
      return x === 0 ? 300 : 200;
    },
  });

  assert.strictEqual(rendered.width, 1);
  assert.strictEqual(rendered.height, 1);
  const [red, green, blue] = rendered.at(0, 0);
  // Greens are 100 and 300, so the merged green is 200 -- the same as blue here.
  assert.strictEqual(green, blue, 'the two green sensels should be averaged');
  assert(red > green, `red 300 should exceed the averaged green 200; got ${[red, green, blue]}`);
}

// The decisive check: an image whose bottom FITS row starts with red must render red at the
// bottom of the display, not the top.
function testPatternPhaseFollowsFitsRowOrder(viewer) {
  const height = 4;
  // Red only in FITS row 0 (the bottom display row), zero everywhere else.
  const rendered = renderMosaic(viewer, {
    pattern: 'RGGB',
    height,
    values: (x, y) => (y === 0 && x % 2 === 0 ? 400 : 0),
  });

  const bottom = rendered.at(0, rendered.height - 1);
  const top = rendered.at(0, 0);
  assert(bottom[0] > 200, `expected red at the bottom display row, got ${bottom}`);
  assert.strictEqual(top[0], 0, `expected no red at the top display row, got ${top}`);
}

function testOffsetsShiftTheMosaic(viewer) {
  const layout = LAYOUTS.RGGB;
  // XBAYROFF = 1 shifts the pattern by one column, which is the same as reading GRBG.
  const withOffset = renderMosaic(viewer, {
    pattern: 'RGGB',
    xOffset: 1,
    values: (x, y) => CHANNEL_VALUES[LAYOUTS.GRBG[(y & 1) * 2 + (x & 1)]],
  });
  const withoutOffset = renderMosaic(viewer, {
    pattern: 'GRBG',
    values: (x, y) => CHANNEL_VALUES[LAYOUTS.GRBG[(y & 1) * 2 + (x & 1)]],
  });
  assert.deepStrictEqual(withOffset.at(0, 0), withoutOffset.at(0, 0));
  assert.notDeepStrictEqual(layout, LAYOUTS.GRBG);

  // The offset also moves where blocks start, so the leading half-cell column is dropped:
  // a 4-wide frame yields one superpixel column with the offset and two without.
  assert.strictEqual(withOffset.width, 1, 'the block grid must start on the pattern boundary');
  assert.strictEqual(withoutOffset.width, 2);
}

function testMonoModeIgnoresTheMosaic(viewer) {
  const rendered = renderMosaic(viewer, {
    pattern: 'RGGB',
    mode: 'mono',
    values: (x, y) => CHANNEL_VALUES[LAYOUTS.RGGB[(y & 1) * 2 + (x & 1)]],
  });
  assert.strictEqual(rendered.width, 4, 'mono mode keeps full resolution');
  const [red, green, blue] = rendered.at(1, 1);
  assert.strictEqual(red, green, 'mono mode must render a grey ramp');
  assert.strictEqual(green, blue, 'mono mode must render a grey ramp');
}

// Green sensels are usually the most sensitive, so an unbalanced demosaic renders a green cast.
function testChannelBalanceNeutralisesACast(viewer) {
  const layout = LAYOUTS.RGGB;
  // A gradient so each channel has a real spread, with green scaled far higher than red or blue.
  const gains = [1, 4, 1];
  const rendered = renderMosaic(viewer, {
    pattern: 'RGGB',
    width: 32,
    height: 32,
    values: (x, y) => {
      const channel = layout[(y & 1) * 2 + (x & 1)];
      return (20 + (x + y) * 3) * gains[channel];
    },
  });

  const [red, green, blue] = rendered.at(7, 7);
  assert(
    Math.abs(green - red) <= 6 && Math.abs(green - blue) <= 6,
    `expected the balance to remove the green cast, got ${[red, green, blue]}`
  );
}

function testControlsAppearOnlyForBayerFrames(viewer) {
  const instance = Object.create(viewer.window.SimpleFitsImagePreview.prototype);
  const control = () => ({ classes: new Set(), value: '', classList: {
    add(name) { this.owner.classes.add(name); },
    remove(name) { this.owner.classes.delete(name); },
    toggle(name, force) { if (force) { this.owner.classes.add(name); } else { this.owner.classes.delete(name); } },
    contains(name) { return this.owner.classes.has(name); },
  } });
  const make = () => { const node = control(); node.classList.owner = node; return node; };

  instance.bayerSelect = make();
  instance.colorSelect = make();
  instance.invertButton = make();

  instance.imageState = { bayer: null };
  instance.bayerMode = 'color';
  instance._syncBayerControls();
  assert(instance.bayerSelect.classList.contains('hidden'), 'a mono frame must not show Bayer controls');
  assert(!instance.colorSelect.classList.contains('hidden'), 'a mono frame keeps its colormap');

  instance.imageState = { bayer: { pattern: 'RGGB', xOffset: 0, yOffset: 0 } };
  instance._syncBayerControls();
  assert(!instance.bayerSelect.classList.contains('hidden'), 'a Bayer frame shows the mode control');
  assert(instance.colorSelect.classList.contains('hidden'), 'the colormap does not apply in colour mode');
  assert(instance.invertButton.classList.contains('hidden'));

  instance.bayerMode = 'mono';
  instance._syncBayerControls();
  assert(!instance.bayerSelect.classList.contains('hidden'));
  assert(!instance.colorSelect.classList.contains('hidden'), 'mono mode brings the colormap back');
}

function loadViewer() {
  const stubElement = () => ({
    getContext: () => ({
      save() {}, restore() {}, setTransform() {}, clearRect() {}, fillRect() {},
      drawImage() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
      stroke() {}, fillText() {}, putImageData() {}, translate() {}, rotate() {},
    }),
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    style: {}, append() {}, appendChild() {}, addEventListener() {}, setAttribute() {},
  });
  const context = {
    window: { devicePixelRatio: 1, addEventListener() {} },
    document: { createElement: stubElement, body: {} },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    console, Math, Number, String, Array, JSON, Boolean, Object, Map,
    Uint8ClampedArray, Float32Array,
    ImageData: class {
      constructor(width, height) {
        this.width = width;
        this.height = height;
        this.data = new Uint8ClampedArray(width * height * 4);
      }
    },
  };
  context.global = context;
  vm.createContext(context);
  // controls.js defines the shared listbox the toolbar builds on, and runs first in the webview.
  vm.runInContext(
    readFileSync(path.join(__dirname, '..', 'media', 'controls.js'), 'utf8'),
    context,
    { filename: 'controls.js' }
  );
  vm.runInContext(
    readFileSync(path.join(__dirname, '..', 'media', 'simpleFitsImagePreview.js'), 'utf8'),
    context,
    { filename: 'simpleFitsImagePreview.js' }
  );
  return context;
}

run();
