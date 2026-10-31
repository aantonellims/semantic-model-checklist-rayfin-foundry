import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { testStore } from './helpers/store.mjs';
import { rmSync } from 'node:fs';
import { resourceDir } from '../dist/resources.js';
import { ownerId, readArtifact, writeArtifact } from '../dist/store.js';
import { hostedState, foundryStatus, prepareReview, runReviewItems, reviewState, summarizeReview, reviewReport, previewReviewFix } from '../dist/review.js';

const originalFetch = globalThis.fetch;
const url = 'https://app.powerbi.com/groups/00000000-0000-0000-0000-000000000001/modeling/00000000-0000-0000-0000-000000000002';
const modelText = 'table A\n\tcolumn ID\n\t\tdataType: int64\n\t\tsummarizeBy: sum\n';
const tool = (name, args) => ({ type: 'function_call', name, call_id: name, arguments: JSON.stringify(args) });
const verdict = (id, status = 'warn') => tool('record_item_result', {
  item_id: id, status, headline: `Finding ${id}`, evidence: '- **Column:** A[ID]',
  recommendation: '- Use none for ID summarization.', fixable: status === 'warn',
});
const cases = Array.from({ length: 8 }, (_, index) => ({ id: `q${index + 1}`, question: `Question ${index + 1}`, query: `EVALUATE ROW("value", ${index + 1})` }));
let output;
let requests;
beforeEach(() => {
  output = [];
  requests = [];
  globalThis.fetch = async (target, init = {}) => {
    requests.push({ target: String(target), init });
    const json = (body) => new Response(JSON.stringify(body));
    if (String(target).includes('login.microsoftonline.com')) return json({ access_token: 'test-token', expires_in: 3600 });
    if (String(target).endsWith('/openai/v1/responses')) return json({ status: 'completed', id: 'response', output });
    if (String(target).includes('/agents?')) return json({ data: [] });
    if (String(target).endsWith('/getDefinition?format=TMDL')) {
      return json({ definition: { parts: [{ path: 'definition/tables/A.tmdl', payloadType: 'InlineBase64', payload: Buffer.from(modelText).toString('base64') }] } });
    }
    if (String(target).includes('/semanticModels/')) return json({ id: url.split('/').at(-1), displayName: 'Test model' });
    if (String(target).includes('/workspaces/')) return json({ displayName: 'Test workspace' });
    throw new Error(`Unexpected request: ${target}`);
  };
});
afterEach(() => { globalThis.fetch = originalFetch; });
after(() => rmSync(resourceDir(), { recursive: true, force: true }));

test('normalizes managed-hosting user IDs and refuses invalid authenticated subjects', () => {
  const { ctx, owner } = testStore();
  assert.equal(ownerId(ctx), owner);
  assert.throws(() => ownerId({ ...ctx, accessToken: 'invalid' }));
  assert.throws(() => ownerId({ ...ctx, accessToken: `x.${Buffer.from('{}').toString('base64url')}.x` }), /valid user subject/);
});

test('artifacts preserve chunk order and paging and refuse incomplete content', async () => {
  const { ctx, rows } = testStore();
  const content = 'A'.repeat(405_000);
  await writeArtifact(ctx, 'reference', 'test-artifact', content);
  assert.equal(await readArtifact(ctx, 'reference', 'test-artifact'), content);
  assert.equal(rows.AgentArtifact.length, 102);
  rows.AgentArtifact.splice(0, 1);
  await assert.rejects(readArtifact(ctx, 'reference', 'test-artifact'), /incomplete/);
});

test('a missing Foundry secret is a health failure without hiding the saved app state', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { ctx } = testStore();
  ctx.Secrets = {};
  const state = JSON.parse(await hostedState(ctx));
  assert.equal(state.sections.length, 8);
  const health = JSON.parse(await foundryStatus(ctx));
  assert.equal(health.ready, false);
  assert.match(health.message, /FOUNDRY_MODEL_DEPLOYMENT.*missing/);
});

test('model preparation validates and normalizes URL inputs before reading or storing anything', async () => {
  const { ctx } = testStore();
  await assert.rejects(prepareReview(ctx, null, ''), /URL.*text/);
  await assert.rejects(prepareReview(ctx, url, null), /URL.*text/);
  assert.equal(requests.length, 0);
  const state = JSON.parse(await prepareReview(ctx, `  ${url}  `, ' '));
  assert.equal(state.run.modelUrl, url);
  assert.equal(state.run.dataAgentUrl, '');
});

test('a failed agent becomes an execution error that survives reload and cannot produce a complete summary', async () => {
  const { ctx, rows } = testStore();
  const prepared = JSON.parse(await prepareReview(ctx, url, ''));
  const id = prepared.run.id;
  const result = JSON.parse(await runReviewItems(ctx, id, ['i01']));
  assert.equal(result.results[0].status, 'error');
  assert.equal(result.results[0].itemId, 'i01');
  assert.match(result.errors.i01, /without recording/);
  const restored = JSON.parse(await reviewState(ctx, id));
  assert.deepEqual(restored.results, result.results);
  const report = JSON.parse(await reviewReport(ctx, id));
  assert.match(report.html, /Execution error/);
  assert.match(report.markdown, /Execution errors: 1/);
  assert.match(report.markdown, /Technical evidence/);
  await assert.rejects(summarizeReview(ctx, id), /Run all checklist items/);
  assert.equal(rows.ReviewRun[0].status, 'partial');
});

test('re-running a check updates the same record and does not inflate counters or mutate source files', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, ''));
  output = [verdict('i01', 'warn')];
  await runReviewItems(ctx, run.id, ['i01']);
  const firstId = rows.ReviewFinding[0].id;
  output = [verdict('i01', 'pass')];
  const result = JSON.parse(await runReviewItems(ctx, run.id, ['i01']));
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].status, 'pass');
  assert.equal(rows.ReviewFinding[0].id, firstId);
  assert.equal(rows.ReviewFinding[0].owner_id, 'test-owner');
  assert.ok(requests.every(({ target }) => !/updateDefinition|refresh|refreshes/.test(target)));
  assert.equal(requests.filter(({ target }) => target.includes('getDefinition')).length, 1);
});

test('rejects invalid batches and never validates questions against an unsaved or different set', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, ''));
  for (const ids of [[], ['i01', 'i01'], ['i01', 'i02', 'i03', 'i04'], ['i01', 'i57'], ['unknown'], ['i70', 'i71']]) {
    await assert.rejects(runReviewItems(ctx, run.id, ids));
  }
  await assert.rejects(runReviewItems(ctx, run.id, ['i71']), /question preparation/);
  output = [tool('record_validation_questions', { cases }), verdict('i70', 'pass')];
  const prepared = JSON.parse(await runReviewItems(ctx, run.id, ['i70']));
  assert.equal(prepared.questionsReady, true);
  output = [verdict('i71', 'pass')];
  await runReviewItems(ctx, run.id, ['i71']);
  const input = JSON.parse(requests.filter(({ target }) => target.endsWith('/responses')).at(-1).init.body).input;
  assert.ok(input.includes(JSON.stringify(cases)));
  output = [tool('record_validation_questions', { cases }), verdict('i70', 'pass')];
  await runReviewItems(ctx, run.id, ['i70']);
  assert.equal(rows.ReviewFinding.find((finding) => finding.itemId === 'i71').status, 'error');
});

test('a complete summary requires all in-scope items and zero execution errors', async () => {
  const { ctx, rows } = testStore();
  const { run, sections } = JSON.parse(await prepareReview(ctx, url, ''));
  for (const item of sections.flatMap((section) => section.items)) {
    rows.ReviewFinding.push({
      id: item.id, owner_id: 'test-owner', runId: run.id, itemId: item.id, status: 'pass',
      headline: 'Verified', evidence: '- **Fact:** Verified from the definition.', recommendation: '', fixable: false, updatedAt: new Date(),
    });
  }
  rows.ReviewFinding[0].status = 'error';
  await assert.rejects(summarizeReview(ctx, run.id), /Retry the failed checks/);
  rows.ReviewFinding[0].status = 'pass';
  Object.defineProperty(ctx, 'Tokens', { get() { throw new Error('Live Fabric access is unavailable'); } });
  output = [{ type: 'message', content: [{ type: 'output_text', text: '### Verdict\nAll recorded assessments were reviewed.' }] }];
  await summarizeReview(ctx, run.id);
  assert.equal(rows.ReviewRun[0].status, 'complete');
  assert.match(JSON.parse(await reviewReport(ctx, run.id)).markdown, /All recorded assessments/);
});

test('fix preview emits a real patch and ZIP from a copy, never a source write', async () => {
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, ''));
  output = [verdict('i13', 'warn')];
  await runReviewItems(ctx, run.id, ['i13']);
  Object.defineProperty(ctx, 'Tokens', { get() { throw new Error('Live Fabric access is unavailable'); } });
  output = [
    tool('replace_in_model_file', { path: 'definition/tables/A.tmdl', old_str: 'summarizeBy: sum', new_str: 'summarizeBy: none' }),
    tool('finish_fix', { summary: 'Do not sum IDs', warnings: [] }),
  ];
  const preview = JSON.parse(await previewReviewFix(ctx, run.id, 'i13'));
  assert.match(preview.patch, /\+\t\tsummarizeBy: none/);
  const { unzipSync, strFromU8 } = await import('fflate');
  const zip = unzipSync(Buffer.from(preview.zip, 'base64'));
  assert.match(strFromU8(zip['definition/tables/A.tmdl']), /summarizeBy: none/);
  assert.match(modelText, /summarizeBy: sum/);
  assert.ok(requests.every(({ target }) => !/updateDefinition|refresh|refreshes/.test(target)));
});
