import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { DEFAULT_WORKSPACE_NAME, assertAllowedDemoWrite, chooseCapacity, describePlan, parseDemoArgs } from '../scripts/demo-models.mjs';
import { DEFAULT_SEED, generateData, toCsv, toDay } from '../scripts/demo/data.mjs';
import { buildDefinition, dataColumns } from '../scripts/demo/tmdl.mjs';
import { buildGeneric } from '../scripts/demo/generic-model.mjs';
import { buildAiReady } from '../scripts/demo/ai-ready-model.mjs';
import { checkSpec, compareRoundTrip, dependenciesOf, describeCoverage, scanTmdl } from '../scripts/demo/validate.mjs';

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
  assert.equal(aiReady.spec.relationships.length, 13);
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

test('what keeps a model out of the AI is hidden in the model too, a marked date table exists, and only one relationship is inactive', () => {
  const schema = JSON.parse(aiReadyDefinition.parts.find((part) => part.path === 'Copilot/schema.json').text);
  const scan = scanTmdl(aiReadyDefinition.parts);
  for (const table of schema.tables) {
    const scanned = scan.tables.get(lower(table.name));
    for (const column of table.columns) assert.equal(column.visibility === 'Hidden', scanned.columns.find((candidate) => candidate.name === column.name).hidden, `${table.name}[${column.name}]`);
    assert.ok(table.measures.every((measure) => measure.visibility === 'Visible'));
  }
  assert.equal(scan.tables.get('date').dataCategory, 'Time');
  assert.ok(scan.tables.get('date').columns.some((column) => column.key && column.dataType === 'dateTime'));
  assert.equal(scan.relationships.filter((relationship) => !relationship.active).length, 1);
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
  assert.deepEqual([...dependenciesOf(net.expression, spec.tables, names)].sort(), ['Date', "Date[Date]", '[Latest Sales Date]', '[Net Sales]'].sort());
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
  for (const column of ['Order Date', 'PO Date', 'Expected Date', 'Received Date', 'Snapshot Date', 'Year Month', 'Warehouse Name', 'Supplier Name', 'Unit Price', 'Unit Cost', 'List Price']) {
    assert.ok(spec.tables.some((table) => table.columns.some((candidate) => candidate.name === column && !candidate.hidden)), `${column} is in the instructions and must be visible`);
  }
});

test('the reconciliation lists of the checks use measures and tables that exist', () => {
  for (const { spec, checks } of [generic, aiReady]) {
    const measures = new Set(spec.tables.flatMap((table) => (table.measures ?? []).map((measure) => measure.name)));
    assert.deepEqual(checks.measures.filter((name) => !measures.has(name)), []);
    assert.deepEqual(Object.keys(checks.rowCounts), spec.tables.map((table) => table.name));
    assert.ok(checks.reconcile.length >= 19 && checks.reconcile.every((check) => Number.isFinite(check.expected)));
  }
  const labels = (checks) => new Set(checks.reconcile.map((check) => check.label));
  assert.ok(['Units sold', 'Orders'].every((label) => labels(generic.checks).has(label)) && labels(aiReady.checks).has('Orders'));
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
