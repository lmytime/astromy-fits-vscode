const assert = require('assert');

const {
  sortTableRowIndices,
} = require('../out/fitsParser.js');

// sortTableRowIndices takes a cell accessor so it can sort a table whose rows are decoded on
// demand; this adapter keeps the fixture below expressed as plain rows.
const sortRows = (rowIndices, sort) =>
  sortTableRowIndices((rowIndex, columnIndex) => table.rows[rowIndex]?.[columnIndex] ?? '', rowIndices, sort);

const table = {
  columns: [
    { index: 1, name: 'ID' },
    { index: 2, name: 'Name' },
    { index: 3, name: 'Flux' },
  ],
  rows: [
    ['10', 'beta', '0.2'],
    ['2', 'alpha', '1.5'],
    ['1', 'gamma', ''],
    ['11', 'Alpha', '1.05'],
  ],
};

assert.deepStrictEqual(
  sortRows([0, 1, 2, 3], { columnIndex: 0, direction: 'asc' }),
  [2, 1, 0, 3]
);

assert.deepStrictEqual(
  sortRows([0, 1, 2, 3], { columnIndex: 0, direction: 'desc' }),
  [3, 0, 1, 2]
);

assert.deepStrictEqual(
  sortRows([0, 1, 2, 3], { columnIndex: 1, direction: 'asc' }),
  [1, 3, 0, 2]
);

assert.deepStrictEqual(
  sortRows([0, 1, 2, 3], { columnIndex: 2, direction: 'desc' }),
  [1, 3, 0, 2]
);
