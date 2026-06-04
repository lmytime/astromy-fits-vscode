const assert = require('assert');
const { mkdtempSync, rmSync, writeFileSync } = require('fs');
const os = require('os');
const path = require('path');

const parser = require('../out/fitsParser.js');

const BLOCK_SIZE = 2880;

async function run() {
  assert.strictEqual(typeof parser.loadImageSlicePreview, 'function');
  assert.strictEqual(typeof parser.loadSpectrumPreview, 'function');

  await testDefault3dPlaneMatchesLegacyPreview();
  await testTiny2dImageStillPreviews();
  await testArbitrary3dAxesReadExpectedPixels();
  await test4dMeanAndMedianCollapse();
  await testSumCollapseUsesFiniteValues();
  await testSingletonCubeAxisIsIgnored();
  await testDefaultAxesPreferNonSpectralPair();
  await testSpectrumPreviewReturnsWorldAxisValues();
  await testSpectrumPreviewUsesRadiusAndSumsAperturePixels();
  await testInvalidRequestsAreRejected();
}

async function testTiny2dImageStillPreviews() {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'fits-cube-'));
  try {
    const filePath = path.join(workspace, 'tiny-2d.fits');
    writeFitsImage(filePath, {
      bitpix: -32,
      dimensions: [1, 1],
      valueAt: () => 42,
    });

    const manifest = await parser.scanFitsManifest(filePath);
    const preview = await parser.loadImageSlicePreview(filePath, manifest.hdus[0], {});

    assert.strictEqual(preview.width, 1);
    assert.strictEqual(preview.height, 1);
    assert.deepStrictEqual(Array.from(preview.pixels), [42]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

async function testDefault3dPlaneMatchesLegacyPreview() {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'fits-cube-'));
  try {
    const filePath = path.join(workspace, 'cube3d.fits');
    writeFitsImage(filePath, {
      bitpix: -32,
      dimensions: [3, 2, 2],
      valueAt: ([x, y, z]) => x + 10 * y + 100 * z,
    });

    const manifest = await parser.scanFitsManifest(filePath);
    const hdu = manifest.hdus[0];
    const legacyPreview = await parser.loadImagePreview(filePath, hdu);
    const cubePreview = await parser.loadImageSlicePreview(filePath, hdu, {});

    assert.deepStrictEqual(Array.from(cubePreview.pixels), Array.from(legacyPreview.pixels));
    assert.deepStrictEqual(Array.from(cubePreview.pixels), [0, 1, 2, 10, 11, 12]);
    assert.strictEqual(cubePreview.width, 3);
    assert.strictEqual(cubePreview.height, 2);
    assert.deepStrictEqual(cubePreview.sliceAxes, [
      { axis: 2, index: 0, size: 2 },
    ]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

async function testArbitrary3dAxesReadExpectedPixels() {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'fits-cube-'));
  try {
    const filePath = path.join(workspace, 'cube3d-reoriented.fits');
    writeFitsImage(filePath, {
      bitpix: -32,
      dimensions: [3, 2, 4],
      valueAt: ([x, y, z]) => x + 10 * y + 100 * z,
    });

    const manifest = await parser.scanFitsManifest(filePath);
    const preview = await parser.loadImageSlicePreview(filePath, manifest.hdus[0], {
      xAxis: 2,
      yAxis: 0,
      slices: { 1: 1 },
    });

    assert.strictEqual(preview.width, 4);
    assert.strictEqual(preview.height, 3);
    assert.deepStrictEqual(Array.from(preview.pixels), [
      10, 110, 210, 310,
      11, 111, 211, 311,
      12, 112, 212, 312,
    ]);
    assert.strictEqual(preview.wcs, null);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

async function test4dMeanAndMedianCollapse() {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'fits-cube-'));
  try {
    const filePath = path.join(workspace, 'cube4d.fits');
    writeFitsImage(filePath, {
      bitpix: -32,
      dimensions: [2, 2, 3, 2],
      valueAt: ([x, y, z, t]) => {
        if (x === 1 && y === 1 && z === 2 && t === 1) {
          return NaN;
        }
        return x + 10 * y + 100 * z + 1000 * t;
      },
    });

    const manifest = await parser.scanFitsManifest(filePath);
    const hdu = manifest.hdus[0];
    const meanPreview = await parser.loadImageSlicePreview(filePath, hdu, {
      xAxis: 0,
      yAxis: 1,
      slices: { 3: 1 },
      collapse: { axis: 2, start: 1, end: 2, method: 'mean' },
    });
    const medianPreview = await parser.loadImageSlicePreview(filePath, hdu, {
      xAxis: 0,
      yAxis: 1,
      slices: { 3: 1 },
      collapse: { axis: 2, start: 0, end: 2, method: 'median' },
    });
    const allEmptyPreview = await parser.loadImageSlicePreview(filePath, hdu, {
      xAxis: 0,
      yAxis: 1,
      slices: { 3: 1 },
      collapse: { axis: 2, start: 2, end: 2, method: 'mean' },
    });

    assert.deepStrictEqual(Array.from(meanPreview.pixels), [1150, 1151, 1160, 1111]);
    assert.deepStrictEqual(Array.from(medianPreview.pixels), [1100, 1101, 1110, 1061]);
    assert.deepStrictEqual(Array.from(allEmptyPreview.pixels.slice(0, 3)), [1200, 1201, 1210]);
    assert(Number.isNaN(allEmptyPreview.pixels[3]));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

async function testSumCollapseUsesFiniteValues() {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'fits-cube-'));
  try {
    const filePath = path.join(workspace, 'sum-collapse-cube.fits');
    writeFitsImage(filePath, {
      bitpix: -32,
      dimensions: [2, 2, 3],
      valueAt: ([x, y, z]) => {
        if (x === 1 && y === 1 && z !== 0) {
          return NaN;
        }
        return x + 10 * y + 100 * z;
      },
    });

    const manifest = await parser.scanFitsManifest(filePath);
    const preview = await parser.loadImageSlicePreview(filePath, manifest.hdus[0], {
      xAxis: 0,
      yAxis: 1,
      collapse: { axis: 2, start: 0, end: 2, method: 'sum' },
    });

    assert.deepStrictEqual(Array.from(preview.pixels), [300, 303, 330, 11]);
    assert.deepStrictEqual(preview.collapse, { axis: 2, start: 0, end: 2, method: 'sum' });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

async function testSingletonCubeAxisIsIgnored() {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'fits-cube-'));
  try {
    const filePath = path.join(workspace, 'cube-with-singleton-axis.fits');
    writeFitsImage(filePath, {
      bitpix: -32,
      dimensions: [3, 2, 1, 4],
      valueAt: ([x, y, z, t]) => x + 10 * y + 100 * z + 1000 * t,
    });

    const manifest = await parser.scanFitsManifest(filePath);
    const preview = await parser.loadImageSlicePreview(filePath, manifest.hdus[0], {});

    assert.deepStrictEqual(Array.from(preview.pixels), [0, 1, 2, 10, 11, 12]);
    assert.deepStrictEqual(preview.sliceAxes, [
      { axis: 3, index: 0, size: 4 },
    ]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

async function testSpectrumPreviewReturnsWorldAxisValues() {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'fits-cube-'));
  try {
    const filePath = path.join(workspace, 'spectrum-world-axis.fits');
    writeFitsImage(filePath, {
      bitpix: -32,
      dimensions: [2, 2, 4],
      extraCards: [
        ['CTYPE3', "'FREQ'"],
        ['CUNIT3', "'Hz'"],
        ['CRPIX3', '1'],
        ['CRVAL3', '228000000000'],
        ['CDELT3', '500000000'],
      ],
      valueAt: ([x, y, z]) => x + 10 * y + 100 * z,
    });

    const manifest = await parser.scanFitsManifest(filePath);
    const spectrum = await parser.loadSpectrumPreview(filePath, manifest.hdus[0], {
      xAxis: 0,
      yAxis: 1,
      spectralAxis: 2,
      x: 1,
      y: 1,
    });

    assert.deepStrictEqual(Array.from(spectrum.axisValues), [
      228000000000,
      228500000000,
      229000000000,
      229500000000,
    ]);
    assert.deepStrictEqual(spectrum.axisMeta, {
      index: 2,
      size: 4,
      label: 'NAXIS3 FREQ [Hz]',
      ctype: 'FREQ',
      cunit: 'Hz',
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

async function testDefaultAxesPreferNonSpectralPair() {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'fits-cube-'));
  try {
    const filePath = path.join(workspace, 'spectral-first-cube.fits');
    writeFitsImage(filePath, {
      bitpix: -32,
      dimensions: [4, 3, 2],
      extraCards: [
        ['CTYPE1', "'FREQ'"],
        ['CTYPE2', "'GLON-TAN'"],
        ['CTYPE3', "'GLAT-TAN'"],
      ],
      valueAt: ([spectral, x, y]) => spectral + 10 * x + 100 * y,
    });

    const manifest = await parser.scanFitsManifest(filePath);
    const preview = await parser.loadImageSlicePreview(filePath, manifest.hdus[0], {});

    assert.strictEqual(preview.width, 3);
    assert.strictEqual(preview.height, 2);
    assert.deepStrictEqual(Array.from(preview.pixels), [0, 10, 20, 100, 110, 120]);
    assert.deepStrictEqual(preview.displayAxes, { x: 1, y: 2 });
    assert.deepStrictEqual(preview.sliceAxes, [
      { axis: 0, index: 0, size: 4 },
    ]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

async function testSpectrumPreviewUsesRadiusAndSumsAperturePixels() {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'fits-cube-'));
  try {
    const filePath = path.join(workspace, 'spectrum-cube.fits');
    writeFitsImage(filePath, {
      bitpix: -32,
      dimensions: [3, 3, 4],
      valueAt: ([x, y, z]) => x + 10 * y + 100 * z,
    });

    const manifest = await parser.scanFitsManifest(filePath);
    const hdu = manifest.hdus[0];
    const radiusZero = await parser.loadSpectrumPreview(filePath, hdu, {
      xAxis: 0,
      yAxis: 1,
      spectralAxis: 2,
      x: 2,
      y: 1,
      radius: 0,
    });
    const radiusOne = await parser.loadSpectrumPreview(filePath, hdu, {
      xAxis: 0,
      yAxis: 1,
      spectralAxis: 2,
      x: 1,
      y: 1,
      radius: 1,
    });

    assert.strictEqual(radiusZero.axis, 2);
    assert.deepStrictEqual(Array.from(radiusZero.values), [12, 112, 212, 312]);
    assert.strictEqual(radiusZero.radius, 0);
    assert.strictEqual(radiusZero.sampleCount, 1);
    assert.deepStrictEqual(Array.from(radiusOne.values), [55, 555, 1055, 1555]);
    assert.strictEqual(radiusOne.radius, 1);
    assert.strictEqual(radiusOne.sampleCount, 5);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

async function testInvalidRequestsAreRejected() {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'fits-cube-'));
  try {
    const filePath = path.join(workspace, 'cube3d-invalid.fits');
    writeFitsImage(filePath, {
      bitpix: -32,
      dimensions: [2, 2, 2],
      valueAt: ([x, y, z]) => x + y + z,
    });

    const manifest = await parser.scanFitsManifest(filePath);
    const hdu = manifest.hdus[0];

    await assert.rejects(
      () => parser.loadImageSlicePreview(filePath, hdu, { xAxis: 0, yAxis: 0 }),
      /Display axes must be different/
    );
    await assert.rejects(
      () => parser.loadImageSlicePreview(filePath, hdu, { xAxis: 0, yAxis: 1, slices: { 2: 9 } }),
      /out of range/
    );

    const tooManyAxesPath = path.join(workspace, 'cube5d-invalid.fits');
    writeFitsImage(tooManyAxesPath, {
      bitpix: -32,
      dimensions: [2, 2, 2, 2, 2],
      valueAt: ([a, b, c, d, e]) => a + b + c + d + e,
    });
    const tooManyAxesManifest = await parser.scanFitsManifest(tooManyAxesPath);
    await assert.rejects(
      () => parser.loadImageSlicePreview(tooManyAxesPath, tooManyAxesManifest.hdus[0], {}),
      /supports up to 4 non-singleton dimensions/
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

function writeFitsImage(filePath, options) {
  const { bitpix, dimensions, valueAt, extraCards = [] } = options;
  const cards = [
    ['SIMPLE', 'T'],
    ['BITPIX', String(bitpix)],
    ['NAXIS', String(dimensions.length)],
    ...dimensions.map((size, index) => [`NAXIS${index + 1}`, String(size)]),
    ...extraCards,
    ['BSCALE', '1'],
    ['BZERO', '0'],
  ];
  const header = padBlock(Buffer.from([
    ...cards.map(([key, value]) => formatCard(key, value)),
    'END'.padEnd(80, ' '),
  ].join(''), 'ascii'));

  const pixelCount = dimensions.reduce((acc, size) => acc * size, 1);
  const data = Buffer.alloc(pixelCount * 4);
  for (let offset = 0; offset < pixelCount; offset += 1) {
    const coords = coordinatesFromOffset(offset, dimensions);
    data.writeFloatBE(valueAt(coords), offset * 4);
  }

  writeFileSync(filePath, Buffer.concat([header, padBlock(data)]));
}

function coordinatesFromOffset(offset, dimensions) {
  const coords = [];
  let remaining = offset;
  for (const size of dimensions) {
    coords.push(remaining % size);
    remaining = Math.floor(remaining / size);
  }
  return coords;
}

function formatCard(key, value) {
  return `${key.padEnd(8, ' ')}= ${value.padStart(20, ' ')}`.padEnd(80, ' ');
}

function padBlock(buffer) {
  const remainder = buffer.length % BLOCK_SIZE;
  if (remainder === 0) {
    return buffer;
  }
  return Buffer.concat([buffer, Buffer.alloc(BLOCK_SIZE - remainder, ' ')]);
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
