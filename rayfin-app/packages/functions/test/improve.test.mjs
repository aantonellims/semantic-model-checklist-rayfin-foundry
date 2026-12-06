import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { unzipSync, strFromU8 } from 'fflate';
import { testStore, slowDatabase, userToken, USER_OID } from './helpers/store.mjs';
import { resourceDir } from '../dist/resources.js';
import { deterministicId, readArtifact } from '../dist/store.js';
import { prepareReview, reviewState, setReviewScope } from '../dist/review.js';
import {
  defectsFor, secondTime, hooks, improveAdvance, improveApply, improveBackup, improveBackupZip, improveDiscard, improveExport, improvePropose, improveReload, improveRestore, improveSaveContext,
  improveState, modelWrites, previewSharedProposal,
} from '../dist/improve.js';
import { fingerprintFiles, fingerprintParts } from '../dist/core/fingerprint.js';
import { duplicatedProperties, replayOps } from '../dist/core/changeSet.js';
import { loadSnapshot } from '../dist/review.js';
import { listProposals, listBackups, loadOperation, saveOperation } from '../dist/improveStore.js';
import { affectedChecks } from '../dist/recheck.js';

const originalFetch = globalThis.fetch;
const token = userToken();
const WORKSPACE = '00000000-0000-0000-0000-000000000001';
const MODEL = '00000000-0000-0000-0000-000000000002';
const url = `https://app.powerbi.com/groups/${WORKSPACE}/modeling/${MODEL}`;
const SALES = [
  'table Sales', '\tlineageTag: t1', '', '\tcolumn ID', '\t\tdataType: int64', '\t\tlineageTag: c1', '\t\tsummarizeBy: sum', '\t\tsourceColumn: ID', '',
  '\tcolumn Amount', '\t\tdataType: decimal', '\t\tlineageTag: c2', '\t\tsummarizeBy: sum', '\t\tsourceColumn: Amount', '',
  "\tmeasure 'Total Sales' = SUM(Sales[Amount])", '\t\tformatString: #,0', '\t\tlineageTag: m1', '',
].join('\n');
const FILES = {
  'definition.pbism': '{"version":"4.0","settings":{}}\n',
  '.platform': '{"metadata":{"type":"SemanticModel","displayName":"Test model"}}\n',
  'definition/database.tmdl': 'database Test\n\tcompatibilityLevel: 1604\n',
  'definition/model.tmdl': 'model Model\n\tculture: en-US\n\nref table Sales\n',
  'definition/tables/Sales.tmdl': SALES,
  'Copilot/Instructions/instructions.md': 'Use [Total Sales] for revenue.\n',
};
const tool = (name, args, call_id = name) => ({ type: 'function_call', name, call_id, arguments: JSON.stringify(args) });
const edit = (oldStr, newStr, path = 'definition/tables/Sales.tmdl') => tool('replace_in_model_file', { path, old_str: oldStr, new_str: newStr });
const noSum = () => edit('column ID\n\t\tdataType: int64\n\t\tlineageTag: c1\n\t\tsummarizeBy: sum', 'column ID\n\t\tdataType: int64\n\t\tlineageTag: c1\n\t\tsummarizeBy: none');
const noSumAmount = () => edit('column Amount\n\t\tdataType: decimal\n\t\tlineageTag: c2\n\t\tsummarizeBy: sum', 'column Amount\n\t\tdataType: decimal\n\t\tlineageTag: c2\n\t\tsummarizeBy: none');
const retypeId = () => edit('column ID\n\t\tdataType: int64\n\t\tlineageTag: c1\n\t\tsummarizeBy: sum', 'column ID\n\t\tdataType: string\n\t\tlineageTag: c1\n\t\tsummarizeBy: none');
const describe = () => edit("\tmeasure 'Total Sales'", "\t/// Total sales amount. Use it for revenue questions.\n\tmeasure 'Total Sales'");
const rewriteDax = () => edit('= SUM(Sales[Amount])', '= SUMX(Sales, Sales[Amount])');
const retarget = () => edit('sourceColumn: ID', 'sourceColumn: Identifier');
const finish = (summary = 'Makes the model easier for AI to read', warnings = []) => tool('finish_proposal', { summary, warnings });
const draft = { target: 'AI instructions', title: 'Starter AI instructions', text: 'When users ask about revenue, use [Total Sales].', steps: ['Open Prep data for AI', 'Paste the text'], warnings: [] };

let output;
let model;
let requests;
let nextUpdate;
/** What Power BI's query API answers in a test that sets it: `(query) => Response`. Otherwise it answers nothing a query can use. */
let powerBiQuery;

const base64 = (text) => Buffer.from(text).toString('base64');
const partsOf = (files) => [...files].map(([path, text]) => ({ path, payload: base64(text), payloadType: 'InlineBase64' }));
const fingerprintOf = (files) => fingerprintFiles(new Map(files));

/** A stand-in for Fabric: one semantic model whose parts are served by getDefinition and replaced by updateDefinition. */
async function fabric(target, init = {}) {
  const text = String(target);
  requests.push({ url: text, method: init.method ?? 'GET', body: init.body });
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  if (text.includes('/executeQueries') && powerBiQuery) return powerBiQuery(JSON.parse(init.body).queries[0].query);
  if (text.includes('api.powerbi.com')) return new Response('{}');
  if (text.includes('login.microsoftonline.com')) return json({ access_token: 'test-token', expires_in: 3600 });
  if (text.includes('/conversations?')) return json({ id: `conversation-${requests.length}` });
  if (text.includes('/responses?')) return json({ status: 'completed', id: 'response', output: typeof JSON.parse(init.body).input === 'string' ? output : [] });
  if (text.includes('/agents?')) return json({ data: [] });
  if (text.endsWith('/getDefinition?format=TMDL')) {
    model.reads++;
    if (model.failReads) return json({ error: { message: 'boom' } }, 500);
    return json({ definition: { parts: partsOf(model.files) } });
  }
  if (text.endsWith('/updateDefinition')) {
    const sent = JSON.parse(init.body).definition.parts;
    model.updates.push(sent.map((part) => part.path));
    const behaviour = nextUpdate.shift() ?? 'apply';
    if (behaviour === 'reject') return json({ error: { code: 'Failed', message: 'The update was rejected.' } }, 400);
    model.files = new Map(sent.map((part) => [part.path, Buffer.from(part.payload, 'base64').toString('utf8')]));
    if (behaviour === 'corrupt') model.files.set('definition/model.tmdl', 'model Model\n\tculture: de-DE\n');
    // Fabric stores the text of a changed table in its own form: here with a final blank line, one of the differences that verification accepts.
    if (behaviour === 'canonical') model.files.set('definition/tables/Sales.tmdl', `${model.files.get('definition/tables/Sales.tmdl')}\n`);
    return json({});
  }
  if (text.includes('/semanticModels/')) return json({ id: MODEL, displayName: 'Test model' });
  if (text.includes('/workspaces/')) return json({ displayName: 'Test workspace' });
  throw new Error(`Unexpected request: ${text}`);
}

beforeEach(() => {
  output = [];
  requests = [];
  nextUpdate = [];
  powerBiQuery = undefined;
  model = { files: new Map(Object.entries(FILES)), updates: [], reads: 0, failReads: false };
  globalThis.fetch = fabric;
  hooks.fetch = fabric;
  hooks.sleep = async () => undefined;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  hooks.fetch = undefined;
  hooks.sleep = undefined;
  hooks.now = undefined;
});
after(() => rmSync(resourceDir(), { recursive: true, force: true }));

/** A review of the stand-in model with a few findings, as the page would have after running the checks. */
async function reviewed({ writes = 'enabled' } = {}) {
  const store = testStore();
  if (writes) store.ctx.Secrets.MODEL_WRITES = writes;
  const { run } = JSON.parse(await prepareReview(store.ctx, url, '', token));
  const finding = (itemId, status, fixable, headline = `Finding ${itemId}`) => store.rows.ReviewFinding.push({
    id: deterministicId(`${run.id}:${itemId}`), owner_id: 'test-owner', runId: run.id, itemId, status, headline, evidence: '- evidence', recommendation: '- recommendation', fixable, updatedAt: new Date(),
  });
  finding('i01', 'pass', false);
  finding('i04', 'warn', false);
  finding('i09', 'warn', true);
  finding('i13', 'warn', true);
  finding('i30', 'fail', false);
  finding('i78', 'warn', false);
  return { ...store, runId: run.id, addFinding: finding };
}

const stateOf = async (ctx, runId) => JSON.parse(await improveState(ctx, runId)).state;
const proposeEdit = async (ctx, runId, itemId, calls) => {
  output = calls;
  return JSON.parse(await improvePropose(ctx, runId, itemId));
};
const selection = (result) => `${result.proposalId}@${result.state.proposals.find((proposal) => proposal.id === result.proposalId).revision}`;
/** Advances an operation the way the page does, until it is done. */
async function drive(ctx, runId, operationId, limit = 12) {
  let body;
  for (let index = 0; index < limit; index++) {
    body = JSON.parse(await improveAdvance(ctx, runId, operationId, token));
    if (body.state.operation?.done) return body;
  }
  throw new Error(`The operation did not finish: ${JSON.stringify(body?.state.operation)}`);
}

test('direct changes are on only when the deployment says exactly "enabled"', () => {
  assert.equal(modelWrites({ Secrets: { MODEL_WRITES: 'enabled' } }).enabled, true);
  assert.equal(modelWrites({ Secrets: { MODEL_WRITES: ' Enabled ' } }).enabled, true);
  for (const value of ['disabled', '', 'true', '1', 'yes', undefined]) {
    const result = modelWrites({ Secrets: { MODEL_WRITES: value } });
    assert.equal(result.enabled, false, String(value));
    assert.match(result.reason, /switched off for this deployment/);
  }
  assert.equal(modelWrites({ Secrets: {} }).enabled, false, 'a missing secret means off');
  assert.equal(modelWrites({ get Secrets() { throw new Error('missing'); } }).enabled, false, 'a secret proxy that throws means off');
});

test('the Improve state lists what the findings ask for by route, with what can be proposed', async () => {
  const { ctx, runId } = await reviewed({ writes: null });
  const state = await stateOf(ctx, runId);
  assert.deepEqual(state.writes.enabled, false);
  assert.match(state.writes.reason, /CI\/CD/);
  assert.deepEqual(state.context, { consumption: 'both', stability: 'unknown', business: '' });
  assert.deepEqual(state.plan.map((item) => [item.itemId, item.route, item.proposable, item.status]), [
    ['i04', 'process', false, 'warn'], ['i09', 'agent-editable', true, 'warn'], ['i13', 'agent-editable', true, 'warn'], ['i78', 'service-only', false, 'warn'], ['i30', 'user-config', true, 'fail'],
  ]);
  assert.ok(state.plan.every((item) => typeof item.title === 'string' && item.title && typeof item.critical === 'boolean'));
  assert.deepEqual([state.proposals, state.backups, state.changes, state.operation], [[], [], [], undefined]);
});

test('the plan tells the showstoppers (the names and the descriptions among them) from a star schema that is only strongly recommended', async () => {
  const { ctx, rows, runId, addFinding } = await reviewed({ writes: null });
  rows.ReviewFinding.find((row) => row.itemId === 'i01').status = 'fail';
  addFinding('i08', 'warn', true);
  const plan = (await stateOf(ctx, runId)).plan;
  const flags = (id) => { const item = plan.find((entry) => entry.itemId === id); return [item.critical, item.recommended]; };
  assert.deepEqual(flags('i01'), [false, true], 'strongly recommended, and never a showstopper');
  assert.deepEqual(flags('i08'), [true, undefined]);
  assert.deepEqual(flags('i09'), [true, undefined]);
  assert.deepEqual(flags('i13'), [false, undefined], 'an ordinary important check carries neither');
  assert.equal(plan.find((item) => item.itemId === 'i01').title.startsWith('Use star schema'), true, 'and its title has no warning sign');
});

test('the business context is validated and kept per review', async () => {
  const { ctx, runId } = await reviewed();
  const saved = JSON.parse(await improveSaveContext(ctx, runId, JSON.stringify({ consumption: 'conversational', stability: 'stable', business: 'Sales are in EUR.' }))).state;
  assert.deepEqual(saved.context, { consumption: 'conversational', stability: 'stable', business: 'Sales are in EUR.' });
  assert.deepEqual((await stateOf(ctx, runId)).context, saved.context);
  await assert.rejects(improveSaveContext(ctx, runId, '{"consumption":"both"}'), /how stable/);
  await assert.rejects(improveSaveContext(ctx, runId, 'not json'), /not valid/);
  await assert.rejects(improveSaveContext(ctx, 'missing-run', '{}'), /Load the semantic model/);
});

test('a proposal is an exact replay of the agent edits, classified by risk, with a diff, and replaced when proposed again', async () => {
  const { ctx, runId } = await reviewed();
  const proposed = await proposeEdit(ctx, runId, 'i13', [noSum(), noSumAmount(), finish('Stops summing IDs and amounts', ['Check reports that sum ID'])]);
  const proposal = proposed.state.proposals.find((entry) => entry.id === proposed.proposalId);
  assert.equal(proposal.itemId, 'i13');
  assert.equal(proposal.route, 'agent-editable');
  assert.equal(proposal.risk, 'safe');
  assert.equal(proposal.stale, false);
  assert.equal(proposal.summary, 'Stops summing IDs and amounts');
  assert.deepEqual(proposal.warnings, ['Check reports that sum ID']);
  assert.deepEqual(proposal.ops.map((op) => [op.kind, op.risk]), [['summarizeBy', 'safe'], ['summarizeBy', 'safe']]);
  assert.deepEqual(proposal.files, [{ path: 'definition/tables/Sales.tmdl', added: 2, removed: 2 }]);
  assert.deepEqual(proposal.grounding, { fixes: 'This check is about the default summarization of numeric columns. The proposal changes default summarization on 2 objects.', limit: '' });
  assert.match(proposal.diffHtml, /<style>.*summarizeBy: none/s);
  assert.equal(proposal.edits, undefined, 'the replay data never reaches the page');
  assert.equal(proposal.baseFingerprint, undefined);
  assert.equal(proposed.state.plan.find((item) => item.itemId === 'i13').proposalId, proposal.id);
  const again = await proposeEdit(ctx, runId, 'i13', [noSum(), finish('Only the ID')]);
  assert.equal(again.proposalId, proposal.id);
  assert.equal(again.state.proposals.length, 1);
  assert.deepEqual(again.state.proposals[0].ops.map((op) => op.kind), ['summarizeBy']);
  assert.equal(again.state.proposals[0].grounding.fixes, 'This check is about the default summarization of numeric columns. The proposal changes default summarization on 1 object.');
  assert.equal(model.updates.length, 0, 'proposing never writes to the model');
});

test('a change of DAX needs review and a change of a source column is never applied automatically', async () => {
  const { ctx, runId, addFinding } = await reviewed();
  addFinding('i58', 'warn', true);
  const review = (await proposeEdit(ctx, runId, 'i58', [rewriteDax(), finish('Rewrites the measure')])).state.proposals.find((entry) => entry.itemId === 'i58');
  assert.equal(review.risk, 'review');
  assert.deepEqual(review.ops.map((op) => [op.kind, op.risk]), [['dax', 'review']]);
  assert.match(review.grounding.fixes, /^This check is about FILTER over entire tables inside measures\. The proposal changes DAX expressions on 1 object\.$/);
  const blocked = (await proposeEdit(ctx, runId, 'i13', [retarget(), finish('Points the column elsewhere')])).state.proposals.find((entry) => entry.itemId === 'i13');
  assert.equal(blocked.risk, 'blocked');
  assert.deepEqual(blocked.ops.map((op) => op.risk), ['blocked']);
  assert.match(JSON.stringify(blocked.ops), /sourceColumn|source column/i);
  assert.equal(blocked.grounding, undefined, 'a change that is never applied is not described as a fix');
});

test('a change that does not resolve the check is never offered as its fix, and the page is told why in words', async () => {
  const { ctx, runId, rows } = await reviewed();
  Object.assign(rows.ReviewFinding.find((row) => row.itemId === 'i01'), { status: 'fail', fixable: true });
  const comment = await proposeEdit(ctx, runId, 'i01', [describe(), finish('Documents the filter paths'), finish('Documents the filter paths')]);
  const refused = comment.state.proposals.find((entry) => entry.itemId === 'i01');
  assert.deepEqual([refused.risk, refused.ops, refused.files, refused.diffHtml, refused.grounding], ['none', [], [], '', undefined]);
  assert.match(refused.noChange, /^The edits only change descriptions \(\[Total Sales\]\), which does not resolve "Use star schema with clear fact and dimension tables/);
  assert.match(refused.noChange, /Only changes to relationships, key columns and new measures count for this check\./);
  assert.match(refused.noChange, /Flattening a snowflake, merging or splitting tables/);
  assert.equal(refused.noChange.length <= 700, true);
  const preview = JSON.parse(await previewSharedProposal(ctx, runId, 'i01'));
  assert.equal(preview.noFix, refused.noChange);
  assert.deepEqual([preview.html, preview.patch, preview.zip], ['', '', '']);
  assert.equal(preview.grounding, undefined);
  assert.equal(model.updates.length, 0);
});

test('an agent that makes a change this check does not cover as well keeps the part that counts, and the page is told what was left out', async () => {
  const { ctx, runId } = await reviewed();
  const made = await proposeEdit(ctx, runId, 'i13', [noSum(), describe(), finish('Stops summing IDs and describes the measure', ['Check reports that sum ID'])]);
  const proposal = made.state.proposals.find((entry) => entry.id === made.proposalId);
  assert.equal(proposal.noChange, undefined);
  assert.equal(proposal.summary, 'Changes default summarization on 1 object.');
  assert.deepEqual(proposal.ops.map((op) => op.kind), ['summarizeBy']);
  assert.deepEqual(proposal.warnings, ['Left out 1 edit that this check does not cover: descriptions ([Total Sales]).', 'Check reports that sum ID']);
  assert.equal(proposal.grounding.fixes, 'This check is about the default summarization of numeric columns. The proposal changes default summarization on 1 object.');
  assert.doesNotMatch(proposal.diffHtml, /Total sales amount/);
  const preview = JSON.parse(await previewSharedProposal(ctx, runId, 'i13'));
  assert.equal(preview.reused, true);
  assert.deepEqual(preview.grounding, proposal.grounding);
  assert.doesNotMatch(preview.html, /Total sales amount/);
  assert.match(preview.html, /summarizeBy: none/);
});

test('Review shows blocked changes for inspection, and Improve refuses to export them', async () => {
  const { ctx, runId } = await reviewed();
  const proposed = await proposeEdit(ctx, runId, 'i13', [retarget(), finish('Retargets a source column')]);
  const preview = JSON.parse(await previewSharedProposal(ctx, runId, 'i13'));
  assert.equal(preview.reused, true);
  assert.equal(preview.revision, proposed.state.proposals[0].revision);
  assert.equal(preview.risk, 'blocked');
  assert.match(preview.html, /Identifier/);
  assert.deepEqual([preview.patch, preview.zip], ['', '']);
  await assert.rejects(improveExport(ctx, runId, [selection(proposed)], token), /never makes automatically/);
});

test('a finding changed during proposal generation prevents saving that proposal', async () => {
  const { ctx, runId, rows } = await reviewed();
  const baseFetch = globalThis.fetch;
  let changed = false;
  globalThis.fetch = async (target, init) => {
    const response = await baseFetch(target, init);
    if (!changed && String(target).includes('/responses?')) {
      changed = true;
      rows.ReviewFinding.find((row) => row.itemId === 'i13').recommendation = 'A new recommendation arrived.';
    }
    return response;
  };
  await assert.rejects(proposeEdit(ctx, runId, 'i13', [noSum(), finish()]), /model, finding, or business context changed while the proposal was being prepared/);
  assert.deepEqual((await stateOf(ctx, runId)).proposals, []);
});

test('a setting the user configures becomes a draft, a hopeless finding a no-change note, and neither can change the model', async () => {
  const { ctx, runId } = await reviewed();
  const drafted = (await proposeEdit(ctx, runId, 'i30', [tool('propose_draft', draft)])).state.proposals[0];
  assert.deepEqual([drafted.route, drafted.risk, drafted.ops, drafted.files, drafted.diffHtml], ['user-config', 'none', [], [], '']);
  assert.deepEqual(drafted.draft, draft);
  const none = (await proposeEdit(ctx, runId, 'i09', [tool('no_change', { reason: 'The names come from the source.' })])).state.proposals.find((entry) => entry.itemId === 'i09');
  assert.equal(none.noChange, 'The names come from the source.');
  assert.equal(none.risk, 'none');
  await assert.rejects(improvePropose(ctx, runId, 'i78'), /cannot propose a change for this finding \(Power BI service only\)/);
  await assert.rejects(improvePropose(ctx, runId, 'i04'), /cannot propose a change for this finding \(Process\)/);
  await assert.rejects(improvePropose(ctx, runId, 'i01'), /wait for a warning or a failure/);
  await assert.rejects(improvePropose(ctx, runId, 'i99'), /wait for a warning or a failure/);
  assert.equal(model.updates.length, 0);
});

test('when the agent ends without finishing, the page is told in the words of this page and nothing is kept', async () => {
  const { ctx, runId } = await reviewed();
  await assert.rejects(improvePropose(ctx, runId, 'i13'), /^Error: The agent ended without finishing this proposal, and nothing was kept\. Try again\.$/);
  assert.deepEqual((await stateOf(ctx, runId)).proposals, []);
});

test('a model with an incremental refresh policy is never changed from here: the page says why, apply and restore refuse before anything is stored or written, and the export still works', async () => {
  model.files.set('definition/tables/Sales.tmdl', `${SALES}\n\trefreshPolicy\n\t\tpolicyType: basic\n\t\trollingWindowGranularity: month\n\t\trollingWindowPeriods: 12\n\t\tincrementalGranularity: day\n\t\tincrementalPeriods: 3\n`);
  const { ctx, runId } = await reviewed();
  const state = await stateOf(ctx, runId);
  assert.equal(state.writes.enabled, false);
  assert.match(state.writes.reason, /incremental refresh policy \(Sales\).*is not changed from here\. Export the change for your pipeline instead\.$/);
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  await assert.rejects(improveApply(ctx, runId, [selection(proposal)], 'Test model', token), /incremental refresh policy \(Sales\)/);
  const backup = JSON.parse(await improveBackup(ctx, runId, token));
  await assert.rejects(improveRestore(ctx, runId, backup.backupId, 'Test model', token), /incremental refresh policy \(Sales\)/);
  assert.equal(model.updates.length, 0);
  assert.equal((await stateOf(ctx, runId)).operation, undefined, 'no operation was stored');
  const exported = JSON.parse(await improveExport(ctx, runId, [selection(proposal)], token));
  assert.ok(exported.export.files > 0, 'the pipeline route is open');
});

test('a proposal that was made again after the person looked at it is not the one that was chosen', async () => {
  const { ctx, runId } = await reviewed();
  hooks.now = () => Date.parse('2026-11-11T10:00:00Z');
  const first = await proposeEdit(ctx, runId, 'i13', [noSum(), finish('Stops summing IDs')]);
  const shown = first.state.proposals.find((entry) => entry.id === first.proposalId).revision;
  // The same finding is proposed again, with other edits: the id is the same, what the person reviewed is gone.
  const again = await proposeEdit(ctx, runId, 'i13', [noSumAmount(), finish('Only the amount')]);
  assert.equal(again.proposalId, first.proposalId);
  assert.equal(again.state.proposals[0].createdAt, first.state.proposals[0].createdAt);
  await assert.rejects(improveExport(ctx, runId, [`${first.proposalId}@${shown}`], token), /It was made again after you looked at it/);
  await assert.rejects(improveApply(ctx, runId, [`${first.proposalId}@${shown}`], 'Test model', token), /It was made again after you looked at it/);
  assert.equal(model.updates.length, 0);
  const nowShown = again.state.proposals.find((entry) => entry.id === again.proposalId).revision;
  assert.notEqual(nowShown, shown);
  const exported = JSON.parse(await improveExport(ctx, runId, [`${again.proposalId}@${nowShown}`], token));
  assert.ok(exported.export.files > 0, 'the proposal as it is shown now is accepted');
  await assert.rejects(improveExport(ctx, runId, [again.proposalId], token), /Choose the exact proposal revision/);
  await assert.rejects(improveApply(ctx, runId, [again.proposalId], 'Test model', token), /Choose the exact proposal revision/);
});

test('a changed finding invalidates a proposal and prevents exporting or applying it', async () => {
  const { ctx, runId, rows } = await reviewed();
  const made = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const selected = made.state.proposals.find((entry) => entry.id === made.proposalId);
  rows.ReviewFinding.find((row) => row.itemId === 'i13').recommendation = 'A different recommendation after rerunning the check.';
  assert.equal((await stateOf(ctx, runId)).proposals[0].stale, true);
  await assert.rejects(improveExport(ctx, runId, [`${made.proposalId}@${selected.revision}`], token), /model, finding, or business context changed/);
  await assert.rejects(improveApply(ctx, runId, [`${made.proposalId}@${selected.revision}`], 'Test model', token), /model, finding, or business context changed/);
  assert.equal(model.updates.length, 0);
});

test('a proposal for a check that the review leaves out is neither shown nor taken, and is back when the check is included again', async () => {
  const { ctx, runId } = await reviewed();
  const kept = await proposeEdit(ctx, runId, 'i09', [describe(), finish('Describes the measure')]);
  const left = await proposeEdit(ctx, runId, 'i13', [noSum(), finish('Stops summing IDs')]);
  const chosen = [selection(kept), selection(left)];
  // i09 is a showstopper and i13 an important check: leaving the important ones out leaves only the first.
  await setReviewScope(ctx, runId, '');
  const narrowed = await stateOf(ctx, runId);
  assert.deepEqual(narrowed.proposals.map((entry) => entry.itemId), ['i09']);
  assert.deepEqual(narrowed.plan.map((entry) => entry.itemId), ['i09']);
  const bundle = JSON.parse(await improveExport(ctx, runId, chosen, token)).export;
  assert.deepEqual(bundle.included, [kept.proposalId]);
  assert.deepEqual(bundle.skipped.map((entry) => [entry.proposalId, entry.reason]), [[left.proposalId, 'Its check is left out of this review.']]);
  await assert.rejects(improveApply(ctx, runId, [selection(left)], 'Test model', token), /Its check is left out of this review\. Reload the page and choose again/);
  assert.equal(model.updates.length, 0);
  await setReviewScope(ctx, runId, 'important');
  assert.deepEqual((await stateOf(ctx, runId)).proposals.map((entry) => entry.itemId).sort(), ['i09', 'i13'], 'what was made is still there');
});

test('changing business context invalidates the shared proposal before export or apply', async () => {
  const { ctx, runId } = await reviewed();
  const made = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const chosen = selection(made);
  await improveSaveContext(ctx, runId, JSON.stringify({ consumption: 'both', stability: 'stable', business: 'Sales are in EUR.' }));
  assert.equal((await stateOf(ctx, runId)).proposals[0].stale, true);
  await assert.rejects(improveExport(ctx, runId, [chosen], token), /business context changed/);
  await assert.rejects(improveApply(ctx, runId, [chosen], 'Test model', token), /business context changed/);
  assert.equal(model.updates.length, 0);
});

test('a legacy proposal without a revision is stale and cannot be selected by timestamp', async () => {
  const { ctx, runId } = await reviewed();
  const made = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const stored = (await listProposals(ctx, runId))[0];
  delete stored.revision;
  const { writeArtifact } = await import('../dist/store.js');
  await writeArtifact(ctx, runId, `improve-proposal-${made.proposalId}`, JSON.stringify(stored));
  assert.equal((await stateOf(ctx, runId)).proposals[0].stale, true);
  await assert.rejects(improveExport(ctx, runId, [`${made.proposalId}@${stored.createdAt}`], token), /made again after you looked at it/);
  await assert.rejects(improveApply(ctx, runId, [`${made.proposalId}@${stored.createdAt}`], 'Test model', token), /made again after you looked at it/);
  assert.equal(model.updates.length, 0);
});

test('a proposal made for an older version of the model is marked stale, and discarding removes it', async () => {
  const { ctx, runId, rows } = await reviewed();
  const { proposalId } = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  assert.equal((await stateOf(ctx, runId)).proposals[0].stale, false);
  const snapshot = await loadSnapshot(ctx, runId);
  assert.equal(snapshot.files.size, Object.keys(FILES).length);
  const stored = (await listProposals(ctx, runId))[0];
  assert.equal(stored.baseFingerprint, fingerprintFiles(snapshot.files));
  stored.baseFingerprint = 'f'.repeat(64);
  const { writeArtifact } = await import('../dist/store.js');
  await writeArtifact(ctx, runId, `improve-proposal-${proposalId}`, JSON.stringify(stored));
  assert.equal((await stateOf(ctx, runId)).proposals[0].stale, true);
  const after = JSON.parse(await improveDiscard(ctx, runId, proposalId)).state;
  assert.deepEqual(after.proposals, []);
  assert.deepEqual(after.plan.find((item) => item.itemId === 'i13').proposalId, undefined);
  await assert.rejects(improveDiscard(ctx, runId, ''), /Choose a proposal/);
  assert.equal(rows.AgentArtifact.some((row) => row.name === `improve-proposal-${proposalId}`), false);
});

test('a proposal made before the rules of what counts as a fix existed is shown as out of date, and a current one is not', async () => {
  const { ctx, runId } = await reviewed();
  const { proposalId } = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  assert.equal((await stateOf(ctx, runId)).proposals[0].stale, false);
  const stored = (await listProposals(ctx, runId))[0];
  // The fingerprint of the finding as it was computed before the rules had a version.
  stored.findingFingerprint = createHash('sha256').update(JSON.stringify(['i13', 'warn', 'Finding i13', '- evidence', '- recommendation', true, 'agent-editable'])).digest('hex');
  const { writeArtifact } = await import('../dist/store.js');
  await writeArtifact(ctx, runId, `improve-proposal-${proposalId}`, JSON.stringify(stored));
  assert.equal((await stateOf(ctx, runId)).proposals[0].stale, true);
});

test('a backup of the live model is verified, stored, listed and downloadable as a ZIP in the PBIP layout', async () => {
  const { ctx, runId, rows } = await reviewed();
  const made = JSON.parse(await improveBackup(ctx, runId, token));
  assert.equal(made.state.backups.length, 1);
  const [backup] = made.state.backups;
  assert.deepEqual([backup.id, backup.reason, backup.pristine, backup.partCount], [made.backupId, 'manual', true, Object.keys(FILES).length]);
  assert.equal(backup.fingerprint, fingerprintParts(partsOf(model.files)));
  assert.match(backup.label, /Backup taken by you \(\d{4}-\d\d-\d\d \d\d:\d\d UTC\)/);
  assert.deepEqual(made.state.changes.map((entry) => [entry.kind, entry.outcome, entry.actor]), [['backup', 'info', 'Test User']]);
  const zip = JSON.parse(await improveBackupZip(ctx, runId, made.backupId));
  assert.match(zip.filename, /^Test model-backup-\d{8}-\d{4}\.zip$/);
  const files = unzipSync(Buffer.from(zip.zip, 'base64'));
  assert.ok(files['Test model.SemanticModel/definition/tables/Sales.tmdl'] || Object.keys(files).some((name) => name.endsWith('definition/tables/Sales.tmdl')), Object.keys(files).join(', '));
  assert.equal(rows.ModelBackup.length, 1);
  await assert.rejects(improveBackupZip(ctx, runId, 'unknown'), /was not found for this review/);
  const second = JSON.parse(await improveBackup(ctx, runId, token));
  assert.equal(second.state.backups.find((entry) => entry.id === second.backupId).pristine, false);
});

test('a backup needs the account that started the review and a token that still has access', async () => {
  const { ctx, runId } = await reviewed();
  await assert.rejects(improveBackup(ctx, runId, userToken({ oid: '99999999-9999-4999-8999-999999999999' })), /different Microsoft account/);
  await assert.rejects(improveBackup(ctx, runId, 'not-a-token'), /Sign in again/);
  await assert.rejects(improveBackup(ctx, runId, userToken({ scp: undefined })), /signed-in user is required/);
  const denied = async (target, init) => (String(target).includes('api.powerbi.com') ? new Response(null, { status: 403 }) : fabric(target, init));
  globalThis.fetch = denied;
  await assert.rejects(improveBackup(ctx, runId, token), /./);
  assert.equal(model.updates.length, 0);
  assert.equal(USER_OID.length, 36);
});

test('an export bundles the chosen proposals for a pull request, backs the live model up and records what it would change', async () => {
  const { ctx, runId, rows } = await reviewed();
  const first = await proposeEdit(ctx, runId, 'i13', [noSum(), finish('Stops summing IDs')]);
  const second = await proposeEdit(ctx, runId, 'i09', [describe(), finish('Describes the measure')]);
  const third = await proposeEdit(ctx, runId, 'i30', [tool('propose_draft', draft)]);
  const body = JSON.parse(await improveExport(ctx, runId, [selection(first), selection(second), selection(third), 'gone'], token));
  const bundle = body.export;
  assert.match(bundle.filename, /\.zip$/);
  assert.deepEqual(bundle.included.sort(), [first.proposalId, second.proposalId].sort());
  assert.deepEqual(bundle.skipped.map((entry) => entry.reason).sort(), ['It is a draft for you to paste in Power BI, not a change to the model.', 'The proposal no longer exists.']);
  assert.equal(bundle.baseFingerprint, fingerprintParts(partsOf(model.files)));
  assert.ok(bundle.files >= 1);
  const files = unzipSync(Buffer.from(bundle.zip, 'base64'));
  const names = Object.keys(files);
  for (const expected of ['README.md', 'change-set.json', 'PR-BODY.md', 'patch/changes.patch', '.smc/model-ci.mjs', '.smc/definition-apply.mjs', '.smc/fingerprint.mjs']) assert.ok(names.includes(expected), `${expected} is in the bundle: ${names.join(', ')}`);
  const changeSet = JSON.parse(strFromU8(files['change-set.json']));
  assert.equal(changeSet.base.fingerprint, bundle.baseFingerprint);
  assert.equal(changeSet.changes.length, 2);
  assert.deepEqual(changeSet.model, { workspaceId: WORKSPACE, modelId: MODEL, displayName: 'Test model' });
  const proposedFolder = names.find((name) => name.startsWith('proposed/') && name.endsWith('definition/tables/Sales.tmdl'));
  assert.match(strFromU8(files[proposedFolder]), /summarizeBy: none/);
  assert.match(strFromU8(files[proposedFolder]), /\/\/\/ Total sales amount/);
  const baselineFolder = names.find((name) => name.startsWith('baseline/') && name.endsWith('definition/tables/Sales.tmdl'));
  assert.equal(strFromU8(files[baselineFolder]), SALES);
  assert.equal(strFromU8(files[names.find((name) => name.startsWith('proposed/') && name.endsWith('Copilot/Instructions/instructions.md'))]), FILES['Copilot/Instructions/instructions.md'], 'untouched parts are carried over unchanged');
  assert.equal(model.updates.length, 0, 'exporting never writes to the model');
  assert.equal(body.state.backups[0].reason, 'export');
  const change = body.state.changes[0];
  assert.deepEqual([change.kind, change.outcome], ['export', 'info']);
  assert.match(change.detail, /^items:i13,i09$/);
  assert.equal(rows.ModelChange[0].fingerprintAfter.length, 64);
  assert.equal(rows.ModelChange[0].fingerprintBefore, bundle.baseFingerprint);
});

test('an export refuses what cannot be exported: nothing chosen, drift, stale proposals and edits that are never made automatically', async () => {
  const { ctx, runId, addFinding } = await reviewed();
  addFinding('i05', 'warn', true);
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  await assert.rejects(improveExport(ctx, runId, [], token), /None of the selected proposals can be exported/);
  await assert.rejects(improveExport(ctx, runId, ['gone'], token), /The proposal no longer exists/);
  await assert.rejects(improveExport(ctx, runId, 'x', token), /Choose the proposals/);
  assert.equal(model.updates.length, 0);
  model.files.set('definition/tables/Sales.tmdl', `${SALES}\n// someone else was here\n`);
  await assert.rejects(improveExport(ctx, runId, [selection(proposal)], token), /The model in Fabric changed since this review/);
  const blocked = await proposeEdit(ctx, runId, 'i09', [retarget(), finish()]);
  model.files = new Map(Object.entries(FILES));
  await assert.rejects(improveExport(ctx, runId, [selection(blocked)], token), /never makes automatically/);
});

test('proposals that change the same lines do not stop each other: the ones that fit go in, in the order chosen, and the rest is left for the next round with its reason', async () => {
  const { ctx, runId, addFinding } = await reviewed();
  addFinding('i05', 'warn', true);
  const first = await proposeEdit(ctx, runId, 'i13', [noSum(), finish('Stops summing IDs')]);
  const overlapping = await proposeEdit(ctx, runId, 'i05', [retypeId(), finish('Retypes the ID')]);
  const apart = await proposeEdit(ctx, runId, 'i09', [describe(), finish('Describes the measure')]);
  const all = [selection(first), selection(overlapping), selection(apart)];

  // An export names what it left out and why, instead of refusing the whole choice.
  const exported = JSON.parse(await improveExport(ctx, runId, all, token)).export;
  assert.deepEqual(exported.included, [first.proposalId, apart.proposalId]);
  assert.deepEqual(exported.skipped.map((entry) => entry.proposalId), [overlapping.proposalId]);
  assert.match(exported.skipped[0].reason, /^It changes lines that "[^"]+" also change, so it cannot go in together with it\. It is left for the next round: propose it again once that change has gone through\.$/);
  assert.equal(model.updates.length, 0, 'exporting writes nothing');

  // An apply writes the ones that fit, says so in its record, and keeps the proposal that was left out for the next round.
  const started = JSON.parse(await improveApply(ctx, runId, all, 'Test model', token)).state;
  const body = await drive(ctx, runId, started.operation.id);
  assert.deepEqual([body.state.operation.state, body.state.operation.ok, model.updates.length], ['done', true, 1]);
  const written = model.files.get('definition/tables/Sales.tmdl');
  assert.match(written, /summarizeBy: none[\s\S]*\/\/\/ Total sales amount/, 'the two that fit are in the model');
  assert.doesNotMatch(written, /dataType: string/, 'the one that overlaps is not');
  const applied = body.state.changes.find((entry) => entry.kind === 'apply');
  assert.equal(applied.summary, 'Applied 2 proposals; 1 that changes the same lines was left for the next round');
  assert.match(applied.detail, /^items:i13,i09$/);
  assert.deepEqual(body.state.proposals.map((proposal) => proposal.id), [overlapping.proposalId], 'what was left out stays in the list, to be proposed again');
  assert.equal(body.state.proposals[0].stale, true, 'and it is out of date now that the model changed');
});

test('two proposals that set the same property through the same text do not state it twice: the second is left for the next round', async () => {
  const { ctx, runId, addFinding } = await reviewed();
  addFinding('i02', 'warn', true);
  addFinding('i06', 'warn', true);
  const hideId = () => edit('column ID\n\t\tdataType: int64\n', 'column ID\n\t\tdataType: int64\n\t\tisHidden\n');
  const first = await proposeEdit(ctx, runId, 'i02', [hideId(), finish('Hides the ID')]);
  const again = await proposeEdit(ctx, runId, 'i06', [hideId(), finish('Hides the unused ID')]);
  const exported = JSON.parse(await improveExport(ctx, runId, [selection(first), selection(again)], token)).export;
  assert.deepEqual(exported.included, [first.proposalId]);
  assert.match(exported.skipped[0].reason, /^It changes lines that "[^"]+" also change, so it cannot go in together with it\./);
  assert.deepEqual(duplicatedProperties(['table T', '\tcolumn A', '\t\tisHidden', '\t\tdataType: int64', '\t\tisHidden', '\tcolumn B', '\t\tisHidden', ''].join('\n')), ['column A: isHidden']);
  assert.deepEqual(duplicatedProperties(SALES), []);
});

test('applying is refused unless the deployment allows it, the model name is typed and the proposals are current', async () => {
  const off = await reviewed({ writes: null });
  const offProposal = await proposeEdit(off.ctx, off.runId, 'i13', [noSum(), finish()]);
  await assert.rejects(improveApply(off.ctx, off.runId, [selection(offProposal)], 'Test model', token), /switched off for this deployment/);
  await assert.rejects(improveRestore(off.ctx, off.runId, 'x', 'Test model', token), /switched off for this deployment/);
  await assert.rejects(improveAdvance(off.ctx, off.runId, 'x', token), /switched off for this deployment/);
  const { ctx, runId } = await reviewed();
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const drafted = await proposeEdit(ctx, runId, 'i30', [tool('propose_draft', draft)]);
  const blocked = await proposeEdit(ctx, runId, 'i09', [retarget(), finish()]);
  await assert.rejects(improveApply(ctx, runId, [selection(proposal)], 'test model', token), /Type the exact name of the model/);
  await assert.rejects(improveApply(ctx, runId, [selection(proposal)], '', token), /Type the exact name of the model/);
  await assert.rejects(improveApply(ctx, runId, [], 'Test model', token), /Choose at least one proposal/);
  await assert.rejects(improveApply(ctx, runId, [selection(drafted)], 'Test model', token), /draft for you to paste/);
  await assert.rejects(improveApply(ctx, runId, [selection(blocked)], 'Test model', token), /never makes automatically/);
  await assert.rejects(improveApply(ctx, runId, ['gone'], 'Test model', token), /no longer exists/);
  model.files.set('definition/tables/Sales.tmdl', `${SALES}\n// changed\n`);
  await assert.rejects(improveApply(ctx, runId, [selection(proposal)], 'Test model', token), /The model in Fabric changed since this review/);
  assert.equal(model.updates.length, 0, 'nothing was written by any refused request');
  assert.deepEqual(await listBackups(ctx, runId), [], 'and no backup was made for one');
});

test('applying backs the live model up first, writes only the changed part, verifies it and re-baselines the review', async () => {
  const { ctx, runId, rows } = await reviewed();
  const first = await proposeEdit(ctx, runId, 'i13', [noSum(), finish('Stops summing IDs')]);
  const second = await proposeEdit(ctx, runId, 'i09', [describe(), finish('Describes the measure')]);
  rows.ReviewSignoff.push({ id: deterministicId(`signoff:${runId}:i13`), owner_id: 'test-owner', runId, itemId: 'i13', done: true, statusAtSignoff: 'warn', findingUpdatedAt: new Date(), updatedAt: new Date() });
  rows.ReviewRun[0].status = 'complete';
  const original = new Map(model.files);
  const started = JSON.parse(await improveApply(ctx, runId, [selection(first), selection(second)], 'Test model', token)).state;
  assert.equal(started.operation.kind, 'apply');
  assert.equal(started.operation.done, false);
  assert.equal(model.updates.length, 0, 'starting an operation writes nothing');
  await assert.rejects(improveApply(ctx, runId, [selection(first)], 'Test model', token), /Another change is still in progress/);
  const body = await drive(ctx, runId, started.operation.id);
  assert.deepEqual([body.state.operation.state, body.state.operation.ok, body.state.operation.done], ['done', true, true]);
  assert.equal(body.state.operation.verification.ok, true);
  assert.deepEqual(body.state.operation.verification.changedPaths, ['definition/tables/Sales.tmdl']);
  assert.deepEqual(model.updates.length, 1);
  assert.match(model.files.get('definition/tables/Sales.tmdl'), /summarizeBy: none[\s\S]*\/\/\/ Total sales amount/);
  for (const [path, text] of original) if (path !== 'definition/tables/Sales.tmdl') assert.equal(model.files.get(path), text, `${path} is byte-identical`);
  assert.equal(body.state.backups.length, 1);
  assert.deepEqual([body.state.backups[0].reason, body.state.backups[0].pristine, body.state.backups[0].fingerprint], ['before-apply', true, fingerprintOf(original)]);
  assert.deepEqual(body.state.proposals, [], 'applied proposals are gone');
  assert.deepEqual(body.state.changes.map((entry) => [entry.kind, entry.outcome]), [['apply', 'succeeded']]);
  assert.match(body.state.changes[0].detail, /^items:i13,i09$/);
  assert.equal(body.state.changes[0].backupId, body.state.backups[0].id);
  const snapshot = await loadSnapshot(ctx, runId);
  assert.equal(fingerprintFiles(snapshot.files), fingerprintParts(partsOf(model.files)), 'the review now describes the model as it is');
  const results = body.review.results;
  for (const itemId of ['i13', 'i09']) assert.deepEqual([results.find((row) => row.itemId === itemId).status, results.find((row) => row.itemId === itemId).headline], ['error', 'The model changed. Run this check again.']);
  assert.equal(results.find((row) => row.itemId === 'i30').status, 'fail', 'checks about other things keep their result');
  assert.equal(rows.ReviewSignoff[0].done, false, 'a sign-off made on the old verdict is withdrawn');
  assert.equal(rows.ReviewRun[0].status, 'ready', 'the executive summary no longer describes the model');
  assert.equal(body.state.plan.some((item) => ['i13', 'i09'].includes(item.itemId)), false, 'findings to be re-run are not in the plan');
  const repeated = JSON.parse(await improveAdvance(ctx, runId, started.operation.id, token));
  assert.equal(repeated.state.operation.done, true, 'asking again after the end only reports it');
  assert.equal(model.updates.length, 1);
  assert.equal(rows.ModelChange.length, 1);
  assert.equal(JSON.parse(await reviewState(ctx, runId)).results.find((row) => row.itemId === 'i13').status, 'error');
});

test('a change that Fabric rejects leaves the model untouched and says so', async () => {
  const { ctx, runId } = await reviewed();
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const original = new Map(model.files);
  nextUpdate = ['reject'];
  const started = JSON.parse(await improveApply(ctx, runId, [selection(proposal)], 'Test model', token)).state;
  const body = await drive(ctx, runId, started.operation.id);
  assert.deepEqual([body.state.operation.state, body.state.operation.ok], ['failed', false]);
  assert.match(body.state.operation.message, /./);
  assert.deepEqual(model.files, original);
  assert.equal(body.review, undefined);
  assert.deepEqual(body.state.changes.map((entry) => [entry.kind, entry.outcome]), [['apply', 'failed']]);
  assert.equal(body.state.proposals.length, 1, 'the proposal stays so the change can be tried again');
  assert.equal((await stateOf(ctx, runId)).plan.find((item) => item.itemId === 'i13').status, 'warn');
  const snapshot = await loadSnapshot(ctx, runId);
  assert.equal(fingerprintFiles(snapshot.files), fingerprintOf(original), 'the review is unchanged');
});

test('an update that silently changes another part is detected and rolled back to the backup', async () => {
  const { ctx, runId, rows } = await reviewed();
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const original = new Map(model.files);
  nextUpdate = ['corrupt', 'apply'];
  const started = JSON.parse(await improveApply(ctx, runId, [selection(proposal)], 'Test model', token)).state;
  const body = await drive(ctx, runId, started.operation.id);
  assert.deepEqual([body.state.operation.state, body.state.operation.ok], ['failed', false]);
  assert.match(body.state.operation.message, /rolled back/i);
  assert.deepEqual(model.files, original, 'the model is exactly what it was');
  assert.equal(model.updates.length, 2, 'the change, then the recovery');
  assert.deepEqual(body.state.changes.map((entry) => [entry.kind, entry.outcome]), [['apply', 'rolled_back']]);
  assert.equal(rows.ReviewFinding.find((row) => row.itemId === 'i13').status, 'warn', 'the review is untouched');
  assert.equal(body.state.backups[0].reason, 'before-apply');
});

/** Power BI's answer to a query: rows, or the engine's refusal (which the REST API sends with HTTP 200). */
const queryRows = (rows) => new Response(JSON.stringify({ results: [{ tables: [{ rows }] }] }));
const queryError = (message) => new Response(JSON.stringify({ results: [{ tables: [{ rows: [] }], error: { code: 'QueryUserError', message } }] }));
const INVALID_TOTAL = { '[Table]': 'Sales', '[Name]': 'Total Sales', '[State]': 'InvalidExpression' };

test('Fabric accepts DAX that cannot be bound: a measure left invalid rolls the change back, with the reason the engine gives', async () => {
  const { ctx, runId, addFinding } = await reviewed();
  addFinding('i58', 'warn', true);
  const proposal = await proposeEdit(ctx, runId, 'i58', [rewriteDax(), finish('Rewrites the measure')]);
  const original = new Map(model.files);
  const asked = [];
  // Valid before the change, invalid once it is in, valid again after the rollback.
  powerBiQuery = (query) => {
    asked.push(query);
    if (query.includes('INFO.VIEW.MEASURES')) return queryRows(model.updates.length === 1 ? [INVALID_TOTAL] : []);
    return queryError("MdxScript(Model) (1, 5) Column '<oii>Amount</oii>' in table '<oii>Sales</oii>' cannot be found or may not be used in this expression.");
  };
  const started = JSON.parse(await improveApply(ctx, runId, [selection(proposal)], 'Test model', token)).state;
  assert.deepEqual((await loadOperation(ctx, runId)).invalidMeasuresBefore, [], 'every measure was valid before the change, which is known');
  const body = await drive(ctx, runId, started.operation.id);
  assert.deepEqual([body.state.operation.state, body.state.operation.ok], ['failed', false]);
  assert.match(body.state.operation.message, /rolled back/);
  assert.match(body.state.operation.message, /'Sales'\[Total Sales\] is not valid in Fabric after the change \(InvalidExpression\): Column 'Amount' in table 'Sales' cannot be found or may not be used in this expression\.$/);
  assert.deepEqual(model.files, original, 'the model is what it was');
  assert.equal(model.updates.length, 2, 'the change, then the rollback');
  assert.deepEqual(body.state.changes.map((entry) => [entry.kind, entry.outcome]), [['apply', 'rolled_back']]);
  assert.match(body.state.changes[0].detail, /'Sales'\[Total Sales\] is not valid in Fabric/);
  assert.equal(body.state.proposals.length, 1, 'the proposal stays, to be made again');
  assert.deepEqual(asked.map((query) => (query.includes('INFO.VIEW.MEASURES') ? 'states' : query)), ['states', 'states', 'EVALUATE ROW("value", \'Sales\'[Total Sales])']);
});

test('an apply whose measures are valid says so, and an apply whose measures could not be checked says that, never that they passed', async () => {
  const { ctx, runId, addFinding } = await reviewed();
  addFinding('i58', 'warn', true);
  const dax = await proposeEdit(ctx, runId, 'i58', [rewriteDax(), finish('Rewrites the measure')]);
  // An older measure that is broken stays broken, and is not blamed on the change.
  powerBiQuery = (query) => (query.includes('INFO.VIEW.MEASURES') ? queryRows([{ '[Table]': 'Sales', '[Name]': 'Old', '[State]': 'InvalidExpression' }]) : queryError('not asked'));
  const applied = await drive(ctx, runId, JSON.parse(await improveApply(ctx, runId, [selection(dax)], 'Test model', token)).state.operation.id);
  assert.equal(applied.state.operation.ok, true);
  assert.match(applied.state.operation.message, /^The model was updated and checked: .* The measure that the change made or changed is valid in Fabric, and no other measure became invalid\. 1 measure was already not valid before the change: 'Sales'\[Old\]\.$/);
  powerBiQuery = undefined;
  const summarize = await proposeEdit(ctx, runId, 'i13', [noSum(), finish('Stops summing IDs')]);
  const unchecked = await drive(ctx, runId, JSON.parse(await improveApply(ctx, runId, [selection(summarize)], 'Test model', token)).state.operation.id);
  assert.equal(unchecked.state.operation.ok, true, 'a check that cannot run does not undo a change that was verified file by file');
  assert.equal((await loadOperation(ctx, runId)).invalidMeasuresBefore, undefined, 'the states before it are not known');
  assert.match(unchecked.state.operation.message, /The measures were not checked after the change: their states could not be read \(Power BI returned an invalid query result\)\. Open the model to see that its measures still work\.$/);
  assert.doesNotMatch(unchecked.state.operation.message, /valid in Fabric/);
});

test('a backup can be restored: the model is byte-identical again and the checks about what was undone are to be run again', async () => {
  const { ctx, runId } = await reviewed();
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const original = new Map(model.files);
  const applied = await drive(ctx, runId, JSON.parse(await improveApply(ctx, runId, [selection(proposal)], 'Test model', token)).state.operation.id);
  assert.notDeepEqual(model.files, original);
  const backupId = applied.state.backups[0].id;
  await assert.rejects(improveRestore(ctx, runId, backupId, 'wrong name', token), /Type the exact name/);
  await assert.rejects(improveRestore(ctx, runId, 'unknown', 'Test model', token), /was not found for this review/);
  const started = JSON.parse(await improveRestore(ctx, runId, backupId, 'Test model', token)).state;
  assert.equal(started.operation.kind, 'restore');
  const body = await drive(ctx, runId, started.operation.id);
  assert.deepEqual([body.state.operation.state, body.state.operation.ok], ['done', true]);
  assert.deepEqual(model.files, original);
  assert.equal(body.state.backups.length, 2);
  assert.deepEqual(body.state.backups.map((entry) => entry.reason).sort(), ['before-apply', 'before-restore']);
  assert.deepEqual(body.state.changes.map((entry) => [entry.kind, entry.outcome]), [['restore', 'succeeded'], ['apply', 'succeeded']]);
  const snapshot = await loadSnapshot(ctx, runId);
  assert.equal(fingerprintFiles(snapshot.files), fingerprintOf(original));
  assert.equal(body.review.results.find((row) => row.itemId === 'i13').status, 'error');
});

test('a restore marks the checks of every change it undoes, even when they were run again after that change', async () => {
  const { ctx, runId, rows } = await reviewed();
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const applied = await drive(ctx, runId, JSON.parse(await improveApply(ctx, runId, [selection(proposal)], 'Test model', token)).state.operation.id);
  const backupId = applied.state.backups[0].id;
  // The check is run again on the changed model and passes: that result describes a model that the restore is about to undo.
  Object.assign(rows.ReviewFinding.find((row) => row.itemId === 'i13'), { status: 'pass', headline: 'All good', fixable: false });
  assert.equal(JSON.parse(await reviewState(ctx, runId)).results.find((row) => row.itemId === 'i13').status, 'pass');
  const restoring = JSON.parse(await improveRestore(ctx, runId, backupId, 'Test model', token)).state;
  const body = await drive(ctx, runId, restoring.operation.id);
  assert.equal(body.state.operation.ok, true);
  assert.equal(body.review.results.find((row) => row.itemId === 'i13').status, 'error', 'the pass of the changed model no longer counts');
  assert.equal(body.state.changes.find((entry) => entry.kind === 'restore').detail, 'items:i13');
});

test('an apply marks the other checks it can move to be run again, and a restore marks every check that ran since its backup', async () => {
  const { ctx, runId, rows, addFinding } = await reviewed();
  addFinding('i58', 'warn', true);
  addFinding('i69', 'pass', false, 'Total Sales adds up under every slicer');
  addFinding('i71', 'pass', false, 'Every generated query runs');
  for (const row of rows.ReviewFinding) row.updatedAt = new Date(Date.now() - 60_000);
  const dax = await proposeEdit(ctx, runId, 'i58', [rewriteDax(), finish('Rewrites the measure')]);
  powerBiQuery = (query) => (query.includes('INFO.VIEW.MEASURES') ? queryRows([]) : queryError('not asked'));
  const applied = await drive(ctx, runId, JSON.parse(await improveApply(ctx, runId, [selection(dax)], 'Test model', token)).state.operation.id);
  assert.equal(applied.state.operation.ok, true);
  const status = (body, itemId) => body.review.results.find((row) => row.itemId === itemId).status;
  assert.deepEqual(['i58', 'i69', 'i71'].map((itemId) => status(applied, itemId)), ['error', 'error', 'pass'], 'the pass that names the rewritten measure is to be run again; the other stands');
  assert.equal(applied.state.changes[0].detail, 'items:i58,i69');
  // The key-measures check of the sample sales model kept a verdict of the changed model after a restore (2026-12-06): here i71 runs again on the changed
  // model, so its pass describes a model that the restore undoes, while i01 ran before the backup, on the model the restore puts back.
  const backupId = applied.state.backups[0].id;
  Object.assign(rows.ReviewFinding.find((row) => row.itemId === 'i71'), { status: 'pass', headline: 'Every generated query runs', updatedAt: new Date(Date.now() + 1_000) });
  const restored = await drive(ctx, runId, JSON.parse(await improveRestore(ctx, runId, backupId, 'Test model', token)).state.operation.id);
  assert.equal(restored.state.operation.ok, true);
  assert.deepEqual(['i58', 'i69', 'i71', 'i01'].map((itemId) => status(restored, itemId)), ['error', 'error', 'error', 'pass']);
  assert.equal(restored.state.changes.find((entry) => entry.kind === 'restore').detail, 'items:i58,i69,i71');
});

test('after an apply the review describes the model as Fabric stored it, so the next proposal, export and reload work without a new review', async () => {
  const { ctx, runId } = await reviewed();
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  nextUpdate = ['canonical'];
  const applied = await drive(ctx, runId, JSON.parse(await improveApply(ctx, runId, [selection(proposal)], 'Test model', token)).state.operation.id);
  assert.equal(applied.state.operation.ok, true, 'a difference that Fabric makes is accepted');
  assert.match(model.files.get('definition/tables/Sales.tmdl'), /\n\n$/, 'Fabric kept its own form');
  assert.equal(fingerprintFiles((await loadSnapshot(ctx, runId)).files), fingerprintParts(partsOf(model.files)), 'the review holds what Fabric holds, not the text that was sent');
  assert.equal(JSON.parse(await improveReload(ctx, runId, token)).matched, 'unchanged');
  const again = await proposeEdit(ctx, runId, 'i09', [describe(), finish('Describes the measure')]);
  const exported = JSON.parse(await improveExport(ctx, runId, [selection(again)], token));
  assert.ok(exported.export.files > 0, 'the next change is not refused with "the model changed since this review"');
});

test('reloading matches an exported change that Fabric stored in its own form, and still refuses another change', async () => {
  const { ctx, runId } = await reviewed();
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const exported = JSON.parse(await improveExport(ctx, runId, [selection(proposal)], token));
  const files = unzipSync(Buffer.from(exported.export.zip, 'base64'));
  const proposedName = Object.keys(files).find((name) => name.startsWith('proposed/') && name.endsWith('definition/tables/Sales.tmdl'));
  // The pipeline applied it, and Fabric wrote it with Windows line endings and a final blank line.
  model.files.set('definition/tables/Sales.tmdl', `${strFromU8(files[proposedName]).replace(/\n/g, '\r\n')}\r\n`);
  const reloaded = JSON.parse(await improveReload(ctx, runId, token));
  assert.equal(reloaded.matched, 'expected');
  assert.equal(fingerprintFiles((await loadSnapshot(ctx, runId)).files), fingerprintParts(partsOf(model.files)));
});

test('a proposal with more edits than one proposal can hold exactly is refused when it is made, not applied in part', async () => {
  const lines = (count) => Array.from({ length: count + 1 }, (_, index) => `\t/// v${index}`).join('\n');
  model.files.set('definition/tables/Notes.tmdl', `table Notes\n${lines(0)}\n\tcolumn Note\n\t\tdataType: string\n`);
  const { ctx, runId } = await reviewed();
  const chain = (count) => Array.from({ length: count }, (_, index) => edit(`/// v${index}`, `/// v${index + 1}`, 'definition/tables/Notes.tmdl'));
  const refused = await proposeEdit(ctx, runId, 'i09', [...chain(501), finish('Many edits')]);
  const proposal = refused.state.proposals.find((entry) => entry.id === refused.proposalId);
  assert.match(proposal.noChange, /501 separate edits, more than the 500 that one proposal can hold exactly/);
  assert.deepEqual(proposal.ops, []);
  assert.equal(model.updates.length, 0);
  const allowed = await proposeEdit(ctx, runId, 'i09', [...chain(500), finish('Many edits')]);
  assert.equal(allowed.state.proposals.find((entry) => entry.id === allowed.proposalId).noChange, undefined, 'exactly 500 is kept whole');
});

test('a second call for an operation that another call is advancing waits, and takes over when that call died', async () => {
  const { ctx, runId, rows } = await reviewed();
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const started = JSON.parse(await improveApply(ctx, runId, [selection(proposal)], 'Test model', token)).state;
  const stored = await loadOperation(ctx, runId);
  await saveOperation(ctx, runId, { ...stored, lease: { id: 'another-call', until: Date.now() + 100_000 } });
  const waiting = JSON.parse(await improveAdvance(ctx, runId, started.operation.id, token));
  assert.equal(waiting.state.operation.done, false);
  assert.equal(model.updates.length, 0, 'the step is not run twice');
  assert.equal(rows.ModelBackup?.length ?? 0, 0, 'no second backup either');
  assert.equal((await loadOperation(ctx, runId)).lease.id, 'another-call', 'the lease of the other call is left alone');
  // That call died: its lease runs out.
  hooks.now = () => Date.now() + 1_000_000;
  const body = await drive(ctx, runId, started.operation.id);
  hooks.now = undefined;
  assert.equal(body.state.operation.ok, true);
  assert.equal(model.updates.length, 1);
  assert.equal((await loadOperation(ctx, runId)).lease, undefined, 'a finished operation holds no lease');
  assert.equal(rows.ModelChange.length, 1);
});

test('a call that fails frees the operation for the next call', async () => {
  const { ctx, runId } = await reviewed();
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const started = JSON.parse(await improveApply(ctx, runId, [selection(proposal)], 'Test model', token)).state;
  const { writeArtifact: write } = await import('../dist/store.js');
  await write(ctx, runId, `improve-target-${started.operation.id}`, 'damaged');
  await assert.rejects(improveAdvance(ctx, runId, started.operation.id, token), /./);
  assert.equal((await loadOperation(ctx, runId)).lease, undefined, 'the failed call let go of the operation');
});

test('a restore of a backup of another model is refused', async () => {
  const { ctx, runId } = await reviewed();
  const made = JSON.parse(await improveBackup(ctx, runId, token));
  const { readArtifact: read, writeArtifact: write } = await import('../dist/store.js');
  const { unpackBackup, packBackup, makeBackup, backupToParts } = await import('../dist/core/definition-apply.js');
  const pkg = unpackBackup(await read(ctx, runId, `backup-${made.backupId}`));
  const foreign = makeBackup(backupToParts(pkg), { workspaceId: WORKSPACE, modelId: '00000000-0000-0000-0000-0000000000ff', displayName: 'Other', reason: 'manual', createdAt: new Date().toISOString() });
  await write(ctx, runId, `backup-${made.backupId}`, packBackup(foreign));
  await assert.rejects(improveRestore(ctx, runId, made.backupId, 'Test model', token), /belongs to a different model/);
  await write(ctx, runId, `backup-${made.backupId}`, 'not a backup');
  await assert.rejects(improveRestore(ctx, runId, made.backupId, 'Test model', token), /cannot be used/);
  assert.equal(model.updates.length, 0);
});

test('an operation can only be advanced by the account that started the review, and only if it exists', async () => {
  const { ctx, runId } = await reviewed();
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const started = JSON.parse(await improveApply(ctx, runId, [selection(proposal)], 'Test model', token)).state;
  await assert.rejects(improveAdvance(ctx, runId, started.operation.id, userToken({ oid: '99999999-9999-4999-8999-999999999999' })), /different Microsoft account/);
  await assert.rejects(improveAdvance(ctx, runId, 'another-operation', token), /was not found for this review/);
  assert.equal(model.updates.length, 0);
  const { ctx: other, runId: otherRun } = await reviewed();
  await assert.rejects(improveAdvance(other, otherRun, started.operation.id, token), /was not found for this review/);
});

test('an operation that is cut short continues where it was, and finishes only once its outcome is saved', async () => {
  const { ctx, runId, rows } = await reviewed();
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const started = JSON.parse(await improveApply(ctx, runId, [selection(proposal)], 'Test model', token)).state;
  let time = 1_000_000;
  hooks.now = () => time;
  // The first advance has no time at all, so it only reports where it is; the page asks again.
  hooks.now = () => { time += 200_000; return time; };
  const first = JSON.parse(await improveAdvance(ctx, runId, started.operation.id, token));
  assert.equal(first.state.operation.done, false);
  assert.equal(rows.ModelChange.length, 0);
  hooks.now = undefined;
  const body = await drive(ctx, runId, started.operation.id);
  assert.equal(body.state.operation.ok, true);
  assert.equal(rows.ModelChange.length, 1);
});

test('reloading after the exported change was applied by another process matches it, re-baselines and marks the checks to be run again', async () => {
  const { ctx, runId, rows } = await reviewed();
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const unchanged = JSON.parse(await improveReload(ctx, runId, token));
  assert.equal(unchanged.matched, 'unchanged');
  assert.match(unchanged.message, /same as the one that was reviewed/);
  const exported = JSON.parse(await improveExport(ctx, runId, [selection(proposal)], token));
  const files = unzipSync(Buffer.from(exported.export.zip, 'base64'));
  const proposedName = Object.keys(files).find((name) => name.startsWith('proposed/') && name.endsWith('definition/tables/Sales.tmdl'));
  assert.equal((JSON.parse(await improveReload(ctx, runId, token))).matched, 'unchanged', 'nothing happened to the model yet');
  model.files.set('definition/tables/Sales.tmdl', strFromU8(files[proposedName]));
  const reloaded = JSON.parse(await improveReload(ctx, runId, token));
  assert.equal(reloaded.matched, 'expected');
  assert.match(reloaded.message, /1 check need to be run again/);
  assert.equal(reloaded.review.results.find((row) => row.itemId === 'i13').status, 'error');
  assert.deepEqual(reloaded.state.proposals, []);
  assert.deepEqual(reloaded.state.changes.map((entry) => entry.kind).sort(), ['export', 'reload']);
  assert.equal(fingerprintFiles((await loadSnapshot(ctx, runId)).files), fingerprintParts(partsOf(model.files)));
  assert.equal((JSON.parse(await improveReload(ctx, runId, token))).matched, 'unchanged');
  assert.equal(rows.ModelChange.length, 2);
});

test('reloading a model that was changed by something else does not pretend the checks still describe it', async () => {
  const { ctx, runId } = await reviewed();
  model.files.set('definition/tables/Sales.tmdl', `${SALES}\n\tcolumn Region\n\t\tdataType: string\n`);
  const before = await loadSnapshot(ctx, runId);
  const reloaded = JSON.parse(await improveReload(ctx, runId, token));
  assert.equal(reloaded.matched, 'different');
  assert.match(reloaded.message, /Load the model again to start a new review/);
  assert.match(reloaded.message, /definition\/tables\/Sales\.tmdl/, 'it names what changed');
  assert.deepEqual([...(await loadSnapshot(ctx, runId)).files], [...before.files], 'the review keeps describing what it reviewed');
  assert.equal(reloaded.review.results.find((row) => row.itemId === 'i13').status, 'warn');
  model.failReads = true;
  await assert.rejects(improveReload(ctx, runId, token), /./);
});

test('reloading adopts AI instructions saved in Prep data for AI, and marks only the checks that read them to be run again', async () => {
  const { ctx, runId, rows } = await reviewed();
  // Power BI saved the pasted draft, noted the Copilot tooling experience in model.tmdl and turned Q&A off.
  model.files.set('Copilot/Instructions/instructions.md', 'Use [Total Sales] for revenue.\nNet sales means [Total Sales].\n');
  model.files.set('definition/model.tmdl', 'model Model\n\tculture: en-US\n\tannotation PBI_ProTooling = ["CopilotTooling_PrepDataForAI"]\n\nref table Sales\n');
  model.files.set('definition.pbism', '{"version":"4.0","settings":{"qnaEnabled":false}}\n');
  const reloaded = JSON.parse(await improveReload(ctx, runId, token));
  assert.equal(reloaded.matched, 'prep');
  assert.deepEqual(reloaded.items, ['i30', 'i78']);
  assert.match(reloaded.message, /Prep data for AI or the synonyms changed in Power BI \(Copilot\/Instructions\/instructions\.md\)\. Power BI also wrote its own markers in 2 other files \(lineage tags, the tooling annotation\), which change nothing the model answers\. The review now reads them\. 2 checks that read them need to be run again\./);
  const status = (itemId) => reloaded.review.results.find((row) => row.itemId === itemId).status;
  assert.deepEqual(['i30', 'i78'].map(status), ['error', 'error']);
  assert.deepEqual(['i01', 'i04', 'i09', 'i13'].map(status), ['pass', 'warn', 'warn', 'warn'], 'the AI scope did not change, so the checks of the model keep their result');
  assert.match((await loadSnapshot(ctx, runId)).files.get('Copilot/Instructions/instructions.md'), /Net sales means/);
  assert.equal(fingerprintFiles((await loadSnapshot(ctx, runId)).files), fingerprintParts(partsOf(model.files)));
  assert.deepEqual(reloaded.state.changes.map((entry) => [entry.kind, entry.summary]), [['reload', 'Reloaded the model after a change in Prep data for AI or the synonyms']]);
  assert.equal(rows.ModelChange.length, 1);
  assert.equal(JSON.parse(await improveReload(ctx, runId, token)).matched, 'unchanged');
  assert.equal(model.updates.length, 0, 'nothing is written to the model');
});

test('a change of the AI data schema that changes what the AI can use also marks the checks that judge the model in that scope', async () => {
  const { ctx, runId } = await reviewed();
  model.files.set('Copilot/schema.json', JSON.stringify({ tables: [{ name: 'Sales', visibility: 'Visible', columns: [{ name: 'ID', visibility: 'Hidden' }], measures: [] }] }));
  const reloaded = JSON.parse(await improveReload(ctx, runId, token));
  assert.equal(reloaded.matched, 'prep');
  assert.deepEqual(reloaded.items, ['i01', 'i04', 'i09', 'i13', 'i30', 'i78']);
});

test('AI instructions saved in Prep data for AI also mark the checks whose findings an instruction can settle: the questions answered badly and the date a question picks', async () => {
  const { ctx, runId, addFinding } = await reviewed();
  addFinding('i75', 'warn', true, 'A regional question has two answers');
  addFinding('i72', 'warn', true, 'A question picks a date field by guessing');
  addFinding('i57', 'pass', false);
  model.files.set('Copilot/Instructions/instructions.md', 'When a question says region without a field, ask which region is meant.\n');
  const reloaded = JSON.parse(await improveReload(ctx, runId, token));
  assert.equal(reloaded.matched, 'prep');
  assert.deepEqual(reloaded.items, ['i30', 'i72', 'i75', 'i78'], 'a check of the measures is not marked: no instruction settles its finding');
});

test('a model that Fabric only stored in its own form is adopted without marking any check', async () => {
  const { ctx, runId } = await reviewed();
  model.files.set('definition/tables/Sales.tmdl', `${SALES.replace(/\n/g, '\r\n')}\r\n`);
  const reloaded = JSON.parse(await improveReload(ctx, runId, token));
  assert.equal(reloaded.matched, 'unchanged');
  assert.deepEqual(reloaded.items, []);
  assert.equal(reloaded.review.results.find((row) => row.itemId === 'i30').status, 'fail');
  assert.equal(fingerprintFiles((await loadSnapshot(ctx, runId)).files), fingerprintParts(partsOf(model.files)), 'a later apply is not refused because of the form');
});

/** What Prep data for AI in the Power BI service writes when it saves: the linguistic schema of the culture, the tooling annotation and a reference to the culture. */
const culture = (instructions, visible = []) => [
  'cultureInfo en-US', '', '\tlinguisticMetadata =', '\t\t\t{',
  '\t\t\t  "Version": "4.2.0",',
  '\t\t\t  "Entities": {',
  '\t\t\t    "sale": { "Definition": { "Binding": { "ConceptualEntity": "Sales" } }, "State": "Generated", "Terms": [ { "sale": { "State": "Generated" } }, { "revenue line": { "State": "Authored" } } ] },',
  ...visible.map((column) => `\t\t\t    "sale.${column.toLowerCase()}": { "Definition": { "Binding": { "ConceptualEntity": "Sales", "ConceptualProperty": "${column}" } }, "State": "Generated", "Visibility": { "Value": "Visible", "State": "Authored" } },`),
  '\t\t\t    "sale.total_sales": { "Definition": { "Binding": { "ConceptualEntity": "Sales", "ConceptualProperty": "Total Sales" } }, "State": "Generated" }',
  '\t\t\t  },',
  `\t\t\t  "CustomInstructions": ${JSON.stringify(instructions)}`,
  '\t\t\t}', '\t\tcontentType: json', '',
].join('\n');
const savedInService = (instructions, visible) => {
  model.files.set('definition/cultures/en-US.tmdl', culture(instructions, visible));
  model.files.set('definition/model.tmdl', 'model Model\n\tculture: en-US\n\nannotation PBI_ProTooling = ["WebModelingEdit","CopilotTooling"]\n\nref table Sales\n\nref cultureInfo en-US\n');
};

test('reloading adopts what Prep data for AI saved in the Power BI service, with the lineage tags its editor added, and reads it in the review', async () => {
  // The model has no lineage tags yet: the editor of the Power BI service gives every object one when it saves.
  // ID is hidden in the model, so it is not in the AI scope until the AI data schema selects it.
  const untagged = SALES.split('\n').filter((line) => !line.includes('lineageTag')).join('\n').replace('\t\tsummarizeBy: sum\n\t\tsourceColumn: ID', '\t\tisHidden\n\t\tsummarizeBy: sum\n\t\tsourceColumn: ID');
  model.files.set('definition/tables/Sales.tmdl', untagged);
  model.files.delete('Copilot/Instructions/instructions.md');
  const { ctx, runId } = await reviewed();
  savedInService('Net sales means [Total Sales].\nUse the Date table for periods.', ['ID']);
  let tag = 0;
  model.files.set('definition/tables/Sales.tmdl', untagged.replace(/^(\t*)(table|column|measure) (.+)$/gm, (line, indent) => `${line}\n${indent}\tlineageTag: tag-${++tag}`));
  const reloaded = JSON.parse(await improveReload(ctx, runId, token));
  assert.equal(reloaded.matched, 'prep');
  assert.match(reloaded.message, /definition\/cultures\/en-US\.tmdl/);
  // ID was hidden from the AI and is now selected for it: the AI scope changed, so the checks that judge the model in that scope run again too.
  assert.deepEqual(reloaded.items, ['i01', 'i04', 'i09', 'i13', 'i30', 'i78']);
  const { readPrepForAi } = await import('../dist/prepForAi.js');
  const { buildAiContext } = await import('../dist/aiContext.js');
  const { files } = await loadSnapshot(ctx, runId);
  const config = readPrepForAi(files);
  assert.equal(config.instructions, 'Net sales means [Total Sales].\nUse the Date table for periods.');
  assert.deepEqual([config.instructionsSource, config.schemaSource], ['linguistic', 'linguistic']);
  const context = buildAiContext(files, { displayName: 'Test model' });
  assert.equal(context.schemaSaved, true);
  const sales = context.tables.find((table) => table.name === 'Sales');
  assert.deepEqual(sales.columns.map((column) => column.name), ['ID', 'Amount']);
  assert.deepEqual(sales.synonyms, ['revenue line'], 'an authored term is a synonym; a generated one is not');
});

test('reloading after AI instructions only were saved in the service marks the Prep for AI checks, not the checks of the model', async () => {
  model.files.delete('Copilot/Instructions/instructions.md');
  const { ctx, runId } = await reviewed();
  savedInService('Net sales means [Total Sales].');
  const reloaded = JSON.parse(await improveReload(ctx, runId, token));
  assert.equal(reloaded.matched, 'prep');
  assert.deepEqual(reloaded.items, ['i30', 'i78']);
});
test('a change in Prep data for AI together with another change is still refused', async () => {
  const { ctx, runId } = await reviewed();
  model.files.set('Copilot/Instructions/instructions.md', 'Something else.\n');
  model.files.set('definition/model.tmdl', 'model Model\n\tculture: de-DE\n\nref table Sales\n');
  const reloaded = JSON.parse(await improveReload(ctx, runId, token));
  assert.equal(reloaded.matched, 'different');
  assert.match(reloaded.message, /definition\/model\.tmdl/);
  assert.equal(reloaded.review.results.find((row) => row.itemId === 'i30').status, 'fail');
});

test('what the page receives never contains definition content or tokens', async () => {
  const { ctx, runId } = await reviewed();
  const proposal = await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  const started = JSON.parse(await improveApply(ctx, runId, [selection(proposal)], 'Test model', token)).state;
  const body = await drive(ctx, runId, started.operation.id);
  const text = JSON.stringify(body);
  assert.ok(!text.includes(token), 'the token is never echoed');
  assert.ok(!text.includes(base64(FILES['definition/model.tmdl'])), 'the operation carries no definition parts');
  assert.ok(!text.includes('targetParts'));
  for (const request of requests) assert.ok(!String(request.url).includes(token));
  const stored = await readArtifact(ctx, runId, 'improve-operation');
  assert.ok(!stored.includes('targetParts') && !stored.includes('payload'), 'the saved operation record holds no parts');
});

test('the improvement plan is read in two rounds of database calls however many proposals there are, so that a slow database costs two waits and not one for each read', async () => {
  const { ctx, runId } = await reviewed();
  await proposeEdit(ctx, runId, 'i09', [describe(), finish()]);
  await proposeEdit(ctx, runId, 'i13', [noSum(), finish()]);
  await proposeEdit(ctx, runId, 'i30', [tool('propose_draft', draft)]);
  const { slow, asked, answerRound } = slowDatabase(ctx);

  const state = improveState(slow, runId);
  // Round one: the review, the stored model, the findings, the list of proposals (the stored names that start like a proposal), the backups, the change log, the operation, the answers of the user and the reports that were read.
  await answerRound(9);
  assert.deepEqual(asked.filter((entry) => entry.startsWith('AgentArtifact:')).sort(), ['AgentArtifact:improve-context', 'AgentArtifact:improve-operation', 'AgentArtifact:improve-proposal-*', 'AgentArtifact:improve-report-usage', 'AgentArtifact:model-definition']);
  // Round two: the three proposals the list names, all at once.
  await answerRound(3);
  const body = JSON.parse(await state).state;
  assert.equal(body.proposals.length, 3);
  assert.deepEqual(body.plan.map((item) => item.itemId).sort(), ['i04', 'i09', 'i13', 'i30', 'i78']);
  assert.equal(asked.length, 12, 'no read is made twice');
  assert.equal(body.reports, undefined, 'a review whose reports were not read says nothing about them');
});

test('the stored model and the review are read together, and an unusable review is reported before anything about the stored model', async () => {
  const { ctx, runId, rows } = await reviewed();
  const { slow, answerRound } = slowDatabase(ctx);
  const loading = loadSnapshot(slow, runId);
  await answerRound(2);
  assert.equal((await loading).info.displayName, 'Test model');

  rows.ReviewRun[0].status = 'error';
  rows.AgentArtifact.splice(0, rows.AgentArtifact.length);
  await assert.rejects(loadSnapshot(ctx, runId), /Load the semantic model successfully before running checks\./);
});

test('the review is read in one round of database calls when no question set has to be looked for, and an unusable review is reported plainly', async () => {
  const { ctx, runId, rows } = await reviewed();
  const { slow, asked, answerRound } = slowDatabase(ctx);
  const loading = reviewState(slow, runId);
  // The review, its findings, the sign-offs, the approvals, for the evaluation gate the runs and the acknowledgments, what the checks earned when the review was
  // first complete, and whether the model held data.
  await answerRound(8);
  const body = JSON.parse(await loading);
  assert.equal(body.results.length, 6);
  assert.equal(body.approval.evaluation.state, 'none');
  assert.deepEqual(asked.slice().sort(), ['AgentArtifact:data-state', 'AgentArtifact:score-baseline', 'EvalRun', 'ReviewApproval', 'ReviewApproval', 'ReviewFinding', 'ReviewRun', 'ReviewSignoff']);

  rows.ReviewRun[0].status = 'error';
  await assert.rejects(reviewState(ctx, runId), /Load the semantic model successfully before running checks\./);
});

test('every proposal is told what the checks of wrong values found elsewhere in the review, but not its own finding nor what passed', () => {
  const rows = [
    { itemId: 'i57', status: 'fail', headline: 'Margin % averages row margins', recommendation: '- Compute the ratio of totals:\n- DIVIDE([Profit], [Sales])' },
    { itemId: 'i67', status: 'warn', headline: 'Growth % returns 0 instead of BLANK', recommendation: '- Drop the 0 alternate result' },
    { itemId: 'i69', status: 'pass', headline: 'Measures behave under slicers', recommendation: '' },
    { itemId: 'i09', status: 'warn', headline: 'Descriptions missing', recommendation: '- Describe the measures' },
  ];
  const forDescriptions = defectsFor(rows, 'i09');
  assert.match(forDescriptions, /^- i57 \(fail\): Margin % averages row margins\. Its correction: - Compute the ratio of totals: - DIVIDE\(\[Profit\], \[Sales\]\)$/m);
  assert.match(forDescriptions, /^- i67 \(warn\): Growth % returns 0 instead of BLANK\./m);
  assert.doesNotMatch(forDescriptions, /i69|i09/, 'a passed check and the finding being fixed are left out');
  assert.doesNotMatch(defectsFor(rows, 'i57'), /i57/, 'a check is never told its own finding as a defect of another');
  assert.equal(defectsFor([], 'i09'), '');
});

test('two selected proposals that describe the same object, or add the same measure under two names, are not applied together', () => {
  const path = 'definition/tables/Sales.tmdl';
  const files = new Map([[path, 'table Sales\n\tlineageTag: t1\n\n\tcolumn Amount\n\t\tdataType: double\n\t\tlineageTag: c1\n\t\tsummarizeBy: sum\n\t\tsourceColumn: Amount\n\n\tpartition Sales = m\n\t\tmode: import\n']]);
  const op = (newStr, oldStr = '\tcolumn Amount\n') => ({ path, oldStr, newStr, replaceAll: false });
  const first = [op('\t/// Net amount of the sale line.\n\tcolumn Amount\n')];
  const second = [op('\t/// Sales amount in US dollars.\n\tcolumn Amount\n')];
  const replayed = replayOps(files, first).files;
  const next = replayOps(replayed, second).files;
  assert.match(secondTime(files, replayed, next, first, second) ?? '', /describe .*Amount.* a second time/);
  assert.equal(secondTime(files, files, replayed, [], first), undefined, 'the first description goes in');
  const total = [op("\tmeasure 'Total Amount' = SUM(Sales[Amount])\n\n\tpartition Sales = m\n", '\tpartition Sales = m\n')];
  const again = [op("\tmeasure 'Amount Sum' = SUM( Sales[Amount] )\n\n\tpartition Sales = m\n", '\tpartition Sales = m\n')];
  const withTotal = replayOps(files, total).files;
  assert.equal(secondTime(files, withTotal, replayOps(withTotal, again).files, total, again), 'it adds a measure that another selected proposal already adds');
});

test('the server marks every check that validates the question set out of date with the check that writes it, as the page runs them again', () => {
  // The sample sales model on the final build: the guard of Sales Year over Year is named by i70 and i71, so i70 writes a new set; i72 and i74 name nothing
  // that changed and were left in error ("The question set changed") until the list included them.
  const guard = { itemId: 'i57', ops: [{ kind: 'dax', object: '[Sales Year over Year]' }] };
  const finding = (itemId, status, evidence) => ({ itemId, status, headline: 'A finding', evidence, recommendation: '' });
  const findings = [
    finding('i57', 'warn', 'Sales Year over Year shows 48,432 for 2024.'), finding('i70', 'pass', 'Ten questions, one about Sales Year over Year.'),
    finding('i71', 'pass', 'Sales Year over Year returns plausible values.'), finding('i72', 'pass', 'Every question reuses an existing measure.'),
    finding('i74', 'pass', 'Every query ran in under a second.'), finding('i09', 'pass', 'Every measure has a description.'),
  ];
  assert.deepEqual(affectedChecks([guard], findings), ['i57', 'i70', 'i71', 'i72', 'i74']);
  assert.deepEqual(affectedChecks([{ itemId: 'i57', ops: [{ kind: 'dax', object: '[Order Count]' }] }], findings), ['i57']);
});
