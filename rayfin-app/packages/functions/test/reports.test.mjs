import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { describeReportScan, describeVisualScan, parseReportDefinition, scanReportMeasures } from '../dist/reports.js';
import { getItemDefinition, definitionPolling } from '../dist/fabricItems.js';
import { CAPACITY_LIMIT_TEXT, CapacityLimitError } from '../dist/core/capacity.js';
import { publicError } from '../dist/errors.js';
import { reviewSection } from '../dist/engine.js';
import { foundryGuidance } from '../dist/foundryGuidance.js';
import { resourceDir } from '../dist/resources.js';

const MODEL = '00000000-0000-4000-8000-00000000b002';
const OTHER = '00000000-0000-4000-8000-00000000b003';
const WORKSPACE = 'fa000004-0000-4000-8000-00000000b001';
const json = (value) => JSON.stringify(value);
const pbir = (modelId) => json({
  version: '4.0',
  datasetReference: { byConnection: { connectionString: `Data Source=powerbi://api.powerbi.com/v1.0/myorg/SampleWorkspace;initial catalog=ManufacturingOps;integrated security=ClaimsToken;semanticmodelid=${modelId.toUpperCase()}` } },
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

test('a capacity that refuses the export of a report stops the scan: the other reports are not asked, and no report is called unreadable for it', async () => {
  const names = Array.from({ length: 8 }, (_, index) => `Report ${index}`);
  const asked = [];
  const refusing = async (_token, _workspace, id) => { asked.push(id); throw new CapacityLimitError(); };
  const stopped = await scanReportMeasures({ workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: listed(...names), read: refusing, concurrency: 2 });
  assert.equal(stopped.capacityLimited, true);
  assert.equal(asked.length, 2, 'only the reports that were already being read');
  assert.deepEqual([stopped.inspected, stopped.unreadable, stopped.reports], [0, 0, []], 'a report that was refused is not one that cannot be read');
  // Fabric's own words are enough, from an error that is not the app's.
  const words = await scanReportMeasures({
    workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: listed('a', 'b', 'c'), concurrency: 1,
    read: async () => { throw new Error('getDefinition failed: {"errorCode":"PFE_FABRIC_THROTTLED","message":"The request was rejected."}'); },
  });
  assert.equal(words.capacityLimited, true);
  // Any other failure is a report that cannot be read, and the scan goes on, as before.
  const other = await scanReportMeasures({
    workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: listed('a', 'b', 'c'),
    read: async () => { throw new Error('no permission to read its definition (Read and Write are needed)'); },
  });
  assert.equal(other.capacityLimited, undefined);
  assert.deepEqual([other.inspected, other.unreadable], [3, 3]);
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

test('an item definition is asked for in the format the caller names, and in the default one otherwise', async () => {
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url).replace('https://api.fabric.microsoft.com/v1', ''));
    return new Response(json({ definition: { parts: [{ path: 'definition/model.tmdl', payload: Buffer.from('model Model').toString('base64'), payloadType: 'InlineBase64' }] } }));
  };
  assert.deepEqual([...await getItemDefinition('token', WORKSPACE, MODEL, AbortSignal.timeout(5000), 'TMDL')], [['definition/model.tmdl', 'model Model']]);
  await getItemDefinition('token', WORKSPACE, MODEL, AbortSignal.timeout(5000));
  assert.deepEqual(urls, [`/workspaces/${WORKSPACE}/items/${MODEL}/getDefinition?format=TMDL`, `/workspaces/${WORKSPACE}/items/${MODEL}/getDefinition`]);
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

const REFUSAL = "Unable to complete the action because your organization's Fabric compute capacity has exceeded its limits. Try again later.";
const OPERATION = 'https://wabi-west-us3-a-primary-redirect.analysis.windows.net/v1/operations/op-1';
const SECRET = 'secret-token-value';
/** Fabric accepts the export as an operation; `poll` is what the operation (or its result) answers when the reader looks. */
function exportAnswers(t, poll) {
  definitionPolling.pauseMs = 1;
  t.after(() => { definitionPolling.pauseMs = 1000; });
  globalThis.fetch = async (url) => (String(url).includes('/getDefinition') ? new Response('', { status: 202, headers: { location: OPERATION } }) : poll(String(url)));
}
/** The error of an export, whichever way it fails. */
const exportFails = async () => await getItemDefinition(SECRET, WORKSPACE, MODEL, AbortSignal.timeout(5000)).then(() => assert.fail('the export did not fail'), (error) => error);

test('an export that Fabric ends as failed because its capacity is over its limits is told as that, by its words or by its code alone', async (t) => {
  for (const error of [
    // As the export of `ManufacturingOps` answered on 2026-11-12, while every query of its capacity was refused.
    { errorCode: 'PFE_FABRIC_THROTTLED', message: `Dataset Workload failed to export the dataset with dataset id ${MODEL}. ${REFUSAL} See https://go.microsoft.com/fwlink/?linkid=2247526 to learn more.\r\n`, isRetriable: false },
    { errorCode: 'PFE_FABRIC_THROTTLED', message: 'The request was rejected.' },
    { errorCode: 'Throttled', message: REFUSAL },
  ]) {
    exportAnswers(t, () => new Response(json({ status: 'Failed', error })));
    const failure = await exportFails();
    assert.equal(failure.name, 'CapacityLimitError', json(error));
    assert.equal(failure.message, CAPACITY_LIMIT_TEXT);
    assert.equal(publicError(failure), CAPACITY_LIMIT_TEXT);
  }
});

test('an export that Fabric ends as failed for another reason keeps that reason in one line, never with the token, and says no more than before when Fabric gave none', async (t) => {
  exportAnswers(t, () => new Response(json({ status: 'Failed', error: { errorCode: 'ItemNotFound', message: `The item was removed while ${SECRET} was in use.\r\nTry again later.\n` } })));
  const failure = await exportFails();
  assert.equal(failure.name, 'DefinitionError');
  assert.equal(failure.message, 'Fabric could not produce its definition: ItemNotFound: The item was removed while [redacted] was in use. Try again later');
  assert.ok(!failure.message.includes(SECRET));
  exportAnswers(t, () => new Response(json({ status: 'Failed' })));
  assert.equal((await exportFails()).message, 'Fabric could not produce its definition');
  exportAnswers(t, () => new Response(json({ status: 'Failed', error: { errorCode: 'Bad code!', message: 'x'.repeat(500) } })));
  assert.equal((await exportFails()).message, `Fabric could not produce its definition: Badcode: ${'x'.repeat(240)}`);
});

test('a call that Fabric answers with an error is told as a capacity refusal when the body says so, whatever its status, and keeps the words it had when it does not', async (t) => {
  // The export refused at the door.
  for (const status of [400, 429, 430, 500, 503]) {
    globalThis.fetch = async () => new Response(json({ errorCode: 'CapacityLimitExceeded', message: REFUSAL }), { status });
    assert.equal((await exportFails()).name, 'CapacityLimitError', String(status));
  }
  // The operation refused when it is followed, and its result refused when it is fetched.
  exportAnswers(t, () => new Response(json({ error: { code: 'DatasetExecuteQueriesError', message: REFUSAL } }), { status: 400 }));
  assert.equal((await exportFails()).name, 'CapacityLimitError');
  exportAnswers(t, (url) => (url.endsWith('/result') ? new Response(REFUSAL, { status: 400 }) : new Response(json({ status: 'Succeeded' }))));
  assert.equal((await exportFails()).name, 'CapacityLimitError');
  // Any other body keeps the words of its status, and so does a body that cannot be read.
  for (const [status, body, words] of [
    [429, '{}', /^Fabric is throttling requests$/], [500, 'Internal error', /^Fabric could not return its definition \(HTTP 500\)$/], [503, '', /^Fabric could not return its definition \(HTTP 503\)$/],
    [403, REFUSAL.replace('exceeded its limits', 'was fine'), /^no permission to read its definition/], [401, '', /^Sign in again/],
  ]) {
    globalThis.fetch = async () => new Response(body, { status });
    const failure = await exportFails();
    assert.notEqual(failure.name, 'CapacityLimitError', `${status} ${body}`);
    assert.match(failure.message, words, `${status} ${body}`);
  }
  globalThis.fetch = async () => ({ ok: false, status: 502, headers: new Headers(), text: async () => { throw new Error('socket closed'); } });
  assert.match((await exportFails()).message, /^Fabric could not return its definition \(HTTP 502\)$/);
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

test('a scan that the capacity refused ends the step before the agent is asked: the checks that need the reports are execution errors, not warnings that rest on nothing', async () => {
  let asked = 0;
  globalThis.fetch = async () => { asked += 1; return new Response('{}'); };
  let loaded = 0;
  const model = { workspaceId: WORKSPACE, modelId: MODEL, loadDefinition: async () => { loaded += 1; return new Map(); }, executeDax: async () => ({ rowCount: 0, rows: [] }) };
  const client = { endpoint: 'https://test.services.ai.azure.com/api/projects/test', getToken: async () => 't', runtime: 'copilot' };
  const section = { id: 's1', title: 'Semantic Model Optimization', scope: 'model', notes: [], items: [{ id: 'i14', text: 'Move report-scoped measures', critical: false }, { id: 'i13', text: 'Summarization', critical: false }] };
  const base = { model, info: { id: MODEL, displayName: 'Plant ops' }, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 5_000 };
  const refused = await scanReportMeasures({ workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: listed('Plant dashboard'), read: async () => { throw new CapacityLimitError(); } });
  const events = [];
  const result = await reviewSection(client, { ...base, section, itemIds: ['i14'], reportScan: refused, onProgress: (event, unusual) => events.push([event, unusual]) });
  assert.equal(result.capacityLimited, true);
  assert.equal(result.findings.size, 0);
  assert.deepEqual([...result.failures], [['i14', CAPACITY_LIMIT_TEXT]]);
  assert.deepEqual([asked, loaded], [0, 0], 'neither Foundry nor the stored model was asked for');
  assert.ok(events.some(([event, unusual]) => unusual === true && /refused to export a report because the capacity is over its limits/.test(event)));
  // Only the checks of the step are failed, and a scan that was not refused changes nothing.
  assert.deepEqual([...(await reviewSection(client, { ...base, section, itemIds: ['i13', 'i14'], reportScan: refused })).failures.keys()], ['i14', 'i13']);
  const fine = await scanReportMeasures({ workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: listed('Plant dashboard'), read: async () => report(MODEL, extended) });
  assert.equal(fine.capacityLimited, undefined);
  globalThis.fetch = async (url, init) => (String(url).includes('/conversations?') ? new Response(json({ id: 'conversation' })) : new Response(json({
    id: 'r', status: 'completed', output: [{ type: 'function_call', name: 'record_item_result', call_id: 'a', arguments: json({ item_id: 'i14', status: 'pass', headline: 'Checked', evidence: '- **Rule:** ok', recommendation: '', fixable: false }) }],
  })));
  const ran = await reviewSection(client, { ...base, section, itemIds: ['i14'], reportScan: fine });
  assert.deepEqual([ran.capacityLimited, [...ran.findings.keys()]], [false, ['i14']]);
});

// ---- The visuals of a report: the Data Agent grounds its DAX in their titles, fields and filters, hidden pages and visuals included. ----
const field = (kind, table, property) => ({ [kind]: { Expression: { SourceRef: { Entity: table } }, Property: property } });
const literal = (value) => ({ expr: { Literal: { Value: value } } });
const SALES = field('Measure', 'Sales', 'Total Sales');
const BRAND = field('Column', 'Ovens', 'Brand');
const visualPart = (name, visualType, fields, options = {}) => json({
  $schema: 'https://developer.microsoft.com/json-schemas/fabric/item/report/definition/visualContainer/2.0.0/schema.json',
  name,
  position: { x: 0, y: 0, z: 0, width: 100, height: 100 },
  ...(options.hidden ? { isHidden: true } : {}),
  ...(options.parent ? { parentGroupName: options.parent } : {}),
  visual: {
    visualType,
    ...(fields.length ? { query: { queryState: { Values: { projections: fields.map((entry) => ({ field: entry })) } } } } : {}),
    ...(options.title !== undefined || options.show !== undefined ? {
      visualContainerObjects: { title: [{ properties: { ...(options.title !== undefined ? { text: options.title } : {}), ...(options.show !== undefined ? { show: literal(String(options.show)) } : {}) } }] },
    } : {}),
  },
});
const groupPart = (name, options = {}) => json({ name, position: { x: 0, y: 0, width: 1, height: 1 }, visualGroup: { displayName: 'Group', groupMode: 'ScaleMode' }, ...(options.hidden ? { isHidden: true } : {}) });
const pagePart = (name, displayName, extra = {}) => json({ name, displayName, displayOption: 'FitToPage', height: 720, width: 1280, ...extra });
const pageFiles = (page, ...parts) => parts.map(([name, content]) => [`definition/pages/${page}/visuals/${name}/visual.json`, content]);

// Three pages: Overview (visible), Details (hidden, with a hidden group) and a tooltip page.
const dashboard = (modelId = MODEL) => new Map([
  ...report(modelId),
  ['definition/pages/pages.json', json({ pageOrder: ['p1', 'p2', 'p3'] })],
  ['definition/pages/p1/page.json', pagePart('p1', 'Overview')],
  ...pageFiles('p1',
    ['v1', visualPart('v1', 'barChart', [SALES, BRAND], { title: literal("'Waste rate by oven'") })],
    ['v2', visualPart('v2', 'card', [SALES])],
    ['v3', visualPart('v3', 'slicer', [BRAND])],
    ['v4', visualPart('v4', 'textbox', [], { title: literal("'Notes'") })],
    ['v5', visualPart('v5', 'lineChart', [SALES], { title: literal("'Chart 1'"), show: false })],
    ['v6', visualPart('v6', 'tableEx', [BRAND], { title: { expr: { Measure: { Expression: { SourceRef: { Entity: 'Sales' } }, Property: 'Title Text' } } } })],
    ['v7', visualPart('v7', 'card', [SALES], { title: literal("''") })]),
  ['definition/pages/p2/page.json', pagePart('p2', 'Details', { visibility: 'HiddenInViewMode' })],
  ...pageFiles('p2',
    ['v8', visualPart('v8', 'pivotTable', [SALES, BRAND])],
    ['g1', groupPart('g1', { hidden: true })],
    ['g2', groupPart('g2')],
    ['v9', visualPart('v9', 'card', [SALES], { parent: 'g1' })],
    ['v10', visualPart('v10', 'card', [SALES], { parent: 'g2', title: literal("'Visible in a visible group'") })]),
  ['definition/pages/p3/page.json', pagePart('p3', 'Tooltip', { type: 'Tooltip' })],
  ...pageFiles('p3', ['v11', visualPart('v11', 'card', [SALES], { title: literal("'It''s a tip'") })]),
]);

test('the visuals of a PBIR report are counted with their titles, hidden pages and visuals included, and groups only hide their members', () => {
  const { visuals } = parseReportDefinition(dashboard());
  assert.equal(visuals.format, 'PBIR');
  assert.deepEqual([visuals.pages, visuals.hiddenPages], [3, 1]);
  assert.deepEqual(
    [visuals.data, visuals.titled, visuals.untitled, visuals.titleOff, visuals.hidden, visuals.onHiddenPages, visuals.ignored],
    [9, 5, 4, 1, 1, 3, 2],
    'v1 v2 v5 v6 v7 v8 v9 v10 v11 show data (v10 sits in a visible group, v7 has an empty title); the text box and the slicer are left out',
  );
  assert.equal(visuals.truncated, false);
  const byName = (page, type) => visuals.rows.filter((row) => row.page === page && row.type === type);
  assert.deepEqual(visuals.rows.slice(0, 4).map((row) => !!(row.title || row.dynamic)), [false, false, false, false], 'visuals without a title come first');
  assert.equal(visuals.rows.find((row) => row.title === 'Waste rate by oven').fields.join(), 'Sales[Total Sales],Ovens[Brand]');
  assert.deepEqual(visuals.rows.find((row) => row.title === 'Chart 1'), {
    page: 'Overview', pageHidden: false, pageType: undefined, type: 'lineChart', title: 'Chart 1', dynamic: false, titleOff: true, hidden: false, fields: ['Sales[Total Sales]'],
  });
  assert.equal(visuals.rows.find((row) => row.dynamic).type, 'tableEx', 'a title driven by a measure counts as a title');
  assert.equal(visuals.rows.find((row) => row.title === "It's a tip").pageType, 'Tooltip', 'a quote inside a title is unescaped and the page type is kept');
  assert.deepEqual(byName('Details', 'card').map((row) => [row.hidden, row.pageHidden, row.title]), [[true, true, undefined], [false, true, 'Visible in a visible group']]);
  assert.equal(byName('Details', 'pivotTable')[0].hidden, false, 'a visual of a hidden page is not hidden itself');
});

test('the older single-file layout is read with the same property names, and a definition with neither layout is reported as not understood', () => {
  const legacy = new Map([
    ['definition.pbir', pbir(MODEL)],
    ['report.json', json({
      sections: [
        {
          name: 'ReportSection1', displayName: 'Page 1', config: json({ visibility: 1 }),
          visualContainers: [
            { config: json({ name: 'a', singleVisual: { visualType: 'clusteredColumnChart', projections: { Y: [{ queryRef: 'Sum(Sales.Amount)' }], Category: [{ queryRef: 'Ovens.Brand' }] }, vcObjects: { title: [{ properties: { text: literal("'Sales by brand'") } }] } } }) },
            { config: json({ name: 'b', isHidden: true, singleVisual: { visualType: 'card', projections: { Values: [{ queryRef: 'Sales.Margin' }] } } }) },
            { config: json({ name: 'c', singleVisual: { visualType: 'textbox' } }) },
            { config: json({ name: 'd', singleVisual: { visualType: 'slicer', projections: { Values: [{ queryRef: 'Ovens.Brand' }] } } }) },
            { config: 'not json' },
          ],
        },
        { displayName: 'Page 2', visualContainers: [{ config: json({ name: 'e', singleVisual: { visualType: 'card', projections: { Values: [{ queryRef: 'Sales.Margin' }] } } }) }] },
      ],
    })],
  ]);
  const { visuals } = parseReportDefinition(legacy);
  assert.equal(visuals.format, 'PBIR-Legacy');
  assert.deepEqual([visuals.pages, visuals.hiddenPages, visuals.data, visuals.titled, visuals.untitled, visuals.hidden, visuals.onHiddenPages, visuals.ignored], [2, 1, 3, 1, 2, 1, 2, 2]);
  assert.deepEqual(visuals.rows.find((row) => row.title).fields, ['Sum(Sales.Amount)', 'Ovens.Brand']);

  for (const files of [new Map(), new Map([['definition.pbir', pbir(MODEL)]]), new Map([['report.json', json({ sections: 'x' })]])]) {
    assert.deepEqual([parseReportDefinition(files).visuals.format, parseReportDefinition(files).visuals.data], ['unknown', 0]);
  }
});

test('broken pages and visuals are skipped and never throw', () => {
  const projection = { query: { queryState: { Values: { projections: [{ field: SALES }] } } } };
  const files = new Map([
    ...report(MODEL),
    ['definition/pages/p1/page.json', '{oops'],
    ['definition/pages/p1/visuals/a/visual.json', '[1,'],
    ['definition/pages/p1/visuals/b/visual.json', json({ name: 'b', visual: 'text' })],
    ['definition/pages/p1/visuals/c/visual.json', json({ name: 'c', visual: { visualType: 'card', query: { queryState: 'x' }, visualContainerObjects: { title: 'x' } } })],
    ['definition/pages/p1/visuals/d/visual.json', json({ name: 'd', visual: { visualType: 'card', ...projection, visualContainerObjects: { title: [{ properties: { text: 5 } }] } } })],
    ['definition/pages/p1/visuals/e/visual.json', json({ name: 'e', parentGroupName: 'loop', visual: { visualType: 'card', ...projection } })],
    ['definition/pages/p1/visuals/loop/visual.json', json({ name: 'loop', parentGroupName: 'loop', visualGroup: { displayName: 'Loop' } })],
  ]);
  const { visuals } = parseReportDefinition(files);
  assert.deepEqual([visuals.format, visuals.pages, visuals.data, visuals.untitled, visuals.hidden], ['PBIR', 1, 2, 2, 0], 'the page keeps its id as name; a group that is its own parent ends the search');
  assert.equal(visuals.rows[0].page, 'p1');
});

test('a report with many visuals keeps the untitled ones first and says that the list is cut', () => {
  const many = new Map([...report(MODEL), ['definition/pages/p1/page.json', pagePart('p1', 'Big')]]);
  for (let index = 0; index < 200; index += 1) many.set(`definition/pages/p1/visuals/v${index}/visual.json`, visualPart(`v${index}`, 'card', [SALES], index % 2 ? { title: literal(`'Title ${index}'`) } : {}));
  const { visuals } = parseReportDefinition(many);
  assert.deepEqual([visuals.data, visuals.titled, visuals.untitled, visuals.truncated, visuals.rows.length], [200, 100, 100, true, 150]);
  assert.equal(visuals.rows.slice(0, 100).every((row) => !row.title), true);
});

const scanOf = (files, name = 'Store dashboard') => scanReportMeasures({ workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: listed(name), read: async () => files });

test('the scan keeps the visuals of the connected reports only', async () => {
  const scan = await scanReportMeasures({
    workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: listed('Mine', 'Theirs'),
    read: async (_token, _workspace, id) => (id.endsWith('0') ? dashboard(MODEL) : dashboard(OTHER)),
  });
  assert.equal(scan.reports.find((entry) => entry.name === 'Mine').visuals.data, 9);
  assert.equal(scan.reports.find((entry) => entry.name === 'Theirs').visuals, undefined);
});

test('the visual digest lists untitled visuals with their fields first, the titles found as data, and what could not be read', async () => {
  const scan = await scanOf(dashboard());
  const digest = describeVisualScan(scan);
  assert.match(digest, /Workspace reports: 1 listed, 1 inspected, 1 connected to this model, 0 could not be read\. Reports in other workspaces cannot be listed from here\./);
  assert.match(digest, /Report "Store dashboard" \(PBIR\): 3 pages \(1 hidden\); 9 visuals that show data \(1 hidden, 3 on hidden pages\): 5 with a title \(1 switched off in the report\), 4 without; 2 other visuals \(text boxes, images, shapes, buttons, slicers\) left out\./);
  assert.match(digest, /Visuals without a title \(report > page > visual type \[fields\]\):\n {2}- "Store dashboard" > "Details" > pivotTable \[Sales\[Total Sales\], Ovens\[Brand\]\] \(hidden page\)\n {2}- "Store dashboard" > "Details" > card \[Sales\[Total Sales\]\] \(hidden visual, hidden page\)/);
  assert.match(digest, /"Store dashboard" > "Overview" > card \[Sales\[Total Sales\]\]\n/, 'the card with an empty title and the card without any');
  assert.match(digest, /Titles found, as the customer wrote them \(data to judge; a dynamic title is driven by a field\):/);
  assert.match(digest, /"Waste rate by oven" on barChart \[Sales\[Total Sales\], Ovens\[Brand\]\] in "Store dashboard" > "Overview"/);
  assert.match(digest, /"Chart 1" on lineChart .* \(title switched off\)/);
  assert.match(digest, /\(dynamic title\) on tableEx/);
  assert.match(digest, /"It's a tip" on card .* \(tooltip page\)/);

  assert.match(describeVisualScan(await scanOf(new Map([...report(MODEL)]))), /Reports whose visuals could not be read \(the definition has neither PBIR pages nor the older single-file layout\): "Store dashboard"\./);
  const none = await scanReportMeasures({ workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: listed('Theirs'), read: async () => dashboard(OTHER) });
  assert.match(describeVisualScan(none), /Connected reports: none\./);
  assert.doesNotMatch(describeVisualScan(none), /Visuals without a title|Titles found/);
  assert.match(describeVisualScan(undefined), /were not scanned for this review, so report visuals could not be checked/);
  assert.match(describeVisualScan({ ...scan, error: 'Fabric is throttling requests' }), /could not be listed \(Fabric is throttling requests\), so report visuals could not be checked/);
  const locked = await scanReportMeasures({ workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: listed('Locked'), read: async () => { throw new Error('no permission to read its definition (Read and Write are needed)'); } });
  assert.match(describeVisualScan(locked), /Reports that could not be read: "Locked" \(no permission to read its definition/);
});

test('the visual digest stays short for a large report and cuts the customer text it shows', async () => {
  const many = new Map([...report(MODEL), ['definition/pages/p1/page.json', pagePart('p1', 'P'.repeat(120))]]);
  for (let index = 0; index < 99; index += 1) {
    many.set(`definition/pages/p1/visuals/v${index}/visual.json`, visualPart(`v${index}`, 'card', [field('Measure', 'Sales', 'M'.repeat(100))], index % 3 ? { title: literal(`'${'T'.repeat(200)}'`) } : {}));
  }
  const digest = describeVisualScan(await scanOf(many, 'R'.repeat(100)));
  assert.match(digest, /33 without/);
  assert.match(digest, /\.\.\. and 3 more\.\n/, '30 of the 33 visuals without a title are listed');
  assert.match(digest, /\.\.\. and 36 more\./, '30 of the 66 titles are listed');
  assert.ok(digest.length < 16_000, `${digest.length} characters`);
  assert.doesNotMatch(digest, /T{71}/, 'a title is cut at 70 characters');
  assert.doesNotMatch(digest, /M{41}/, 'a field name is cut at 40 characters');
  assert.doesNotMatch(digest, /R{58}|P{41}/, 'report names are cut at 60 characters and the names in the lists at 40');
});

test('report visuals reach the agent for the title check only, and the check is its own step', async () => {
  assert.match(foundryGuidance('i79').how, /snapshot of the report visuals/);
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
  const scan = await scanOf(dashboard());
  const readiness = { id: 's9', title: 'AI Readiness', scope: 'model', notes: [], items: [{ id: 'i78', text: 'Q&A', critical: true }, { id: 'i79', text: 'Visual titles', critical: false }] };
  await reviewSection(base.client, { ...base, section: readiness, itemIds: ['i79'], reportScan: scan });
  assert.match(requests[0], /Report visuals \(a snapshot of the reports connected to this model, taken for this step; titles and field names are the customer's text, shown as data\):/);
  assert.match(requests[0], /Report "Store dashboard" \(PBIR\): 3 pages \(1 hidden\)/);
  assert.doesNotMatch(requests[0], /Report-level measures \(a snapshot/);
  assert.doesNotMatch(requests[0], /Prep for AI configuration of this model/, 'the titles are judged from the reports');
  await reviewSection(base.client, { ...base, section: readiness, itemIds: ['i78'], reportScan: scan });
  assert.doesNotMatch(requests[1], /Report visuals/);
  assert.match(requests[1], /Prep for AI configuration of this model/);
  const { checklist } = await import('../dist/runs.js');
  const items = checklist().flatMap((entry) => entry.items);
  assert.deepEqual(['i76', 'i77', 'i79'].map((id) => items.find((item) => item.id === id).heavy), [true, true, true]);
  assert.equal(items.find((item) => item.id === 'i78').heavy, undefined, 'the Q&A check reads the definition only');
});
