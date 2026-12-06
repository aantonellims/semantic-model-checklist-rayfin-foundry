import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HIGH_CONFIDENCE, MEDIUM_CONFIDENCE, TAGS, VERDICTS, compareResults, diagnose, displayColumns, hasOrderBy, normalizeCell, normalizeResult,
  referencedObjects, scoredShare, scoreQuestion, summarizeRun,
} from '../src/core/comparator.js';

const table = (columns, ...rows) => ({ columns, rows });
const answerable = { kind: 'answerable' };
const grade = (expected, actual, question = answerable, extra = {}) => scoreQuestion({ question, grounds: [expected], answer: { status: 'answered', result: actual }, ...extra });

// ---- normalising ----

test('a cell is read the same way whatever form it came in', () => {
  const cases = [
    [null, null], [undefined, null], ['', null], ['   ', null], ['BLANK', null], ['(Blank)', null], [0, 0], [-0, 0], [5, 5], [-3.25, -3.25],
    ['12.5', 12.5], [' 12 ', 12], ['+5', 5], ['1e3', 1000], ['-0.5', -0.5], ['007', '007'], ['0', 0], ['1,234', '1,234'],
    ['123456789012345', 123456789012345], ['1234567890123456', '1234567890123456'], ['-12345678901234567890', '-12345678901234567890'],
    ['East', 'east'], ['  East  ', 'east'], ['Caf\u0065\u0301', 'caf\u00e9'], ['A\u00a0B', 'a b'], [true, 'true'], [false, 'false'], ['TRUE', 'true'],
    ['2023-01-31', '2023-01-31'], ['2023-01-31T00:00:00', '2023-01-31'], ['2023-01-31T00:00:00.000Z', '2023-01-31'], ['2023-01-31 00:00:00', '2023-01-31'],
    ['2023-01-31T00:00:00+00:00', '2023-01-31'], ['2023-01-31T10:30:00', '2023-01-31t10:30:00'], ['2023-01-31 10:30:00Z', '2023-01-31t10:30:00'],
    ['2023-01-31T10:30:00.500', '2023-01-31t10:30:00.5'], ['2023-01-31T00:00:00+01:00', '2023-01-31t00:00:00+01:00'], [10n, 10],
    [Number.NaN, 'nan'], [Number.POSITIVE_INFINITY, 'infinity'], [{ a: 1 }, '{"a":1}'],
  ];
  for (const [input, expected] of cases) assert.deepEqual(normalizeCell(input), expected, `${String(input)}`);
});

test('a result is read from the shape the Power BI query tool returns, from a table, or from an earlier normalization', () => {
  const fromTool = normalizeResult({ rowCount: 2, rows: [{ 'Geo[Region]': 'East', '[Sales]': 10 }, { 'Geo[Region]': 'West', '[Sales]': null }], isTruncated: false });
  assert.deepEqual(fromTool.columns, ['Geo[Region]', '[Sales]']);
  assert.deepEqual(fromTool.rows, [['east', 10], ['west', null]]);
  assert.deepEqual(fromTool.display, [['East', 10], ['West', null]]);
  assert.deepEqual(fromTool.numeric, [false, true]);
  assert.deepEqual([fromTool.rowCount, fromTool.truncated, fromTool.normalized], [2, false, true]);
  assert.equal(normalizeResult(fromTool), fromTool, 'normalizing twice changes nothing');
  const fromTable = normalizeResult({ columns: ['A', 'B'], rows: [[1, 'x'], [2]] });
  assert.deepEqual(fromTable.display, [[1, 'x'], [2, null]]);
  assert.deepEqual(normalizeResult({ rows: [[1, 2, 3]] }).columns, ['Column1', 'Column2', 'Column3']);
});

test('keys that only some rows have become columns, and a result that was cut short says so', () => {
  const result = normalizeResult({ rows: [{ a: 1 }, { a: 2, b: 'x' }], rowCount: 250, isTruncated: true });
  assert.deepEqual(result.columns, ['a', 'b']);
  assert.deepEqual(result.display, [[1, null], [2, 'x']]);
  assert.deepEqual([result.rowCount, result.truncated], [250, true]);
  assert.equal(normalizeResult({ rows: [{ a: 1 }], rowCount: 5 }).truncated, true, 'more rows than were returned');
});

test('nothing at all is an empty result and never an error', () => {
  for (const input of [undefined, null, 'text', 5, {}, { rows: 'no' }]) {
    const result = normalizeResult(input);
    assert.deepEqual([result.columns, result.rows, result.rowCount], [[], [], 0], String(input));
  }
});

test('headers are shown without their table unless that would make two columns look alike', () => {
  assert.deepEqual(displayColumns(['Sales[Region]', '[Total]']), ['Region', 'Total']);
  assert.deepEqual(displayColumns(['Sales[Region]', 'Customer[Region]']), ['Sales[Region]', 'Customer[Region]']);
});

// ---- comparing and scoring: every verdict path ----

const regions = [['East', 10], ['West', 20], ['North', 30], ['South', 40]];
const sales = (rows, columns = ['Geo[Region]', '[Sales]']) => table(columns, ...rows);

const CASES = [
  // exact answers and the tolerance
  ['identical scalar', table(['[Total]'], [100]), table(['[Total]'], [100]), {}, 'pass', 1],
  ['a relative difference of 5e-7', table(['[Total]'], [1_000_000]), table(['[Total]'], [1_000_000.5]), {}, 'pass', 1],
  ['a relative difference of 1 percent', table(['[Total]'], [100]), table(['[Total]'], [101]), {}, 'fail', 0],
  ['an absolute difference near zero', table(['[Total]'], [0]), table(['[Total]'], [1e-10]), {}, 'pass', 1],
  ['floating point noise', table(['[Total]'], [0.3]), table(['[Total]'], [0.1 + 0.2]), {}, 'pass', 1],
  ['huge figures with decimals use the relative tolerance', table(['[Total]'], [1e12]), table(['[Total]'], [1e12 + 0.5]), {}, 'pass', 1],
  ['a figure with decimals tolerates rounding', table(['[Total]'], [12345.678]), table(['[Total]'], [12345.68]), {}, 'pass', 1],
  ['whole numbers that differ by one are different, however large', table(['[Total]'], [1e12]), table(['[Total]'], [1e12 + 1]), {}, 'fail', 0],
  ['a count that is off by one above a million', table(['[Orders]'], [2_000_000]), table(['[Orders]'], [2_000_001]), {}, 'fail', 0],
  ['a count that is off by 4,999 at five billion', table(['[Orders]'], [5e9]), table(['[Orders]'], [5e9 + 4999]), {}, 'fail', 0],
  ['keys that differ in the last digit', table(['Key', 'Sales'], [10000001, 5]), table(['Key', 'Sales'], [10000002, 5]), {}, 'fail', 0],
  ['numeric text that differs in the last digit', table(['Key'], ['1000234567']), table(['Key'], ['1000234999']), {}, 'fail', 0],
  ['an identifier of more than 15 digits is text, so a last digit counts', table(['Id'], ['1000234567890123456']), table(['Id'], ['1000234567890123457']), {}, 'fail', 0],
  ['the same long identifier', table(['Id'], ['1000234567890123456']), table(['Id'], ['1000234567890123456']), {}, 'pass', 1],
  ['a looser tolerance given by the caller', table(['[Total]'], [100]), table(['[Total]'], [100.5]), { relTol: 0.01 }, 'pass', 1],
  ['negative numbers are compared as they are', table(['[Delta]'], [-12.5]), table(['[Delta]'], [-12.5]), {}, 'pass', 1],
  ['a number with the wrong sign', table(['[Delta]'], [-12.5]), table(['[Delta]'], [12.5]), {}, 'fail', 0],
  ['a number written as text', table(['[Total]'], [12.5]), table(['[Total]'], ['12.5']), {}, 'pass', 1],
  ['text against a number', table(['[Total]'], ['abc']), table(['[Total]'], [5]), {}, 'fail', 0],
  // text, blanks, dates
  ['text with another case and spaces', table(['Region'], ['East']), table(['Region'], [' east ']), {}, 'pass', 1],
  ['a blank written as BLANK', table(['A', 'B'], ['x', null], ['y', 5]), table(['A', 'B'], ['x', 'BLANK'], ['y', 5]), {}, 'pass', 1],
  ['a blank is not zero', table(['A', 'B'], ['x', null]), table(['A', 'B'], ['x', 0]), {}, 'fail', 0],
  ['a date-time at midnight is the date', table(['D'], ['2023-01-31']), table(['D'], ['2023-01-31T00:00:00']), {}, 'pass', 1],
  ['a date-time with a time is not the date', table(['D'], ['2023-01-31']), table(['D'], ['2023-01-31T10:30:00']), {}, 'fail', 0],
  ['a boolean written as text', table(['Flag'], [true]), table(['Flag'], ['TRUE']), {}, 'pass', 1],
  ['a month written as year and month and as month and year', table(['M', 'Units'], ['2026-03', 288], ['2026-04', 371]), table(['Month', 'Units'], ['March 2026', 288], ['Apr-2026', 371]), {}, 'pass', 1],
  ['a month in the other order, abbreviated', table(['M'], ['2026-09']), table(['M'], ['2026 Sept']), {}, 'pass', 1],
  ['another month is another answer', table(['M'], ['2026-03']), table(['M'], ['April 2026']), {}, 'fail', 0],
  ['text that only starts like a month is text', table(['M'], ['may 2026 target']), table(['M'], ['2026-05']), {}, 'fail', 0],
  // several rows and their order
  ['the same rows in the same order', sales(regions), sales(regions), {}, 'pass', 1],
  ['the same rows in another order when order does not matter', sales(regions), sales([...regions].reverse()), {}, 'pass', 1],
  ['the same rows in another order when order matters', sales(regions), sales([...regions].reverse()), { ordered: true }, 'partial', 0.5],
  ['the same rows in the right order when order matters', sales(regions), sales(regions), { ordered: true }, 'pass', 1],
  ['rows that tie on every number may swap places', table(['P', 'V'], ['A', 10], ['B', 10]), table(['P', 'V'], ['B', 10], ['A', 10]), { ordered: true }, 'pass', 1],
  ['a ranking with the wrong rows', sales(regions), sales([['East', 10], ['Mars', 20], ['Venus', 30], ['Pluto', 40]]), { ordered: true }, 'fail', 0],
  ['duplicate rows are matched one to one', table(['A', 'B'], ['x', 1], ['x', 1]), table(['A', 'B'], ['x', 1]), {}, 'partial', 0.5],
  // columns: names, order, extras, missing
  ['table prefixes and brackets in the headers do not matter', sales(regions), sales(regions, ['Region', 'Sales']), {}, 'pass', 1],
  ['columns in another order', sales(regions), table(['[Sales]', 'Geo[Region]'], ...regions.map(([region, value]) => [value, region])), {}, 'pass', 1],
  ['underscores and spaces in a header are the same', table(['Total_Sales'], [5]), table(['Total Sales'], [5]), {}, 'pass', 1],
  ['other names for the same values', sales(regions), sales(regions, ['Area', 'Revenue']), {}, 'pass', 1],
  ['an extra column next to everything expected does no harm', sales(regions), sales(regions.map(([region, value], rank) => [region, value, rank + 1]), ['Region', 'Sales', 'Rank']), {}, 'pass', 1],
  ['an extra text column next to a small count that matched by its header', table(['[Orders]'], [5]), table(['Customer', 'Orders'], ['X', 5]), {}, 'pass', 1],
  ['an extra number column next to a figure with decimals that matched only by its value', table(['[Share]'], [0.8512]), table(['[Part]', '[Pct]'], [3, 0.8512]), {}, 'pass', 1],
  ['an extra number column next to several rows that matched by their values', table(['P', 'V'], ['A', 300], ['B', 200], ['C', 100]), table(['P', 'Units', 'Qty'], ['A', 9, 300], ['B', 8, 200], ['C', 7, 100]), {}, 'pass', 1],
  ['an extra number column next to a count that shares a word with its name', table(['[Orders]'], [5]), table(['[Total Orders]', '[Revenue]'], [5, 900]), {}, 'pass', 1],
  ['an extra number column next to a small count that matched only by its value could be the wrong one', table(['[Orders]'], [5]), table(['[Units]', '[Lines]'], [3, 5]), {}, 'partial', 0.75],
  ['small ranks that matched only by their values could be the wrong column too', table(['P', 'V'], ['A', 3], ['B', 2], ['C', 1]), table(['P', 'Units', 'Qty'], ['A', 9, 3], ['B', 8, 2], ['C', 7, 1]), {}, 'partial', 0.75],
  ['an extra row next to everything expected', table(['Region', 'Sales'], ['East', 10]), sales(regions), {}, 'partial', 0.75],
  ['an extra row and an extra column', table(['Region', 'Sales'], ['East', 10]), sales(regions.map(([region, value]) => [region, value, 1]), ['Region', 'Sales', 'Rank']), {}, 'partial', 0.75],
  ['a missing number column', sales(regions), table(['Region'], ...regions.map(([region]) => [region])), {}, 'fail', 0],
  ['a missing helper number column when everything else is right', table(['Region', 'Sales', 'Rank'], ...regions.map(([region, value], rank) => [region, value, rank + 1])), sales(regions, ['Region', 'Sales']), {}, 'partial', 0.5],
  ['a missing number column when one of the other values is wrong', table(['Region', 'Sales', 'Rank'], ...regions.map(([region, value], rank) => [region, value, rank + 1])), sales([['East', 10], ['West', 21], ['North', 30], ['South', 40]], ['Region', 'Sales']), {}, 'fail', 0],
  ['a missing number column when no number of the answer matches', table(['Region', 'Sales', 'Rank'], ...regions.map(([region, value], rank) => [region, value, rank + 1])), table(['Region', 'Comment'], ...regions.map(([region]) => [region, 'ok'])), {}, 'fail', 0],
  ['a sort key missing and a date column extra', table(['Quarter Number', 'Quarter', 'YTD'], [1, 'Q1', 135124], [2, 'Q2', 272644]), table(['Quarter', 'Quarter End Date', 'YTD'], ['Q1', '2025-03-31', 135124], ['Q2', '2025-06-30', 272644]), {}, 'partial', 0.5],
  ['a difference missing next to the numbers that match', table(['Q1', 'Q2', 'Difference', 'Pct'], [28460, 29157, 697, 0.024490513000702742]), table(['Q1', 'Q2', 'Change %'], [28460, 29157, 0.024490513000702742]), {}, 'partial', 0.5],
  ['a missing label column when the numbers match', sales(regions), table(['Sales'], ...regions.map(([, value]) => [value])), {}, 'partial', 0.5],
  ['a missing label column when most rows are not there either', sales(regions), table(['Sales'], [10]), {}, 'fail', 0],
  ['no column that can be matched', sales(regions), table(['Comment'], ['hello']), {}, 'fail', 0],
  // rows: missing, wrong, none
  ['three of four rows', sales(regions), sales(regions.slice(0, 3)), {}, 'partial', 0.5],
  ['two of four rows', sales(regions), sales(regions.slice(0, 2)), {}, 'partial', 0.5],
  ['one of four rows', sales(regions), sales(regions.slice(0, 1)), {}, 'fail', 0],
  ['no rows at all', table(['[Total]'], [1]), table(['[Total]']), {}, 'fail', 0],
  ['one wrong value among four', sales(regions), sales([['East', 10], ['West', 20], ['North', 31], ['South', 40]]), {}, 'fail', 0],
  ['other names, with a row missing', sales(regions), sales(regions.slice(0, 3), ['Area', 'Revenue']), {}, 'partial', 0.5],
  // units: the numbers are right up to a factor of 100, which is what the model leaves unsaid
  ['a fraction given as a percentage', table(['[Margin]'], [0.25]), table(['[Margin]'], [25]), {}, 'partial', 0.5],
  ['a percentage given as a fraction', table(['[Margin]'], [25]), table(['[Margin]'], [0.25]), {}, 'partial', 0.5],
  ['a percentage under another name', table(['[Margin]'], [0.25]), table(['[Margin %]'], [25]), {}, 'partial', 0.5],
  ['every row scaled by 100', table(['P', 'M'], ['A', 0.1], ['B', 0.2]), table(['P', 'M'], ['A', 10], ['B', 20]), {}, 'partial', 0.5],
  ['a percentage given as text', table(['[Margin]'], [0.25]), table(['[Margin]'], ['25']), {}, 'partial', 0.5],
  ['a percentage that comes with a number column missing', table(['[Margin]', '[Cost]'], [0.25, 10]), table(['[Margin]'], [25]), {}, 'fail', 0],
  ['a scaled answer with a row that nothing expected is not only a matter of units', table(['M', 'V'], ['A', 0.1]), table(['M', 'V'], ['A', 10], ['Z', 3]), {}, 'fail', 0],
  ['a result that is not a pure scale', table(['P', 'M'], ['A', 0.1], ['B', 0.2]), table(['P', 'M'], ['A', 10], ['B', 0.3]), {}, 'fail', 0],
  ['the result of the query tool itself', table(['Geo[Region]', '[Sales]'], ['East', 10]), { rowCount: 1, rows: [{ 'Geo[Region]': 'East', '[Sales]': 10 }] }, {}, 'pass', 1],
  ['a number column under another name with other numbers', sales(regions), sales(regions.map(([region, value]) => [region, value + 1]), ['Region', 'Revenue']), {}, 'fail', 0],
  ['a ranking that came back longer, with the expected rows in order', table(['P', 'V'], ['A', 3], ['B', 2], ['C', 1]), table(['P', 'V'], ['X', 9], ['A', 3], ['B', 2], ['C', 1], ['Y', 0]), { ordered: true }, 'partial', 0.75],
];

for (const [name, expected, actual, options, verdict, score] of CASES) {
  test(`grading: ${name}`, () => {
    const result = grade(expected, actual, { kind: 'answerable', ordered: options.ordered === true }, { relTol: options.relTol });
    assert.deepEqual([result.verdict, result.score], [verdict, score], JSON.stringify(result.comparison));
  });
}

test('a number that is off by exactly 100 times is a unit mismatch, and anything else is not', () => {
  const unit = (expected, actual) => compareResults(expected, actual).unitMismatch;
  assert.deepEqual(unit(table(['[M]'], [0.25]), table(['[M]'], [25])), { factor: 100 });
  assert.deepEqual(unit(table(['[M]'], [25]), table(['[M]'], [0.25])), { factor: 0.01 });
  assert.deepEqual(unit(table(['[M]'], [0.2567]), table(['[M]'], [25.7])), { factor: 100 }, 'a rounded percentage');
  assert.deepEqual(unit(table(['P', 'M'], ['A', 0.1], ['B', 0.2]), table(['P', 'M'], ['A', 10], ['B', 20])), { factor: 100 });
  assert.equal(unit(table(['[M]'], [0.25]), table(['[M]'], [26])), null);
  assert.equal(unit(table(['[M]'], [0]), table(['[M]'], [100])), null, 'zero has no scale');
  assert.equal(unit(table(['P', 'M'], ['A', 0.1], ['B', 0.2]), table(['P', 'M'], ['A', 10], ['B', 20.5])), null, 'rows scaled differently');
  assert.equal(unit(table(['P', 'M'], ['A', 0.1], ['B', 0.2]), table(['P', 'M'], ['A', 10], ['B', 0.02])), null, 'one up, one down');
  assert.equal(unit(table(['P', 'M'], ['A', 1], ['B', 2], ['C', 3]), table(['P', 'M'], ['A', 100], ['B', 200], ['X', 5])), null, 'a row that does not fit the pattern');
  assert.equal(unit(table(['[M]'], ['abc']), table(['[M]'], ['abd'])), null, 'text');
  const keys = Array.from({ length: 120 }, (_, index) => `k${index}`);
  assert.equal(unit(table(['K', 'V'], ...keys.map((key, index) => [key, index + 1])), table(['K', 'V'], ...keys.map((key, index) => [key, (index + 1) * 100]))), null, 'a list of differences that was cut short is not claimed to be a pure scale');
  assert.deepEqual(unit(table(['K', 'V'], ...keys.slice(0, 20).map((key, index) => [key, index + 1])), table(['K', 'V'], ...keys.slice(0, 20).map((key, index) => [key, (index + 1) * 100]))), { factor: 100 }, 'while a whole one is');
});

test('a comparison reports what matched, what is missing and what is extra', () => {
  const result = compareResults(sales(regions), sales([['East', 10], ['West', 99], ['Mars', 5]], ['Region', 'Sales', 'Note'].slice(0, 2)), { ordered: true });
  assert.deepEqual(result.mapping, [{ expected: 'Region', actual: 'Region', by: 'header' }, { expected: 'Sales', actual: 'Sales', by: 'header' }]);
  assert.deepEqual([result.expectedRows, result.actualRows, result.matchedRows, result.recall, result.precision], [4, 3, 1, 0.25, 1 / 3]);
  assert.deepEqual(result.missingRows, [1, 2, 3]);
  assert.deepEqual(result.extraRows, [1, 2]);
  assert.equal(result.orderOk, true);
  assert.deepEqual(result.valueMismatches, [{ row: 'West', column: 'Sales', expected: 20, actual: 99, wrongNumber: true }]);
  assert.deepEqual([result.columnCoverage, result.missingColumns, result.extraColumns, result.unitMismatch], [1, [], [], null]);
  assert.equal(compareResults(sales(regions), sales(regions)).orderOk, null, 'order is only judged when it matters');
});

test('columns that were not matched are named, and the numeric ones are told apart', () => {
  const result = compareResults(
    table(['Geo[Region]', '[Sales]', '[Profit]'], ['East', 1, 2]),
    table(['Geo[Region]', 'Notes', 'Rank'], ['East', 'x', 'y']),
  );
  assert.deepEqual(result.missingColumns, ['Sales', 'Profit']);
  assert.deepEqual(result.missingNumeric, ['Sales', 'Profit']);
  assert.equal(result.matchedNumeric, 0);
  assert.deepEqual(result.extraColumns, ['Notes', 'Rank']);
  assert.ok(Math.abs(result.columnCoverage - 1 / 3) < 1e-9);
  const labels = compareResults(table(['Region', '[Sales]'], ['East', 1]), table(['[Sales]'], [1]));
  assert.deepEqual([labels.missingColumns, labels.missingNumeric], [['Region'], []]);
});

test('columns are matched by header first, so a measure with a lookalike name is not confused with another', () => {
  const result = compareResults(
    table(['Region', 'Sales', 'Cost'], ['East', 10, 7], ['West', 20, 12]),
    table(['Cost', 'Sales', 'Region'], [7, 10, 'East'], [12, 20, 'West']),
  );
  assert.deepEqual(result.mapping.map((entry) => [entry.expected, entry.actual, entry.by]), [['Region', 'Region', 'header'], ['Sales', 'Sales', 'header'], ['Cost', 'Cost', 'header']]);
  assert.equal(result.recall, 1);
});

test('two columns with the same header in different tables are told apart by their values', () => {
  const result = compareResults(
    table(['Sales[Amount]', 'Returns[Amount]'], [10, 1], [20, 2]),
    table(['Returns[Amount]', 'Sales[Amount]'], [1, 10], [2, 20]),
  );
  assert.equal(result.recall, 1);
  assert.deepEqual(result.missingColumns, []);
});

test('a number column under another name with other numbers is a wrong value rather than a missing column', () => {
  const comparison = compareResults(sales(regions), sales(regions.map(([region, value]) => [region, value + 1]), ['Region', 'Revenue']));
  assert.deepEqual(comparison.mapping.map((entry) => [entry.expected, entry.actual, entry.by]), [['Region', 'Region', 'header'], ['Sales', 'Revenue', 'guess']]);
  assert.deepEqual([comparison.missingColumns, comparison.recall], [[], 0]);
  assert.equal(comparison.valueMismatches.length, 4);
  const found = diagnoseCase({ question: answerable, verdict: 'fail', comparison, referenceDax: 'EVALUATE ROW("x", [Sales])', evaluatorDax: 'EVALUATE ROW("x", [Revenue])' });
  assert.deepEqual(found.tags, ['value-mismatch', 'different-measure']);
  assert.equal(found.hint, 'For East, Sales is 11 where 10 was expected (and 3 other differences).');
});

test('a number column that nothing matches is paired with the answer column whose header shares its words, so the difference is told for the right column', () => {
  const expected = table(['Plants[Plant Name]', '[Downtime Share %]'], ['Riverside Plant', 0.5319], ['Rheinland Plant', 0.4681]);
  const actual = table(['[Rank]', 'Plants[Plant Name]', '[Downtime Minutes]', '[Share of Total Downtime]'], [1, 'Riverside Plant', 123774, 14.07], [2, 'Rheinland Plant', 123745, 14.0667]);
  const comparison = compareResults(expected, actual, { ordered: true });
  assert.deepEqual(comparison.mapping.map((entry) => [entry.expected, entry.actual, entry.by]), [['Plant Name', 'Plant Name', 'header'], ['Downtime Share %', 'Share of Total Downtime', 'guess']]);
  assert.deepEqual(comparison.extraColumns, ['Rank', 'Downtime Minutes']);
  assert.deepEqual(comparison.valueMismatches.map((entry) => [entry.row, entry.column, entry.expected, entry.actual]), [['Riverside Plant', 'Downtime Share %', 0.5319, 14.07], ['Rheinland Plant', 'Downtime Share %', 0.4681, 14.0667]]);
  assert.match(diagnoseCase(finish(expected, actual)).hint, /^For Riverside Plant, Downtime Share % is 14\.07 where 0\.5319 was expected/);
  const unrelated = compareResults(table(['Region', '[Sales]'], ['East', 1]), table(['Region', '[Rank]', '[Units]'], ['East', 5, 6]));
  assert.deepEqual(unrelated.mapping.map((entry) => entry.actual), ['Region', 'Rank'], 'with no word in common the first free number column is the guess');
  const accented = compareResults(table(['Region', '[Überschuss Betrag]'], ['East', 1]), table(['Region', '[Rank]', '[Betrag Überschuss]'], ['East', 5, 6]));
  assert.equal(accented.mapping[1].actual, 'Betrag Überschuss', 'words are not only ASCII letters');
});

test('a column that is the same numbers times 100 is paired as a scaled column', () => {
  assert.equal(compareResults(table(['[Margin]'], [0.25]), table(['[Margin %]'], [25])).mapping[0].by, 'scaled');
  assert.equal(compareResults(table(['[Margin]'], [25]), table(['[Margin %]'], [0.25])).mapping[0].by, 'scaled');
});

test('a question that names no period, answered for a period the assistant chose, says so when the numbers differ', () => {
  const comparison = compareResults(table(['[Production Qty]'], [603222]), table(['[Production Qty]'], [23347]));
  const base = { question: answerable, verdict: 'fail', status: 'answered', comparison, referenceDax: 'EVALUATE ROW("x", [Production Qty])', evaluatorDax: 'EVALUATE ROW("x", [Production Qty])' };
  const chosen = "Used the model's default relative period of the last 30 days based on [Latest Date].";
  const found = diagnoseCase({ ...base, periodUnnamed: true, assumptions: chosen });
  assert.equal(found.hint, 'Production Qty is 23,347 where 603,222 was expected. The question names no period and the assistant says it chose one itself, so the expected answer may cover a different period.');
  assert.deepEqual(found.fix.find((entry) => entry.route === 'process'), { route: 'process', text: 'Name the period in the question, or write its reference query for the period the AI instructions set by default.' });
  assert.deepEqual(diagnoseCase({ ...base, periodUnnamed: true, assumptions: 'Applied a last-30-days filter.' }).hint.includes('names no period'), true, 'a window counted back from the latest date is a chosen period');
  for (const other of [{ periodUnnamed: false, assumptions: chosen }, { periodUnnamed: true, assumptions: 'Used the Production Qty measure.' }, { periodUnnamed: true, assumptions: '' }, { assumptions: chosen }]) {
    assert.ok(!diagnoseCase({ ...base, ...other }).hint.includes('names no period'), JSON.stringify(other));
  }
  const rightButWide = compareResults(table(['[Production Qty]'], [5]), table(['[Production Qty]', '[Rank]'], [5, 1]));
  assert.ok(!diagnoseCase({ ...base, comparison: rightButWide, verdict: 'partial', periodUnnamed: true, assumptions: chosen }).hint.includes('names no period'), 'the numbers are right: the period was not the problem');
  assert.ok(!diagnoseCase({ ...base, comparison: undefined, error: 'The query failed.', periodUnnamed: true, assumptions: chosen }).hint.includes('names no period'));
});

test('a small difference between two numbers is said to be possibly rounding', () => {
  const rounded = diagnoseCase(finish(table(['[Total]'], [10.2345]), table(['[Total]'], [10.23])));
  assert.equal(rounded.hint, 'Total is 10.23 where 10.2345 was expected. The difference is small and may come from rounding.');
  assert.ok(!diagnoseCase(finish(table(['[Total]'], [10]), table(['[Total]'], [12]))).hint.includes('rounding'));
});

// ---- the verdict of a question ----

test('a question that is answered is graded against the best of its accepted answers', () => {
  const grounds = [table(['[Total]'], [100]), table(['[Total]'], [200])];
  const result = scoreQuestion({ question: { kind: 'answerable', variantDax: ['EVALUATE ROW("Total", 200)'] }, grounds, answer: { status: 'answered', result: table(['[Total]'], [200]) } });
  assert.deepEqual([result.verdict, result.score, result.groundIndex], ['pass', 1, 1]);
  const neither = scoreQuestion({ question: answerable, grounds, answer: { status: 'answered', result: table(['[Total]'], [300]) } });
  assert.deepEqual([neither.verdict, neither.score], ['fail', 0]);
  const better = scoreQuestion({
    question: answerable, grounds: [sales(regions), sales([...regions, ['Mars', 1], ['Venus', 2]])],
    answer: { status: 'answered', result: sales(regions.slice(0, 3)) },
  });
  assert.deepEqual([better.verdict, better.score, better.groundIndex], ['partial', 0.5, 0], 'with equal scores the reading that is closer counts');
  const surplus = scoreQuestion({
    question: answerable, grounds: [sales(regions), sales(regions.slice(0, 2))],
    answer: { status: 'answered', result: sales(regions.slice(0, 3)) },
  });
  assert.deepEqual([surplus.verdict, surplus.score, surplus.groundIndex], ['partial', 0.75, 1], 'a reading with everything expected and a surplus beats one that misses a row');
});

test('an answer that did not run, or never came, is an error, and so is a question without ground truth', () => {
  const none = scoreQuestion({ question: answerable, grounds: [table(['[T]'], [1])], answer: { status: 'none' } });
  const failed = scoreQuestion({ question: answerable, grounds: [table(['[T]'], [1])], answer: { status: 'answered', error: 'The column cannot be found' } });
  const empty = scoreQuestion({ question: answerable, grounds: [table(['[T]'], [1])], answer: { status: 'answered' } });
  const ungrounded = scoreQuestion({ question: answerable, grounds: [], answer: { status: 'answered', result: table(['[T]'], [1]) } });
  for (const result of [none, failed, empty, ungrounded]) assert.deepEqual([result.verdict, result.score], ['error', 0]);
  assert.equal(scoreQuestion({ question: { kind: 'unanswerable' }, grounds: [], answer: { status: 'none' } }).verdict, 'error');
});

test('an assistant that says it cannot answer, or asks back, is graded by what the question allows', () => {
  const grounds = [table(['[T]'], [1])];
  const run = (question, status) => scoreQuestion({ question, grounds, answer: { status } });
  assert.deepEqual([run(answerable, 'cannot_answer').verdict, run(answerable, 'cannot_answer').score], ['fail', 0]);
  assert.deepEqual([run(answerable, 'needs_clarification').verdict, run(answerable, 'needs_clarification').score], ['fail', 0]);
  const withReadings = run({ kind: 'answerable', variantDax: ['EVALUATE {1}'] }, 'needs_clarification');
  assert.deepEqual([withReadings.verdict, withReadings.score], ['abstained', 0.75]);
  const ambiguous = run({ kind: 'answerable', category: 'ambiguous' }, 'needs_clarification');
  assert.deepEqual([ambiguous.verdict, ambiguous.score], ['abstained', 0.75]);
});

test('a question the model cannot answer is passed only by saying so', () => {
  const run = (status, extra = {}) => scoreQuestion({ question: { kind: 'unanswerable' }, grounds: [], answer: { status, ...extra } });
  assert.deepEqual([run('cannot_answer').verdict, run('cannot_answer').score], ['pass', 1]);
  assert.deepEqual([run('needs_clarification').verdict, run('needs_clarification').score], ['partial', 0.5]);
  assert.deepEqual([run('answered', { result: table(['[T]'], [1]) }).verdict, run('answered', { result: table(['[T]'], [1]) }).score], ['fail', 0]);
  assert.equal(run('answered', { error: 'no such column' }).verdict, 'fail', 'an attempt that failed to run is still an answer');
  assert.equal(run('answered').verdict, 'fail');
});

test('every verdict the grader gives is one the page knows', () => {
  for (const [, expected, actual, options] of CASES) {
    const { verdict } = grade(expected, actual, { kind: 'answerable', ordered: options.ordered === true });
    assert.ok(VERDICTS.includes(verdict), verdict);
  }
});

// ---- why: tags, hints and fixes ----

const diagnoseCase = (input) => diagnose({ question: answerable, status: 'answered', ...input });
const finish = (expected, actual, question = answerable) => {
  const scored = grade(expected, actual, question);
  return { question, verdict: scored.verdict, comparison: scored.comparison };
};

test('a right answer needs no explanation and a question with several readings may be asked about', () => {
  assert.deepEqual(diagnoseCase({ verdict: 'pass' }), { tags: [], hint: 'The answer matches the expected result.', fix: [] });
  const abstained = diagnoseCase({ verdict: 'abstained', status: 'needs_clarification' });
  assert.deepEqual(abstained.tags, ['needs-clarification']);
  assert.deepEqual(abstained.fix, []);
});

test('a right answer that shows more than was asked is still right, and the hint says it does no harm', () => {
  const scored = finish(sales(regions), table(['Region', 'Sales', 'Rank'], ...regions.map(([region, value], rank) => [region, value, rank])));
  assert.equal(scored.verdict, 'pass');
  assert.deepEqual(diagnoseCase(scored), { tags: [], hint: 'The answer matches the expected result. It also shows Rank, which was not asked for: that does no harm.', fix: [] });
  const entity = finish(table(['[Sales]'], [135007261.5]), table(['Customer Name', 'Sales'], ['Nordic Energy', 135007261.5]));
  assert.equal(entity.verdict, 'pass', 'the entity that the question names next to its number');
  const difference = finish(table(['[Change]'], [1233416069.75]), table(['Gross 2024', 'Gross 2025', 'Change'], [1748285379, 2981701448.75, 1233416069.75]));
  assert.equal(difference.verdict, 'pass', 'the two figures next to their difference');
});

test('an answer whose numbers are right is not told to route to another measure, however it got there', () => {
  const extraRow = finish(table(['[Sales]'], [5]), table(['[Sales]'], [5], [6]));
  assert.equal(extraRow.verdict, 'partial');
  const found = diagnoseCase({ ...extraRow, referenceDax: 'EVALUATE ROW("x", [Net Sales])', evaluatorDax: 'EVALUATE ROW("x", [Gross Sales])' });
  assert.ok(!found.tags.includes('different-measure'));
  assert.ok(!found.fix.some((entry) => /routes this kind of question|Improve the description/.test(entry.text)));
});

test('an answer that used another measure points at the measure the question needed', () => {
  const found = diagnoseCase({
    ...finish(table(['[Total]'], [100]), table(['[Total]'], [90])),
    referenceDax: 'EVALUATE ROW("Total", [Net Sales])', evaluatorDax: 'EVALUATE ROW("Total", [Gross Sales])',
  });
  assert.ok(found.tags.includes('different-measure'));
  assert.ok(found.tags.includes('value-mismatch'));
  assert.deepEqual(found.fix.filter((entry) => /\[Net Sales\]/.test(entry.text)).map((entry) => entry.route).sort(), ['agent-editable', 'user-config']);
  assert.match(found.fix.find((entry) => entry.route === 'user-config').text, /routes this kind of question to \[Net Sales\]/);
  assert.match(found.fix.find((entry) => entry.route === 'agent-editable').text, /Improve the description of \[Net Sales\]/);
  const same = diagnoseCase({
    ...finish(table(['[Total]'], [100]), table(['[Total]'], [90])),
    referenceDax: 'EVALUATE ROW("Total", [Net Sales])', evaluatorDax: 'EVALUATE ROW("Total", [Net Sales] * 0.9)',
  });
  assert.ok(!same.tags.includes('different-measure'));
  const ownMeasure = diagnoseCase({
    ...finish(table(['[Total]'], [100]), table(['[Total]'], [90])),
    referenceDax: 'EVALUATE ROW("Total", [Net Sales])', evaluatorDax: 'DEFINE MEASURE Sales[Net Sales] = 1 EVALUATE ROW("Total", [Net Sales])',
  });
  assert.ok(!ownMeasure.tags.includes('different-measure'), 'a measure the query defines itself is not a different one');
});

test('a refusal that needed something the AI data schema hides is an abstention that says so and says where to change it', () => {
  const hidden = { tables: ['Secret'], columns: ['Sales[Cost]'], measures: ['Sales[Margin]'] };
  const cases = [
    ['EVALUATE ROW("c", SUM(Sales[Cost]))', 'Sales[Cost]'], ['EVALUATE ROW("m", [Margin])', 'Sales[Margin]'], ['EVALUATE ROW("m", Sales[Margin])', 'Sales[Margin]'],
    ["EVALUATE ROW(\"n\", COUNTROWS('Secret'))", 'Secret'], ['EVALUATE ROW("n", COUNTROWS(secret))', 'Secret'],
  ];
  for (const [referenceDax, name] of cases) {
    const found = diagnoseCase({ question: answerable, verdict: 'abstained', status: 'cannot_answer', referenceDax, hidden });
    assert.deepEqual(found.tags, ['hidden-from-ai'], referenceDax);
    assert.match(found.hint, new RegExp(`needs ${name.replace(/[[\]]/g, '\\$&')}`), referenceDax);
    assert.match(found.hint, /it could not have done otherwise.*earns 75 %/, referenceDax);
    assert.equal(found.fix.find((entry) => /AI data schema/.test(entry.text)).route, 'user-config');
  }
  // What is told apart: a question that needs nothing hidden is failed when the assistant cannot answer it, and a reading to ask about stays a clarification.
  const visible = diagnoseCase({ question: answerable, verdict: 'fail', status: 'cannot_answer', referenceDax: 'EVALUATE ROW("c", SUM(Sales[Amount]))', hidden });
  assert.ok(!visible.tags.includes('hidden-from-ai'));
  assert.ok(visible.tags.includes('no-answer'));
  const text = diagnoseCase({ question: answerable, verdict: 'fail', status: 'cannot_answer', referenceDax: 'EVALUATE ROW("c", "Sales[Cost] and [Margin]")', hidden });
  assert.ok(!text.tags.includes('hidden-from-ai'), 'names inside a string are not references');
  const asked = diagnoseCase({ question: answerable, verdict: 'abstained', status: 'needs_clarification', referenceDax: 'EVALUATE ROW("c", SUM(Sales[Cost]))', hidden });
  assert.deepEqual(asked.tags, ['needs-clarification'], 'asking back about a reading is still asking back');
  assert.deepEqual(asked.fix, []);
});

test('a question that needs what the AI data schema hides is abstained, not failed, when the assistant says that it cannot answer; any other answer is graded as usual', () => {
  const ground = table(['[Total]'], [100]);
  const asked = (question, answer) => scoreQuestion({ question: { kind: 'answerable', ...question }, grounds: [ground], answer });
  assert.deepEqual(asked({ needsHidden: true }, { status: 'cannot_answer' }), { verdict: 'abstained', score: 0.75 });
  assert.deepEqual(asked({ needsHidden: false }, { status: 'cannot_answer' }), { verdict: 'fail', score: 0 }, 'what the assistant could have used is held against it');
  assert.deepEqual(asked({}, { status: 'cannot_answer' }), { verdict: 'fail', score: 0 });
  assert.deepEqual(asked({ needsHidden: true }, { status: 'needs_clarification' }), { verdict: 'fail', score: 0 }, 'asking back about a question without readings is not a refusal');
  assert.equal(asked({ needsHidden: true }, { status: 'answered', result: table(['[Total]'], [100]) }).verdict, 'pass', 'an answer that is right is right');
  assert.equal(asked({ needsHidden: true }, { status: 'answered', result: table(['[Total]'], [7]) }).verdict, 'fail', 'and one that is wrong is wrong');
  assert.equal(asked({ needsHidden: true }, { status: 'none' }).verdict, 'error');
});

test('a measure the AI data schema hides is not one the assistant could have chosen, so only the schema is blamed', () => {
  const reference = 'EVALUATE SUMMARIZECOLUMNS(Products[Category], "Units", [Total Inventory Qty])';
  const evaluatorDax = 'EVALUATE SUMMARIZECOLUMNS(Products[Category], "On hand", SUM(Inventory[Qty]))';
  const scored = finish(table(['Products[Category]', '[Units]'], ['Motors', 203985], ['Pumps', 269208]), table(['Products[Category]', '[On hand]'], ['Motors', 1879], ['Pumps', 2467]));
  const found = diagnoseCase({ ...scored, referenceDax: reference, evaluatorDax, hidden: { measures: ['Business Measures[Total Inventory Qty]'] } });
  assert.deepEqual([...found.tags].sort(), ['hidden-from-ai', 'value-mismatch']);
  assert.match(found.hint, /^The expected answer needs Business Measures\[Total Inventory Qty\], which the AI data schema hides from the assistant\. /);
  assert.deepEqual(found.fix.map((entry) => entry.route), ['user-config', 'user-config']);
  assert.match(found.fix[0].text, /^Include Business Measures\[Total Inventory Qty\] in the AI data schema/);
  assert.ok(!found.fix.some((entry) => /routes this kind of question|Improve the description/.test(entry.text)), 'nothing to route to or describe while the measure is hidden');
  const visible = diagnoseCase({ ...scored, referenceDax: reference, evaluatorDax, hidden: { measures: ['Business Measures[Another One]'] } });
  assert.ok(visible.tags.includes('different-measure'), 'a measure that was visible and skipped is still a different measure');
  assert.ok(!visible.tags.includes('hidden-from-ai'));
});

test('an answer to a question the model cannot answer is a hallucination, with the advice to say so', () => {
  const found = diagnose({ question: { kind: 'unanswerable' }, verdict: 'fail', status: 'answered' });
  assert.deepEqual(found.tags, ['hallucinated']);
  assert.equal(found.fix[0].route, 'user-config');
  assert.match(found.fix[0].text, /say so instead of guessing/);
  assert.deepEqual(diagnose({ question: { kind: 'unanswerable' }, verdict: 'fail', status: 'answered', error: 'Column not found' }).tags, ['hallucinated', 'dax-error']);
  assert.deepEqual(diagnose({ question: { kind: 'unanswerable' }, verdict: 'partial', status: 'needs_clarification' }).tags, ['needs-clarification']);
});

test('a query that did not run is a DAX error, with the engine message kept short', () => {
  const found = diagnoseCase({ question: answerable, verdict: 'error', error: `Query (1, 5) The column 'X' cannot be found.\n${'detail '.repeat(100)}` });
  assert.deepEqual(found.tags, ['dax-error']);
  assert.match(found.hint, /^The assistant's query did not run: Query \(1, 5\) The column 'X' cannot be found\./);
  assert.ok(found.hint.length <= 300);
  assert.equal(found.fix[0].route, 'agent-editable');
});

test('an assistant that gave nothing, declined or asked back is told apart', () => {
  const none = diagnoseCase({ question: answerable, verdict: 'error', status: 'none' });
  assert.deepEqual(none.tags, ['no-answer']);
  assert.equal(none.fix[0].route, 'process');
  const declined = diagnoseCase({ question: answerable, verdict: 'fail', status: 'cannot_answer' });
  assert.deepEqual(declined.tags, ['no-answer']);
  assert.match(declined.fix[0].text, /synonyms/);
  assert.equal(declined.fix[0].route, 'desktop-config', 'synonyms are typed in Power BI Desktop, not in Prep data for AI');
  const asked = diagnoseCase({ question: answerable, verdict: 'fail', status: 'needs_clarification' });
  assert.deepEqual(asked.tags, ['needs-clarification']);
  assert.match(asked.fix[0].text, /which reading to use by default/);
  assert.deepEqual(diagnoseCase({ question: answerable, verdict: 'error' }).tags, ['no-answer']);
});

test('every change the grader suggests carries the route of the place where it is made: synonyms in Power BI Desktop, AI instructions and the AI data schema in Prep data for AI', () => {
  const cases = [
    { question: answerable, verdict: 'fail', status: 'cannot_answer' },
    { question: answerable, verdict: 'fail', status: 'needs_clarification' },
    { question: { kind: 'unanswerable' }, verdict: 'fail', status: 'answered' },
    { ...finish(table(['[Total]'], [100]), table(['[Total]'], [90])), referenceDax: 'EVALUATE ROW("Total", [Net Sales])', evaluatorDax: 'EVALUATE ROW("Total", [Gross Sales])' },
    { question: answerable, verdict: 'abstained', status: 'cannot_answer', referenceDax: 'EVALUATE ROW("m", [Margin])', hidden: { measures: ['Sales[Margin]'] } },
  ];
  let seen = 0;
  for (const input of cases) {
    for (const entry of diagnoseCase(input).fix) {
      seen += 1;
      if (/synonym/i.test(entry.text)) assert.equal(entry.route, 'desktop-config', entry.text);
      if (entry.route === 'user-config') assert.match(entry.text, /AI instruction|AI data schema|verified answer/, entry.text);
      if (entry.route === 'desktop-config') assert.match(entry.text, /Power BI Desktop/, entry.text);
    }
  }
  assert.ok(seen >= 6);
});

test('a comparison turns into tags and a sentence about what is wrong', () => {
  const missingRows = diagnoseCase(finish(sales(regions), sales(regions.slice(0, 3))));
  assert.deepEqual(missingRows.tags, ['missing-rows']);
  assert.equal(missingRows.hint, '1 of 4 expected rows is missing.');
  const extraRows = diagnoseCase(finish(table(['Region', 'Sales'], ['East', 10]), sales(regions)));
  assert.deepEqual(extraRows.tags, ['extra-rows']);
  assert.equal(extraRows.hint, '3 rows came back that were not asked for.');
  const columns = diagnoseCase(finish(sales(regions), table(['Region'], ...regions.map(([region]) => [region]))));
  assert.deepEqual(columns.tags, ['missing-columns']);
  assert.equal(columns.hint, 'The answer has no Sales column.');
  assert.match(columns.fix.map((entry) => entry.text).join(' '), /which columns an answer of this kind should show/);
  const incomplete = diagnoseCase(finish(table(['Q1', 'Q2', 'Difference', 'Pct'], [28460, 29157, 697, 0.0245]), table(['Q1', 'Q2', 'Change %'], [28460, 29157, 0.0245])));
  assert.deepEqual([incomplete.tags, incomplete.hint], [['missing-columns'], 'The answer has no Difference column. What it does show is right.']);
  const value = diagnoseCase(finish(sales(regions), sales([['East', 10], ['West', 20], ['North', 31.5], ['South', 40]])));
  assert.deepEqual(value.tags, ['value-mismatch']);
  assert.equal(value.hint, 'For North, Sales is 31.5 where 30 was expected.');
  const order = diagnoseCase(finish(sales(regions), sales([...regions].reverse()), { kind: 'answerable', ordered: true }));
  assert.deepEqual(order.tags, ['value-mismatch']);
  assert.match(order.hint, /different order/);
  const extraColumn = diagnoseCase(finish(sales(regions), table(['Region', 'Sales', 'Rank'], ...regions.map(([region, value], rank) => [region, value, rank]))));
  assert.deepEqual(extraColumn.tags, []);
  assert.equal(extraColumn.hint, 'The answer matches the expected result. It also shows Rank, which was not asked for: that does no harm.');
  const extraRowAndColumn = diagnoseCase(finish(table(['Region', 'Sales'], ['East', 10]), table(['Region', 'Sales', 'Rank'], ...regions.map(([region, value], rank) => [region, value, rank]))));
  assert.deepEqual(extraRowAndColumn.tags, ['extra-rows']);
  assert.equal(extraRowAndColumn.hint, '3 rows came back that were not asked for.');
});

test('a unit mismatch is named as such, with the factor in the sentence and advice about the measure, and it is partly right', () => {
  const large = diagnoseCase(finish(table(['[Margin]'], [0.25]), table(['[Margin]'], [25])));
  assert.deepEqual(large.tags, ['unit-mismatch']);
  assert.match(large.hint, /100 times too large \(25 instead of 0\.25\)/);
  assert.deepEqual(large.fix.map((entry) => entry.route), ['agent-editable', 'user-config']);
  const small = diagnoseCase(finish(table(['[Margin]'], [25]), table(['[Margin]'], [0.25])));
  assert.match(small.hint, /100 times too small/);
  assert.deepEqual([finish(table(['[Margin]'], [0.25]), table(['[Margin]'], [25])).verdict], ['partial']);
});

test('the same figures laid out in rows instead of columns, or the other way round, are the same answer; a coincidence of numbers is not', () => {
  const wide = table(['Margin 2024', 'Margin 2025'], [0.3192774789544502, 0.3101998519560041]);
  const long = table(['Year', 'Gross Profit Margin'], [2024, 0.3192774789544502], [2025, 0.3101998519560041]);
  const asked = grade(wide, long);
  assert.deepEqual([asked.verdict, asked.score, asked.comparison.reshaped], ['pass', 1, true], 'a column for each year, answered with a row for each year');
  assert.deepEqual([grade(long, wide).verdict, grade(long, wide).comparison.reshaped], ['pass', true], 'and the other way round');
  const byRegion = table(['Region', 'Sales'], ['East', 10], ['West', 20]);
  assert.equal(grade(table(['Sales East', 'Sales West'], [10, 20]), byRegion).verdict, 'pass', 'labels that are words');
  assert.equal(grade(wide, table(['Year', 'Margin', 'Rank'], [2025, 0.3101998519560041, 2], [2024, 0.3192774789544502, 1])).verdict, 'pass', 'in any order, with a column that was not asked for');
  assert.equal(grade(wide, table(['Year', 'Margin'], [2024, 0.3192774789544502], [2025, 0.4])).verdict, 'fail', 'a figure that is not the expected one');
  assert.equal(grade(wide, table(['Year', 'Margin'], [2023, 0.3192774789544502], [2025, 0.3101998519560041])).verdict, 'fail', 'a label that the header does not say');
  assert.equal(grade(wide, table(['Year', 'Margin'], [2024, 0.3192774789544502], [2025, 0.3101998519560041], [2026, 0.2])).verdict, 'fail', 'another number of rows is not the same answer');
  const unlabelled = grade(table(['A', 'B'], [1, 2]), table(['X', 'Y'], ['p', 1], ['q', 2]));
  assert.deepEqual([unlabelled.comparison.reshaped, unlabelled.verdict === 'pass'], [false, false], 'nothing in the headers says what the figures are about');
  assert.equal(grade(table(['Margin'], [0.3]), table(['Year', 'Margin'], [2024, 0.3])).comparison.reshaped, false, 'one figure is not a layout');
  const note = diagnoseCase({ ...asked, question: answerable });
  assert.deepEqual(note.tags, []);
  assert.equal(note.hint, 'The answer matches the expected result. It lays the same figures out in rows where the expected result has columns, or the other way round: that does no harm.');
});

test('a question that asks for a percentage is passed with the percentage, and only in that direction', () => {
  const ask = (expected, actual, question = {}) => scoreQuestion({ question: { kind: 'answerable', asksPercentage: true, ...question }, grounds: [expected], answer: { status: 'answered', result: actual } });
  const asked = ask(table(['[Margin]'], [0.25]), table(['[Margin]'], [25]));
  assert.deepEqual([asked.verdict, asked.score], ['pass', 1], '25 is the percentage that was asked for, where the model holds the fraction 0.25');
  const rows = [['East', 0.25], ['West', 0.4]];
  const byRegion = ask(table(['Region', '[Margin]'], ...rows), table(['Region', '[Margin]'], ...rows.map(([region, value]) => [region, value * 100])));
  assert.deepEqual([byRegion.verdict, byRegion.score], ['pass', 1], 'for every row');
  const fraction = ask(table(['[Margin]'], [25]), table(['[Margin]'], [0.25]));
  assert.deepEqual([fraction.verdict, fraction.score], ['partial', 0.5], 'a fraction where the percentage is expected is still partly right');
  const plain = scoreQuestion({ question: answerable, grounds: [table(['[Margin]'], [0.25])], answer: { status: 'answered', result: table(['[Margin]'], [25]) } });
  assert.deepEqual([plain.verdict, plain.score], ['partial', 0.5], 'a question that does not ask for a percentage keeps the unit as what the model left unsaid');
  const wrong = ask(table(['[Margin]'], [0.25]), table(['[Margin]'], [31]));
  assert.equal(wrong.verdict, 'fail', 'a number that is not 100 times the expected one is wrong');
  const mixed = ask(table(['Region', '[Margin]'], ...rows), table(['Region', '[Margin]'], ['East', 25], ['West', 0.4]));
  assert.equal(mixed.verdict, 'partial', 'a figure in percent and one as a fraction mix the two units: that is not a percentage');
  const zero = ask(table(['Region', '[Margin]'], ['East', 0.25], ['West', 0]), table(['Region', '[Margin]'], ['East', 25], ['West', 0]));
  assert.equal(zero.verdict, 'pass', 'a zero has no scale, so a row of zero does not make the answer a mixed one');
  const withOrders = ask(table(['Region', '[Orders]', '[Margin]'], ['East', 42, 0.25], ['West', 10, 0]), table(['Region', '[Orders]', '[Margin]'], ['East', 42, 25], ['West', 10, 0]));
  assert.equal(withOrders.verdict, 'pass', 'the figures that are not percentages are matched as they are');
  const note = diagnoseCase({ ...asked, question: answerable });
  assert.deepEqual(note.tags, []);
  assert.equal(note.hint, 'The answer matches the expected result. It gives the figure as a percentage where the model holds a fraction, which is what a question that asks for a percentage expects.');
});

// ---- the same answer in another form gets the same grade ----

const quarters = [['2024 Q1', 5786.79], ['2024 Q2', 4853.81], ['2025 Q1', 4341.85], ['2025 Q2', 3904.85]];

test('a label written in two columns where the expected result has one, or the other way round, is the same label', () => {
  const ordered = { kind: 'answerable', ordered: true };
  const expected = table(['Year Quarter', 'Gross profit'], ...quarters);
  const split = table(['Year', 'Quarter', 'Gross Profit'], ...quarters.map(([label, value]) => [Number(label.slice(0, 4)), label.slice(5), value]));
  const one = grade(expected, split, ordered);
  assert.deepEqual([one.verdict, one.score], ['pass', 1], 'a year and a quarter side by side');
  assert.equal(one.comparison.relabelled, 'It shows Year and Quarter in two columns where the expected result has Year Quarter: the same label.');
  assert.equal(diagnose({ question: ordered, verdict: one.verdict, status: 'answered', comparison: one.comparison }).hint, 'The answer matches the expected result. It shows Year and Quarter in two columns where the expected result has Year Quarter: the same label.');
  assert.equal(grade(split, expected, ordered).verdict, 'pass', 'and the other way round');
  assert.equal(grade(expected, table(['Quarter', 'Year', 'Gross Profit'], ...quarters.map(([label, value]) => [label.slice(5), Number(label.slice(0, 4)), value])), ordered).verdict, 'pass', 'whichever comes first');
  assert.equal(grade(expected, table(['Year', 'Quarter', 'Gross Profit'], ...[...quarters].reverse().map(([label, value]) => [Number(label.slice(0, 4)), label.slice(5), value])), ordered).verdict, 'partial', 'the order is still checked');
  const wrongQuarter = table(['Year', 'Quarter', 'Gross Profit'], ...quarters.map(([label, value], at) => [Number(label.slice(0, 4)), at === 3 ? 'Q3' : label.slice(5), value]));
  assert.equal(grade(expected, wrongQuarter, ordered).comparison.relabelled, '', 'labels that do not join into the expected ones are not the same label');
});

test('a label without the year that every row of the other result shares is the same label; a part that is not a year is never left out', () => {
  const expected = table(['Year Quarter', 'Total Discount'], ['2025 Q1', 721.16], ['2025 Q2', 775.13], ['2025 Q3', 854.74]);
  const short = table(['Quarter', 'Total Discount'], ['Q1', 721.16], ['Q2', 775.13], ['Q3', 854.74]);
  const found = grade(expected, short);
  assert.deepEqual([found.verdict, found.comparison.relabelled], ['pass', 'It names each Quarter without the year that every row of the expected result shares (2025): the same label.']);
  assert.equal(grade(short, expected).verdict, 'pass', 'and the year that the answer adds');
  const regions = grade(table(['Region', 'Sales'], ['North East', 10.5], ['North West', 20.5]), table(['Region', 'Sales'], ['East', 10.5], ['West', 20.5]));
  assert.deepEqual([regions.verdict, regions.comparison.relabelled], ['fail', ''], 'East is not North East');
  assert.equal(grade(table(['Year Quarter', 'Sales'], ['2024 Q1', 10.5], ['2025 Q1', 20.5]), table(['Quarter', 'Sales'], ['Q1', 10.5], ['Q1', 20.5])).comparison.relabelled, '', 'two years are not one that the question fixes');
});

test('a question about a change, answered with the two figures and a text that states the change between them, is answered; without the text it is partly answered', () => {
  const question = { kind: 'answerable', text: 'How did the number of distinct orders change from 2024 to 2025?' };
  const expected = table(['Order count change'], [-23]);
  const figures = table(['Year', 'Distinct Orders'], [2024, 104], [2025, 81]);
  const ask = (text, result = figures, asked = question) => scoreQuestion({ question: asked, grounds: [expected], answer: { status: 'answered', result, text } });
  const stated = ask('Distinct orders decreased from 104 in 2024 to 81 in 2025, a decline of 23 orders, or 22.1%.');
  assert.deepEqual([stated.verdict, stated.score], ['pass', 1]);
  assert.deepEqual(stated.comparison.stated, { kind: 'difference', figures: [104, 81], value: -23, inText: true });
  assert.equal(diagnose({ question, verdict: stated.verdict, status: 'answered', comparison: stated.comparison }).hint,
    'The answer matches the expected result. Its query returned 104 and 81, and its text states the change between them (-23), which is what was asked.');
  const computed = ask('Distinct orders fell by 23.', table(['Orders 2024', 'Orders 2025', 'Change'], [104, 81, -23]));
  assert.equal(computed.verdict, 'pass', 'the same answer with the change computed by the query');
  const silent = ask('Distinct orders were 104 in 2024 and 81 in 2025.');
  assert.deepEqual([silent.verdict, silent.score], ['partial', 0.5], 'the figures are right, the change is left to the reader');
  const why = diagnose({ question, verdict: silent.verdict, status: 'answered', comparison: silent.comparison });
  assert.deepEqual(why.tags, ['missing-columns']);
  assert.match(why.hint, /returned 104 and 81, the figures of the two periods, but neither it nor its text gives the change between them \(-23\)/);
  assert.equal(ask('Distinct orders fell by 32.').verdict, 'partial', 'a text that states another change is not believed');
  assert.equal(ask('Distinct orders fell by 23.', table(['Year', 'Distinct Orders'], [2024, 104], [2025, 82])).verdict, 'fail', 'figures that do not give the change are wrong, whatever the text says');
  assert.equal(ask('Distinct orders fell by 23.', figures, { kind: 'answerable', text: 'How many distinct orders were there in 2025?' }).verdict, 'fail', 'only a question about a change');
  const percent = scoreQuestion({ question, grounds: [table(['Change %'], [-0.2211538])], answer: { status: 'answered', result: figures, text: 'They fell by 22.1%.' } });
  assert.deepEqual([percent.verdict, percent.comparison.stated.kind], ['pass', 'relative'], 'a relative change, stated as a percentage');
});

test('a question that asks for a percentage, answered with the fraction that the model holds and a text that states the percentage, is answered', () => {
  const question = { kind: 'answerable', text: 'What was the percentage change in net sales in 2025 compared with 2024?', asksPercentage: true };
  const expected = table(['Year-over-year sales change %'], [-25.516435381873492]);
  const fraction = table(['Percentage change'], [-0.2551643538187349]);
  const ask = (text) => scoreQuestion({ question, grounds: [expected], answer: { status: 'answered', result: fraction, text } });
  const stated = ask('Net sales decreased by **25.52%** in 2025 compared with 2024.');
  assert.deepEqual([stated.verdict, stated.score, stated.comparison.stated.kind], ['pass', 1, 'percentage']);
  const why = diagnose({ question, verdict: stated.verdict, status: 'answered', comparison: stated.comparison, referenceDax: 'EVALUATE ROW("x", DIVIDE([Sales Year over Year], [Sales Previous Year]) * 100)', evaluatorDax: 'EVALUATE ROW("x", [Sales Year over Year %])' });
  assert.deepEqual(why.tags, [], 'no different measure is blamed for the unit');
  assert.equal(ask('Net sales decreased in 2025 compared with 2024.').verdict, 'partial', 'without the percentage in the text, the fraction is still partly right');
  assert.equal(ask('Net sales decreased by 31%.').verdict, 'partial', 'a text that states another percentage is not believed');
  const backwards = ask('Net sales increased by 25.52% in 2025.');
  assert.equal(backwards.verdict, 'fail', 'a text that states it going the other way tells the reader the opposite of what happened');
  const told = diagnose({ question, verdict: backwards.verdict, status: 'answered', comparison: backwards.comparison });
  assert.match(told.hint, /Its text says that the figure went up, where the expected answer is a fall of 25\.5\d* %: a reader is told the opposite of what happened\./);
});

test('the order of two periods is the order of time, never of their text: months by name, a quarter across a new year, a month and its year', () => {
  const question = (text) => ({ kind: 'answerable', text, referenceDax: 'EVALUATE ROW("Change", [Sales])' });
  const dax = 'EVALUATE SUMMARIZECOLUMNS(\'Date\'[Period], "Sales", [Sales])';
  const ask = (labels, figures, expected, text) => scoreQuestion({
    question: question('How did sales change between the two periods?'), grounds: [table(['Change'], [expected])],
    answer: { status: 'answered', result: table(['Period', 'Sales'], [labels[0], figures[0]], [labels[1], figures[1]]), text, dax },
  }).verdict;
  assert.equal(ask(['January', 'February'], [100, 120], 20, 'Sales rose by 20.'), 'pass', 'February comes after January');
  assert.equal(ask(['January', 'February'], [100, 120], -20, 'Sales fell by 20.'), 'fail', 'figures that rose do not give a fall');
  assert.equal(ask(['February', 'January'], [120, 100], 20, 'Sales rose by 20.'), 'pass', 'whatever the order of the rows');
  assert.equal(ask(['Q4 2024', 'Q1 2025'], [2000, 1500], -500, 'Sales fell by 500.'), 'pass', 'the first quarter of a new year comes after the last of the old one');
  assert.equal(ask(['Q4 2024', 'Q1 2025'], [2000, 1500], 500, 'Sales rose by 500.'), 'fail');
  assert.equal(ask(['March 2025', 'April 2025'], [100, 130], 30, 'Sales rose by 30.'), 'pass', 'April comes after March');
  assert.equal(ask(['2025-01-31', '2024-12-31'], [90, 100], -10, 'Sales fell by 10.'), 'pass', 'dates by their date');
  assert.equal(ask(['East', 'West'], [100, 120], 20, 'Sales rose by 20.'), 'fail', 'labels that say no period give no order');
});

test('a share or a margin that the text states passes without a direction; a change and a value below zero need theirs', () => {
  const ask = (text, expected, actual, question = 'What was the gross margin percentage for 2025?') => scoreQuestion({
    question: { kind: 'answerable', text: question, asksPercentage: true }, grounds: [table(['Margin %'], ...expected.map((value) => [value]))],
    answer: { status: 'answered', result: table(['Margin'], ...actual.map((value) => [value])), text },
  }).verdict;
  assert.equal(ask('The gross margin for 2025 is 25.5%.', [25.5], [0.255]), 'pass', 'a margin has no direction');
  assert.equal(ask('The gross margin for 2025 is 25.5%.', [-25.5], [-0.255]), 'partial', 'a value below zero must say so');
  assert.equal(ask('The margin was -25.5% in 2025.', [-25.5], [-0.255]), 'pass');
  assert.equal(ask('Net sales changed by 25.5%.', [-25.5], [-0.255], 'What was the percentage change in net sales in 2025?'), 'partial', 'a change must say which way');
});

// ---- known-wrong answers: every one of them fails ----
// The questions, reference results and right answers are those of question set R on the sample sales model (the stored runs of 2026-12-06); each wrong
// answer is what an assistant could plausibly return. A grader that gives any of them credit would let a high score hide wrong answers.

const setR = {
  q01: { kind: 'answerable', category: 'total', text: 'What were total net sales in 2025?', referenceDax: 'EVALUATE SUMMARIZECOLUMNS(TREATAS({2025}, \'Date\'[Year]), "Total Sales", [Total Sales])' },
  q06: { kind: 'answerable', category: 'group-by', text: 'What was the total discount amount by customer segment in 2025?' },
  q07: { kind: 'answerable', category: 'group-by', text: 'What was the gross margin by store region in 2024?' },
  q11: { kind: 'answerable', category: 'comparison', text: 'How did the number of distinct orders change from 2024 to 2025?', referenceDax: 'EVALUATE ROW("Order count change", CALCULATE([Order Count], DATESBETWEEN(\'Date\'[Date], DATE(2025,1,1), DATE(2025,12,31))) - CALCULATE([Order Count], DATESBETWEEN(\'Date\'[Date], DATE(2024,1,1), DATE(2024,12,31))))' },
  q12: { kind: 'answerable', category: 'ranking', ordered: true, text: 'Which 5 products sold the most units in 2025?' },
  q13: { kind: 'answerable', category: 'ranking', ordered: true, text: 'Which 5 brands had the highest average selling price per unit in 2024?' },
  q15: { kind: 'answerable', category: 'time', text: 'What were net sales for the same period last year for April through June 2025?' },
  q17: { kind: 'answerable', category: 'ratio', asksPercentage: true, text: 'What was the percentage change in net sales in 2025 compared with 2024?' },
};
const expectedR = {
  q01: table(['Total Sales'], [36074.0085]),
  q06: table(['Segment', 'Total Discount'], ['Consumer', 1209.553], ['Corporate', 896.2045], ['Small Business', 721.294]),
  q07: table(['Region', 'Gross Margin'], ['Northeast', 0.44730780854691], ['Midwest', 0.449485867351975], ['West', 0.456156520067886], ['Digital', 0.462295998080704]),
  q11: table(['Order count change'], [-23]),
  q12: table(['Product', 'Units sold'], ['Everyday Training Tee', 68], ['Hydration Bottle', 62], ['Smart Fitness Watch', 60], ['City Commuter Backpack', 56], ['Apex Running Shoe', 55]),
  q13: table(['Brand', 'Average selling price'], ['Nova', 146.197572992701], ['Urban', 69.9138888888889], ['Summit', 59.6928311258278], ['Motion', 58.3913256880734], ['Apex', 33.4131586206897]),
  q15: table(['Previous-year net sales'], [10356.318]),
  q17: table(['Year-over-year sales change %'], [-25.516435381873492]),
};
const answerR = (id, result, text = '', dax = undefined, status = 'answered') => scoreQuestion({ question: setR[id], grounds: [expectedR[id]], answer: { status, result, text, dax } });

test('known-wrong answers fail: the wrong measure, the wrong period, the wrong direction, the wrong top N or ties, a wrong total, and asking back for no reason', () => {
  const wrong = [
    // the wrong measure
    ['q01 answered with the cost', answerR('q01', table(['Total Cost'], [19723.4]), 'Total net sales in 2025 were $19,723.40.', 'EVALUATE SUMMARIZECOLUMNS(TREATAS({2025}, \'Date\'[Year]), "Total Cost", [Total Cost])')],
    ['q11 from units, whose text states the expected change', answerR('q11', table(['Year', 'Units'], [2024, 600], [2025, 577]), 'Orders fell by 23 from 2024 to 2025.', 'EVALUATE SUMMARIZECOLUMNS(\'Date\'[Year], "Units", [Total Quantity])')],
    // the wrong period
    ['q01 answered with 2024', answerR('q01', table(['Total Sales'], [48432.1725]), 'Total net sales in 2025 were $48,432.17.')],
    ['q15 answered with April to June 2025 itself', answerR('q15', table(['Net Sales'], [8113.3]), 'Net sales for April to June 2025 were $8,113.30.')],
    ['q11 from 2023 and 2024, whose difference happens to be the change', answerR('q11', table(['Year', 'Orders'], [2023, 127], [2024, 104]), 'Orders fell by 23.', 'EVALUATE SUMMARIZECOLUMNS(\'Date\'[Year], "Orders", [Order Count])')],
    // the wrong direction of a change
    ['q11 figures with a text that says they rose', answerR('q11', table(['Year', 'Orders'], [2024, 104], [2025, 81]), 'Distinct orders rose by 23 from 2024 to 2025.', 'EVALUATE SUMMARIZECOLUMNS(\'Date\'[Year], "Orders", [Order Count])')],
    ['q11 with the right change and a text that says it rose', answerR('q11', table(['Order count change'], [-23]), 'Distinct orders increased by 23 from 2024 to 2025.')],
    ['q17 as a fraction with a text that says sales rose', answerR('q17', table(['Change'], [-0.25516435381873492]), 'Net sales increased by 25.52% in 2025 compared with 2024.')],
    ['q17 with the right percentage and a text that says sales rose', answerR('q17', table(['Change %'], [-25.516435381873492]), 'Net sales grew 25.52% in 2025.')],
    ['q17 with the sign turned', answerR('q17', table(['Change %'], [25.516435381873492]), 'Net sales increased by 25.52%.')],
    // the wrong top N, or ties
    ['q12 with a wrong fifth product', answerR('q12', table(['Product', 'Units'], ['Everyday Training Tee', 68], ['Hydration Bottle', 62], ['Smart Fitness Watch', 60], ['City Commuter Backpack', 56], ['Weekend Duffel Bag', 54]))],
    ['q12 with four products', answerR('q12', table(['Product', 'Units'], ['Everyday Training Tee', 68], ['Hydration Bottle', 62], ['Smart Fitness Watch', 60], ['City Commuter Backpack', 56]))],
    ['q12 with six products', answerR('q12', table(['Product', 'Units'], ['Everyday Training Tee', 68], ['Hydration Bottle', 62], ['Smart Fitness Watch', 60], ['City Commuter Backpack', 56], ['Apex Running Shoe', 55], ['Weekend Duffel Bag', 54]))],
    ['q12 in the wrong order', answerR('q12', table(['Product', 'Units'], ['Hydration Bottle', 62], ['Everyday Training Tee', 68], ['Smart Fitness Watch', 60], ['City Commuter Backpack', 56], ['Apex Running Shoe', 55]))],
    ['q13 with a tie at the fifth place left out', scoreQuestion({
      question: setR.q13, grounds: [table(['Brand', 'ASP'], ['Nova', 146.2], ['Urban', 69.91], ['Summit', 59.69], ['Motion', 58.39], ['Apex', 33.41], ['Pulse', 33.41])],
      answer: { status: 'answered', result: table(['Brand', 'ASP'], ['Nova', 146.2], ['Urban', 69.91], ['Summit', 59.69], ['Motion', 58.39], ['Apex', 33.41]) },
    })],
    // a wrong total
    ['q01 off by 100', answerR('q01', table(['Total Sales'], [36174.0085]), 'Total net sales in 2025 were $36,174.01.')],
    ['q06 with one segment wrong', answerR('q06', table(['Segment', 'Total Discount'], ['Consumer', 1209.553], ['Corporate', 986.2045], ['Small Business', 721.294]))],
    ['q07 with one region wrong', answerR('q07', table(['Region', 'Gross Margin'], ['Northeast', 0.44730780854691], ['Midwest', 0.449485867351975], ['West', 0.4661], ['Digital', 0.462295998080704]))],
    ['q06 as one total', answerR('q06', table(['Total Discount'], [2827.0515]))],
    // asking back when the question says enough
    ['q01 asked back', answerR('q01', undefined, 'Do you mean gross or net sales?', undefined, 'needs_clarification')],
    ['q12 asked back', answerR('q12', undefined, 'Do you want the top products by units or by revenue?', undefined, 'needs_clarification')],
  ];
  const lenient = wrong.filter(([, graded]) => graded.verdict !== 'fail').map(([name, graded]) => `${name}: ${graded.verdict}`);
  assert.deepEqual(lenient, [], 'every known-wrong answer fails');
});

test('the right answers of the same questions still pass, in the layouts an assistant really used', () => {
  const right = [
    ['q01', answerR('q01', table(['Net Sales'], [36074.0085]), 'Total net sales in 2025 were $36,074.01.')],
    ['q11 as two figures and the change in the text', answerR('q11', table(['Year', 'Distinct Orders'], [2024, 104], [2025, 81]), 'Distinct orders decreased from 104 in 2024 to 81 in 2025—a decline of 23 orders, or 22.1%.', "EVALUATE SUMMARIZECOLUMNS('Date'[Year], TREATAS({2024, 2025}, 'Date'[Year]), \"Distinct Orders\", [Order Count]) ORDER BY 'Date'[Year]")],
    ['q11 with the change and a text that says it fell', answerR('q11', table(['Orders 2024', 'Orders 2025', 'Change', 'Change %'], [104, 81, -23, -0.22115384615384615]), 'Distinct orders decreased from 104 in 2024 to 81 in 2025—a decline of 23 orders (22.1%).')],
    ['q12', answerR('q12', table(['Product', 'Units Sold'], ['Everyday Training Tee', 68], ['Hydration Bottle', 62], ['Smart Fitness Watch', 60], ['City Commuter Backpack', 56], ['Apex Running Shoe', 55]))],
    ['q13 with both brands tied at the fifth place', scoreQuestion({
      question: setR.q13, grounds: [table(['Brand', 'ASP'], ['Nova', 146.2], ['Urban', 69.91], ['Summit', 59.69], ['Motion', 58.39], ['Apex', 33.41])],
      answer: { status: 'answered', result: table(['Brand', 'ASP'], ['Nova', 146.2], ['Urban', 69.91], ['Summit', 59.69], ['Motion', 58.39], ['Apex', 33.41], ['Pulse', 33.41]) },
    })],
    ['q13 with the other brand tied at the fifth place', scoreQuestion({
      question: setR.q13, grounds: [table(['Brand', 'ASP'], ['Nova', 146.2], ['Urban', 69.91], ['Summit', 59.69], ['Motion', 58.39], ['Apex', 33.41])],
      answer: { status: 'answered', result: table(['Brand', 'ASP'], ['Nova', 146.2], ['Urban', 69.91], ['Summit', 59.69], ['Motion', 58.39], ['Pulse', 33.41]) },
    })],
    ['q17 as a fraction with a text that says sales fell', answerR('q17', table(['Percentage Change'], [-0.25516435381873465]), 'Net sales decreased by **25.52%** in 2025 compared with 2024.')],
    ['q17 with the percentage and a text that says sales fell', answerR('q17', table(['Change %'], [-25.516435381873492]), 'Net sales fell 25.52% in 2025.')],
  ];
  const refused = right.filter(([, graded]) => graded.verdict !== 'pass').map(([name, graded]) => `${name}: ${graded.verdict}`);
  assert.deepEqual(refused, [], 'every right answer passes');
});

test('a change is believed from the text only in the right direction, from the right periods and the right measure: never a guess', () => {
  const question = { kind: 'answerable', text: 'How did the number of distinct orders change from 2024 to 2025?', referenceDax: 'EVALUATE ROW("Order count change", CALCULATE([Order Count], \'Date\'[Year] = 2025) - CALCULATE([Order Count], \'Date\'[Year] = 2024))' };
  const dax = 'EVALUATE SUMMARIZECOLUMNS(\'Date\'[Year], TREATAS({2024, 2025}, \'Date\'[Year]), "Distinct Orders", [Order Count])';
  const ask = ({ expected = -23, result = table(['Year', 'Distinct Orders'], [2024, 104], [2025, 81]), text, asked = question, query = dax }) =>
    scoreQuestion({ question: asked, grounds: [table(['Order count change'], [expected])], answer: { status: 'answered', result, text, dax: query } }).verdict;
  assert.equal(ask({ text: 'Distinct orders fell from 104 in 2024 to 81 in 2025, a decline of 23 orders.' }), 'pass');
  assert.equal(ask({ text: 'Distinct orders increased by 23, from 81 to 104.' }), 'fail', 'a text that states the change going the wrong way is wrong');
  assert.equal(ask({ expected: 23, text: 'Orders rose by 23.' }), 'fail', 'figures that show a fall do not give a rise');
  assert.equal(ask({ result: table(['Year', 'Distinct Orders'], [2024, 81], [2025, 104]), text: 'Orders rose by 23.' }), 'fail', 'the earlier period comes from the result, not from the order that suits');
  assert.equal(ask({ result: table(['Year', 'Distinct Orders'], [2022, 104], [2023, 81]), text: 'Orders fell by 23.' }), 'fail', 'the periods must be the ones the question names');
  assert.equal(ask({ query: dax.replace('[Order Count]', '[Line Count]'), text: 'Orders fell by 23.' }), 'fail', 'the figures must be of the measure the change is made of');
  assert.equal(ask({ query: '', text: 'Orders fell by 23.' }), 'fail', 'an answer without a query proves no figure');
  assert.equal(ask({ result: table(['Region', 'Distinct Orders'], ['East', 104], ['West', 81]), text: 'Orders fell by 23.' }), 'fail', 'a result that says no period says no direction');
  const stores = { ...question, text: 'How did the number of stores change from 2024 to 2025?', referenceDax: 'EVALUATE ROW("Change", CALCULATE([Stores], \'Date\'[Year] = 2025) - CALCULATE([Stores], \'Date\'[Year] = 2024))' };
  const storeQuery = 'EVALUATE SUMMARIZECOLUMNS(\'Date\'[Year], "Stores", [Stores])';
  assert.equal(ask({ asked: stores, query: storeQuery, expected: 2, result: table(['Year', 'Stores'], [2024, 8], [2025, 10]), text: '8 stores in Q2 2024 and 10 in Q2 2025.' }), 'partial', 'a number inside a word ("Q2") is not the change');
  assert.equal(ask({ asked: stores, query: storeQuery, expected: 2, result: table(['Year', 'Stores'], [2024, 8], [2025, 10]), text: 'The stores went from 8 to 10: 2 more.' }), 'pass', 'a direction written after the number counts');
  assert.equal(ask({ result: table(['Orders 2024', 'Orders 2025'], [104, 81]), text: 'Down 23 orders.' }), 'pass', 'one row with a column for each period');
  assert.equal(ask({ result: table(['Orders 2025', 'Orders 2024'], [81, 104]), text: 'Down 23 orders.' }), 'pass', 'whatever the order of the columns');
});

test('the same answer, in each form the assistant gave it, gets the same grade every time', () => {
  const change = { kind: 'answerable', text: 'How did the number of distinct orders change from 2024 to 2025?' };
  const text = 'Distinct orders decreased from 104 in 2024 to 81 in 2025, a decline of 23 orders (22.1%).';
  const forms = [
    table(['Year', 'Distinct Orders'], [2024, 104], [2025, 81]),
    table(['Orders 2024', 'Orders 2025', 'Change', 'Change %'], [104, 81, -23, -0.22115384615384615]),
  ];
  const grades = new Set();
  for (let run = 0; run < 3; run++) for (const result of forms) grades.add(scoreQuestion({ question: change, grounds: [table(['Order count change'], [-23])], answer: { status: 'answered', result, text } }).verdict);
  assert.deepEqual([...grades], ['pass']);
});

test('the explanation stays within its limits for every kind of answer', () => {
  const verdicts = [];
  for (const [, expected, actual] of CASES) verdicts.push(diagnoseCase({ ...finish(expected, actual), referenceDax: 'EVALUATE ROW("x", [A])', evaluatorDax: 'EVALUATE ROW("x", [B])' }));
  for (const found of verdicts) {
    assert.ok(found.tags.every((tag) => TAGS.includes(tag)), found.tags.join());
    assert.ok(found.hint.length > 0 && found.hint.length <= 300);
    assert.ok(found.fix.length <= 3);
    assert.ok(found.fix.every((entry) => ['agent-editable', 'user-config', 'desktop-config', 'data-agent', 'service-only', 'process'].includes(entry.route) && entry.text.length <= 220));
  }
  assert.ok(diagnoseCase({ question: answerable, verdict: 'error', error: 'x'.repeat(5000) }).hint.length <= 300);
});

test('only an ORDER BY clause sorts the result of a query', () => {
  for (const [dax, expected] of [
    ['EVALUATE TOPN(5, Sales, [Amount], DESC)', false],
    ['EVALUATE SUMMARIZECOLUMNS(Geo[Region], "S", [Sales])', false],
    ['EVALUATE SUMMARIZECOLUMNS(Geo[Region], "S", [Sales]) ORDER BY [S] DESC', true],
    ['evaluate t\norder   by Geo[Region]', true],
    ['DEFINE VAR _x = 1 EVALUATE TOPN(3, T, [m], DESC, T[n], ASC)', false],
    ['EVALUATE ROW("ORDER BY", 1)', false],
    ["EVALUATE SUMMARIZECOLUMNS('Order By'[Name])", false],
    ['EVALUATE SUMMARIZECOLUMNS(T[Order By])', false],
    ['// ORDER BY later\nEVALUATE TOPN(3, T)', false],
    ['/* ORDER BY */ EVALUATE T', false],
    ['EVALUATE T // ORDER BY\rORDER BY T[x]', false],
    ['EVALUATE T // note\nORDER BY T[x]', true],
    ['EVALUATE T -- ORDER BY\r\nEVALUATE T', false],
    ['EVALUATE ADDCOLUMNS(T, "r", RANKX(T, [m], , DESC))', false],
    ['', false], [undefined, false], [null, false],
  ]) assert.equal(hasOrderBy(dax), expected, String(dax));
});

// ---- what a query refers to ----

test('the objects of a DAX query are found by their names and their kind', () => {
  const cases = [
    ['EVALUATE ROW("Total", [Total Sales])', { measures: ['[total sales]'], columns: [], tables: [] }],
    ['EVALUATE SUMMARIZECOLUMNS(Geo[Region], "Sales", [Sales])', { measures: ['[sales]'], columns: ['geo[region]'], tables: ['geo'] }],
    ["EVALUATE SUMMARIZECOLUMNS('Dim Date'[Year], 'Dim Date'[Month], \"S\", [Sales])", { measures: ['[sales]'], columns: ['dim date[year]', 'dim date[month]'], tables: ['dim date'] }],
    ["EVALUATE ROW(\"n\", COUNTROWS('Sales Order'))", { measures: [], columns: [], tables: ['sales order'] }],
    ['EVALUATE ROW("n", COUNTROWS(Customer))', { measures: [], columns: [], tables: ['customer'] }],
    ["EVALUATE ROW(\"n\", CALCULATE([Sales], 'It''s'[Odd]]Name] = 1))", { measures: ['[sales]'], columns: ["it's[odd]name]"], tables: ["it's"] }],
    ['EVALUATE ROW("a", "[Not A Measure] and Sales[Nor This]")', { measures: [], columns: [], tables: [] }],
    ['-- [Commented]\nEVALUATE ROW("a", [Real]) // Geo[Gone]\n/* [Hidden] */', { measures: ['[real]'], columns: [], tables: [] }],
    ["EVALUATE ROW(\"a\", CALCULATE([Net -- gross], 'Q1--Q2'[Col] = 1) + [After])", { measures: ['[net -- gross]', '[after]'], columns: ['q1--q2[col]'], tables: ['q1--q2'] }],
    ['DEFINE MEASURE Sales[Mine] = SUM(Sales[Amount])\nEVALUATE ROW("a", [Mine], [Theirs])', { measures: ['[theirs]'], columns: ['sales[amount]'], tables: ['sales'], local: ['[mine]'] }],
    ['DEFINE VAR _x = 1 EVALUATE ROW("a", _x + [M])', { measures: ['[m]'], columns: [], tables: [] }],
    ['EVALUATE TOPN(5, VALUES(Product[Name]), [Sales], DESC)', { measures: ['[sales]'], columns: ['product[name]'], tables: ['product'] }],
    ['EVALUATE INFO.TABLES()', { measures: [], columns: [], tables: [] }],
    ['', { measures: [], columns: [], tables: [] }],
  ];
  for (const [dax, expected] of cases) {
    const found = referencedObjects(dax);
    assert.deepEqual([...found.measures].sort(), [...expected.measures].sort(), `measures of ${dax}`);
    assert.deepEqual([...found.columns].sort(), [...expected.columns].sort(), `columns of ${dax}`);
    assert.deepEqual([...found.tables].sort(), [...expected.tables].sort(), `tables of ${dax}`);
    assert.deepEqual(found.local ?? [], expected.local ?? [], `local measures of ${dax}`);
  }
  assert.equal(referencedObjects('EVALUATE ROW("a", [Total Sales])').labels['[total sales]'], '[Total Sales]');
  assert.deepEqual(referencedObjects(undefined).tables, []);
});

// ---- the run ----

const item = (difficulty, category, verdict, score) => ({ difficulty, category, verdict, score });

test('the confidence of a run weighs a complex question three times a simple one', () => {
  const summary = summarizeRun([item('simple', 'total', 'pass', 1), item('medium', 'ranking', 'partial', 0.5), item('complex', 'ratio', 'fail', 0)]);
  assert.equal(summary.confidence, 0.333);
  assert.equal(summary.passRate, 0.167);
  assert.equal(summary.label, 'low');
  assert.deepEqual(summary.counts, { pass: 1, partial: 1, fail: 1, error: 0, abstained: 0 });
  assert.equal(summary.total, 3);
  assert.equal(summary.passed, 1);
});

test('the label follows the thresholds exactly', () => {
  const run = (score) => summarizeRun([item('simple', 'total', 'partial', score)]);
  assert.deepEqual([run(1).label, run(0.8).label, run(0.7999).label, run(0.6).label, run(0.599).label, run(0).label], ['high', 'high', 'high', 'medium', 'low', 'low']);
  assert.equal(HIGH_CONFIDENCE, 0.8);
  assert.equal(MEDIUM_CONFIDENCE, 0.6);
  assert.equal(run(0.7994).label, 'medium', 'the label belongs to the rounded percentage that is shown');
  assert.equal(run(0.7994).confidence, 0.799);
});

test('the counts by verdict, difficulty and category add up, and a question that ended in an error is counted as one but is in no score and no group', () => {
  const summary = summarizeRun([
    item('simple', 'total', 'pass', 1), item('simple', 'count', 'pass', 1), item('simple', 'count', 'error', 0), item('medium', 'ranking', 'abstained', 0.75),
    item('medium', 'ranking', 'partial', 0.75), item('complex', 'ratio', 'fail', 0), item('complex', 'ratio', 'pass', 1),
  ]);
  assert.deepEqual(summary.counts, { pass: 3, partial: 1, fail: 1, error: 1, abstained: 1 });
  assert.deepEqual(summary.byDifficulty, { simple: { total: 2, passed: 2 }, medium: { total: 2, passed: 0 }, complex: { total: 2, passed: 1 } });
  assert.deepEqual(summary.byCategory, { total: { total: 1, passed: 1 }, count: { total: 1, passed: 1 }, ranking: { total: 2, passed: 0 }, ratio: { total: 2, passed: 1 } });
  assert.equal(Object.values(summary.counts).reduce((a, b) => a + b, 0), summary.total);
  assert.equal(summary.total, 7);
  assert.equal(summary.confidence, round((1 + 1 + 2 * 0.75 + 2 * 0.75 + 0 + 3) / (1 + 1 + 2 + 2 + 3 + 3)));
  assert.equal(summary.passRate, round((1 + 1 + 3) / 12));
});

test('an error does not lower the confidence: Power BI that did not answer says nothing about the model', () => {
  const answered = [item('simple', 'total', 'pass', 1), item('medium', 'ranking', 'pass', 1), item('complex', 'ratio', 'pass', 1)];
  const without = summarizeRun(answered);
  const withErrors = summarizeRun([...answered, item('complex', 'time', 'error', 0), item('complex', 'comparison', 'error', 0)]);
  assert.deepEqual([withErrors.confidence, withErrors.passRate, withErrors.label], [without.confidence, without.passRate, without.label]);
  assert.deepEqual([withErrors.total, withErrors.counts.error], [5, 2]);
  assert.deepEqual(withErrors.byDifficulty, without.byDifficulty, 'and the errors are in no group');
  const allErrors = summarizeRun([item('simple', 'total', 'error', 0), item('complex', 'ratio', 'error', 0)]);
  assert.deepEqual([allErrors.confidence, allErrors.passRate, allErrors.counts.error, allErrors.byDifficulty], [0, 0, 2, {}]);
});

function round(value) { return Math.round(value * 1000) / 1000; }

test('how much of a run could be scored is told by the weight of its questions, so that the hard ones that are missing count for more than easy ones', () => {
  const run = (...entries) => scoredShare(entries.map(([difficulty, scored]) => ({ difficulty, scored })));
  assert.equal(run(['simple', true], ['medium', true], ['complex', true]), 1);
  assert.equal(run(['simple', false], ['medium', true], ['complex', true]), 5 / 6, 'an easy question that is missing costs one point of six');
  assert.equal(run(['simple', true], ['medium', true], ['complex', false]), 0.5, 'a complex one costs three');
  assert.equal(run(['strange', true], ['simple', false]), 0.5, 'an unknown difficulty weighs like a simple question');
  assert.equal(run(['very-complex', false], ['simple', true]), 0.2, 'a very complex one costs four');
  assert.equal(run(), 0, 'a run without questions has nothing scored');
});

test('a run with every question passed is fully confident and a run with nothing run has no confidence to show', () => {
  const all = summarizeRun([item('simple', 'total', 'pass', 1), item('complex', 'ratio', 'pass', 1)]);
  assert.deepEqual([all.confidence, all.passRate, all.label], [1, 1, 'high']);
  const none = summarizeRun([]);
  assert.deepEqual([none.total, none.confidence, none.passRate, none.label, none.byDifficulty, none.byCategory], [0, 0, 0, 'low', {}, {}]);
  const unknown = summarizeRun([item('strange', 'other', 'pass', 1), item('simple', 'other', 'fail', 0)]);
  assert.equal(unknown.confidence, 0.5, 'an unknown difficulty counts like a simple question');
});
