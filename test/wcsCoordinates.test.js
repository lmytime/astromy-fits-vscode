// Pixel-to-sky regression tests for media/simpleFitsImagePreview.js.
//
// Expected values were produced with astropy 6.0.1 (astropy.wcs.WCS.all_pix2world, 1-based
// pixels) and are asserted to 1 milliarcsecond. Before these tests, every projection other than
// TAN was treated as a plain linear RA offset, which dropped the 1/cos(dec) term and put the
// RA readout up to ~53 arcsec off on the shipped RA---SIN examples.
const assert = require('assert');
const { readFileSync } = require('fs');
const path = require('path');
const vm = require('vm');

const MILLIARCSEC_IN_DEG = 1 / 3600 / 1000;

const CASES = [
  {
    "projection": "TAN",
    "crval": [
      150.1,
      2.2
    ],
    "cd": [
      [
        -0.0001,
        0.0
      ],
      [
        0.0,
        0.0001
      ]
    ],
    "crpix": [
      100.0,
      100.0
    ],
    "samples": [
      {
        "x": 1,
        "y": 1,
        "ra": 150.1099072366488,
        "dec": 2.190099967389272
      },
      {
        "x": 120,
        "y": 90,
        "ra": 150.09799852608822,
        "dec": 2.1989999986597466
      },
      {
        "x": 200,
        "y": 10,
        "ra": 150.08999268421698,
        "dec": 2.1909999666869164
      },
      {
        "x": 37,
        "y": 155,
        "ra": 150.10630467027605,
        "dec": 2.2054999866439813
      }
    ]
  },
  {
    "projection": "SIN",
    "crval": [
      206.9997,
      23.7967
    ],
    "cd": [
      [
        -0.0005,
        0.0
      ],
      [
        0.0,
        0.0005
      ]
    ],
    "crpix": [
      343.0,
      -331.0
    ],
    "samples": [
      {
        "x": 1,
        "y": 1,
        "ra": 207.18682877401378,
        "dec": 23.962587558723232
      },
      {
        "x": 120,
        "y": 90,
        "ra": 207.12175882239865,
        "dec": 24.00715255208183
      },
      {
        "x": 200,
        "y": 10,
        "ra": 207.0779465758317,
        "dec": 23.967180552088713
      },
      {
        "x": 37,
        "y": 155,
        "ra": 207.16723119561925,
        "dec": 24.039610472869054
      }
    ]
  },
  {
    "projection": "ARC",
    "crval": [
      83.6,
      -5.4
    ],
    "cd": [
      [
        -0.002,
        0.0
      ],
      [
        0.0,
        0.002
      ]
    ],
    "crpix": [
      50.0,
      50.0
    ],
    "samples": [
      {
        "x": 1,
        "y": 1,
        "ra": 83.69845287954499,
        "dec": -5.497992028476735
      },
      {
        "x": 120,
        "y": 90,
        "ra": 83.45939437431973,
        "dec": -5.319983913473155
      },
      {
        "x": 200,
        "y": 10,
        "ra": 83.29862270581157,
        "dec": -5.479925382751929
      },
      {
        "x": 37,
        "y": 155,
        "ra": 83.62610697510141,
        "dec": -5.189999449755644
      }
    ]
  },
  {
    "projection": "STG",
    "crval": [
      10.0,
      60.0
    ],
    "cd": [
      [
        -0.001,
        0.0
      ],
      [
        0.0,
        0.001
      ]
    ],
    "crpix": [
      25.0,
      25.0
    ],
    "samples": [
      {
        "x": 1,
        "y": 1,
        "ra": 10.04796519330001,
        "dec": 59.975991301479475
      },
      {
        "x": 120,
        "y": 90,
        "ra": 9.80962643269332,
        "dec": 60.06486326724469
      },
      {
        "x": 200,
        "y": 10,
        "ra": 9.650162161484877,
        "dec": 59.98453735245809
      },
      {
        "x": 37,
        "y": 155,
        "ra": 9.975905280334816,
        "dec": 60.12999775765189
      }
    ]
  },
  {
    "projection": "ZEA",
    "crval": [
      266.4,
      -29.0
    ],
    "cd": [
      [
        -0.005,
        0.0
      ],
      [
        0.0,
        0.005
      ]
    ],
    "crpix": [
      64.0,
      64.0
    ],
    "samples": [
      {
        "x": 1,
        "y": 1,
        "ra": 266.76126088104854,
        "dec": -29.314517752549847
      },
      {
        "x": 120,
        "y": 90,
        "ra": 266.0802628328519,
        "dec": -28.869621594687725
      },
      {
        "x": 200,
        "y": 10,
        "ra": 265.6204833471661,
        "dec": -29.26775287663713
      },
      {
        "x": 37,
        "y": 155,
        "ra": 266.55367989889845,
        "dec": -28.544911343392332
      }
    ]
  }
];

function loadCoordinateHelpers() {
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
    console, Math, Number, String, Array, JSON, Boolean, Object,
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
  return context.window.__fitsCoordinates;
}

function run() {
  const {
    computeWorldCoordinates,
    formatRaSexagesimal,
    formatDecSexagesimal,
    toFitsCoordinates,
  } = loadCoordinateHelpers();

  // The centre of the bottom-left array element must be FITS coordinate (1, 1), and the centre
  // of the top-right element of a 10-row image must be (w, 10).
  const height = 10;
  const bottomLeft = toFitsCoordinates(0.5, height - 0.5, height);
  assert.strictEqual(bottomLeft.pixelX, 0);
  assert.strictEqual(bottomLeft.pixelY, 0, 'FITS row 0 is the bottom display row');
  assert.strictEqual(bottomLeft.xCoord, 1);
  assert.strictEqual(bottomLeft.yCoord, 1);

  const topRow = toFitsCoordinates(4.5, 0.5, height);
  assert.strictEqual(topRow.pixelX, 4);
  assert.strictEqual(topRow.pixelY, height - 1);
  assert.strictEqual(topRow.xCoord, 5);
  assert.strictEqual(topRow.yCoord, height);

  for (const testCase of CASES) {
    const wcs = {
      frame: 'ICRS',
      unit: 'deg',
      projection: testCase.projection,
      crpix: testCase.crpix,
      crval: testCase.crval,
      cd: testCase.cd,
    };
    for (const sample of testCase.samples) {
      const world = computeWorldCoordinates(wcs, sample.x, sample.y);
      const deltaRa = Math.abs(((world.raDeg - sample.ra + 180) % 360) - 180)
        * Math.cos(sample.dec * Math.PI / 180);
      const deltaDec = Math.abs(world.decDeg - sample.dec);
      assert(
        deltaRa < MILLIARCSEC_IN_DEG,
        `${testCase.projection} RA at (${sample.x}, ${sample.y}): off by ${(deltaRa * 3600).toFixed(4)} arcsec`
      );
      assert(
        deltaDec < MILLIARCSEC_IN_DEG,
        `${testCase.projection} Dec at (${sample.x}, ${sample.y}): off by ${(deltaDec * 3600).toFixed(4)} arcsec`
      );
      assert.strictEqual(world.frame, 'ICRS');
    }
  }

  // SIP distortion. Reference values from astropy 6.0.1 with the same coefficients; ignoring
  // SIP costs up to 1.2 arcsec at the detector corners on the JWST frames in exampleFiles/.
  const sipWcs = {
    frame: 'ICRS',
    unit: 'deg',
    projection: 'TAN',
    crpix: [1024, 1024],
    crval: [150.1, 2.2],
    cd: [[-1e-5, 0], [0, 1e-5]],
    sip: {
      aOrder: 2,
      bOrder: 2,
      a: [[0, 0, 1.7e-6], [0, -1.2e-5, 0], [-1.8e-6, 0, 0]],
      b: [[0, 0, -9e-7], [0, 8e-6, 0], [2.5e-6, 0, 0]],
    },
  };
  const sipSamples = [
    { x: 1, y: 1, ra: 150.11036419883797, dec: 2.1898704310970785 },
    { x: 512, y: 700, ra: 150.1051466229304, dec: 2.1967788710055904 },
    { x: 2048, y: 2048, ra: 150.08987934791693, dec: 2.2103406287352474 },
    { x: 1024, y: 1024, ra: 150.1, dec: 2.200000000000003 },
  ];
  let sipCorrectionSeen = 0;
  for (const sample of sipSamples) {
    const world = computeWorldCoordinates(sipWcs, sample.x, sample.y);
    const deltaRa = Math.abs(((world.raDeg - sample.ra + 180) % 360) - 180)
      * Math.cos(sample.dec * Math.PI / 180);
    assert(
      deltaRa < MILLIARCSEC_IN_DEG && Math.abs(world.decDeg - sample.dec) < MILLIARCSEC_IN_DEG,
      `SIP at (${sample.x}, ${sample.y}): off by ${(deltaRa * 3600).toFixed(4)} arcsec in RA`
    );

    // The same position without SIP must differ, or the polynomial is not being applied.
    const undistorted = computeWorldCoordinates({ ...sipWcs, sip: null }, sample.x, sample.y);
    sipCorrectionSeen = Math.max(
      sipCorrectionSeen,
      Math.abs(undistorted.decDeg - world.decDeg) * 3600
    );
  }
  assert(
    sipCorrectionSeen > 0.05,
    `the SIP terms should move the answer measurably; largest shift was ${sipCorrectionSeen} arcsec`
  );

  // An unknown projection still gets the cos(dec) correction and is flagged as approximate.
  const unknown = computeWorldCoordinates(
    { frame: 'FK5', unit: 'deg', projection: 'LINEAR', crpix: [1, 1], crval: [10, 60], cd: [[-1e-3, 0], [0, 1e-3]] },
    101,
    1
  );
  assert.strictEqual(unknown.approximate, true);
  assert.strictEqual(unknown.frame, 'FK5');
  const expectedRa = 10 + (-1e-3 * 100) / Math.cos(60 * Math.PI / 180);
  assert(Math.abs(unknown.raDeg - expectedRa) < 1e-9, `linear fallback RA: ${unknown.raDeg}`);

  // Sexagesimal formatting: signs and rounding carries.
  assert.strictEqual(formatRaSexagesimal(0), '00:00:00.000');
  assert.strictEqual(formatRaSexagesimal(359.9999999), '00:00:00.000', 'rounding must wrap, not print 24:00:00');
  assert.strictEqual(formatDecSexagesimal(-0.5), '-00:30:00.00', 'a negative sign must survive a zero degree part');
  assert.strictEqual(formatDecSexagesimal(23.5), '+23:30:00.00');
}

run();
