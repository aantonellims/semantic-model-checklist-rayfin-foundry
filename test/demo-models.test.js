import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { DEFAULT_WORKSPACE_NAME, QUERY_GAP_MS, assertAllowedDemoWrite, chooseCapacity, describePlan, parseDemoArgs, throttleDelay } from '../scripts/demo-models.mjs';
import { DEFAULT_SEED, generateData, toCsv, toDay } from '../scripts/demo/data.mjs';
import { buildDefinition, dataColumns } from '../scripts/demo/tmdl.mjs';
import { buildGeneric } from '../scripts/demo/generic-model.mjs';
import { buildAiReady } from '../scripts/demo/ai-ready-model.mjs';
import { acceptedDependencies, checkSpec, compareRoundTrip, dependenciesOf, describeCoverage, scanTmdl } from '../scripts/demo/validate.mjs';

const data = generateData();
const generic = buildGeneric(data);
const aiReady = buildAiReady(data);
const genericDefinition = buildDefinition(generic.spec);
const aiReadyDefinition = buildDefinition(aiReady.spec);
const lower = (value) => String(value).toLowerCase();
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const root = fileURLToPath(new URL('..', import.meta.url));

// Obviously fake identifiers: nothing of a real environment belongs in a file that ships.
const fake = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const WORKSPACE = fake(1);
const MODEL = fake(2);
const USER = fake(5);
const GROUP = fake(6);
const STRANGER = fake(7);
const OTHER_WORKSPACE = fake(8);
const capacity = (n, displayName, state, sku = 'F64') => ({ id: fake(100 + n), displayName, state, sku });

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The data

test('the same seed gives the same data, byte for byte, and another seed gives other data', () => {
  const again = generateData({ seed: DEFAULT_SEED });
  const bytes = (source) => Object.entries(source.tables).map(([name, rows]) => `${name}:${sha(toCsv(Object.keys(rows[0]).map((key) => ({ name: key, type: 'text', value: (row) => row[key] })), rows))}`);
  assert.deepEqual(bytes(again), bytes(data));
  assert.notDeepEqual(bytes(generateData({ seed: DEFAULT_SEED + 1 })), bytes(data));
});

test('every key of the facts exists in its dimension, dates are inside the history, and the amounts add up', () => {
  const { tables, totals } = data;
  const keys = (rows) => new Set(rows.map((row) => row.key));
  const [customers, products, stores, suppliers, warehouses] = [tables.customers, tables.products, tables.stores, tables.suppliers, tables.warehouses].map(keys);
  const days = new Set(tables.calendar.map((row) => row.date));
  for (const row of tables.sales) {
    assert.ok(customers.has(row.customerKey) && products.has(row.productKey) && stores.has(row.storeKey) && warehouses.has(row.warehouseKey), `sales line ${row.orderNumber}/${row.lineNumber}`);
    assert.ok(days.has(row.orderDate) && days.has(row.shipDate) && row.shipDate >= row.orderDate && row.shipDate <= data.latestDate);
    assert.equal(Math.round(row.grossAmount * 100) - Math.round(row.discountAmount * 100), Math.round(row.netAmount * 100));
    assert.ok(row.returnedQuantity >= 0 && row.returnedQuantity <= row.quantity);
  }
  for (const row of tables.inventory) assert.ok(products.has(row.productKey) && warehouses.has(row.warehouseKey) && days.has(row.snapshotDate) && row.unitsOnHand >= 0);
  for (const row of tables.purchaseOrders) {
    assert.ok(suppliers.has(row.supplierKey) && products.has(row.productKey) && warehouses.has(row.warehouseKey) && days.has(row.poDate) && row.expectedDate >= row.poDate);
    assert.equal(row.receivedDate === null, row.status !== 'Received', `${row.poNumber}/${row.lineNumber}: only a received line has a received date`);
  }
  // The calendar has no gaps, and the totals are the ones of the rows.
  assert.equal(tables.calendar.length, toDay('2025-12-31') - toDay('2023-01-01') + 1);
  assert.equal(totals.salesLines, tables.sales.length);
  assert.equal(totals.netAmount, tables.sales.reduce((sum, row) => sum + Math.round(row.netAmount * 100), 0) / 100);
  assert.ok(totals.salesLines > 8000 && totals.salesLines < 10000);
});

test('the data has the structure that was asked for: growth, seasonality, weekends, returns and late and open purchase orders', () => {
  const year = (from, to) => data.tables.sales.filter((row) => row.orderDate >= from && row.orderDate <= to).reduce((sum, row) => sum + row.netAmount, 0);
  const growth = year('2024-01-01', '2024-12-31') / year('2023-01-01', '2023-12-31') - 1;
  assert.ok(growth > 0.08 && growth < 0.16, `growth ${growth}`);
  const lines = (month) => data.tables.sales.filter((row) => row.orderDate.slice(5, 7) === month).length;
  // Nov and Dec exist in two years of the history and February in three, so the months are compared per year.
  assert.ok(lines('12') / 2 > 1.5 * (lines('02') / 3) && lines('11') / 2 > 1.4 * (lines('02') / 3), 'November and December are the peak');
  const weekday = (dow) => data.tables.sales.filter((row) => new Date(`${row.orderDate}T00:00:00Z`).getUTCDay() === dow).length;
  assert.ok(weekday(6) > weekday(2), 'Saturday sells more than Tuesday');
  assert.ok(new Set(data.tables.purchaseOrders.map((row) => row.deliveryStatus)).size === 4 && data.totals.lateLines > 0 && data.totals.openUnits > 0);
  assert.ok(data.tables.inventory.some((row) => row.unitsOnHand === 0) && data.totals.productsBelowReorderPointLatest > 0);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The generated models

test('both generated models are consistent: names, relationships, sort columns, and the generated files hold what was described', () => {
  assert.deepEqual(checkSpec(generic.spec, genericDefinition), []);
  assert.deepEqual(checkSpec(aiReady.spec, aiReadyDefinition), []);
  assert.equal(generic.spec.relationships.length, 15);
  assert.equal(aiReady.spec.relationships.length, 14);
});

test('the data of a table is embedded in its partition and decodes to the CSV that was built', () => {
  for (const [spec, definition] of [[generic.spec, genericDefinition], [aiReady.spec, aiReadyDefinition]]) {
    for (const table of spec.tables) {
      const text = definition.parts.find((part) => part.path === `definition/tables/${table.name}.tmdl`).text;
      const base64 = [...text.matchAll(/^\t+ +"([A-Za-z0-9+/=]*)",?$/gm)].map((match) => match[1]).join('');
      const csv = gunzipSync(Buffer.from(base64, 'base64'));
      assert.equal(sha(csv), sha(toCsv(dataColumns(table), table.rows)), table.name);
      assert.equal(csv.toString('utf8').split('\n').length - 2, table.rows.length, `${table.name} rows`);
      assert.match(text, new RegExp(`Columns = ${dataColumns(table).length},`));
    }
  }
});

test('every id of the AI data schema is the lineage tag of the object it names, and nothing is listed twice', () => {
  const scan = scanTmdl(aiReadyDefinition.parts);
  const tags = new Map();
  for (const table of scan.tables.values()) {
    tags.set(lower(table.lineageTag), table.name);
    for (const column of table.columns) tags.set(lower(column.lineageTag), `${table.name}[${column.name}]`);
    for (const measure of table.measures) tags.set(lower(measure.lineageTag), `${table.name}[${measure.name}]`);
  }
  assert.equal(tags.size, [...scan.tables.values()].reduce((sum, table) => sum + 1 + table.columns.length + table.measures.length, 0), 'lineage tags are unique');
  const schema = JSON.parse(aiReadyDefinition.parts.find((part) => part.path === 'Copilot/schema.json').text);
  let listed = 0;
  for (const table of schema.tables) {
    assert.equal(tags.get(lower(table.id)), table.name);
    for (const column of table.columns) assert.equal(tags.get(lower(column.id)), `${table.name}[${column.name}]`);
    for (const measure of table.measures) assert.equal(tags.get(lower(measure.id)), `${table.name}[${measure.name}]`);
    listed += 1 + table.columns.length + table.measures.length;
  }
  assert.equal(listed, tags.size);
});

test('the generic model has no description, no Prep data for AI and keeps Q&A on; the AI ready model describes every table, column and measure', () => {
  const genericScan = scanTmdl(genericDefinition.parts);
  const objects = (scan) => [...scan.tables.values()].flatMap((table) => [table, ...table.columns, ...table.measures]);
  assert.ok(objects(genericScan).length > 100);
  assert.deepEqual(objects(genericScan).filter((object) => object.description), []);
  assert.equal(genericScan.model.description, '');
  assert.equal(genericDefinition.parts.some((part) => part.path.startsWith('Copilot/')), false);
  assert.equal(JSON.parse(genericDefinition.parts.find((part) => part.path === 'definition.pbism').text).settings.qnaEnabled, true);
  assert.equal(genericScan.model.discourageImplicitMeasures, false);

  const scan = scanTmdl(aiReadyDefinition.parts);
  assert.deepEqual(objects(scan).filter((object) => !object.description.trim()).map((object) => object.name), [], 'every table, column and measure has a description');
  assert.ok(scan.model.description.length > 100 && scan.model.discourageImplicitMeasures);
  const schema = JSON.parse(aiReadyDefinition.parts.find((part) => part.path === 'Copilot/schema.json').text);
  const coverage = describeCoverage(scan, schema);
  for (const kind of ['tables', 'columns', 'measures']) assert.equal(coverage[kind].described, coverage[kind].total, kind);
  assert.ok(objects(scan).every((object) => object.description.split('\n')[0].length <= 240), 'the first lines of a description stay short');
  assert.equal(JSON.parse(aiReadyDefinition.parts.find((part) => part.path === 'definition.pbism').text).settings.qnaEnabled, false);
  assert.match(aiReadyDefinition.parts.find((part) => part.path === 'definition/model.tmdl').text, /PBI_ProTooling = \[.*CopilotTooling_PrepDataForAI/);
  assert.equal(JSON.parse(aiReadyDefinition.parts.find((part) => part.path === 'Copilot/examplePrompts.json').text).prompts.length, 8);
  assert.ok(aiReadyDefinition.parts.find((part) => part.path === 'Copilot/Instructions/instructions.md').text.length < 2500);
});

test('what keeps a model out of the AI is hidden in the model too, a marked date table exists, and only the ship date and receipt date relationships are inactive', () => {
  const schema = JSON.parse(aiReadyDefinition.parts.find((part) => part.path === 'Copilot/schema.json').text);
  const scan = scanTmdl(aiReadyDefinition.parts);
  for (const table of schema.tables) {
    const scanned = scan.tables.get(lower(table.name));
    for (const column of table.columns) assert.equal(column.visibility === 'Hidden', scanned.columns.find((candidate) => candidate.name === column.name).hidden, `${table.name}[${column.name}]`);
    assert.ok(table.measures.every((measure) => measure.visibility === 'Visible'));
  }
  assert.equal(scan.tables.get('date').dataCategory, 'Time');
  assert.ok(scan.tables.get('date').columns.some((column) => column.key && column.dataType === 'dateTime'));
  assert.deepEqual(scan.relationships.filter((relationship) => !relationship.active).map((relationship) => relationship.name).sort(), ['PurchaseOrders_ReceivedDate_Date_Date', 'Sales_ShipDate_Date_Date']);
  assert.equal(scan.relationships.filter((relationship) => relationship.crossFilter || relationship.toCardinality !== 'one').length, 0, 'no bidirectional and no many-to-many relationship');
  const genericScan = scanTmdl(genericDefinition.parts);
  assert.equal(genericScan.relationships.filter((relationship) => relationship.crossFilter === 'bothDirections').length, 1);
  assert.equal(genericScan.relationships.filter((relationship) => relationship.toCardinality === 'many').length, 1);
  assert.equal(genericScan.tables.get('calendar').dataCategory, undefined);
});

test('a visible measure that depends on something the AI cannot use is found, and so is a synonym shared by two objects', () => {
  const broken = buildAiReady(data);
  broken.spec.tables.find((table) => table.name === 'Sales').measures.push({ name: 'Customers by Key', expression: 'DISTINCTCOUNT(Sales[Customer Key])', description: 'x' });
  broken.spec.tables.find((table) => table.name === 'Sales').measures.find((measure) => measure.name === 'Orders').synonyms.push('revenue');
  const problems = checkSpec(broken.spec, buildDefinition(broken.spec));
  assert.ok(problems.some((problem) => /\[Customers by Key\] depends on Sales\[Customer Key\]/.test(problem)), problems.join('\n'));
  assert.ok(problems.some((problem) => /synonym "revenue"/.test(problem)), problems.join('\n'));
  const spec = aiReady.spec;
  const net = spec.tables.find((table) => table.name === 'Sales').measures.find((measure) => measure.name === 'Net Sales PY');
  const names = new Set(spec.tables.flatMap((table) => (table.measures ?? []).map((measure) => lower(measure.name))));
  assert.deepEqual([...dependenciesOf(net.expression, spec.tables, names)].sort(), ['Date', "Date[Date]", 'Date[Day of Week]', 'Date[Is Weekend]', '[Latest Sales Date]', '[Net Sales]'].sort());
});

test('reading a definition back is compared by what matters: dropped parts, descriptions, lineage tags and the Copilot parts', () => {
  assert.deepEqual(compareRoundTrip(aiReadyDefinition.parts, aiReadyDefinition.parts).problems, []);
  const without = aiReadyDefinition.parts.filter((part) => part.path !== 'Copilot/schema.json').map((part) => (part.path === 'Copilot/Instructions/instructions.md' ? { ...part, text: 'changed' } : part));
  const report = compareRoundTrip(aiReadyDefinition.parts, without);
  assert.deepEqual(report.missing, ['Copilot/schema.json']);
  assert.ok(report.problems.some((problem) => /Copilot\/schema\.json/.test(problem)) && report.problems.some((problem) => /instructions\.md differs/.test(problem)));
});

test('the instructions and the example prompts name only objects that exist, and every measure of the instructions is a visible one', () => {
  const spec = aiReady.spec;
  const measures = new Set(spec.tables.flatMap((table) => (table.measures ?? []).map((measure) => measure.name)));
  const instructions = aiReadyDefinition.parts.find((part) => part.path === 'Copilot/Instructions/instructions.md').text;
  const unknown = [];
  for (const match of instructions.matchAll(/(?:'([^']+)'|\b([A-Z][A-Za-z]*))?\[([^\]]+)\]/g)) {
    const table = match[1] ?? match[2];
    const name = match[3];
    const owner = table && spec.tables.find((candidate) => candidate.name === table);
    if (owner ? !owner.columns.some((column) => column.name === name) : !measures.has(name)) unknown.push(match[0]);
  }
  assert.deepEqual(unknown, []);
  for (const column of ['Year Month', 'Month Name', 'Warehouse Name', 'Supplier Name', 'Category', 'Product SKU']) {
    assert.ok(spec.tables.some((table) => table.columns.some((candidate) => candidate.name === column && !candidate.hidden)), `${column} is in the instructions and must be visible`);
  }
});

test('the reconciliation lists of the checks use measures and tables that exist', () => {
  for (const { spec, checks } of [generic, aiReady]) {
    const measures = new Set(spec.tables.flatMap((table) => (table.measures ?? []).map((measure) => measure.name)));
    assert.deepEqual(checks.measures.filter((name) => !measures.has(name)), []);
    assert.deepEqual(Object.keys(checks.rowCounts), spec.tables.map((table) => table.name));
    const isDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
    assert.ok(checks.reconcile.length >= 19 && checks.reconcile.every((check) => Number.isFinite(check.expected) || isDate(check.expected)));
    const labels = [...checks.reconcile, ...(checks.filters ?? [])].map((check) => check.label);
    assert.equal(new Set(labels).size, labels.length, 'the labels of the checks are unique');
    assert.ok((checks.filters ?? []).every((check) => check.expected === null || Number.isFinite(check.expected) || isDate(check.expected)));
  }
  const labels = (checks) => new Set(checks.reconcile.map((check) => check.label));
  assert.ok(['Units sold', 'Orders'].every((label) => labels(generic.checks).has(label)) && labels(aiReady.checks).has('Orders'));
  assert.equal(generic.checks.filters, undefined, 'the generic model keeps the checks it had');
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The defects that the app found in the first AI ready model, and what keeps them fixed

const aiMeasures = aiReady.spec.tables.flatMap((table) => (table.measures ?? []).map((measure) => ({ ...measure, table: table.name })));
const aiMeasure = (name) => aiMeasures.find((measure) => measure.name === name);
const instructionsOf = (definition) => definition.parts.find((part) => part.path === 'Copilot/Instructions/instructions.md').text;
const HIDDEN_DATES = { Sales: ['Order Date', 'Ship Date'], 'Inventory Snapshot': ['Snapshot Date'], 'Purchase Orders': ['PO Date', 'Expected Date', 'Received Date'] };

/** The expression without its KEEPFILTERS( ... ) calls, so that what is left is what a slicer can replace. */
function withoutKeepFilters(expression) {
  let text = expression;
  for (let start = text.indexOf('KEEPFILTERS('); start >= 0; start = text.indexOf('KEEPFILTERS(')) {
    let depth = 0;
    let end = start + 'KEEPFILTERS'.length;
    for (; end < text.length; end += 1) {
      if (text[end] === '(') depth += 1;
      if (text[end] === ')') { depth -= 1; if (depth === 0) break; }
    }
    text = `${text.slice(0, start)}${text.slice(end + 1)}`;
  }
  return text;
}

test('a filter of a measure on a column keeps the slicer of the user: the status and delivery measures use KEEPFILTERS, and no measure compares a column with a constant outside it', () => {
  for (const name of ['Purchase Spend', 'Units Ordered', 'Open Units', 'Open Purchase Orders', 'Next Expected Delivery Date', 'On-Time PO Lines', 'Late PO Lines', 'Products Below Reorder Point']) {
    assert.match(aiMeasure(name).expression, /KEEPFILTERS\('[^']+'\[[^\]]+\] (=|<>) ("[^"]*"|TRUE\(\))\)/, name);
  }
  const bare = aiMeasures.filter((measure) => /'[^']+'\[[^\]]+\]\s*(=|<>|<=|>=|<|>)\s*("[^"]*"|TRUE\(\)|FALSE\(\)|\d)/.test(withoutKeepFilters(measure.expression)));
  assert.deepEqual(bare.map((measure) => measure.name), []);
  assert.equal(withoutKeepFilters(`CALCULATE([A], KEEPFILTERS(T[x] <> "a"), T[y] = "b")`), 'CALCULATE([A], , T[y] = "b")', 'the helper removes a call with its parentheses');
});

test('the period measures ignore a direct filter on the date column of a fact table, and those columns are hidden in the model and in the AI data schema', () => {
  for (const name of ['Net Sales YTD', 'Net Sales QTD', 'Net Sales MTD', 'Net Sales Last 30 Days', 'Days of Supply']) assert.match(aiMeasure(name).expression, /REMOVEFILTERS\(Sales\[Order Date\]\)/, name);
  const scan = scanTmdl(aiReadyDefinition.parts);
  const schema = JSON.parse(aiReadyDefinition.parts.find((part) => part.path === 'Copilot/schema.json').text);
  for (const [table, columns] of Object.entries(HIDDEN_DATES)) {
    for (const column of columns) {
      assert.equal(scan.tables.get(lower(table)).columns.find((candidate) => candidate.name === column).hidden, true, `${table}[${column}] is hidden in the model`);
      assert.equal(schema.tables.find((candidate) => candidate.name === table).columns.find((candidate) => candidate.name === column).visibility, 'Hidden', `${table}[${column}] is Hidden in the AI data schema`);
    }
  }
  // No date column of any table that the Date table filters is left visible, and the Date table itself stays visible.
  const facts = new Set(aiReady.spec.relationships.filter((relationship) => relationship.to[0] === 'Date').map((relationship) => relationship.from[0]));
  assert.deepEqual([...facts].sort(), Object.keys(HIDDEN_DATES).sort());
  const visibleDates = aiReady.spec.tables.filter((table) => facts.has(table.name)).flatMap((table) => table.columns.filter((column) => column.type === 'date' && !column.hidden).map((column) => `${table.name}[${column.name}]`));
  assert.deepEqual(visibleDates, []);
  assert.equal(schema.tables.find((table) => table.name === 'Date').columns.find((column) => column.name === 'Date').visibility, 'Visible');
});

test('what the AI reads never names a hidden date column: the instructions, the model description and the descriptions of visible objects speak of the Date table', () => {
  const instructions = instructionsOf(aiReadyDefinition);
  const withoutMeasureNames = (text) => aiMeasures.map((measure) => measure.name).sort((a, b) => b.length - a.length).reduce((result, name) => result.split(name).join(''), text);
  const named = [['the instructions', instructions], ['the model description', aiReady.spec.description]];
  for (const table of aiReady.spec.tables) {
    named.push([`table ${table.name}`, table.description]);
    for (const column of table.columns.filter((candidate) => !candidate.hidden)) named.push([`${table.name}[${column.name}]`, column.description]);
    for (const measure of table.measures ?? []) named.push([`[${measure.name}]`, measure.description]);
  }
  const hidden = Object.values(HIDDEN_DATES).flat();
  assert.deepEqual(named.filter(([, text]) => hidden.some((name) => withoutMeasureNames(text).includes(name))).map(([label]) => label), []);
  for (const text of [instructions, aiReady.spec.description]) assert.match(text, /through the Date table, never through the date columns of the fact tables/);
});

test('the instructions send the questions that were mixed up to a named measure, and stay within the limit', () => {
  const instructions = instructionsOf(aiReadyDefinition);
  assert.ok(instructions.length <= 2500, `${instructions.length} characters`);
  for (const [term, measure] of [
    ['on-time delivery rate (lines)', 'On-Time Delivery %'], ['late deliveries (lines)', 'Late PO Lines'], ['purchase or supplier spend', 'Purchase Spend'], ['open purchase orders (orders)', 'Open Purchase Orders'],
    ['units still to receive', 'Open Units'], ['return rate', 'Return Rate'], ['sales before discounts', 'Gross Sales'],
  ]) {
    assert.ok(instructions.includes(`${term} = [${measure}]`), `${term} is routed to [${measure}]`);
  }
  assert.match(instructions, /For sales and purchasing, "order date" means Date\[Date\], the day the order was placed\. Stock has no order date: it is "as of" a month-end snapshot, picked with Date\[Date\] or Year Month; the latest snapshot is the default/);
  assert.match(instructions, /Period measures exist for net sales only: \[Net Sales YTD\], \[Net Sales QTD\], \[Net Sales MTD\], \[Net Sales PY\], \[Net Sales YoY %\], \[Net Sales Last 30 Days\]; filter any other measure by Year, Quarter, Month Name, Year Month or Date/);
  assert.match(instructions, /With no period: sales use \[Net Sales Last 30 Days\], purchasing uses all dates/);
  assert.match(instructions, /\[Next Expected Delivery Date\] for when open purchase orders are due/);
  assert.match(instructions, /Out of scope: [^.]*refund amounts \(only returned units are modelled\)/);
  assert.equal(/last 30 days up to/i.test(instructions), false, 'the default period is not a rule for every question');
  assert.equal(/order date[^.]*(inventory|stock|snapshot)/i.test(instructions.replace(/Stock has no order date[^.]*\./, '')), false, 'an inventory snapshot date is never called an order date');
  assert.equal(/list price/i.test(instructions), false, 'gross sales are not described as sales at list price');
});

test('Return Rate says in the part of its description that is read that it is the share of units returned and that refund amounts are not in the model', () => {
  const rate = aiMeasure('Return Rate');
  assert.match(rate.description.slice(0, 200), /^Share of units returned: Returned Units as a share of Units Sold/);
  assert.match(rate.description.slice(0, 200), /Not a refund rate: refund amounts [^.]*not in the model/);
  assert.equal(rate.synonyms.some((synonym) => /refund/i.test(synonym)), false);
  assert.match(aiMeasure('Returned Units').description, /refund amounts are not in the model/);
});

test('the names that the AI sees are business names: none looks technical by the rule of the checklist app', () => {
  // The same rule as technicalReasons() of the checklist app.
  const technical = (name) => [
    name.includes('_') && 'underscore',
    (/^(dim|fact|fct|tbl|vw|stg|tr|fk|pk|sk|lkp)[_\s-]/i.test(name) || /^(?:[Dd]im|[Ff]act|[Tt]bl|[Vv]w|[Ss]tg)[A-Z]/.test(name)) && 'technical prefix',
    name.split(/\s+/).some((word) => /^[A-Za-z]{2,}\d+[A-Za-z\d]*$/.test(word) && !/^(fy|cy|ytd|mtd|qtd)\d+$/i.test(word)) && 'digits inside a word',
    !/\s/.test(name) && !name.includes('_') && name.length >= 6 && /[a-z][A-Z]/.test(name) && 'joined words',
  ].filter(Boolean);
  const names = aiReady.spec.tables.flatMap((table) => [
    [table.name, table.name],
    ...table.columns.filter((column) => !column.hidden && !column.aiHidden).map((column) => [`${table.name}[${column.name}]`, column.name]),
    ...(table.measures ?? []).map((measure) => [`[${measure.name}]`, measure.name]),
  ]);
  assert.ok(names.length > 80);
  assert.deepEqual(names.filter(([, name]) => technical(name).length).map(([label]) => label), []);
});

test('every DAX expression of the AI ready model is balanced and refers only to tables, columns and measures that exist', () => {
  const problems = [];
  const measureNames = new Set(aiMeasures.map((measure) => measure.name));
  for (const measure of aiMeasures) {
    const text = measure.expression.replace(/"(?:[^"]|"")*"/g, '""').replace(/\/\/.*$/gm, '');
    let depth = 0;
    for (const char of text.replace(/'(?:[^']|'')*'/g, "''").replace(/\[[^\]]*\]/g, '[]')) {
      depth += char === '(' ? 1 : char === ')' ? -1 : 0;
      if (depth < 0) break;
    }
    if (depth !== 0) problems.push(`[${measure.name}] has unbalanced parentheses`);
    for (const match of text.matchAll(/(?:'((?:[^']|'')+)'|\b([A-Za-z_]\w*))?\[((?:[^\]]|\]\])+)\]/g)) {
      const [table, member] = [match[1] ?? match[2], match[3]];
      const owner = table && aiReady.spec.tables.find((candidate) => candidate.name === table);
      if (table ? !owner || !(owner.columns.some((column) => column.name === member) || (owner.measures ?? []).some((candidate) => candidate.name === member)) : !measureNames.has(member)) {
        problems.push(`[${measure.name}] refers to ${table ? `${table}[${member}]` : `[${member}]`}, which does not exist`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('the expectations of the filter checks are the figures the app measured on the live model, worked out from the rows', () => {
  const filter = (prefix) => {
    const found = aiReady.checks.filters.filter((check) => check.label.startsWith(prefix));
    assert.equal(found.length, 1, prefix);
    return found[0].expected;
  };
  assert.equal(filter('Purchase Spend with Status = Open'), 17527.5);
  assert.equal(filter('Purchase Spend with Status = Received'), 880817.22);
  assert.equal(filter('Purchase Spend with Status = Cancelled'), null);
  assert.equal(filter('Open Units with Status = Received'), null);
  assert.equal(filter('On-Time PO Lines with Delivery Status = On Time'), 702);
  assert.equal(filter('Late PO Lines with Delivery Status = Late'), 218);
  assert.equal(filter('Late PO Lines with Delivery Status = On Time'), null);
  assert.equal(filter('On-Time PO Lines with Delivery Status = Late'), null);
  assert.equal(filter('On-Time Delivery % with Delivery Status = On Time'), 1);
  assert.equal(filter('On-Time Delivery % with Delivery Status = Late'), 0);
  assert.equal(filter('Net Sales YTD with a direct filter'), 428255.99);
  assert.equal(filter('Net Sales QTD with a direct filter'), 150932.45);
  assert.equal(filter('Net Sales MTD with a direct filter'), 53554.9);
  assert.equal(filter('Net Sales Last 30 Days with a direct filter'), 53554.9);
  assert.equal(filter('Net Sales PY with a direct filter'), null);
  assert.equal(filter('Net Sales YoY % with a direct filter'), null);
  assert.equal(Number(filter('Days of Supply with a direct filter').toFixed(2)), 128.71);
  // The statuses share the spend and the units between them, and the receipts add up to the units received.
  assert.ok(Math.abs(filter('Purchase Spend with Status = Open') + filter('Purchase Spend with Status = Received') - data.totals.purchaseSpend) < 0.005);
  assert.equal(filter('Open Units with Status = Open'), data.totals.openUnits);
  assert.equal(filter('Units Ordered with Status = Open') + filter('Units Ordered with Status = Received'), data.totals.unitsOrdered);
  assert.equal(filter('Units Received by Receipt Date (all dates)'), data.totals.unitsReceived);
  assert.notEqual(filter('Units Received by Receipt Date in 2024'), filter('Units Received in 2024'));
});

test('a visible measure that reads a hidden column is reported unless the model lists the column, and a listed column that no measure reads is reported', () => {
  assert.deepEqual(checkSpec(aiReady.spec, aiReadyDefinition), []);
  const accepted = acceptedDependencies(aiReady.spec);
  assert.deepEqual([...accepted.keys()].sort(), ['Inventory Snapshot[Snapshot Date]', 'Purchase Orders[Expected Date]', 'Purchase Orders[Received Date]', 'Sales[Order Date]', 'Sales[Ship Date]']);
  assert.ok(accepted.get('Sales[Ship Date]').includes('Net Sales by Ship Date') && accepted.get('Purchase Orders[Received Date]').includes('Units Received by Receipt Date'));
  assert.deepEqual(accepted.get('Purchase Orders[Expected Date]'), ['Next Expected Delivery Date']);
  assert.equal(new Set([...accepted.values()].flat()).size, 13, 'the number of visible measures that read a hidden date column');

  const unlisted = buildAiReady(data);
  unlisted.spec.prep.hiddenDependencies = [];
  const problems = checkSpec(unlisted.spec, buildDefinition(unlisted.spec));
  for (const column of accepted.keys()) assert.ok(problems.some((problem) => problem.includes(`depends on ${column}, which the AI cannot use`)), column);

  const stale = buildAiReady(data);
  stale.spec.prep.hiddenDependencies.push('Purchase Orders[PO Date]');
  assert.ok(checkSpec(stale.spec, buildDefinition(stale.spec)).some((problem) => /Purchase Orders\[PO Date\] is read by no visible measure/.test(problem)));
});

test('the period measures keep a weekday or weekend selection: it is captured with FILTERS and applied together with the date filter, and no hidden helper column is read', () => {
  for (const [name, range] of [['Net Sales YTD', 'DATESYTD'], ['Net Sales QTD', 'DATESQTD'], ['Net Sales MTD', 'DATESMTD']]) {
    const { expression } = aiMeasure(name);
    assert.match(expression, /VAR _SelectedWeekdays = FILTERS\('Date'\[Day of Week\]\)/, name);
    assert.match(expression, /VAR _SelectedWeekend = FILTERS\('Date'\[Is Weekend\]\)/, name);
    assert.ok(expression.includes(`CALCULATE([Net Sales], ${range}('Date'[Date]), _SelectedWeekdays, _SelectedWeekend)`), `${name} applies the selection in the same CALCULATE as the range`);
    assert.ok(expression.includes("KEEPFILTERS('Date'[Date] <= _LatestDate)"), `${name} is cut at the latest data date before the range is worked out`);
  }
  assert.match(aiMeasure('Net Sales Last 30 Days').expression, /DATESINPERIOD\('Date'\[Date\], \[Latest Sales Date\], -_WindowDays, DAY\),\s*_SelectedWeekdays,\s*_SelectedWeekend/);
  assert.match(aiMeasure('Net Sales PY').expression, /CALCULATETABLE\(SAMEPERIODLASTYEAR\('Date'\[Date\]\), REMOVEFILTERS\('Date'\[Day of Week\]\), REMOVEFILTERS\('Date'\[Is Weekend\]\)\)/);
  assert.equal(aiMeasures.some((measure) => measure.expression.includes('Day of Week Number')), false, 'the hidden sort helper of the weekday is not read');
  // VALUES would return the weekday that a single day implies, and a daily trend would count one weekday of the range only: FILTERS returns what was selected, and every value when nothing was.
  assert.equal(aiMeasures.some((measure) => /VALUES\('Date'\[(Day of Week|Is Weekend)\]\)/.test(measure.expression)), false);
  for (const name of ['Net Sales YTD', 'Net Sales QTD', 'Net Sales MTD', 'Net Sales PY', 'Net Sales YoY %', 'Net Sales Last 30 Days']) assert.match(aiMeasure(name).description, /weekday or weekend/, name);
  for (const label of ['Net Sales YTD on a single day', 'Net Sales QTD on a single day', 'Net Sales MTD on a single day', 'Net Sales PY on a single day', 'Net Sales Last 30 Days on a single day']) {
    assert.equal(aiReady.checks.filters.filter((check) => check.label.startsWith(label)).length, 1, label);
  }
});

test('the expectations for weekday and weekend selections are the figures that the app computed, and the prior year follows the same selection', () => {
  const filter = (label) => {
    const found = aiReady.checks.filters.filter((check) => check.label === label);
    assert.equal(found.length, 1, label);
    return found[0].expected;
  };
  // The cumulative range ends on the last selected day: 29 December for the weekends of 2024, 29 September for the Mondays of September 2025.
  assert.equal(filter('Net Sales YTD, 2024 weekends'), 193701.06);
  assert.equal(filter('Net Sales QTD, 2024 weekends'), 72945.07);
  assert.equal(filter('Net Sales MTD, 2024 weekends'), 29818.28);
  assert.equal(filter('Net Sales YTD, September 2025 Electronics Mondays'), 18184.59);
  assert.equal(filter('Net Sales QTD, September 2025 Electronics Mondays'), 5432.16);
  assert.equal(filter('Net Sales MTD, September 2025 Electronics Mondays'), 2896.38);
  assert.notEqual(filter('Net Sales YTD, 2024 weekends'), 598928.08, 'not the figure of every day that the first version returned');

  // The same figures from another path: the order lines of the weekend days, and of the Mondays of the Electronics products.
  const weekend = new Set(data.tables.calendar.filter((day) => day.isWeekend).map((day) => day.date));
  const monday = new Set(data.tables.calendar.filter((day) => day.dayOfWeek === 'Monday').map((day) => day.date));
  const electronics = new Set(data.tables.products.filter((product) => product.category === 'Electronics').map((product) => product.key));
  const net = (from, to, days, only = () => true) => data.tables.sales.filter((row) => row.orderDate >= from && row.orderDate <= to && days.has(row.orderDate) && only(row)).reduce((sum, row) => sum + Math.round(row.netAmount * 100), 0) / 100;
  assert.equal(net('2024-01-01', '2024-12-29', weekend), 193701.06);
  assert.equal(net('2025-01-01', '2025-09-29', monday, (row) => electronics.has(row.productKey)), 18184.59);
  assert.equal(filter('Net Sales PY, 2024 weekends'), net('2023-01-01', '2023-12-31', weekend), 'the prior year is the weekends of the year before');
  assert.equal(filter('Net Sales PY, September 2025 Electronics Mondays'), net('2024-09-01', '2024-09-30', monday, (row) => electronics.has(row.productKey)));
  assert.equal(filter('Net Sales PY, 2025 weekends'), net('2024-01-01', '2024-09-30', weekend), 'an incomplete year is compared with the same days of the year before');
  assert.ok(Math.abs(filter('Net Sales YoY %, 2024 weekends') - (net('2024-01-01', '2024-12-31', weekend) / net('2023-01-01', '2023-12-31', weekend) - 1)) < 1e-12);
  // The 30 day window ignores the year of the selection and keeps the days.
  assert.equal(filter('Net Sales Last 30 Days, weekends'), net('2025-09-01', '2025-09-30', weekend));
  assert.equal(filter('Net Sales Last 30 Days, 2024 weekends (the year is ignored, the weekend selection is not)'), filter('Net Sales Last 30 Days, weekends'));
  assert.equal(filter('Net Sales Last 30 Days, Electronics Mondays'), net('2025-09-01', '2025-09-30', monday, (row) => electronics.has(row.productKey)));
  // Without any day selection the period measures keep the figures that were verified before.
  assert.equal(filter('Net Sales YTD with a direct filter on the order date'), 428255.99);
});

test('orders, lines and units are told apart in the descriptions of the purchasing measures, and open orders have a measure of their own', () => {
  const head = (name) => aiMeasure(name).description.slice(0, 200);
  assert.equal(aiMeasure('Open Purchase Orders').expression, `CALCULATE(DISTINCTCOUNT('Purchase Orders'[PO Number]), KEEPFILTERS('Purchase Orders'[Status] = "Open"))`);
  assert.match(head('Open Purchase Orders'), /^Number of distinct purchase orders \(orders, not lines or units\)/);
  assert.match(head('Purchase Order Count'), /\(orders, not lines or units\)/);
  assert.match(head('Open Units'), /^Units \(not orders or lines\)/);
  assert.match(head('Units Ordered'), /^Units \(not lines or orders\)/);
  assert.match(head('On-Time PO Lines'), /\(lines, not orders or units\)/);
  assert.match(head('Late PO Lines'), /\(lines, not orders or units\)/);
  assert.match(aiMeasure('On-Time Delivery %').description, /A line-level rate, not an order or unit rate/);
  assert.ok(aiMeasure('Open Purchase Orders').synonyms.includes('open purchase orders'));
  assert.equal(aiMeasure('Open Units').synonyms.some((synonym) => /open purchase orders|open pos/i.test(synonym)), false, 'open purchase orders are orders, not units');
});

test('Next Expected Delivery Date gives the earliest promised date of the open lines, and Purchase Orders[PO Date] is kept for the relationship only', () => {
  const measure = aiMeasure('Next Expected Delivery Date');
  assert.equal(measure.expression, `CALCULATE(MIN('Purchase Orders'[Expected Date]), KEEPFILTERS('Purchase Orders'[Status] = "Open"))`);
  assert.ok(measure.synonyms.includes('expected delivery date'));
  assert.match(measure.description.slice(0, 200), /^Earliest delivery date promised by the supplier among the open purchase order lines/);
  assert.match(measure.description, /Not Yet Due/);
  assert.ok(aiReady.checks.dateMeasures.includes('Next Expected Delivery Date'));
  assert.match(instructionsOf(aiReadyDefinition), /\[Next Expected Delivery Date\]/);
  const open = data.tables.purchaseOrders.filter((row) => row.status === 'Open');
  assert.equal(aiReady.checks.reconcile.find((check) => check.label === 'Next Expected Delivery Date').expected, open.map((row) => row.expectedDate).sort()[0]);
  assert.equal(aiReady.checks.reconcile.find((check) => check.label === 'Open Purchase Orders').expected, new Set(open.map((row) => row.poNumber)).size);
  // The line that is still ahead: the lines that are open and not yet due.
  const ahead = aiReady.checks.filters.find((check) => check.label === 'Next Expected Delivery Date with Delivery Status = Not Yet Due').expected;
  assert.equal(ahead, open.filter((row) => row.deliveryStatus === 'Not Yet Due').map((row) => row.expectedDate).sort()[0]);
  assert.ok(ahead > data.latestDate, 'the next delivery that is still ahead is after the latest data date');
  // Purchase Orders[PO Date] is read by no measure.
  const poDate = aiReady.spec.tables.find((table) => table.name === 'Purchase Orders').columns.find((column) => column.name === 'PO Date');
  assert.ok(poDate.hidden && /kept only for the relationship/.test(poDate.description));
  assert.equal(aiMeasures.some((candidate) => candidate.expression.includes('PO Date')), false);
});

test('Gross Sales is not described as sales at list price: the price charged on a line is its own column and differs from the list price of the product', () => {
  const gross = aiMeasure('Gross Sales');
  assert.match(gross.description, /unit price actually charged/);
  assert.equal(/at list price/i.test(gross.description.replace('Not at list price', '')), false);
  assert.equal(gross.synonyms.some((synonym) => /list price/i.test(synonym)), false);
  const column = (table, name) => aiReady.spec.tables.find((candidate) => candidate.name === table).columns.find((candidate) => candidate.name === name);
  assert.match(column('Sales', 'Unit Price').description, /actually charged/);
  assert.match(column('Product', 'List Price').description, /attribute of the product/);
  const list = new Map(data.tables.products.map((product) => [product.key, product.listPrice]));
  assert.ok(data.tables.sales.some((row) => row.unitPrice !== list.get(row.productKey)), 'it is true in the data: lines were charged other prices than the current list price');
  const ofYear = (year) => data.tables.sales.filter((row) => row.orderDate.startsWith(year));
  assert.ok(ofYear('2025').every((row) => row.unitPrice === list.get(row.productKey)), 'the lines of 2025 were charged the list price');
  assert.ok(ofYear('2023').every((row) => row.unitPrice < list.get(row.productKey)), 'the lines of 2023 were charged less than the current list price');
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The script

test('the options have safe defaults and are checked', () => {
  const options = parseDemoArgs([]);
  assert.equal(options.workspaceName, DEFAULT_WORKSPACE_NAME);
  assert.equal(options.capacityId, undefined, 'no capacity is assumed');
  assert.equal(options.capacityName, undefined);
  assert.deepEqual(options.admins, [], 'nobody is added by default');
  assert.deepEqual(options.models, ['generic', 'ai-ready']);
  assert.equal(options.recreate, false);
  assert.match(options.outDir, /\.demo$/);
  assert.equal(parseDemoArgs(['--models', 'ai-ready', '--recreate', '--dry-run']).dryRun, true);
  assert.deepEqual(parseDemoArgs(['--models', 'ai-ready,generic']).models, ['generic', 'ai-ready']);
  assert.throws(() => parseDemoArgs(['--models', 'both']), /--models takes/);
  assert.throws(() => parseDemoArgs(['--workspace-name']), /Missing value/);
  assert.throws(() => parseDemoArgs(['--nope']), /Unknown option/);
  assert.throws(() => parseDemoArgs(['--skip-share']), /Unknown option/);
  assert.equal(parseDemoArgs(['--help']).help, true);
});

test('a capacity is named by id or by display name, not both, and the administrators that are asked for are checked, repeatable and without duplicates', () => {
  assert.equal(parseDemoArgs(['--capacity-id', fake(103).toUpperCase()]).capacityId, fake(103));
  assert.equal(parseDemoArgs(['--capacity', '  Capacity A ']).capacityName, 'Capacity A');
  assert.throws(() => parseDemoArgs(['--capacity-id', 'x']), /GUID/);
  assert.throws(() => parseDemoArgs(['--capacity-id', fake(103), '--capacity', 'Capacity A']), /not both/);
  assert.throws(() => parseDemoArgs(['--capacity', '  ']), /display name/);
  const options = parseDemoArgs(['--admin-id', USER, '--admin-group-id', GROUP, '--admin-id', STRANGER, '--admin-id', USER.toUpperCase()]);
  assert.deepEqual(options.admins, [{ id: USER, type: 'User' }, { id: STRANGER, type: 'User' }, { id: GROUP, type: 'Group' }]);
  assert.throws(() => parseDemoArgs(['--admin-id', 'someone@example.test']), /--admin-id must be the object id of an Entra user/);
  assert.throws(() => parseDemoArgs(['--admin-group-id', 'x']), /--admin-group-id must be the object id of an Entra group/);
  assert.throws(() => parseDemoArgs(['--admin-id']), /Missing value/);
  // --help is answered before any value is checked, so that every documented command can be run with it.
  assert.equal(parseDemoArgs(['--capacity-id', 'testenv', '--admin-id', 'testenv', '--help']).help, true);
});

test('with no capacity named, the only Active capacity is used, and none or several Active capacities stop the run with the list of all of them', () => {
  const asleep = capacity(1, 'Capacity A (paused)', 'Inactive', 'F2');
  const small = capacity(2, 'Capacity B', 'Active', 'F4');
  const large = capacity(3, 'Capacity C', 'Active', 'F64');
  assert.throws(() => chooseCapacity([]), /no capacity/);
  assert.equal(chooseCapacity([asleep, small]), small);
  assert.equal(chooseCapacity([asleep, large]), large);

  assert.throws(() => chooseCapacity([asleep, capacity(4, 'Capacity D (paused)', 'Inactive', 'F8')]), (error) => {
    assert.match(error.message, /None of the 2 capacities/);
    assert.match(error.message, /never resumes one/);
    assert.ok(error.message.includes(asleep.id) && error.message.includes('Inactive') && error.message.includes('F8'));
    return true;
  });
  assert.throws(() => chooseCapacity([asleep, small, large]), (error) => {
    assert.match(error.message, /2 of the 3 capacities that this account can see are Active/);
    assert.ok(error.message.includes('--capacity-id <guid>') && error.message.includes('--capacity "<display name>"'));
    for (const entry of [asleep, small, large]) {
      for (const text of [entry.displayName, entry.id, entry.state, entry.sku]) assert.ok(error.message.includes(text), `${text} is listed`);
    }
    assert.ok(error.message.indexOf(large.displayName) < error.message.indexOf(asleep.displayName), 'Active capacities come first');
    return true;
  });
});

test('a capacity that is named is used when it is Active, and refused when it is not Active, unknown or ambiguous', () => {
  const asleep = capacity(1, 'Capacity A (paused)', 'Inactive', 'F2');
  const small = capacity(2, 'Capacity B', 'Active', 'F4');
  const large = capacity(3, 'Capacity C', 'Active', 'F64');
  const all = [asleep, small, large];
  assert.equal(chooseCapacity(all, { capacityId: large.id }), large, 'two are Active and one is named: it is used');
  assert.equal(chooseCapacity(all, { capacityId: large.id.toUpperCase() }), large);
  assert.equal(chooseCapacity(all, { capacityName: 'capacity b' }), small);
  for (const named of [{ capacityId: asleep.id }, { capacityName: 'Capacity A (paused)' }]) {
    assert.throws(() => chooseCapacity(all, named), (error) => /is Inactive, not Active/.test(error.message) && /never resumes, pauses, scales or assigns/.test(error.message) && error.message.includes(large.displayName));
  }
  assert.throws(() => chooseCapacity(all, { capacityId: fake(999) }), /No capacity with the id/);
  assert.throws(() => chooseCapacity(all, { capacityName: 'Capacity Z' }), /No capacity named "Capacity Z"/);
  assert.throws(() => chooseCapacity([small, capacity(5, 'Capacity B', 'Active')], { capacityName: 'Capacity B' }), /2 capacities are named "Capacity B": use --capacity-id/);
});

test('the dry run says what a real run would do with the workspace, the capacity and the administrators, and still succeeds when Fabric cannot be read', async () => {
  const small = capacity(2, 'Capacity B', 'Active', 'F4');
  const large = capacity(3, 'Capacity C', 'Active', 'F64');
  const run = async (args, api) => {
    const lines = [];
    await describePlan(parseDemoArgs(args), (text) => lines.push(text), api);
    return lines.join('\n');
  };
  const api = (workspace, capacities) => ({ findWorkspace: async () => workspace, capacities: async () => capacities });

  const reused = await run([], api({ id: WORKSPACE, displayName: DEFAULT_WORKSPACE_NAME }, [small, large]));
  assert.match(reused, new RegExp(`exists \\(${WORKSPACE}\\): a real run reuses it as it is`));
  assert.match(reused, /Capacity: not needed, because the workspace exists. For a new workspace a real run would stop and ask:/);
  assert.ok(reused.includes(small.id) && reused.includes(large.id) && reused.includes('--capacity-id <guid>'));
  assert.match(reused, /Admins: none requested, so nobody is added/);

  const created = await run(['--admin-id', USER, '--admin-group-id', GROUP], api(undefined, [capacity(1, 'Capacity A (paused)', 'Inactive'), large]));
  assert.match(created, /does not exist: a real run creates it/);
  assert.match(created, new RegExp(`Capacity: for the new workspace it would be Capacity C \\(${large.id}, F64\\), the only Active capacity this account can see`));
  assert.match(created, new RegExp(`Admins: a real run adds, as Admin and unless they are members already: ${USER} \\(User\\); ${GROUP} \\(Group\\)`));

  assert.match(await run(['--capacity', 'capacity b'], api(undefined, [small, large])), /it would be Capacity B .*named by --capacity\./);
  assert.match(await run(['--capacity-id', fake(999)], api(undefined, [small])), /for the new workspace a real run would stop and ask:\nNo capacity with the id/);

  const offline = await run(['--admin-id', USER], { findWorkspace: async () => { throw new Error('az account get-access-token failed (exit 1).\nPlease run az login'); }, capacities: async () => [] });
  assert.match(offline, /not looked up, because Fabric could not be read \(az account get-access-token failed \(exit 1\)\.\)/);
  assert.match(offline, /Admins: a real run adds, as Admin/);
});

test('only the writes the script makes are allowed: the new workspace on the chosen capacity, the requested administrators, and semantic models inside the demo workspace', () => {
  const chosen = fake(103);
  const context = { workspaceName: DEFAULT_WORKSPACE_NAME, capacityId: chosen, workspaceId: undefined, admins: [] };
  const fabric = (route) => `https://api.fabric.microsoft.com/v1${route}`;
  const create = (extra, over = {}) => assertAllowedDemoWrite('POST', fabric('/workspaces'), { displayName: DEFAULT_WORKSPACE_NAME, capacityId: chosen, ...extra }, { ...context, ...over });
  assertAllowedDemoWrite('GET', fabric(`/workspaces/${OTHER_WORKSPACE}/roleAssignments`), undefined, context);
  assertAllowedDemoWrite('GET', fabric('/capacities'), undefined, { ...context, capacityId: undefined });
  create();
  assert.throws(() => create({ capacityId: fake(104) }), /Refused/, 'another capacity than the chosen one');
  assert.throws(() => create({ displayName: 'Another' }), /Refused/, 'another workspace name');
  assert.throws(() => create({}, { capacityId: undefined }), /Refused/, 'no capacity was chosen yet');

  const inside = { ...context, workspaceId: WORKSPACE };
  assert.throws(() => create({}, { workspaceId: WORKSPACE }), /Refused/, 'the workspace is created once');
  assertAllowedDemoWrite('POST', fabric(`/workspaces/${WORKSPACE}/semanticModels`), { displayName: 'x' }, inside);
  assertAllowedDemoWrite('POST', fabric(`/workspaces/${WORKSPACE}/semanticModels/${MODEL}/updateDefinition`), {}, inside);
  assertAllowedDemoWrite('POST', fabric(`/workspaces/${WORKSPACE}/semanticModels/${MODEL}/getDefinition?format=TMDL`), undefined, inside);
  assertAllowedDemoWrite('DELETE', fabric(`/workspaces/${WORKSPACE}/semanticModels/${MODEL}`), undefined, inside);
  assertAllowedDemoWrite('POST', `https://api.powerbi.com/v1.0/myorg/groups/${WORKSPACE}/datasets/${MODEL}/refreshes`, { type: 'full' }, inside);
  assertAllowedDemoWrite('POST', `https://api.powerbi.com/v1.0/myorg/groups/${WORKSPACE}/datasets/${MODEL}/executeQueries`, {}, inside);
  assert.throws(() => assertAllowedDemoWrite('POST', fabric(`/workspaces/${OTHER_WORKSPACE}/semanticModels`), { displayName: 'x' }, inside), /Refused/);
  assert.throws(() => assertAllowedDemoWrite('DELETE', fabric(`/workspaces/${OTHER_WORKSPACE}/semanticModels/${MODEL}`), undefined, inside), /Refused/);
  assert.throws(() => assertAllowedDemoWrite('POST', `https://api.powerbi.com/v1.0/myorg/groups/${OTHER_WORKSPACE}/datasets/${MODEL}/refreshes`, { type: 'full' }, inside), /Refused/);
  assert.throws(() => assertAllowedDemoWrite('DELETE', fabric(`/workspaces/${WORKSPACE}`), undefined, inside), /Refused/);
  assert.throws(() => assertAllowedDemoWrite('POST', fabric(`/capacities/${chosen}/suspend`), {}, inside), /Refused/);
  assert.throws(() => assertAllowedDemoWrite('POST', fabric(`/capacities/${chosen}/resume`), {}, inside), /Refused/);
  assert.throws(() => assertAllowedDemoWrite('POST', fabric(`/workspaces/${WORKSPACE}/assignToCapacity`), { capacityId: chosen }, inside), /Refused/);
});

test('an administrator is added only when it was requested, as Admin, to the demo workspace', () => {
  const requested = { workspaceName: DEFAULT_WORKSPACE_NAME, capacityId: fake(103), workspaceId: WORKSPACE, admins: [{ id: USER, type: 'User' }, { id: GROUP, type: 'Group' }] };
  const url = `https://api.fabric.microsoft.com/v1/workspaces/${WORKSPACE}/roleAssignments`;
  const add = (principal, role = 'Admin', context = requested, address = url) => assertAllowedDemoWrite('POST', address, { principal, role }, context);
  add({ id: USER, type: 'User' });
  add({ id: GROUP, type: 'Group' });
  add({ id: USER.toUpperCase(), type: 'User' });
  assert.throws(() => add({ id: STRANGER, type: 'User' }), /Refused/, 'a principal that was not requested');
  assert.throws(() => add({ id: STRANGER, type: 'Group' }), /Refused/);
  assert.throws(() => add({ id: USER, type: 'Group' }), /Refused/, 'the type must be the one that was requested');
  assert.throws(() => add({ id: USER, type: 'ServicePrincipal' }), /Refused/);
  assert.throws(() => add({ id: USER, type: 'User' }, 'Member'), /Refused/, 'only the Admin role');
  assert.throws(() => add({ id: USER, type: 'User' }, 'Contributor'), /Refused/);
  assert.throws(() => add({ id: USER, type: 'User' }, 'Admin', requested, `https://api.fabric.microsoft.com/v1/workspaces/${OTHER_WORKSPACE}/roleAssignments`), /Refused/, 'only the demo workspace');
  assert.throws(() => add({ id: USER, type: 'User' }, 'Admin', { ...requested, admins: [] }), /Refused/, 'nobody was requested');
  assert.throws(() => add({ id: USER, type: 'User' }, 'Admin', { ...requested, admins: undefined }), /Refused/);
  assert.throws(() => add({ id: USER, type: 'User' }, 'Admin', { ...requested, workspaceId: undefined }), /Refused/, 'the workspace is not known yet');
  assert.throws(() => assertAllowedDemoWrite('POST', `${url}/${USER}`, { principal: { id: USER, type: 'User' }, role: 'Admin' }, requested), /Refused/);
  assert.throws(() => assertAllowedDemoWrite('DELETE', `${url}/${USER}`, undefined, requested), /Refused/);
});

test('a blocked request waits for the time that the service states: the Retry-After header, else the time in the message, else a growing default', () => {
  const now = Date.parse('2026-11-20T21:00:00Z');
  assert.equal(throttleDelay({ retryAfter: '30', now }), 31);
  assert.equal(throttleDelay({ retryAfter: 'Fri, 20 Nov 2026 21:02:00 GMT', now }), 121);
  assert.equal(throttleDelay({ text: '{"error":{"code":"429","message":"Request is blocked by the upstream service until: 11/20/2026 9:05:30 PM (UTC)"}}', now }), 331);
  assert.equal(throttleDelay({ text: 'The request is blocked until 2026-11-20T21:01:00Z', now }), 61);
  assert.equal(throttleDelay({ text: 'slow down', attempt: 3, now }), 15);
  assert.equal(throttleDelay({ text: 'blocked until: 11/20/2026 8:00:00 PM (UTC)', now }), 1, 'a time that has passed waits one second');
  assert.ok(QUERY_GAP_MS >= 1000, 'queries are spaced by at least a second');
});

test('the files of the demo models name no environment of their own: no GUID but fake ones, no capacity, workspace, tenant or account', () => {
  const files = ['scripts/demo-models.mjs', 'docs/demo-models.md', 'test/demo-models.test.js', ...readdirSync(join(root, 'scripts', 'demo')).map((name) => `scripts/demo/${name}`)];
  // The words are put together here, so that this file does not hold them.
  const words = new RegExp([['msf', 'abric'], ['LabData', 'Agent'], ['Mng', 'Env'], ['aanton', 'elli'], ['onmicro', 'soft'], ['lookup', ' workspace']].map((parts) => parts.join('')).join('|'), 'i');
  const guid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
  const problems = [];
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8');
    for (const match of text.match(guid) ?? []) if (!/^00000000-0000-(?:0000|4000)-(?:0000|8000)-0{6}\d{6}$/.test(match)) problems.push(`${file}: ${match}`);
    const found = words.exec(text);
    if (found) problems.push(`${file}: ${found[0]}`);
  }
  assert.deepEqual(problems, []);
});
