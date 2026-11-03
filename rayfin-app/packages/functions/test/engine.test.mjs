import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { reviewSection, reviewPrompt, proposeFix, skillTools, listSkills, questionCases, searchFiles, createSearchBudget, REVIEW_TOOLS, FIX_TOOLS } from '../dist/engine.js';
import { FOUNDRY_REWRITES, HEAVY_ITEMS, DAX_METADATA_REFERENCE, daxErrorHint, foundryGuidance } from '../dist/foundryGuidance.js';
import { checklist } from '../dist/runs.js';
import { guidanceFor } from '../dist/core/prompts.js';
import { loadChecklist } from '../dist/core/checklist.js';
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

test('the review prompt names the harness skill tool and avoids the file-path wording that stalls native responses', () => {
  const prompt = reviewPrompt(section, model, info, 'Workspace');
  assert.match(prompt, /harness skill tool/);
  assert.match(prompt, /Never call load_skill or read_skill_reference/);
  assert.match(prompt, /Skill reference files cannot be opened here/);
  assert.match(prompt, /MCP tool only in a step of their own: never request them in the same step as run_dax/);
  // Live bisection showed that telling the harness to read mounted Skill paths with its view tool kept every response open.
  assert.doesNotMatch(prompt, /\/home\/session|filesystem|view tool|mounted/i);
});

test('every checklist item is restated for this runtime: queries use run_dax, no cache clearing, no reference-file or MCP-query instructions', () => {
  const checklist = loadChecklist(join(resourceDir(), 'checklist.md'), join(resourceDir(), 'checklist-extra.md'));
  const ids = checklist.flatMap((entry) => entry.items.map((item) => item.id));
  assert.ok(ids.length >= 79 && ['i57', 'i75', 'i76', 'i77', 'i78', 'i79'].every((id) => ids.includes(id)));
  for (const id of ids) {
    const { how } = foundryGuidance(id);
    assert.doesNotMatch(how, /\bMCP\b|_operations|ClearCache|references\/[\w-]+\.md|Cold ms|Warm ms/i, `${id}: ${how.slice(0, 80)}`);
  }
  // Each rewrite must still match the shared text, so an edit to the shared prompts cannot silently disable it.
  for (const [id, rewrites] of Object.entries(FOUNDRY_REWRITES)) {
    const shared = guidanceFor(id).how;
    for (const [from, to] of rewrites) {
      assert.ok(shared.includes(from), `${id}: shared guidance no longer contains "${from}"`);
      assert.ok(foundryGuidance(id).how.includes(to), `${id}: rewrite not applied`);
    }
  }
  assert.equal(foundryGuidance('i13').how, guidanceFor('i13').how, 'items without a conflict are used unchanged');
  assert.match(foundryGuidance('i74').how, /twice with run_dax/);
  // The prompt the agent actually receives uses the restated guidance, not the shared local-edition text.
  const dax = { id: 's8', title: 'DAX', scope: 'model', notes: [], items: [{ id: 'i74', text: 'Query speed', critical: false }, { id: 'i04', text: 'Partitions', critical: false }] };
  const prompt = reviewPrompt(dax, model, info, 'Workspace');
  assert.match(prompt, /twice with run_dax/);
  assert.match(prompt, /partition definitions in the TMDL files/);
  assert.doesNotMatch(prompt, /ClearCache|partition_operations|dax_query_operations/);
});

test('the review prompt carries the verified INFO column reference, so the agent does not guess names that cost a round each', () => {
  const prompt = reviewPrompt(section, model, info, 'Workspace');
  assert.ok(prompt.includes(DAX_METADATA_REFERENCE));
  assert.match(prompt, /INFO\.VIEW\.COLUMNS\(\): Table, Name, DataType/);
  assert.match(prompt, /INFO\.VIEW\.RELATIONSHIPS\(\): FromTable, FromColumn, ToTable, ToColumn/);
  assert.match(prompt, /INFO\.STORAGETABLECOLUMNSEGMENTS\(\): DIMENSION_NAME.*POS_TO_ID.*USED_SIZE/);
  assert.match(prompt, /SUMX\(INFO\.STORAGETABLECOLUMNS\(\), \[DICTIONARY_SIZE\]\) \+ SUMX\(INFO\.STORAGETABLECOLUMNSEGMENTS\(\), \[USED_SIZE\]\)/);
  assert.match(prompt, /divide bytes by 1048576 for MB/);
  assert.doesNotMatch(DAX_METADATA_REFERENCE, /dax_query_operations|ClearCache|\bMCP\b/);
});

test('a rejected query comes back with a hint that fixes the cause, not just the error', () => {
  assert.match(daxErrorHint("Power BI MCP: DAX query execution failed: Query (1, 256) Column 'SortByColumn' cannot be found or may not be used in this expression."), /list the real ones once with EVALUATE TOPN\(1, INFO\.VIEW\.COLUMNS\(\)\)/);
  assert.match(daxErrorHint('Query (15, 32) The SUM function only accepts a column reference as an argument.'), /SUMX\(INFO\.X\(\), \[col\]\)/);
  assert.equal(daxErrorHint('Query (1, 1) The syntax for X is incorrect.'), '');
  assert.ok(daxErrorHint("Column 'X' cannot be found") .length < 300);
});

test('run_dax gives the agent the hint along with the engine error, and still reports other errors unchanged', async (t) => {
  t.mock.method(console, 'error', () => {});
  const failures = ["Power BI MCP: DAX query execution failed: Query (1, 50) Column 'Table' cannot be found or may not be used in this expression.", 'Power BI MCP: The query timed out.'];
  let calls = 0;
  const outputs = [];
  globalThis.fetch = async (_url, init) => {
    const input = JSON.parse(init.body).input;
    if (Array.isArray(input)) outputs.push(...input.map((entry) => entry.output));
    return respond(++calls <= 2 ? [tool('run_dax', { query: 'EVALUATE INFO.COLUMNS()' }, `dax${calls}`)] : [tool('record_item_result', finding)]);
  };
  const failing = { ...model, executeDax: async () => { throw new Error(failures.shift()); } };
  await reviewSection(client, { section, itemIds: ['i01'], model: failing, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 190_000 });
  assert.match(outputs[0], /^Tool error: Power BI MCP: DAX query execution failed: .*Column 'Table' cannot be found.* Hint: INFO functions expose a fixed set of columns/);
  assert.equal(outputs[1], 'Tool error: Power BI MCP: The query timed out.');
});

test('every check that runs live queries is marked heavy, and the app receives the flag with the checklist', () => {
  const sections = checklist();
  const ids = sections.flatMap((entry) => entry.items.map((item) => item.id));
  for (const id of HEAVY_ITEMS) assert.ok(ids.includes(id), `${id} is not a checklist item`);
  for (const id of ids) {
    if (/^RUN\b/.test(guidanceFor(id).how)) assert.ok(HEAVY_ITEMS.has(id), `${id} runs live queries but is not marked heavy`);
  }
  for (const entry of sections) for (const item of entry.items) assert.equal(item.heavy === true, HEAVY_ITEMS.has(item.id), item.id);
  assert.ok(sections.flatMap((entry) => entry.items).some((item) => item.id === 'i03' && item.heavy === true));
  assert.ok(sections.flatMap((entry) => entry.items).some((item) => item.id === 'i01' && !('heavy' in item)));
});

test('the status line tells a native agent how much time is left, and nothing is held back while there is plenty', async () => {
  let executed = 0;
  const outputs = [];
  let responses = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return new Response(JSON.stringify({ id: 'native-conversation' }));
    const input = JSON.parse(init.body).input;
    if (Array.isArray(input)) outputs.push(...input.map((entry) => entry.output));
    return respond(++responses === 1 ? [tool('run_dax', { query: 'EVALUATE ROW("a", 1)' }, 'dax')] : [tool('record_item_result', finding)]);
  };
  const counting = { ...model, executeDax: async () => { executed++; return { rowCount: 1, rows: [{ value: 1 }] }; } };
  const result = await reviewSection({ ...client, runtime: 'copilot' }, { section, itemIds: ['i01'], model: counting, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 190_000 });
  assert.equal(executed, 1);
  assert.match(outputs[0], /"rowCount":1/);
  assert.match(outputs[0], /\n\n\[Application status: about 1[67]\d seconds of this step remain; items still without a verdict: i01\.\]$/);
  assert.doesNotMatch(outputs[0], /Wrap up|Final call/);
  assert.doesNotMatch(result.findings.get('i01').evidence, /time pressure/);
});

test('late in a step the status line asks the agent to wrap up, and the verdict is marked as time-limited', async () => {
  let executed = 0;
  const outputs = [];
  let responses = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return new Response(JSON.stringify({ id: 'native-conversation' }));
    const input = JSON.parse(init.body).input;
    if (Array.isArray(input)) outputs.push(...input.map((entry) => entry.output));
    return respond(++responses === 1 ? [tool('run_dax', { query: 'EVALUATE ROW("a", 1)' }, 'dax')] : [tool('record_item_result', finding)]);
  };
  const counting = { ...model, executeDax: async () => { executed++; return { rowCount: 1, rows: [{ value: 1 }] }; } };
  const result = await reviewSection({ ...client, runtime: 'copilot' }, { section, itemIds: ['i01'], model: counting, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 100_000 });
  assert.equal(executed, 1, 'a query is still allowed while only a wrap-up is requested');
  assert.match(outputs[0], /Wrap up now: stop opening new lines of investigation and call record_item_result/);
  assert.match(result.findings.get('i01').evidence, /Concluded under time pressure/);
  assert.ok(result.findings.get('i01').evidence.startsWith(finding.evidence));
});

test('in the final window the evidence tools refuse, and a check that gathered nothing before that is reported as not finished', async () => {
  let executed = 0;
  const outputs = [];
  let responses = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return new Response(JSON.stringify({ id: 'native-conversation' }));
    const input = JSON.parse(init.body).input;
    if (Array.isArray(input)) outputs.push(...input.map((entry) => entry.output));
    return respond(++responses === 1
      ? [tool('run_dax', { query: 'EVALUATE ROW("a", 1)' }, 'dax'), tool('read_model_file', { path: 'definition/tables/A.tmdl' }, 'file'), tool('search_model', { pattern: 'column' }, 'search'), tool('list_model_files', {}, 'list')]
      : [tool('record_item_result', finding)]);
  };
  const counting = { ...model, executeDax: async () => { executed++; return { rowCount: 1, rows: [{ value: 1 }] }; } };
  const result = await reviewSection({ ...client, runtime: 'copilot' }, { section, itemIds: ['i01'], model: counting, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 70_000 });
  assert.equal(executed, 0);
  assert.equal(outputs.length, 4);
  for (const output of outputs.slice(0, 4)) {
    assert.match(output, /^Time is up for investigating: call record_item_result now for i01 using the evidence you already have/);
    assert.match(output, /Final call: in your next response call record_item_result for every remaining item/);
  }
  assert.equal(result.findings.has('i01'), false, 'a verdict with no evidence behind it is not kept');
  assert.match(result.failures.get('i01'), /ran out of time before the agent could gather any evidence/);
});

test('a verdict that rests on evidence gathered before the final window is kept and marked as time-limited', async (t) => {
  const realNow = Date.now;
  let skew = 0;
  t.mock.method(Date, 'now', () => realNow() + skew);
  const outputs = [];
  let responses = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return new Response(JSON.stringify({ id: 'native-conversation' }));
    const input = JSON.parse(init.body).input;
    if (Array.isArray(input)) outputs.push(...input.map((entry) => entry.output));
    responses++;
    return respond(responses === 1 ? [tool('run_dax', { query: 'EVALUATE ROW("a", 1)' }, 'dax')]
      : responses === 2 ? [tool('read_model_file', { path: 'definition/tables/A.tmdl' }, 'file')] : [tool('record_item_result', finding)]);
  };
  const slow = { ...model, executeDax: async () => { skew = 45_000; return { rowCount: 1, rows: [{ value: 1 }] }; } };
  const result = await reviewSection({ ...client, runtime: 'copilot' }, { section, itemIds: ['i01'], model: slow, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 100_000 });
  assert.match(outputs[0], /"rowCount":1/);
  assert.match(outputs[1], /^Time is up for investigating/);
  assert.equal(result.failures.size, 0);
  assert.match(result.findings.get('i01').evidence, /Concluded under time pressure/);
});

test('the time-limit note never pushes a verdict past the evidence limit', async () => {
  const long = 'x'.repeat(4000);
  let responses = 0;
  globalThis.fetch = async (url) => String(url).includes('/conversations?')
    ? new Response(JSON.stringify({ id: 'native-conversation' }))
    : respond(++responses === 1 ? [tool('run_dax', { query: 'EVALUATE ROW("a", 1)' }, 'dax')] : [tool('record_item_result', { ...finding, evidence: long })]);
  const result = await reviewSection({ ...client, runtime: 'copilot' }, { section, itemIds: ['i01'], model, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 100_000 });
  const evidence = result.findings.get('i01').evidence;
  assert.equal(evidence.length, 4000);
  assert.match(evidence, /…\n\n_Concluded under time pressure/);
});

test('the agent loop reports what it is doing for the step trace, and a failing report can never fail a round', async () => {
  const run = async (onProgress) => {
    let responses = 0;
    globalThis.fetch = async (url) => String(url).includes('/conversations?')
      ? new Response(JSON.stringify({ id: 'native-conversation' }))
      : respond(++responses === 1 ? [tool('run_dax', { query: 'EVALUATE ROW("a", 1)' }, 'dax')] : [tool('record_item_result', finding)]);
    return await reviewSection({ ...client, runtime: 'copilot' }, { section, itemIds: ['i01'], model, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 100_000, onProgress });
  };
  const events = [];
  const result = await run((event) => events.push(event.replace(/\d+s\b/, 'Ns')));
  assert.equal(result.failures.size, 0);
  assert.deepEqual(events, [
    'conversation started',
    'round 1: asking the agent', 'round 1: answered in Ns (run_dax)', 'round 1: running run_dax', 'round 1: tools finished',
    'round 2: asking the agent', 'round 2: answered in Ns (record_item_result)', 'round 2: running record_item_result', 'round 2: tools finished',
  ]);
  const stubborn = await run(() => { throw new Error('the trace is down'); });
  assert.equal(stubborn.failures.size, 0);
  assert.equal(stubborn.findings.get('i01').status, 'warn');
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

test('model search accepts ordinary patterns and stops catastrophic ones at a hard time limit', () => {
  const tmdl = new Map([['definition/tables/Sales.tmdl', 'table Sales\n\tmeasure Total = SUM(Sales[Amount])\n\tcolumn ID\n\t\tsummarizeBy: sum\n']]);
  assert.match(searchFiles(tmdl, 'summarizeBy:\\s*sum'), /Sales\.tmdl:4:/);
  assert.match(searchFiles(tmdl, '^\\s*measure\\s+\\w+\\s*=\\s*(SUM|AVERAGE)\\('), /Sales\.tmdl:2:/);
  assert.match(searchFiles(tmdl, '(SUM|AVERAGE)\\(Sales'), /Sales\.tmdl:2:/);
  assert.equal(searchFiles(tmdl, 'nothing here'), 'No matches.');
  assert.match(searchFiles(tmdl, '(unclosed'), /^Invalid regex/);

  const hostile = new Map([['a.tmdl', 'hit one\nhit two'], ['b.tmdl', 'x'.repeat(60)]]);
  const started = Date.now();
  const stopped = searchFiles(hostile, 'hit|(x+x+)+y', { timeoutMs: 200 });
  assert.ok(Date.now() - started < 1_500, 'a catastrophic pattern is interrupted instead of blocking the function');
  assert.match(stopped, /a\.tmdl:1: hit one\na\.tmdl:2: hit two\nSearch stopped at its time limit/, 'hits found before the limit are kept');
  assert.match(searchFiles(tmdl, 'Sales'), /Sales\.tmdl:1: table Sales/, 'the function stays usable after an interrupted search');

  const longLine = new Map([['y.tmdl', `${'z'.repeat(1_000)}needle`]]);
  assert.match(searchFiles(longLine, 'needle$'), /y\.tmdl:1: z+/, 'whole lines are searched, so a match after a long prefix is not missed');
  const many = new Map([['z.tmdl', Array.from({ length: 300 }, () => 'hit').join('\n')]]);
  assert.equal(searchFiles(many, 'hit').split('\n').length, 80, 'hits are capped');
});

test('a burst of hostile searches shares one time budget instead of holding the thread once per call', () => {
  const hostile = new Map([['b.tmdl', 'x'.repeat(60)]]);
  const budget = createSearchBudget(450);
  const started = Date.now();
  const answers = Array.from({ length: 6 }, () => searchFiles(hostile, '(x+x+)+y', { budget, timeoutMs: 200 }));
  assert.ok(Date.now() - started < 1_500, 'total blocked time stays near the budget');
  assert.equal(answers.filter((answer) => /time limit/.test(answer)).length >= 2, true);
  assert.match(answers.at(-1), /search time for this step is used up/);
  assert.ok(budget.remainingMs <= 0);
  assert.equal(searchFiles(new Map([['a.tmdl', 'hit']]), 'hit', { budget: createSearchBudget() }), 'a.tmdl:1: hit', 'a fresh budget works normally');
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

test('a native batch uses one conversation and shared Skills while recording each requested verdict separately', async () => {
  const two = { ...section, items: [...section.items, { id: 'i02', text: 'Check types', critical: false }] };
  let conversations = 0;
  let responses = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) {
      conversations++;
      return new Response(JSON.stringify({ id: 'native-conversation' }));
    }
    const body = JSON.parse(init.body);
    responses++;
    assert.match(body.input, /- i01 /);
    assert.match(body.input, /- i02:/);
    return respond([
      tool('record_item_result', finding, 'first'),
      tool('record_item_result', { ...finding, item_id: 'i02' }, 'second'),
    ]);
  };
  const result = await reviewSection({ ...client, runtime: 'copilot' }, {
    section: two, itemIds: ['i01', 'i02'], model, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 1000,
  });
  assert.equal(conversations, 1);
  assert.equal(responses, 1);
  assert.equal(result.failures.size, 0);
  assert.deepEqual([...result.findings.keys()], ['i01', 'i02']);
  assert.deepEqual(result.conversations, { i01: 'native-conversation', i02: 'native-conversation' });
});

test('a partially completed native batch preserves its recorded verdict and explicitly fails the missing item', async () => {
  const two = { ...section, items: [...section.items, { id: 'i02', text: 'Check types', critical: false }] };
  let responses = 0;
  globalThis.fetch = async (url) => String(url).includes('/conversations?')
    ? new Response(JSON.stringify({ id: 'native-conversation' }))
    : respond(++responses === 1 ? [tool('record_item_result', finding)] : []);
  const result = await reviewSection({ ...client, runtime: 'copilot' }, {
    section: two, itemIds: ['i01', 'i02'], model, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 1000,
  });
  assert.equal(result.findings.size, 1);
  assert.equal(result.failures.has('i02'), true);
  assert.equal(result.failures.has('i01'), false);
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
