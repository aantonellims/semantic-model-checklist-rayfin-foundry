import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countableTables, countQuery, DATA_ITEMS, holdsNoData, noDataVerdict, parseDataState, probeDataState } from '../dist/dataState.js';

const files = new Map([
  ['definition/tables/Sales.tmdl', 'table Sales\n\tcolumn Quantity\n\tpartition Sales = calculated\n\t\tmode: import\n'],
  ['definition/tables/Date Table.tmdl', "table 'Date Table'\n\tcolumn Date\n"],
  ["definition/tables/O'Brien.tmdl", "table 'O''Brien'\n\tcolumn Name\n"],
  ['definition/tables/Live.tmdl', 'table Live\n\tpartition Live = m\n\t\tmode: directQuery\n'],
  ['definition/tables/Both.tmdl', 'table Both\n\tpartition Both = m\n\t\tmode: dual\n'],
  ['definition/tables/Lake.tmdl', 'table Lake\n\tpartition Lake = entity\n\t\tmode: directLake\n'],
  ['definition/tables/Time Calc.tmdl', "table 'Time Calc'\n\tcalculationGroup\n\t\tcalculationItem YTD = ...\n"],
  ['definition/model.tmdl', 'model Model\n'],
]);
const fixed = () => new Date('2026-12-04T18:00:00Z');
const answering = (rows) => async () => ({ rows });
const refusing = (message) => async () => { throw new Error(message); };
const UNPROCESSED = "Power BI MCP: DAX query execution failed: The query referenced calculated table '<oii>Sales</oii>' which does not hold any data because it needs to be recalculated or refreshed.";

test('counts the import, calculated and Direct Lake tables, never a DirectQuery or dual table or a calculation group, and quotes their names for DAX', () => {
  assert.deepEqual(countableTables(files), ['Date Table', 'Lake', "O'Brien", 'Sales']);
  assert.equal(countQuery(['Date Table', "O'Brien"]), `EVALUATE ROW("t0", COUNTROWS('Date Table'), "t1", COUNTROWS('O''Brien'))`);
});

test('a model whose tables hold rows holds data, and one whose counted tables are all empty holds none', async () => {
  assert.deepEqual(await probeDataState(files, answering([{ '[t0]': 0, '[t1]': 730, '[t2]': null, '[t3]': 360 }]), { now: fixed }), { state: 'ok', checkedAt: '2026-12-04T18:00:00.000Z' });
  assert.deepEqual(await probeDataState(files, answering([{ '[t0]': null, '[t1]': 0 }]), { now: fixed }), { state: 'empty', checkedAt: '2026-12-04T18:00:00.000Z' });
});

test('a model that was never refreshed is told by the words of the query service, with the table it names', async () => {
  assert.deepEqual(await probeDataState(files, refusing(UNPROCESSED), { now: fixed }), { state: 'unprocessed', table: 'Sales', checkedAt: '2026-12-04T18:00:00.000Z' });
  assert.equal((await probeDataState(files, refusing('The table needs to be processed before it can be queried.'))).state, 'unprocessed');
});

test('any other failure, an answer without counts and a model without a table to count leave the question open, and never throw', async () => {
  const blocked = await probeDataState(files, refusing('Request is blocked by the upstream service until: 12/4/2026 6:05:00 PM (UTC)'), { now: fixed });
  assert.equal(blocked.state, 'unknown');
  assert.match(blocked.detail, /blocked by the upstream service/);
  assert.equal((await probeDataState(files, answering([]))).state, 'unknown');
  const directQueryOnly = await probeDataState(new Map([['definition/tables/Live.tmdl', 'table Live\n\t\tmode: directQuery\n']]), answering([{ '[t0]': 1 }]));
  assert.equal(directQueryOnly.state, 'unknown');
  assert.deepEqual([holdsNoData({ state: 'unprocessed', checkedAt: '' }), holdsNoData({ state: 'empty', checkedAt: '' }), holdsNoData({ state: 'ok', checkedAt: '' }), holdsNoData({ state: 'unknown', checkedAt: '' }), holdsNoData(undefined)], [true, true, false, false, false]);
});

test('reads a stored data state, and nothing that is not one', () => {
  assert.deepEqual(parseDataState(JSON.stringify({ state: 'unprocessed', table: 'Sales', checkedAt: '2026-12-04T18:00:00.000Z' })), { state: 'unprocessed', table: 'Sales', checkedAt: '2026-12-04T18:00:00.000Z' });
  for (const text of [undefined, '', 'not json', '[]', JSON.stringify({ state: 'gone', checkedAt: 'x' }), JSON.stringify({ state: 'ok' })]) assert.equal(parseDataState(text), undefined, String(text));
});

test('a check that needs data, on a model that holds none, is an execution error that names the cause and the way out, not a verdict on the model', () => {
  const verdict = noDataVerdict('i57', { state: 'unprocessed', table: 'Sales', checkedAt: '' });
  assert.equal(verdict.status, 'error');
  assert.match(verdict.headline, /^Not run: the model holds no data yet\. Refresh it, then run this check again\.$/);
  assert.match(verdict.evidence, /the table 'Sales' holds no data because it needs to be recalculated or refreshed/);
  assert.match(verdict.recommendation, /Refresh the model.*Retry failed checks/);
  assert.match(noDataVerdict('i71', { state: 'empty', checkedAt: '' }).evidence, /Power BI counted no rows in any table of the model: it was probably never refreshed after it was published/);
  for (const itemId of ['i02', 'i57', 'i65', 'i69', 'i70', 'i71', 'i72', 'i74', 'i77']) assert.ok(DATA_ITEMS.has(itemId), itemId);
  for (const itemId of ['i01', 'i08', 'i09', 'i17', 'i30']) assert.ok(!DATA_ITEMS.has(itemId), `${itemId} reads the definition`);
});

test('a model whose fact tables are empty holds no business data, whatever its dimensions and generated date tables hold', async () => {
  const modelled = new Map([
    ...files,
    ['definition/tables/LocalDateTable_1.tmdl', 'table LocalDateTable_1\n\tcolumn Date\n'],
    ['definition/relationships.tmdl', "relationship r1\n\tfromColumn: Sales.'Order Date'\n\ttoColumn: 'Date Table'.Date\n\nrelationship r2\n\tfromColumn: 'Date Table'.Date\n\ttoColumn: LocalDateTable_1.Date\n"],
  ]);
  assert.deepEqual(countableTables(modelled), ['Date Table', 'Lake', 'LocalDateTable_1', "O'Brien", 'Sales']);
  const empty = await probeDataState(modelled, answering([{ '[t0]': 730, '[t1]': 0, '[t2]': 730, '[t3]': 0, '[t4]': 0 }]), { now: fixed });
  assert.deepEqual(empty, { state: 'empty', checkedAt: '2026-12-04T18:00:00.000Z', detail: 'The fact tables hold no rows: Sales' });
  assert.ok(holdsNoData(empty));
  assert.match(noDataVerdict('i70', empty).evidence, /The fact tables hold no rows: Sales\. The other tables hold rows, but every question about the business would return no value/);
  assert.equal((await probeDataState(modelled, answering([{ '[t0]': 730, '[t1]': 0, '[t2]': 730, '[t3]': 0, '[t4]': 12 }]))).state, 'ok', 'a fact with rows holds data');
  assert.equal((await probeDataState(files, answering([{ '[t0]': 0, '[t1]': 0, '[t2]': 0, '[t3]': 0 }]))).state, 'empty', 'without relationships every table counts');
});
