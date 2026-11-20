import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { unzipSync, strFromU8 } from 'fflate';
import { testStore, userToken } from './helpers/store.mjs';
import { CapacityLimitError, CAPACITY_LIMIT_TEXT } from '../dist/core/capacity.js';
import { resourceDir } from '../dist/resources.js';
import { deterministicId, readArtifact } from '../dist/store.js';
import { prepareReview } from '../dist/review.js';
import { improveExport, improvePropose, improveReports, improveSaveContext, improveState } from '../dist/improve.js';
import { parseStoredUsage, readStoredUsage, scanReportUsage, summaryOf, bundleReportsOf } from '../dist/improveReports.js';

const originalFetch = globalThis.fetch;
const token = userToken();
const WORKSPACE = '00000000-0000-0000-0000-000000000001';
const MODEL = '00000000-0000-0000-0000-000000000002';
const OTHER_MODEL = '00000000-0000-0000-0000-0000000000f2';
const url = `https://app.powerbi.com/groups/${WORKSPACE}/modeling/${MODEL}`;
const json = (value) => JSON.stringify(value);

// ---- The model that is reviewed ----

const SALES = [
  'table Sales', '\tlineageTag: t1', '',
  '\tcolumn ID', '\t\tdataType: int64', '\t\tlineageTag: c1', '\t\tsummarizeBy: none', '\t\tsourceColumn: ID', '',
  '\tcolumn Amount', '\t\tdataType: decimal', '\t\tlineageTag: c2', '\t\tsummarizeBy: sum', '\t\tsourceColumn: Amount', '',
  '\tcolumn PlantID', '\t\tdataType: int64', '\t\tlineageTag: c3', '\t\tsummarizeBy: none', '\t\tsourceColumn: PlantID', '',
  "\tmeasure 'Total Sales' = SUM(Sales[Amount])", '\t\tformatString: #,0', '\t\tlineageTag: m1', '',
  "\tmeasure 'Sales per Plant' = DIVIDE([Total Sales], DISTINCTCOUNT(Sales[PlantID]))", '\t\tlineageTag: m2', '',
].join('\n');
const PLANTS = ['table Plants', '\tlineageTag: t2', '', '\tcolumn ID', '\t\tdataType: int64', '\t\tlineageTag: c4', '\t\tsourceColumn: ID', '', '\tcolumn Name', '\t\tdataType: string', '\t\tlineageTag: c5', '\t\tsourceColumn: Name', ''].join('\n');
const FILES = {
  'definition.pbism': '{"version":"4.0","settings":{}}\n',
  '.platform': '{"metadata":{"type":"SemanticModel","displayName":"Test model"}}\n',
  'definition/database.tmdl': 'database Test\n\tcompatibilityLevel: 1604\n',
  'definition/model.tmdl': 'model Model\n\tculture: en-US\n\nref table Sales\nref table Plants\n',
  'definition/tables/Sales.tmdl': SALES,
  'definition/tables/Plants.tmdl': PLANTS,
};
const tool = (name, args, call_id = name) => ({ type: 'function_call', name, call_id, arguments: JSON.stringify(args) });
const edit = (oldStr, newStr, path = 'definition/tables/Sales.tmdl') => tool('replace_in_model_file', { path, old_str: oldStr, new_str: newStr });
const finish = (summary = 'Improves the model', warnings = []) => tool('finish_proposal', { summary, warnings });
const rewriteDax = () => edit('= SUM(Sales[Amount])', '= SUMX(Sales, Sales[Amount])');
const renameMeasure = () => [edit("measure 'Total Sales'", "measure 'Sales Total'"), edit('DIVIDE([Total Sales]', 'DIVIDE([Sales Total]')];
const describe = () => edit("\tmeasure 'Total Sales'", "\t/// Total sales amount.\n\tmeasure 'Total Sales'");

// ---- The reports of the workspace ----

const field = (kind, entity, property) => ({ [kind]: { Expression: { SourceRef: { Entity: entity } }, Property: property } });
const connection = (modelId) => json({ version: '4.0', datasetReference: { byConnection: { connectionString: `Data Source=powerbi://api.powerbi.com/v1.0/myorg/Lab;initial catalog=Model;semanticmodelid=${modelId}` } } });
const visual = (...fields) => json({ visual: { visualType: 'card', query: { queryState: { Values: { projections: fields.map((entry) => ({ field: entry })) } } } } });
const reportFiles = (modelId, visuals) => new Map([
  ['definition.pbir', connection(modelId)],
  ['definition/pages/p1/page.json', json({ name: 'p1', displayName: 'Overview' })],
  ...visuals.map((entry, index) => [`definition/pages/p1/visuals/v${index}/visual.json`, entry]),
]);
const base64 = (text) => Buffer.from(text).toString('base64');
const partsOf = (files) => [...files].map(([path, text]) => ({ path, payload: base64(text), payloadType: 'InlineBase64' }));

const R_SALES = '10000000-0000-4000-8000-000000000003';
const R_PLANTS = '10000000-0000-4000-8000-000000000004';
const R_OTHER = '10000000-0000-4000-8000-000000000005';
const R_LOCKED = '10000000-0000-4000-8000-000000000006';
const REPORTS = {
  [R_SALES]: { name: 'Sales overview', files: () => reportFiles(MODEL, [visual(field('Measure', 'Sales', 'Total Sales'), field('Column', 'Plants', 'Name')), visual(field('Measure', 'Sales', 'Total Sales'))]) },
  [R_PLANTS]: { name: 'Plant dashboard', files: () => reportFiles(MODEL, [visual(field('Measure', 'Sales', 'Sales per Plant'))]) },
  [R_OTHER]: { name: 'Somebody else’s', files: () => reportFiles(OTHER_MODEL, [visual(field('Measure', 'Sales', 'Total Sales'))]) },
  [R_LOCKED]: { name: 'Locked', refuse: 403 },
};

let output;
let model;
let requests;
let reports;

/** A stand-in for Fabric and for the agents: one semantic model, the reports of its workspace, and an agent that makes the edits a test asks for. */
async function fabric(target, init = {}) {
  const text = String(target);
  requests.push({ url: text, method: init.method ?? 'GET', body: init.body });
  const answer = (body, status = 200) => new Response(JSON.stringify(body), { status });
  if (text.includes('api.powerbi.com')) return new Response('{}');
  if (text.includes('login.microsoftonline.com')) return answer({ access_token: 'test-token', expires_in: 3600 });
  if (text.includes('/conversations?')) return answer({ id: `conversation-${requests.length}` });
  if (text.includes('/responses?')) return answer({ status: 'completed', id: 'response', output: typeof JSON.parse(init.body).input === 'string' ? output : [] });
  if (text.includes('/agents?')) return answer({ data: [] });
  if (text.endsWith('/getDefinition?format=TMDL')) return answer({ definition: { parts: partsOf(model.files) } });
  if (text.includes('/items?type=Report')) {
    if (reports.listStatus !== 200) return new Response(null, { status: reports.listStatus });
    return answer({ value: Object.entries(REPORTS).filter(([id]) => !reports.hide?.includes(id)).map(([id, report]) => ({ id, displayName: report.name, type: 'Report' })) });
  }
  const definition = /\/items\/([0-9a-f-]{36})\/getDefinition$/.exec(text);
  if (definition) {
    const report = REPORTS[definition[1]];
    reports.read.push(definition[1]);
    if (reports.capacity) return answer({ errorCode: 'PFE_FABRIC_THROTTLED', message: 'The Fabric capacity is over its limits.' }, 429);
    if (report.refuse) return new Response(null, { status: report.refuse });
    return answer({ definition: { parts: partsOf(report.files()) } });
  }
  if (text.includes('/semanticModels/')) return answer({ id: MODEL, displayName: 'Test model' });
  if (text.includes('/workspaces/')) return answer({ displayName: 'Test workspace' });
  throw new Error(`Unexpected request: ${text}`);
}

beforeEach(() => {
  output = [];
  requests = [];
  reports = { listStatus: 200, read: [], capacity: false };
  model = { files: new Map(Object.entries(FILES)) };
  globalThis.fetch = fabric;
});
afterEach(() => { globalThis.fetch = originalFetch; });
after(() => rmSync(resourceDir(), { recursive: true, force: true }));

async function reviewed() {
  const store = testStore();
  const { run } = JSON.parse(await prepareReview(store.ctx, url, '', token));
  const finding = (itemId, status, fixable) => store.rows.ReviewFinding.push({
    id: deterministicId(`${run.id}:${itemId}`), owner_id: 'test-owner', runId: run.id, itemId, status, headline: `Finding ${itemId}`, evidence: '- evidence', recommendation: '- recommendation', fixable, updatedAt: new Date(),
  });
  finding('i08', 'warn', true);
  finding('i09', 'warn', true);
  finding('i58', 'warn', true);
  return { ...store, runId: run.id };
}
const stateOf = async (ctx, runId) => JSON.parse(await improveState(ctx, runId)).state;
const propose = async (ctx, runId, itemId, calls) => {
  output = calls;
  return JSON.parse(await improvePropose(ctx, runId, itemId)).state.proposals.find((proposal) => proposal.itemId === itemId);
};
const proposals = async (ctx, runId) => {
  const dax = await propose(ctx, runId, 'i58', [rewriteDax(), finish()]);
  const rename = await propose(ctx, runId, 'i08', [...renameMeasure(), finish()]);
  const safe = await propose(ctx, runId, 'i09', [describe(), finish()]);
  return { dax, rename, safe };
};

test('the reports of the workspace are read with the user\'s token, and only the ones connected to the model are kept; a report that cannot be read is named', async () => {
  const { ctx, runId } = await reviewed();
  const mark = requests.length;
  const answer = JSON.parse(await improveReports(ctx, runId, token)).state;
  const summary = answer.reports;
  assert.deepEqual([summary.workspaceReports, summary.inspected, summary.connected, summary.truncated, summary.timedOut], [4, 4, 2, false, false]);
  assert.deepEqual([summary.unreadableCount, summary.partial], [1, 0]);
  assert.deepEqual(summary.list.map((report) => [report.name, report.format, report.pages, report.visuals, report.fields]), [['Plant dashboard', 'PBIR', 1, 1, 1], ['Sales overview', 'PBIR', 1, 2, 2]]);
  assert.equal(summary.unreadable.length, 1);
  assert.equal(summary.unreadable[0].name, 'Locked');
  assert.match(summary.unreadable[0].reason, /no permission to read its definition/);
  assert.ok(Date.now() - Date.parse(summary.checkedAt) < 60_000);

  assert.deepEqual(reports.read.slice().sort(), [R_SALES, R_PLANTS, R_OTHER, R_LOCKED].sort(), 'every report is read once');
  const made = requests.slice(mark);
  assert.ok(made.every((request) => request.method === 'GET' || /\/getDefinition$/.test(request.url) || request.url.includes('api.powerbi.com')), 'nothing is written to Fabric: the reports are listed and read');
  const stored = await readArtifact(ctx, runId, 'improve-report-usage');
  assert.ok(!stored.includes(token) && !stored.includes('payload') && !stored.includes('InlineBase64'), 'the stored result holds no token and no definition');
  assert.match(stored, /Total Sales/);
});

test('without a scan the page is told nothing about reports; after it, a change that needs review says which reports use what it changes, and a safe one says nothing', async () => {
  const { ctx, runId } = await reviewed();
  const made = await proposals(ctx, runId);
  assert.deepEqual([made.dax.risk, made.rename.risk, made.safe.risk], ['review', 'review', 'safe']);
  assert.deepEqual([made.dax.impact, made.rename.impact, (await stateOf(ctx, runId)).reports], [undefined, undefined, undefined]);

  const state = JSON.parse(await improveReports(ctx, runId, token)).state;
  const byItem = Object.fromEntries(state.proposals.map((proposal) => [proposal.itemId, proposal]));
  assert.equal(byItem.i09.impact, undefined, 'a safe change cannot break a report');
  const rename = byItem.i08.impact;
  assert.deepEqual(rename.targets.map((target) => [target.label, target.effect, target.change]), [['[Total Sales]', 'breaks', 'renamed to [Sales Total]']]);
  assert.deepEqual(rename.reports.map((report) => [report.name, report.uses.map((use) => [use.field, use.visuals, use.pages])]), [['Sales overview', [['[Total Sales]', 2, ['Overview']]]]]);
  const dax = byItem.i58.impact;
  assert.deepEqual(dax.reports.map((report) => report.name), ['Sales overview', 'Plant dashboard']);
  assert.deepEqual(dax.reports[1].uses.map((use) => [use.field, use.via, use.effect]), [['[Sales per Plant]', '[Total Sales]', 'numbers']], 'a measure that is made of the changed one is reached too');
  assert.equal(dax.unmapped, 0);
  assert.deepEqual(state.proposals.map((proposal) => [proposal.itemId, proposal.revision, proposal.stale]), (await stateOf(ctx, runId)).proposals.map((proposal) => [proposal.itemId, proposal.revision, proposal.stale]), 'reading the reports changes no proposal');
});

test('a scan can say that no connected report uses what a proposal changes, which is not the same as not having looked', async () => {
  const { ctx, runId } = await reviewed();
  await proposals(ctx, runId);
  reports.hide = [R_SALES, R_PLANTS];
  const state = JSON.parse(await improveReports(ctx, runId, token)).state;
  assert.equal(state.reports.connected, 0);
  const rename = state.proposals.find((proposal) => proposal.itemId === 'i08');
  assert.deepEqual([rename.impact.reports, rename.impact.targets.length], [[], 1]);
});

test('a proposal that is out of date, because what it was made for changed, has no impact to show', async () => {
  const { ctx, runId } = await reviewed();
  await proposals(ctx, runId);
  await improveReports(ctx, runId, token);
  assert.ok((await stateOf(ctx, runId)).proposals.some((proposal) => proposal.impact));
  await improveSaveContext(ctx, runId, json({ consumption: 'reports', stability: 'stable', business: 'Plants are called sites in the business.' }));
  const state = await stateOf(ctx, runId);
  assert.ok(state.proposals.every((proposal) => proposal.stale), 'every proposal was made for other business context');
  assert.ok(state.proposals.every((proposal) => proposal.impact === undefined));
  assert.ok(state.reports, 'what the reports use is still known');
});

const selection = (proposal) => `${proposal.id}@${proposal.revision}`;
const exported = async (ctx, runId, ...chosen) => {
  const { export: bundle } = JSON.parse(await improveExport(ctx, runId, chosen.map(selection), token));
  const files = unzipSync(Buffer.from(bundle.zip, 'base64'));
  return { body: strFromU8(files['PR-BODY.md']), changeSet: JSON.parse(strFromU8(files['change-set.json'])) };
};

test('the pull request of an export says which reports use what a change touches once they were read, and that they were not checked before', async () => {
  const { ctx, runId } = await reviewed();
  const made = await proposals(ctx, runId);
  const before = await exported(ctx, runId, made.rename);
  assert.match(before.body, /Which reports use these names was \*\*not checked\*\*/);
  assert.equal(before.changeSet.changes[0].reports, undefined);

  await improveReports(ctx, runId, token);
  const after = await exported(ctx, runId, made.rename);
  assert.match(after.body, /Reports of the workspace that use what it changes \(read on \d{4}-\d{2}-\d{2}; reports elsewhere are not covered\)/);
  assert.match(after.body, /\*\*Sales overview\*\*: `\[Total Sales\]` stops working \(renamed to \\\[Sales Total\\\]\) in 2 visuals/);
  assert.match(after.body, /\n {2}- 1 other report of the workspace could not be read in full, or was not read, so it may use what it changes: check it too\./, 'the report that could not be read is not forgotten');
  assert.doesNotMatch(after.body, /not checked/);
  assert.deepEqual(after.changeSet.changes[0].reports.reports.map((report) => report.name), ['Sales overview']);
  assert.equal(after.changeSet.changes[0].reports.connected, 2);
  assert.ok(!JSON.stringify(after.changeSet).includes(token), 'no token in the change set');

  // A DAX change reaches the report that uses a measure made of the changed one, and says through which.
  const dax = await exported(ctx, runId, made.dax);
  assert.match(dax.body, /\*\*Plant dashboard\*\*: `\[Sales per Plant\]` shows other numbers \(it is made of `\[Total Sales\]`\) in 1 visual/);

  const safe = await exported(ctx, runId, made.safe);
  assert.equal(safe.changeSet.changes[0].reports, undefined, 'a safe change reaches no report');
  assert.doesNotMatch(safe.body, /look closely/);
});

test('an export with no connected report says so, and an export never waits for the reports or fails for them', async () => {
  const { ctx, runId } = await reviewed();
  const made = await proposals(ctx, runId);
  reports.hide = [R_SALES, R_PLANTS];
  await improveReports(ctx, runId, token);
  const none = await exported(ctx, runId, made.rename);
  assert.match(none.body, /No report that could be read in the workspace is connected to this model \(read on \d{4}-\d{2}-\d{2}\)\. Reports elsewhere[^]*\n {2}- 1 report of the workspace could not be read in full, or was not read, so it may use what it changes/, 'a report that could not be read keeps "none" from being the whole truth');
  assert.equal(none.changeSet.changes[0].reports.connected, 0);
  assert.equal(none.changeSet.changes[0].reports.unread, 1);
  assert.deepEqual(none.changeSet.changes[0].reports.reports, []);
});

test('a scan that could read no report says so and keeps the earlier reading: an empty result would turn "unknown" into "none found"', async () => {
  const { ctx, runId } = await reviewed();
  const first = JSON.parse(await improveReports(ctx, runId, token)).state.reports;
  assert.equal(first.connected, 2);
  reports.hide = [R_SALES, R_PLANTS, R_OTHER];
  await assert.rejects(improveReports(ctx, runId, token), /The report of this workspace could not be read, so nothing is known about what it uses\. .*no permission to read its definition.*Read and Write permission.*An earlier reading, if there is one, was kept\./);
  const kept = (await stateOf(ctx, runId)).reports;
  assert.deepEqual([kept.checkedAt, kept.connected], [first.checkedAt, 2]);
});

test('what could not be said about is counted, so that "none found" is never the whole truth: reports not read, not readable, or read in part', () => {
  const usage = {
    version: 1, checkedAt: '2026-11-19T08:00:00.000Z', workspaceId: WORKSPACE, modelId: MODEL, total: 10, inspected: 6, truncated: true, timedOut: false,
    unreadable: [{ name: 'A', reason: 'no permission' }], unreadableCount: 3,
    reports: [{ id: 'r', name: 'R', format: 'PBIR', pages: 1, visuals: 1, fields: [], truncated: true }, { id: 's', name: 'S', format: 'PBIR', pages: 1, visuals: 1, fields: [], truncated: false }],
  };
  const summary = summaryOf(usage);
  assert.deepEqual([summary.connected, summary.unreadableCount, summary.partial, summary.workspaceReports, summary.inspected], [2, 3, 1, 10, 6]);
  const bundle = bundleReportsOf(undefined, usage);
  assert.equal(bundle.unread, 4 + 3 + 1, 'four not read, three unreadable, one read in part');
  assert.equal(bundleReportsOf(undefined, { ...usage, total: 6, truncated: false, unreadable: [], unreadableCount: 0, reports: [] }).unread, 0);
  assert.equal(bundleReportsOf(undefined, { ...usage, total: 6, unreadable: [], unreadableCount: 0, reports: [] }).unread, 1, 'a list that was cut counts as at least one report that was not read');
  assert.equal(parseStoredUsage({ ...usage, unreadableCount: undefined }).unreadableCount, 1, 'an older result is read with what it names');
});

test('a result that cannot be read back never stops the page: it is "not checked yet"', async () => {
  assert.equal(await readStoredUsage({}, 'no-run'), undefined);
});

test('only the owner of the review can read its reports, and a scan that says nothing keeps the earlier result', async () => {
  const { ctx, runId } = await reviewed();
  await assert.rejects(improveReports(ctx, runId, userToken({ oid: '99999999-9999-4999-8999-999999999999' })), /different Microsoft account/);
  const first = JSON.parse(await improveReports(ctx, runId, token)).state.reports;

  reports.listStatus = 403;
  await assert.rejects(improveReports(ctx, runId, token), /The reports of this workspace could not be listed: Your account does not have access to reports in this workspace\./);
  assert.equal((await stateOf(ctx, runId)).reports.checkedAt, first.checkedAt, 'a failed scan changes nothing');

  reports.listStatus = 200;
  reports.capacity = true;
  await assert.rejects(improveReports(ctx, runId, token), (error) => error.message === CAPACITY_LIMIT_TEXT);
  assert.equal((await stateOf(ctx, runId)).reports.checkedAt, first.checkedAt);
});

// ---- The scan on its own ----

const names = (...list) => async () => ({ items: list.map((name, index) => ({ id: `00000000-0000-0000-0000-00000000100${index}`, name })), truncated: false });
const files = (modelId) => reportFiles(modelId, [visual(field('Measure', 'Sales', 'Total Sales'))]);

test('the scan stops at its limits and says so, and a failed listing is an error and not an empty result', async () => {
  const read = async () => files(MODEL);
  const many = await scanReportUsage({ workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: names('a', 'b', 'c', 'd', 'e'), read, maxReports: 2 });
  assert.deepEqual([many.total, many.inspected, many.reports.length, many.truncated], [5, 2, 2, true]);
  const late = await scanReportUsage({ workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: names('a', 'b'), read, deadlineMs: -1 });
  assert.deepEqual([late.inspected, late.timedOut, late.truncated], [0, true, true]);
  const failed = await scanReportUsage({ workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: async () => { throw new Error('Fabric could not list reports in this workspace (HTTP 500).'); }, read });
  assert.match(failed.error, /could not list reports/);
});

test('a capacity that refuses the export of a report stops the scan, and no report is called unreadable for it', async () => {
  const asked = [];
  const stopped = await scanReportUsage({
    workspaceId: WORKSPACE, modelId: MODEL, token: 't', list: names('a', 'b', 'c', 'd', 'e', 'f'), concurrency: 2,
    read: async (_token, _workspace, id) => { asked.push(id); throw new CapacityLimitError(); },
  });
  assert.equal(stopped.capacityLimited, true);
  assert.equal(asked.length, 2);
  assert.deepEqual([stopped.inspected, stopped.unreadable, stopped.reports], [0, [], []]);
});

test('what is stored is read back defensively: a result that does not look like one is "not checked yet"', () => {
  assert.equal(parseStoredUsage(undefined), undefined);
  assert.equal(parseStoredUsage({ version: 2, checkedAt: 'x', reports: [] }), undefined);
  assert.equal(parseStoredUsage({ version: 1, checkedAt: 'x', reports: 'many' }), undefined);
  const parsed = parseStoredUsage({
    version: 1, checkedAt: '2026-11-19T08:00:00.000Z', workspaceId: WORKSPACE, modelId: MODEL, total: 2, inspected: 2, unreadable: [{ name: 5 }, { name: 'Locked', reason: 'no' }],
    reports: [{ id: 'r', name: 'R', format: 'weird', pages: -3, visuals: 'x', fields: [{ kind: 'column', table: 'T', name: 'C', visuals: 2, pages: ['P', 4], measures: ['M'] }, { kind: 'nonsense' }, 7] }, { name: 'no id' }],
  });
  assert.deepEqual(parsed.reports.map((report) => [report.format, report.pages, report.visuals, report.fields.length]), [['unknown', 0, 0, 1]]);
  assert.deepEqual(parsed.reports[0].fields[0], { kind: 'column', table: 'T', name: 'C', visuals: 2, pages: ['P'], shared: false, measures: ['M'] });
  assert.deepEqual(parsed.unreadable, [{ name: 'Locked', reason: 'no' }]);
});
