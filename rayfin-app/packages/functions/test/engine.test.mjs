import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { reviewSection, proposeFix, skillTools, listSkills, questionCases, REVIEW_TOOLS, FIX_TOOLS } from '../dist/engine.js';
import { resourceDir } from '../dist/resources.js';
import { readOnlyDax } from '../dist/powerbi.js';

const originalFetch = globalThis.fetch;
const client = { endpoint: 'https://test.services.ai.azure.com/api/projects/test', getToken: async () => 'test-token' };
const files = new Map([['definition/tables/A.tmdl', 'table A\n\tcolumn ID\n\t\tsummarizeBy: sum\n']]);
const model = { workspaceId: 'workspace', modelId: 'model', loadDefinition: async () => files, executeDax: async () => ({ rowCount: 1, rows: [{ value: 1 }] }) };
const section = { id: 's1', title: 'Model', scope: 'model', notes: [], items: [{ id: 'i01', text: 'Check schema', critical: true }] };
const info = { id: 'model', displayName: 'Test model' };
const finding = { item_id: 'i01', status: 'warn', headline: 'Review ID summarization', evidence: '- **Column:** A[ID]', recommendation: '- Set summarization to none.', fixable: true };
const tool = (name, args, call_id = name) => ({ type: 'function_call', name, arguments: JSON.stringify(args), call_id });
const respond = (output) => new Response(JSON.stringify({ id: 'response', status: 'completed', output }));
const cases = Array.from({ length: 8 }, (_, index) => ({ id: `q${index + 1}`, question: `Question ${index + 1}`, query: `EVALUATE ROW("value", ${index + 1})` }));
beforeEach(() => { globalThis.fetch = async () => respond([]); });
afterEach(() => { globalThis.fetch = originalFetch; });
after(() => rmSync(resourceDir(), { recursive: true, force: true }));

test('embedded resources include every checklist, skill and reference and are process-isolated', async () => {
  const dir = resourceDir();
  assert.equal(resourceDir(), dir);
  assert.match(dir, /smc-resources-.+/);
  assert.match(readFileSync(join(dir, 'checklist.md'), 'utf8'), /Semantic Model Optimization/);
  const skills = await listSkills(join(dir, 'skills'));
  assert.ok(skills.some((skill) => skill.name === 'powerbi-modeling'));
  assert.ok(readdirSync(join(dir, 'skills', 'semantic-model-review', 'references')).includes('dax-best-practices.md'));
});

test('skill tools reject traversal and clearly report missing resources', async () => {
  const tools = skillTools(join(resourceDir(), 'skills'));
  const signal = AbortSignal.timeout(1000);
  await assert.rejects(tools.load_skill({ name: '../' }, signal), /Invalid skill/);
  assert.match(await tools.read_skill_reference({ skill: 'powerbi-modeling', path: '../../checklist.md' }, signal), /Only Markdown/);
  assert.match(await tools.read_skill_reference({ skill: 'powerbi-modeling', path: 'references/missing.md' }, signal), /File not found/);
  assert.match(await tools.load_skill({ name: 'semantic-model-review' }, signal), /Reference files/);
});

test('only read-only DAX is accepted, without silently truncating queries', () => {
  for (const query of ['EVALUATE ROW("x", 1)', '-- comment\nDEFINE MEASURE A[X] = 1\nEVALUATE ROW("x", [X])', '/* comment */ EVALUATE {1}']) assert.equal(readOnlyDax(query), query);
  for (const query of ['', 'DELETE FROM A', '<Execute>alter</Execute>', 'EVALUATE ' + 'x'.repeat(20_000), 1]) assert.throws(() => readOnlyDax(query));
});

test('a verdict must match the requested ID, and counters cannot contain an unrelated finding', async () => {
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body);
    if (++calls === 1) return respond([tool('record_item_result', { ...finding, item_id: 'i02' })]);
    assert.match(request.input[0].output, /Unknown item_id/);
    return respond([tool('record_item_result', finding)]);
  };
  const result = await reviewSection(client, { section, itemIds: ['i01'], model, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 1000 });
  assert.deepEqual([...result.findings.keys()], ['i01']);
  assert.equal(result.failures.size, 0);
});

test('empty verdicts and model responses without a verdict are explicit failures, not manual findings', async (t) => {
  t.mock.method(console, 'error', () => {});
  let calls = 0;
  globalThis.fetch = async () => ++calls === 1 ? respond([tool('record_item_result', { ...finding, headline: '' })]) : respond([]);
  const result = await reviewSection(client, { section, itemIds: ['i01'], model, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 1000 });
  assert.equal(result.findings.size, 0);
  assert.match(result.failures.get('i01'), /without recording a verdict/);
});

test('one failed parallel item does not discard another completed verdict', async () => {
  const two = { ...section, items: [...section.items, { id: 'i02', text: 'Check types', critical: false }] };
  globalThis.fetch = async (_url, init) => {
    const input = JSON.parse(init.body).input;
    return input.includes('- i01 ') ? respond([tool('record_item_result', finding)]) : respond([]);
  };
  const result = await reviewSection(client, { section: two, itemIds: ['i01', 'i02'], model, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 1000 });
  assert.equal(result.findings.size, 1);
  assert.equal(result.failures.has('i02'), true);
});

test('question preparation records a validated reusable set and later checks receive those exact queries', async () => {
  assert.equal(questionCases(cases).length, 8);
  assert.throws(() => questionCases(cases.slice(0, 7)), /8 to 10/);
  assert.throws(() => questionCases(cases.map((entry) => ({ ...entry, id: 'duplicate' }))), /distinct/);
  let prompt;
  globalThis.fetch = async (_url, init) => {
    prompt = JSON.parse(init.body).input;
    return respond([tool('record_validation_questions', { cases }), tool('record_item_result', { ...finding, item_id: 'i70', status: 'pass' })]);
  };
  const preparation = { ...section, id: 's8', items: [{ id: 'i70', text: 'Prepare questions', critical: false }] };
  const result = await reviewSection(client, { section: preparation, itemIds: ['i70'], model, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 1000 });
  assert.deepEqual(result.questions, cases);
  globalThis.fetch = async (_url, init) => { prompt = JSON.parse(init.body).input; return respond([tool('record_item_result', { ...finding, item_id: 'i71' })]); };
  await reviewSection(client, { section: { ...preparation, items: [{ id: 'i71', text: 'Execute questions' }] }, itemIds: ['i71'], questions: cases, model, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 1000 });
  assert.ok(prompt.includes(JSON.stringify(cases)));
  assert.match(prompt, /do not generate a different set/);
});

test('an unfinished fix cannot expose edits, and no_fix discards any draft edits', async () => {
  let count = 0;
  globalThis.fetch = async () => ++count === 1
    ? respond([tool('replace_in_model_file', { path: 'definition/tables/A.tmdl', old_str: 'summarizeBy: sum', new_str: 'summarizeBy: none' })])
    : respond([]);
  const options = { model, item: section.items[0], finding: { headline: 'Fix ID', evidence: '- ID sums', recommendation: '- Use none' }, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 1000 };
  await assert.rejects(proposeFix(client, options), /did not finish/);
  count = 0;
  globalThis.fetch = async () => ++count === 1
    ? respond([tool('replace_in_model_file', { path: 'definition/tables/A.tmdl', old_str: 'summarizeBy: sum', new_str: 'summarizeBy: none' })])
    : respond([tool('no_fix', { reason: 'Requires a service setting instead.' })]);
  const skipped = await proposeFix(client, options);
  assert.equal(skipped.changes.length, 0);
  assert.deepEqual(skipped.files, files);
});

test('a finished fix returns a diff on a copy and skips the final model round', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return respond([tool('replace_in_model_file', { path: 'definition/tables/A.tmdl', old_str: 'summarizeBy: sum', new_str: 'summarizeBy: none' }), tool('finish_fix', { summary: 'Stops summing IDs', warnings: [] })]);
  };
  const result = await proposeFix(client, { model, item: section.items[0], finding: { headline: 'Fix ID', evidence: '- ID sums', recommendation: '- Use none' }, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 1000 });
  assert.equal(calls, 1);
  assert.equal(result.changes.length, 1);
  assert.match(result.files.get('definition/tables/A.tmdl'), /summarizeBy: none/);
  assert.match(files.get('definition/tables/A.tmdl'), /summarizeBy: sum/);
});

test('a finished fix with no edits does not show a success-shaped summary', async () => {
  globalThis.fetch = async () => respond([tool('finish_fix', { summary: 'Claims the model is fixed', warnings: [] })]);
  const result = await proposeFix(client, { model, item: section.items[0], finding: { headline: 'Fix ID', evidence: '- ID sums', recommendation: '- Use none' }, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 1000 });
  assert.equal(result.summary, '');
  assert.equal(result.changes.length, 0);
  assert.match(result.noFix, /did not produce any change/);
});

test('every deployed function tool has a matching engine handler and review tools expose no authoring mutations', () => {
  const tools = JSON.parse(readFileSync(new URL('../../../../infra/agents/tools.json', import.meta.url), 'utf8'));
  const declaredReview = ['skills', 'model', 'dax', 'questions', 'dataAgent', 'record'].flatMap((set) => tools[set].map((tool) => tool.name));
  assert.deepEqual(new Set(REVIEW_TOOLS), new Set(declaredReview));
  const declaredFix = ['skills', 'model', 'fix'].flatMap((set) => tools[set].map((tool) => tool.name));
  assert.deepEqual(new Set(FIX_TOOLS), new Set(declaredFix));
  assert.ok(REVIEW_TOOLS.every((name) => !/replace|delete|update|refresh/.test(name)));
});
