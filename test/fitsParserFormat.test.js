// Regression tests for FITS-format handling that real-world files exercise but the
// synthetic cube fixtures do not: quoted values containing '/', CONTINUE long strings,
// exact Min/Max scale limits, binary-table field widths for P/Q/X/C/M columns,
// NUL-padded character columns, and TBCOL-positioned ASCII tables.
const assert = require('assert');
const { mkdtempSync, rmSync, writeFileSync } = require('fs');
const os = require('os');
const path = require('path');

const parser = require('../out/fitsParser.js');

const BLOCK_SIZE = 2880;

async function run() {
  await testQuotedValuesKeepEmbeddedSlashes();
  await testContinueCardsAreStitched();
  await testCommentOnlyEqualsIsNotAValue();
  await testMinMaxUsesEveryPixel();
  await testBlankIsIgnoredForFloatImages();
  await testVariableLengthAndBitColumnsKeepRowAlignment();
  await testCharacterColumnsDropNulPadding();
  await testAsciiTableUsesTbcol();
  await testCompressedImageIsReported();
  await testTransposedSliceMatchesTranspose();
  await testBufferedReaderRefillsItsWindow();
  await testUnsignedAndScaledColumnsUseTzeroTscal();
  await testZeroLengthAxisMeansNoData();
  await testCsvExportQuotesWhatItMust();
  await testOversizedTableIsRefusedWithAClearMessage();
  await testZScaleTracksTheSkyNotTheBrightTail();
  await testScaleSampleCoversTheWholeFrame();
}

// The point of zscale is that it fits the sky and rejects the bright tail, so a frame that is
// mostly faint background with a few bright sources gets limits near the background -- not a
// range stretched to the sources, which is what a percentile cut gives.
async function testZScaleTracksTheSkyNotTheBrightTail() {
  const width = 200;
  const height = 200;
  await withImage(
    {
      bitpix: -32,
      dimensions: [width, height],
      valueAt: ([x, y]) => {
        // A tight background plus bright pixels covering about 7% of the frame -- enough to sit
        // above the 95th percentile, so a percentile-based approximation is dragged into the
        // bright regime, while still well inside what rejection can discard.
        const background = 100 + ((x * 7 + y * 13) % 11);
        const isSource = (x * 3 + y * 5) % 15 === 0;
        return isSource ? 100000 : background;
      },
    },
    async (filePath, manifest) => {
      const preview = await parser.loadImageSlicePreview(filePath, manifest.hdus[0], {});
      const [low, high] = preview.scaleModes.zscale;
      const [, maximum] = preview.scaleModes.minmax;

      assert.strictEqual(maximum, 100000, 'the sources are still in the data');
      const [, percentileHigh] = preview.scaleModes.pct95;
      assert(
        percentileHigh > 1000,
        `the fixture must actually drag the percentiles up; got ${percentileHigh}`
      );
      assert(
        high < 1000,
        `zscale should sit near the background, not the sources; got ${low}..${high}`
      );
      assert(low < 115 && high > 100, `zscale should bracket the background; got ${low}..${high}`);
    }
  );
}

// A single flat stride through the array can land on the same few columns forever, so a frame
// whose columns differ must still be sampled across its full width.
async function testScaleSampleCoversTheWholeFrame() {
  // 1024x1024 is the size that exposes the old behaviour: a flat stride of
  // floor(1048576 / 16384) = 64 divides the width, so it only ever visited columns that are
  // multiples of 64 -- 16 columns out of 1024. The bright band below sits at columns 33-48,
  // which such a walk never reaches, and is wide enough (1.6% of the frame) to move the 99th
  // percentile once it is actually sampled.
  const width = 1024;
  const height = 1024;
  await withImage(
    {
      bitpix: -32,
      dimensions: [width, height],
      valueAt: ([x]) => (x >= 33 && x <= 48 ? 500 : 1),
    },
    async (filePath, manifest) => {
      const preview = await parser.loadImageSlicePreview(filePath, manifest.hdus[0], {});
      const [, high] = preview.scaleModes.pct99;
      assert(high > 100, `the bright columns must reach the percentile limits; got ${high}`);
    }
  );
}

// CSV must survive a round trip through a real parser: multi-element cells contain commas and
// would otherwise widen the row, and a quote inside a value has to be doubled.
async function testCsvExportQuotesWhatItMust() {
  const rowLength = 20;
  const row = Buffer.alloc(rowLength, 0x20);
  row.write('say "hi", ok', 0, 'ascii');
  row.writeFloatBE(1.5, 12);
  row.writeFloatBE(2.5, 16);

  await withBinTable(
    {
      rowLength,
      rowCount: 1,
      fieldCount: 2,
      columns: [
        ['TTYPE1', "'NOTE    '"], ['TFORM1', "'12A     '"],
        ['TTYPE2', "'FLUX    '"], ['TFORM2', "'2E      '"], ['TUNIT2', "'Jy      '"],
      ],
      rows: row,
    },
    async (filePath, manifest) => {
      const table = await parser.loadTablePreview(filePath, manifest.hdus[1]);
      const csv = parser.buildTableCsv(table, [0]);
      const lines = csv.split('\r\n');

      assert.strictEqual(lines[0], 'NOTE,FLUX [Jy]', 'units belong in the header');
      assert.strictEqual(lines[1], '"say ""hi"", ok","[1.5, 2.5]"');
      assert.strictEqual(lines[2], '', 'the file should end with a newline');

      assert.deepStrictEqual(parseCsv(csv), [
        ['NOTE', 'FLUX [Jy]'],
        ['say "hi", ok', '[1.5, 2.5]'],
      ]);
    }
  );
}

// A table larger than the preview budget must fail with something a user can act on rather than
// exhausting the extension host.
async function testOversizedTableIsRefusedWithAClearMessage() {
  assert.strictEqual(typeof parser.MAX_TABLE_BYTES, 'number');
  const rowLength = 8;
  const rowCount = Math.ceil(parser.MAX_TABLE_BYTES / rowLength) + 1;

  await withWorkspace(async (workspace) => {
    const filePath = path.join(workspace, 'huge.fits');
    // Declare an enormous table without writing one: the guard must trip before any read.
    const primary = buildHeader([['SIMPLE', 'T'], ['BITPIX', '8'], ['NAXIS', '0'], ['EXTEND', 'T']]);
    const tableHeader = buildHeader([
      ['XTENSION', "'BINTABLE'"], ['BITPIX', '8'], ['NAXIS', '2'],
      ['NAXIS1', String(rowLength)], ['NAXIS2', String(rowCount)],
      ['PCOUNT', '0'], ['GCOUNT', '1'], ['TFIELDS', '1'],
      ['TTYPE1', "'VALUE   '"], ['TFORM1', "'D       '"],
    ]);
    writeFileSync(filePath, Buffer.concat([primary, tableHeader]));

    const manifest = await parser.scanFitsManifest(filePath);
    await assert.rejects(
      () => parser.loadTablePreview(filePath, manifest.hdus[1]),
      /too large for the built-in preview/
    );
  });
}

/** Minimal RFC 4180 reader, used to confirm the export parses back to the original values. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"') {
      quoted = true;
    } else if (character === ',') {
      row.push(field);
      field = '';
    } else if (character === '\r' && text[index + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      index += 1;
    } else {
      field += character;
    }
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// TZEROn is how FITS spells "unsigned": TFORM 'I' with TZERO 32768 is uint16. Ignoring it makes
// large unsigned values read back as negative numbers.
async function testUnsignedAndScaledColumnsUseTzeroTscal() {
  const rowLength = 12;
  const row = Buffer.alloc(rowLength);
  // Stored int16 -1 is unsigned 32767; without TZERO it reads back as a negative number.
  row.writeInt16BE(-1, 0);
  row.writeInt16BE(32767, 2);       // top of the uint16 range -> 65535
  row.writeInt32BE(-2147483648, 4); // bottom of the uint32 range -> 0
  row.writeInt16BE(10, 8);          // TSCAL 0.5 / TZERO 3 -> 8
  row.writeInt16BE(4, 10);          // no scaling -> 4

  await withBinTable(
    {
      rowLength,
      rowCount: 1,
      fieldCount: 5,
      columns: [
        ['TTYPE1', "'U16LOW  '"], ['TFORM1', "'I       '"], ['TZERO1', '32768'], ['TSCAL1', '1'],
        ['TTYPE2', "'U16MAX  '"], ['TFORM2', "'I       '"], ['TZERO2', '32768'], ['TSCAL2', '1'],
        ['TTYPE3', "'U32     '"], ['TFORM3', "'J       '"], ['TZERO3', '2147483648'], ['TSCAL3', '1'],
        ['TTYPE4', "'SCALED  '"], ['TFORM4', "'I       '"], ['TZERO4', '3'], ['TSCAL4', '0.5'],
        ['TTYPE5', "'PLAIN   '"], ['TFORM5', "'I       '"],
      ],
      rows: row,
    },
    async (filePath, manifest) => {
      const table = await parser.loadTablePreview(filePath, manifest.hdus[1]);
      const row0 = parser.readTableRow(table, 0);
      assert.deepStrictEqual(row0, ['32767', '65535', '0', '8', '4']);
    }
  );
}

// A zero-length axis means the HDU carries no data unit at all. Treating it as length 1 invents
// a phantom data block and pushes every following HDU offset out of alignment.
async function testZeroLengthAxisMeansNoData() {
  await withWorkspace(async (workspace) => {
    const filePath = path.join(workspace, 'zero-axis.fits');
    const primary = buildHeader([
      ['SIMPLE', 'T'], ['BITPIX', '16'], ['NAXIS', '2'], ['NAXIS1', '0'], ['NAXIS2', '5'], ['EXTEND', 'T'],
    ]);
    const imageData = Buffer.alloc(4 * 3 * 4);
    for (let index = 0; index < 12; index += 1) {
      imageData.writeFloatBE(index, index * 4);
    }
    const extension = buildHeader([
      ['XTENSION', "'IMAGE   '"], ['BITPIX', '-32'], ['NAXIS', '2'],
      ['NAXIS1', '4'], ['NAXIS2', '3'], ['PCOUNT', '0'], ['GCOUNT', '1'],
    ]);
    writeFileSync(filePath, Buffer.concat([primary, extension, padBlock(imageData)]));

    const manifest = await parser.scanFitsManifest(filePath);
    assert.strictEqual(manifest.hdus.length, 2, 'the following HDU must still be found');
    assert.strictEqual(manifest.hdus[0].dataByteLength, 0);
    assert.strictEqual(manifest.hdus[0].hasData, false);

    const preview = await parser.loadImageSlicePreview(filePath, manifest.hdus[1], {});
    assert.strictEqual(preview.width, 4);
    assert.strictEqual(preview.height, 3);
    assert.deepStrictEqual(Array.from(preview.pixels), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
}

// The slice, collapse and spectrum paths all hop around the data unit, so the reader's window
// has to refill correctly when a request falls before, after, or astride the current window.
async function testBufferedReaderRefillsItsWindow() {
  const { open } = require('fs/promises');
  await withWorkspace(async (workspace) => {
    const filePath = path.join(workspace, 'bytes.bin');
    const total = 4096;
    const source = Buffer.alloc(total);
    for (let index = 0; index < total; index += 1) {
      source[index] = index % 251;
    }
    writeFileSync(filePath, source);

    const handle = await open(filePath, 'r');
    try {
      const reader = new parser.BufferedFileReader(handle, 64);
      const offsets = [
        0, 32, 1000, 999, 63, 64, 4000, 12, 3000, 2999, 4090,
        // Straddle a window boundary and request more than the window holds.
        60, 2048,
      ];
      for (const offset of offsets) {
        for (const length of [1, 4, 40, 200]) {
          const expectedLength = Math.min(length, total - offset);
          const bytes = await reader.read(offset, length);
          assert.strictEqual(
            bytes.byteLength,
            expectedLength,
            `read(${offset}, ${length}) returned ${bytes.byteLength} bytes`
          );
          assert.deepStrictEqual(
            Buffer.from(bytes),
            source.subarray(offset, offset + expectedLength),
            `read(${offset}, ${length}) returned the wrong bytes`
          );
        }
      }
    } finally {
      await handle.close();
    }
  });
}

async function testQuotedValuesKeepEmbeddedSlashes() {
  await withImage(
    {
      bitpix: -32,
      dimensions: [2, 2],
      valueAt: () => 1,
      extraCards: [
        ['BUNIT', "'Jy/beam '"],
        ['CTYPE3', "'FREQ    '"],
        ['CUNIT3', "'m/s     '"],
        ['FILENAME', "'a/b/c.fits'"],
      ],
    },
    async (filePath, manifest) => {
      const preview = await parser.loadImagePreview(filePath, manifest.hdus[0]);
      assert.strictEqual(preview.bunit, 'Jy/beam', 'a / inside a quoted value is part of the value');

      const cards = await parser.loadHeaderCards(filePath, manifest.hdus[0]);
      assert(cards.some((card) => card.includes('Jy/beam')));
    }
  );
}

async function testContinueCardsAreStitched() {
  await withImage(
    {
      bitpix: -32,
      dimensions: [2, 2],
      valueAt: () => 1,
      extraCards: [
        ['BUNIT', "'first-half-&'"],
        ['CONTINUE', "'second-half'"],
      ],
    },
    async (filePath, manifest) => {
      const preview = await parser.loadImagePreview(filePath, manifest.hdus[0]);
      assert.strictEqual(preview.bunit, 'first-half-second-half');
    }
  );
}

async function testCommentOnlyEqualsIsNotAValue() {
  await withImage(
    {
      bitpix: -32,
      dimensions: [2, 2],
      valueAt: () => 1,
      // The '=' here sits past column 10, so the card carries no value.
      extraCards: [['BUNIT', "'ct      '           / gain = 2.0"]],
    },
    async (filePath, manifest) => {
      const preview = await parser.loadImagePreview(filePath, manifest.hdus[0]);
      assert.strictEqual(preview.bunit, 'ct');
    }
  );
}

async function testMinMaxUsesEveryPixel() {
  // The sampler keeps at most 16384 values, so on a 160000-pixel plane it visits every 9th
  // index. Parking both extremes at indices 1 and 2 guarantees the sample never sees them.
  const width = 400;
  const height = 400;
  await withImage(
    {
      bitpix: -32,
      dimensions: [width, height],
      valueAt: ([x, y]) => {
        if (y === 0 && x === 1) {
          return 5000;
        }
        if (y === 0 && x === 2) {
          return -5000;
        }
        return 1;
      },
    },
    async (filePath, manifest) => {
      const preview = await parser.loadImageSlicePreview(filePath, manifest.hdus[0], {});
      assert.deepStrictEqual(
        preview.scaleModes.minmax,
        [-5000, 5000],
        'Min/Max must be exact, not estimated from a subsample'
      );
    }
  );
}

async function testBlankIsIgnoredForFloatImages() {
  await withImage(
    {
      bitpix: -32,
      dimensions: [2, 2],
      valueAt: () => 7,
      extraCards: [['BLANK', '7']],
    },
    async (filePath, manifest) => {
      const preview = await parser.loadImagePreview(filePath, manifest.hdus[0]);
      assert(
        Array.from(preview.pixels).every((value) => value === 7),
        'BLANK only applies to integer BITPIX'
      );
    }
  );
}

async function testVariableLengthAndBitColumnsKeepRowAlignment() {
  // E(4) + P descriptor(8) + X 9 bits -> 2 bytes + J(4) = 18 bytes per row.
  const rowLength = 18;
  const columns = [
    ['TTYPE1', "'FLUX    '"], ['TFORM1', "'E       '"],
    ['TTYPE2', "'MATRIX  '"], ['TFORM2', "'PE(763) '"],
    ['TTYPE3', "'FLAGS   '"], ['TFORM3', "'9X      '"],
    ['TTYPE4', "'ID      '"], ['TFORM4', "'J       '"],
  ];
  const row = Buffer.alloc(rowLength);
  row.writeFloatBE(1.5, 0);
  row.writeInt32BE(12, 4); // descriptor: element count
  row.writeInt32BE(0, 8); // descriptor: heap offset
  row.writeUInt8(0b10100000, 12);
  row.writeUInt8(0b10000000, 13);
  row.writeInt32BE(4242, 14);

  await withBinTable(
    { rowLength, rowCount: 1, fieldCount: 4, columns, rows: row },
    async (filePath, manifest) => {
      const table = await parser.loadTablePreview(filePath, manifest.hdus[1]);
      const row0 = parser.readTableRow(table, 0);
      const widthSum = table.columns.reduce((total, column) => total + column.byteWidth, 0);
      assert.strictEqual(widthSum, rowLength, 'field widths must add up to NAXIS1');
      assert.strictEqual(row0[0], '1.5');
      assert.strictEqual(row0[1], '[12 values]');
      assert.strictEqual(row0[2], '101000001');
      assert.strictEqual(row0[3], '4242', 'the column after a P descriptor must stay aligned');
    }
  );
}

async function testCharacterColumnsDropNulPadding() {
  const rowLength = 8;
  const row = Buffer.alloc(rowLength);
  row.write('f182m', 0, 'ascii'); // remaining bytes stay NUL

  await withBinTable(
    {
      rowLength,
      rowCount: 1,
      fieldCount: 1,
      columns: [['TTYPE1', "'FILTER  '"], ['TFORM1', "'8A      '"]],
      rows: row,
    },
    async (filePath, manifest) => {
      const table = await parser.loadTablePreview(filePath, manifest.hdus[1]);
      const row0 = parser.readTableRow(table, 0);
      assert.strictEqual(row0[0], 'f182m');
    }
  );
}

async function testAsciiTableUsesTbcol() {
  // Field 2 starts at column 12 (1-based) but field 1 is only 5 characters wide, so packing
  // the widths end to end would read the padding instead of the value.
  const rowLength = 20;
  const row = Buffer.alloc(rowLength, 0x20);
  row.write('ALPHA', 0, 'ascii');
  row.write('BETA', 11, 'ascii');

  await withAsciiTable(
    {
      rowLength,
      rowCount: 1,
      fieldCount: 2,
      columns: [
        ['TTYPE1', "'NAME    '"], ['TBCOL1', '1'], ['TFORM1', "'A5      '"],
        ['TTYPE2', "'CODE    '"], ['TBCOL2', '12'], ['TFORM2', "'A4      '"],
      ],
      rows: row,
    },
    async (filePath, manifest) => {
      const table = await parser.loadTablePreview(filePath, manifest.hdus[1]);
      const row0 = parser.readTableRow(table, 0);
      assert.deepStrictEqual(row0, ['ALPHA', 'BETA']);
    }
  );
}

async function testCompressedImageIsReported() {
  const rowLength = 8;
  await withBinTable(
    {
      rowLength,
      rowCount: 1,
      fieldCount: 1,
      columns: [
        ['TTYPE1', "'COMPRESSED_DATA'"], ['TFORM1', "'1PB(10) '"],
        ['ZIMAGE', 'T'], ['ZBITPIX', '-32'], ['ZNAXIS', '2'],
        ['ZNAXIS1', '4200'], ['ZNAXIS2', '4100'], ['ZCMPTYPE', "'RICE_1  '"],
      ],
      rows: Buffer.alloc(rowLength),
    },
    async (filePath, manifest) => {
      const compressed = manifest.hdus[1].compressedImage;
      assert(compressed, 'ZIMAGE = T must be surfaced on the manifest');
      assert.deepStrictEqual(compressed.dimensions, [4200, 4100]);
      assert.strictEqual(compressed.bitpix, -32);
      assert.strictEqual(compressed.algorithm, 'RICE_1');
    }
  );
}

async function testTransposedSliceMatchesTranspose() {
  const width = 24;
  const height = 17;
  const depth = 3;
  await withImage(
    {
      bitpix: -32,
      dimensions: [width, height, depth],
      valueAt: ([x, y, z]) => x * 1000 + y * 10 + z,
    },
    async (filePath, manifest) => {
      const hdu = manifest.hdus[0];
      const normal = await parser.loadImageSlicePreview(filePath, hdu, { xAxis: 0, yAxis: 1 });
      const swapped = await parser.loadImageSlicePreview(filePath, hdu, { xAxis: 1, yAxis: 0 });
      assert.strictEqual(swapped.width, height);
      assert.strictEqual(swapped.height, width);
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          assert.strictEqual(
            swapped.pixels[x * height + y],
            normal.pixels[y * width + x],
            `pixel (${x}, ${y}) must survive the buffered non-contiguous read path`
          );
        }
      }
    }
  );
}

// --- fixtures -------------------------------------------------------------

async function withWorkspace(callback) {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'fits-format-'));
  try {
    await callback(workspace);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

async function withImage(options, assertions) {
  await withWorkspace(async (workspace) => {
    const filePath = path.join(workspace, 'image.fits');
    writeFitsImage(filePath, options);
    const manifest = await parser.scanFitsManifest(filePath);
    await assertions(filePath, manifest);
  });
}

async function withBinTable(options, assertions) {
  await withTable('BINTABLE', options, assertions);
}

async function withAsciiTable(options, assertions) {
  await withTable('TABLE', options, assertions);
}

async function withTable(extension, options, assertions) {
  await withWorkspace(async (workspace) => {
    const filePath = path.join(workspace, 'table.fits');
    const primary = buildHeader([
      ['SIMPLE', 'T'], ['BITPIX', '8'], ['NAXIS', '0'], ['EXTEND', 'T'],
    ]);
    const tableHeader = buildHeader([
      ['XTENSION', `'${extension.padEnd(8, ' ')}'`],
      ['BITPIX', '8'],
      ['NAXIS', '2'],
      ['NAXIS1', String(options.rowLength)],
      ['NAXIS2', String(options.rowCount)],
      ['PCOUNT', '0'],
      ['GCOUNT', '1'],
      ['TFIELDS', String(options.fieldCount)],
      ...options.columns,
    ]);
    writeFileSync(filePath, Buffer.concat([primary, tableHeader, padBlock(options.rows)]));
    const manifest = await parser.scanFitsManifest(filePath);
    await assertions(filePath, manifest);
  });
}

function writeFitsImage(filePath, options) {
  const { bitpix, dimensions, valueAt, extraCards = [] } = options;
  const header = buildHeader([
    ['SIMPLE', 'T'],
    ['BITPIX', String(bitpix)],
    ['NAXIS', String(dimensions.length)],
    ...dimensions.map((size, index) => [`NAXIS${index + 1}`, String(size)]),
    ...extraCards,
  ]);

  const pixelCount = dimensions.reduce((acc, size) => acc * size, 1);
  const data = Buffer.alloc(pixelCount * 4);
  for (let offset = 0; offset < pixelCount; offset += 1) {
    data.writeFloatBE(valueAt(coordinatesFromOffset(offset, dimensions)), offset * 4);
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

function buildHeader(cards) {
  return padBlock(Buffer.from(
    [...cards.map(([key, value]) => formatCard(key, value)), 'END'.padEnd(80, ' ')].join(''),
    'ascii'
  ));
}

function formatCard(key, value) {
  // CONTINUE cards carry a bare string, not a "key = value" pair.
  if (key === 'CONTINUE') {
    return `CONTINUE  ${value}`.padEnd(80, ' ').slice(0, 80);
  }
  return `${key.padEnd(8, ' ')}= ${String(value).padStart(20, ' ')}`.padEnd(80, ' ').slice(0, 80);
}

function padBlock(buffer) {
  const remainder = buffer.length % BLOCK_SIZE;
  if (remainder === 0) {
    return buffer;
  }
  return Buffer.concat([buffer, Buffer.alloc(BLOCK_SIZE - remainder, 0x20)]);
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
