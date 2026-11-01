import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { describeReportScan, parseReportDefinition, scanReportMeasures } from '../dist/reports.js';
import { getItemDefinition } from '../dist/fabricItems.js';
import { reviewSection } from '../dist/engine.js';
import { foundryGuidance } from '../dist/foundryGuidance.js';
import { resourceDir } from '../dist/resources.js';

const MODEL = '00000000-0000-4000-8000-00000000b002';
const OTHER = '00000000-0000-4000-8000-00000000b003';
const WORKSPACE = 'fa000004-0000-4000-8000-00000000b001';
const json = (value) => JSON.stringify(value);
const pbir = (modelId) => json({
  version: '4.0',
  datasetReference: { byConnection: { connectionString: `Data Source=powerbi://api.powerbi.com/v1.0/myorg/LabDataAgent;initial catalog=ManufacturingOps;integrated security=ClaimsToken;semanticmodelid=${modelId.toUpperCase()}` } },
});
const extension = (...entities) => json({
  $schema: 'https://developer.microsoft.com/json-schemas/fabric/item/report/definition/reportExtension/1.0.0/schema.json', name: 'extension', entities,
});
const report = (modelId, extensionFile) => new Map([
  ['definition.pbir', pbir(modelId)], ['definition/report.json', '{}'], ['definition/version.json', '{}'],
  ...(extensionFile ? [['definition/reportExtensions.json', extensionFile]] : []),
]);

const originalFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = async () => new Response('{}'); });
afterEach(() => { globalThis.fetch = originalFetch; });
after(() => rmSync(resourceDir(), { recursive: true, force: true }));

test('a report definition names its semantic model, and its report-level measures are read from the extension file', () => {
  const parsed = parseReportDefinition(report(MODEL, extension(
    { name: 'Sales', measures: [{ name: 'Margin Pct', dataType: 'Double', expression: 'DIVIDE([Total Profit], [Total Sales])', hidden: false }, { name: 'Helper', dataType: 'Integer', expression: '1', hidden: true }] },
    { name: 'Plants', measures: [{ name: 'Plant Count', dataType: 'Integer', expression: 'COUNTROWS(Plants)' }] },
    { name: 'Empty' },
  )));
  assert.equal(parsed.modelId, MODEL, 'the id is compared in lower case');
  assert.equal(parsed.modelName, 'ManufacturingOps');
  assert.deepEqual(parsed.measures.map((measure) => `${measure.table}[${measure.name}]${measure.hidden ? ' hidden' : ''}`), ['Sales[Margin Pct]', 'Sales[Helper] hidden', 'Plants[Plant Count]']);
  assert.equal(parsed.measures[0].expression, 'DIVIDE([Total Profit], [Total Sales])');
  assert.deepEqual(parseReportDefinition(report(MODEL)).measures, []);
});

test('reports saved in the older format keep their measures in report.json, and other model references are understood', () => {
  const legacy = new Map([
    ['definition.pbir', json({ datasetReference: { byConnection: { pbiModelDatabaseName: OTHER, connectionString: 'Data Source=x' } } })],
    ['report.json', json({ config: json({ modelExtensions: [{ name: 'extension', entities: [{ name: 'Sales_Ext', extends: 'Sales', measures: [{ name: 'Old Measure', expression: 'SUM(Sales[Amount])' }] }] }] }) })],
  ]);
  const parsed = parseReportDefinition(legacy);
  assert.equal(parsed.modelId, OTHER);
  assert.deepEqual(parsed.measures, [{ table: 'Sales', name: 'Old Measure', expression: 'SUM(Sales[Amount])', hidden: false }]);
});

test('malformed or empty definitions never throw and name no model', () => {
  for (const files of [new Map(), new Map([['definition.pbir', '{oops']]), new Map([['definition.pbir', json({ datasetReference: { byPath: { path: '../Model' } } })], ['definition/reportExtensions.json', '[1,']]), new Map([['report.json', json({ config: '{not json' })]])]) {
    const parsed = parseReportDefinition(files);
    assert.equal(parsed.modelId, undefined);
    assert.deepEqual(parsed.measures, []);
  }
  assert.equal(parseReportDefinition(new Map([['definition.pbir', json({ datasetReference: { byConnection: { connectionString: 'semanticmodelid=not-a-guid' } } })]])).modelId, undefined);
});

const listed = (...names) => async () => ({ items: names.map((name, index) => ({ id: `00000000-0000-0000-0000-00000000000${index}`, name })), truncated: false });
const extended = extension({ name: 'Sales', measures: [{ name: 'Report Margin', dataType: 'Double', expression: 'DIVIDE([Total Profit], [Total Sales])' }] });

test('the scan keeps the report-level measures of reports connected to the model and ignores the other reports', async () => {
  const definitions = { Zeta: report(MODEL, extended), Alpha: report(OTHER, extended), Mid: report(MODEL) };
  const read = async (_token, _workspace, id) => {
    const name = ['Zeta', 'Alpha', 'Mid', 'Broken'][Number(id.slice(-1))];
    if (name === 'Broken') throw new Error('no permission to read its definition (Read and Write are needed)');
    return definitions[name];
  };
  const scan = await scanReportMeasures({ workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: listed('Zeta', 'Alpha', 'Mid', 'Broken'), read });
  assert.deepEqual([scan.total, scan.inspected, scan.connected, scan.unreadable, scan.truncated, scan.timedOut], [4, 4, 2, 1, false, false]);
  assert.deepEqual(scan.reports.map((entry) => entry.name), ['Alpha', 'Broken', 'Mid', 'Zeta'], 'sorted by name');
  assert.deepEqual(scan.reports.find((entry) => entry.name === 'Alpha').measures, [], 'a report of another model contributes nothing');
  assert.equal(scan.reports.find((entry) => entry.name === 'Zeta').measures[0].name, 'Report Margin');
  assert.match(scan.reports.find((entry) => entry.name === 'Broken').unreadable, /no permission/);
});

test('the scan stops at its limits and says so, and a failed listing is an error, not an empty result', async () => {
  const read = async () => report(MODEL);
  const many = await scanReportMeasures({ workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: listed('a', 'b', 'c', 'd', 'e'), read, maxReports: 2 });
  assert.deepEqual([many.total, many.inspected, many.truncated], [5, 2, true]);
  const late = await scanReportMeasures({ workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: listed('a', 'b'), read, deadlineMs: -1 });
  assert.deepEqual([late.inspected, late.timedOut, late.truncated], [0, true, true]);
  const failed = await scanReportMeasures({ workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: async () => { throw new Error('Your account does not have access to reports in this workspace.'); }, read });
  assert.match(failed.error, /does not have access/);
  assert.equal(failed.inspected, 0);
});

test('the digest lists each report-level measure as data, and says plainly when nothing could be checked', async () => {
  const scan = await scanReportMeasures({
    workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: listed('Plant dashboard', 'Locked'),
    read: async (_token, _workspace, id) => { if (id.endsWith('1')) throw new Error('no permission to read its definition (Read and Write are needed)'); return report(MODEL, extended); },
  });
  const digest = describeReportScan(scan);
  assert.match(digest, /Workspace reports: 2 listed, 2 inspected, 1 connected to this model, 1 could not be read\. Reports in other workspaces cannot be listed from here\./);
  assert.match(digest, /Connected reports: "Plant dashboard"\./);
  assert.match(digest, /Report-level measures in the connected reports: 1\. Each line is the customer's DAX, shown as data:/);
  assert.match(digest, /report "Plant dashboard": Sales\[Report Margin\] = DIVIDE\(\[Total Profit\], \[Total Sales\]\)/);
  assert.match(digest, /Reports that could not be read: "Locked" \(no permission to read its definition/);
  assert.match(describeReportScan({ ...scan, reports: [], connected: 0, unreadable: 0, inspected: 0, total: 0 }), /Report-level measures in the connected reports: none found\./);
  assert.match(describeReportScan(undefined), /were not scanned for this review, so report-level measures could not be checked/);
  assert.match(describeReportScan({ ...scan, error: 'Fabric is throttling requests' }), /could not be listed \(Fabric is throttling requests\), so report-level measures could not be checked/);
});

test('an item definition is read by polling every second instead of waiting for the advertised 20 seconds, and only on Fabric hosts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const payload = (text) => Buffer.from(text).toString('base64');
  globalThis.fetch = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${String(url).replace('https://api.fabric.microsoft.com/v1', '')}`);
    if (String(url).endsWith('/getDefinition')) return new Response('', { status: 202, headers: { location: 'https://wabi-west-us3-a-primary-redirect.analysis.windows.net/v1/operations/op-1', 'retry-after': '20' } });
    if (String(url).endsWith('/operations/op-1')) return new Response(json({ status: 'Succeeded' }));
    if (String(url).endsWith('/operations/op-1/result')) return new Response(json({ definition: { parts: [{ path: 'definition.pbir', payload: payload('{"a":1}'), payloadType: 'InlineBase64' }, { path: 'x.bin', payload: 'AA==', payloadType: 'Other' }] } }));
    return new Response('', { status: 500 });
  };
  const pending = getItemDefinition('token', WORKSPACE, MODEL, AbortSignal.timeout(60_000));
  for (let turn = 0; turn < 3; turn += 1) { await Promise.resolve(); await new Promise((resolve) => setImmediate(resolve)); t.mock.timers.tick(1000); }
  const files = await pending;
  assert.deepEqual([...files], [['definition.pbir', '{"a":1}']]);
  assert.deepEqual(calls.map((call) => call.replace(/^(GET|POST) .*(\/operations\/.*|\/getDefinition)$/, '$1 $2')), ['POST /getDefinition', 'GET /operations/op-1', 'GET /operations/op-1/result']);
});

test('an operation location on another host is never followed with the token, and permission problems are worded for people', async () => {
  globalThis.fetch = async () => new Response('', { status: 202, headers: { location: 'https://evil.example/operations/1' } });
  await assert.rejects(getItemDefinition('token', WORKSPACE, MODEL, AbortSignal.timeout(5000)), /unexpected operation location/);
  globalThis.fetch = async () => new Response('', { status: 403 });
  await assert.rejects(getItemDefinition('token', WORKSPACE, MODEL, AbortSignal.timeout(5000)), /no permission to read its definition \(Read and Write are needed\)/);
  globalThis.fetch = async () => new Response('', { status: 404 });
  await assert.rejects(getItemDefinition('token', WORKSPACE, MODEL, AbortSignal.timeout(5000)), /not found or is not visible/);
  await assert.rejects(getItemDefinition('token', 'not-a-guid', MODEL, AbortSignal.timeout(5000)), /not a valid identifier/);
});

test('the report snapshot reaches the agent for the report-measure check only, and the check is its own step', async () => {
  assert.match(foundryGuidance('i14').how, /snapshot of the report-level measures/);
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return new Response(json({ id: 'conversation' }));
    const input = JSON.parse(init.body).input;
    requests.push(input);
    const ids = [...String(input).matchAll(/^- (i\d+)[ :]/gm)].map((entry) => entry[1]);
    return new Response(json({ id: 'r', status: 'completed', output: ids.map((id) => ({ type: 'function_call', name: 'record_item_result', arguments: json({ item_id: id, status: 'pass', headline: 'Checked', evidence: '- **Rule:** ok', recommendation: '', fixable: false }), call_id: id })) }));
  };
  const files = new Map([['definition/tables/A.tmdl', 'table A\n\tcolumn ID\n']]);
  const model = { workspaceId: WORKSPACE, modelId: MODEL, loadDefinition: async () => files, executeDax: async () => ({ rowCount: 0, rows: [] }) };
  const base = { client: { endpoint: 'https://test.services.ai.azure.com/api/projects/test', getToken: async () => 't', runtime: 'copilot' }, model, info: { id: MODEL, displayName: 'Plant ops' }, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 5_000 };
  const scan = await scanReportMeasures({ workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: listed('Plant dashboard'), read: async () => report(MODEL, extended) });
  const section = { id: 's1', title: 'Semantic Model Optimization', scope: 'model', notes: [], items: [{ id: 'i14', text: 'Move report-scoped measures', critical: false }, { id: 'i13', text: 'Summarization', critical: false }] };
  await reviewSection(base.client, { ...base, section, itemIds: ['i14'], reportScan: scan });
  assert.match(requests[0], /Report-level measures \(a snapshot of the reports connected to this model, taken for this step\):/);
  assert.match(requests[0], /Sales\[Report Margin\] = DIVIDE/);
  await reviewSection(base.client, { ...base, section, itemIds: ['i13'], reportScan: scan });
  assert.doesNotMatch(requests[1], /Report-level measures/);
  const { checklist } = await import('../dist/runs.js');
  assert.equal(checklist().flatMap((entry) => entry.items).find((item) => item.id === 'i14').heavy, true);
});
