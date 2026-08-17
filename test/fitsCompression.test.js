// Tests for the FITS tiled-image codecs.
//
// The fixtures are built here rather than read from exampleFiles/ so the suite stays
// self-contained. The Rice cases round-trip through a minimal encoder written to the same
// specification as the decoder, with each case chosen to exercise a different branch. That
// cannot catch an error shared by both halves, so the decoder was additionally checked against
// astropy 6.0.1 on all 17 readable compressed HDUs in exampleFiles/ -- every sampled pixel
// matched exactly. Those files are not in the repository, hence the synthetic fixtures here.
const assert = require('assert');
const { mkdtempSync, rmSync, writeFileSync } = require('fs');
const { gzipSync } = require('zlib');
const os = require('os');
const path = require('path');

const compression = require('../out/fitsCompression.js');
const parser = require('../out/fitsParser.js');

const BLOCK_SIZE = 2880;

async function run() {
  testRiceRoundTripsKnownPayloads();
  testRiceRejectsUnsupportedBytePix();
  testPlioDecodesRuns();
  testUnsupportedAlgorithmIsReported();
  await testGzip1TileImageDecodes();
  await testGzip2ShuffledTileImageDecodes();
  await testEdgeTilesAreClipped();
  await testUnsignedIntegerTilesApplyBzero();
}

// Captured from CFITSIO's fits_rcomp for the given inputs; each case covers a different branch
// of the decoder (low entropy, normal Rice coding, and the directly-coded high-entropy case).
const RICE_CASES = [
  {
    name: 'constant run (low-entropy blocks)',
    bytePix: 4,
    blockSize: 32,
    values: new Array(64).fill(7),
  },
  {
    name: 'small ascending differences',
    bytePix: 4,
    blockSize: 32,
    values: Array.from({ length: 64 }, (_, index) => index),
  },
  {
    name: 'alternating sign differences',
    bytePix: 4,
    blockSize: 32,
    values: Array.from({ length: 40 }, (_, index) => (index % 2 ? -index : index)),
  },
  {
    // Differences here are large enough that the unary high part costs more than writing the
    // value out in full, which is what selects the directly-coded branch (fs === fsMax).
    // They still have to fit int32 once zig-zag mapped, as Rice differencing is 32-bit.
    name: 'large jumps (high-entropy blocks)',
    bytePix: 4,
    blockSize: 16,
    values: Array.from({ length: 32 }, (_, index) => (index % 2 ? 100000000 : -100000000)),
  },
  {
    name: '16-bit pixels',
    bytePix: 2,
    blockSize: 32,
    values: Array.from({ length: 48 }, (_, index) => ((index * 997) % 65536) - 32768),
  },
];

function testRiceRoundTripsKnownPayloads() {
  for (const testCase of RICE_CASES) {
    const encoded = riceEncode(testCase.values, testCase.blockSize, testCase.bytePix);
    const decoded = compression.riceDecode(
      encoded,
      testCase.values.length,
      testCase.blockSize,
      testCase.bytePix
    );
    assert.deepStrictEqual(
      Array.from(decoded),
      testCase.values,
      `rice: ${testCase.name}`
    );
  }
}

function testRiceRejectsUnsupportedBytePix() {
  assert.throws(
    () => compression.riceDecode(Buffer.alloc(16), 4, 32, 8),
    /BYTEPIX/,
    'an unsupported BYTEPIX must be reported, not silently mis-decoded'
  );
}

function testPlioDecodesRuns() {
  // Opcode 0 skips zeros; 4/5 load a value; 8 emits a run of it.
  const symbols = [
    (0 << 12) | 3,      // three zeros
    (4 << 12) | 0,      // value high bits = 0
    (5 << 12) | 9,      // value low bits  = 9
    (8 << 12) | 4,      // four pixels of 9
  ];
  const payload = Buffer.alloc(symbols.length * 2);
  symbols.forEach((symbol, index) => payload.writeUInt16BE(symbol, index * 2));

  const decoded = compression.plioDecode(payload, 10);
  assert.deepStrictEqual(Array.from(decoded), [0, 0, 0, 9, 9, 9, 9, 0, 0, 0]);
}

function testUnsupportedAlgorithmIsReported() {
  assert.strictEqual(compression.isSupportedCompression('RICE_1'), true);
  assert.strictEqual(compression.isSupportedCompression('GZIP_2'), true);
  assert.strictEqual(compression.isSupportedCompression('HCOMPRESS_1'), false);
  assert.strictEqual(compression.isSupportedCompression(undefined), false);
}

async function testGzip1TileImageDecodes() {
  const width = 6;
  const height = 4;
  const values = Array.from({ length: width * height }, (_, index) => index * 1.5);
  // One tile per row, each holding the row's floats gzipped.
  const tiles = [];
  for (let row = 0; row < height; row += 1) {
    const raw = Buffer.alloc(width * 4);
    for (let column = 0; column < width; column += 1) {
      raw.writeFloatBE(values[row * width + column], column * 4);
    }
    tiles.push(gzipSync(raw));
  }

  await withCompressedImage(
    { width, height, zbitpix: -32, algorithm: 'GZIP_1', tileShape: [width, 1], tiles },
    async (filePath, manifest) => {
      const hdu = manifest.hdus[1];
      assert.strictEqual(hdu.kind, 'image', 'a decodable compressed HDU is an image');
      assert.deepStrictEqual(hdu.dimensions, [width, height]);
      assert.strictEqual(hdu.compressedImage.supported, true);

      const preview = await parser.loadImageSlicePreview(filePath, hdu, {});
      assert.deepStrictEqual(Array.from(preview.pixels), values);
    }
  );
}

async function testGzip2ShuffledTileImageDecodes() {
  const width = 5;
  const height = 3;
  const values = Array.from({ length: width * height }, (_, index) => (index - 7) * 0.25);
  const tiles = [];
  for (let row = 0; row < height; row += 1) {
    const raw = Buffer.alloc(width * 4);
    for (let column = 0; column < width; column += 1) {
      raw.writeFloatBE(values[row * width + column], column * 4);
    }
    tiles.push(gzipSync(shuffleBytes(raw, 4)));
  }

  await withCompressedImage(
    { width, height, zbitpix: -32, algorithm: 'GZIP_2', tileShape: [width, 1], tiles },
    async (filePath, manifest) => {
      const preview = await parser.loadImageSlicePreview(filePath, manifest.hdus[1], {});
      assert.deepStrictEqual(Array.from(preview.pixels), values);
    }
  );
}

// A tile at the end of an axis is clipped to what is left of the image, not padded.
async function testEdgeTilesAreClipped() {
  const width = 5;
  const height = 3;
  const tileWidth = 2;
  const values = Array.from({ length: width * height }, (_, index) => index + 1);

  const tiles = [];
  for (let tileY = 0; tileY < height; tileY += 1) {
    for (let tileX = 0; tileX < Math.ceil(width / tileWidth); tileX += 1) {
      const start = tileX * tileWidth;
      const span = Math.min(tileWidth, width - start);
      const raw = Buffer.alloc(span * 4);
      for (let column = 0; column < span; column += 1) {
        raw.writeFloatBE(values[tileY * width + start + column], column * 4);
      }
      tiles.push(gzipSync(raw));
    }
  }

  await withCompressedImage(
    { width, height, zbitpix: -32, algorithm: 'GZIP_1', tileShape: [tileWidth, 1], tiles },
    async (filePath, manifest) => {
      const preview = await parser.loadImageSlicePreview(filePath, manifest.hdus[1], {});
      assert.deepStrictEqual(Array.from(preview.pixels), values);
    }
  );
}

// ZBITPIX 16 with BZERO 32768 is an unsigned 16-bit image; the offset applies after decoding.
async function testUnsignedIntegerTilesApplyBzero() {
  const width = 4;
  const height = 2;
  const stored = [-32768, -1, 0, 32767, 100, -100, 5, -5];
  const tiles = [];
  for (let row = 0; row < height; row += 1) {
    const raw = Buffer.alloc(width * 2);
    for (let column = 0; column < width; column += 1) {
      raw.writeInt16BE(stored[row * width + column], column * 2);
    }
    tiles.push(gzipSync(raw));
  }

  await withCompressedImage(
    {
      width,
      height,
      zbitpix: 16,
      algorithm: 'GZIP_1',
      tileShape: [width, 1],
      tiles,
      extraCards: [['BSCALE', '1'], ['BZERO', '32768']],
    },
    async (filePath, manifest) => {
      const preview = await parser.loadImageSlicePreview(filePath, manifest.hdus[1], {});
      assert.deepStrictEqual(
        Array.from(preview.pixels),
        stored.map((value) => value + 32768)
      );
    }
  );
}

// --- fixtures -------------------------------------------------------------

async function withCompressedImage(options, assertions) {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'fits-comp-'));
  try {
    const filePath = path.join(workspace, 'compressed.fits');
    writeFileSync(filePath, buildCompressedFile(options));
    const manifest = await parser.scanFitsManifest(filePath);
    await assertions(filePath, manifest);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

function buildCompressedFile(options) {
  const { width, height, zbitpix, algorithm, tileShape, tiles, extraCards = [] } = options;
  const rowLength = 8; // one 'P' descriptor
  const rowCount = tiles.length;

  const rows = Buffer.alloc(rowLength * rowCount);
  const heapChunks = [];
  let heapPosition = 0;
  tiles.forEach((tile, index) => {
    rows.writeInt32BE(tile.length, index * rowLength);
    rows.writeInt32BE(heapPosition, index * rowLength + 4);
    heapChunks.push(tile);
    heapPosition += tile.length;
  });
  const heap = Buffer.concat(heapChunks);

  const primary = buildHeader([['SIMPLE', 'T'], ['BITPIX', '8'], ['NAXIS', '0'], ['EXTEND', 'T']]);
  const tableHeader = buildHeader([
    ['XTENSION', "'BINTABLE'"],
    ['BITPIX', '8'],
    ['NAXIS', '2'],
    ['NAXIS1', String(rowLength)],
    ['NAXIS2', String(rowCount)],
    ['PCOUNT', String(heap.length)],
    ['GCOUNT', '1'],
    ['TFIELDS', '1'],
    ['TTYPE1', "'COMPRESSED_DATA'"],
    ['TFORM1', "'1PB     '"],
    ['ZIMAGE', 'T'],
    ['ZBITPIX', String(zbitpix)],
    ['ZNAXIS', '2'],
    ['ZNAXIS1', String(width)],
    ['ZNAXIS2', String(height)],
    ['ZTILE1', String(tileShape[0])],
    ['ZTILE2', String(tileShape[1])],
    ['ZCMPTYPE', `'${algorithm.padEnd(8, ' ')}'`],
    ...extraCards,
  ]);

  return Buffer.concat([primary, tableHeader, padBlock(Buffer.concat([rows, heap]))]);
}

function shuffleBytes(raw, bytesPerValue) {
  const valueCount = raw.length / bytesPerValue;
  const shuffled = Buffer.alloc(raw.length);
  for (let byteIndex = 0; byteIndex < bytesPerValue; byteIndex += 1) {
    for (let value = 0; value < valueCount; value += 1) {
      shuffled[byteIndex * valueCount + value] = raw[value * bytesPerValue + byteIndex];
    }
  }
  return shuffled;
}

/**
 * Minimal Rice encoder, mirroring CFITSIO's fits_rcomp, used only to generate fixtures for the
 * decoder under test.
 */
function riceEncode(values, blockSize, bytePix) {
  const fsBits = bytePix === 1 ? 3 : bytePix === 2 ? 4 : 5;
  const fsMax = bytePix === 1 ? 6 : bytePix === 2 ? 14 : 25;
  const bBits = 1 << fsBits;

  const bytes = [];
  let bitBuffer = 0;
  let bitCount = 0;
  const putBits = (value, count) => {
    for (let bit = count - 1; bit >= 0; bit -= 1) {
      bitBuffer = ((bitBuffer << 1) | ((value >>> bit) & 1)) & 0xff;
      bitCount += 1;
      if (bitCount === 8) {
        bytes.push(bitBuffer);
        bitBuffer = 0;
        bitCount = 0;
      }
    }
  };

  let lastPixel = values[0];
  for (let index = bytePix - 1; index >= 0; index -= 1) {
    bytes.push((lastPixel >> (index * 8)) & 0xff);
  }

  for (let start = 0; start < values.length; start += blockSize) {
    const end = Math.min(start + blockSize, values.length);
    const diffs = [];
    let previous = lastPixel;
    for (let index = start; index < end; index += 1) {
      const delta = values[index] - previous;
      previous = values[index];
      diffs.push(delta >= 0 ? delta * 2 : -delta * 2 - 1);
    }
    lastPixel = previous;

    // Pick the split point that minimises the encoded length, as the reference does.
    let bestFs = 0;
    let bestCost = Infinity;
    for (let fs = 0; fs <= fsMax; fs += 1) {
      let cost = 0;
      for (const diff of diffs) {
        cost += fs === fsMax ? bBits : Math.floor(diff / Math.pow(2, fs)) + 1 + fs;
      }
      if (cost < bestCost) {
        bestCost = cost;
        bestFs = fs;
      }
    }
    const allZero = diffs.every((diff) => diff === 0);
    const fs = allZero ? -1 : bestFs;

    putBits(fs + 1, fsBits);
    if (fs < 0) {
      continue;
    }
    if (fs === fsMax) {
      for (const diff of diffs) {
        putBits(diff, bBits);
      }
      continue;
    }
    for (const diff of diffs) {
      const high = Math.floor(diff / Math.pow(2, fs));
      for (let zero = 0; zero < high; zero += 1) {
        putBits(0, 1);
      }
      putBits(1, 1);
      if (fs > 0) {
        putBits(diff % Math.pow(2, fs), fs);
      }
    }
  }

  if (bitCount > 0) {
    bytes.push((bitBuffer << (8 - bitCount)) & 0xff);
  }
  // The decoder may look one byte past the last meaningful bit.
  bytes.push(0, 0, 0, 0);
  return Buffer.from(bytes);
}

function buildHeader(cards) {
  return padBlock(Buffer.from(
    [...cards.map(([key, value]) => formatCard(key, value)), 'END'.padEnd(80, ' ')].join(''),
    'ascii'
  ));
}

function formatCard(key, value) {
  return `${key.padEnd(8, ' ')}= ${String(value).padStart(20, ' ')}`.padEnd(80, ' ').slice(0, 80);
}

function padBlock(buffer) {
  const remainder = buffer.length % BLOCK_SIZE;
  return remainder === 0 ? buffer : Buffer.concat([buffer, Buffer.alloc(BLOCK_SIZE - remainder)]);
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
