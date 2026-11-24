import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DEFAULT_ECONOMY, compactDefinition, compactResult, economyOf } from '../dist/economy.js';
import { modelTools, reviewSection } from '../dist/engine.js';
import { resourceDir } from '../dist/resources.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const GUID = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const table = ['table A', `\tlineageTag: ${GUID(1)}`, '', '\tcolumn ID', '\t\tdataType: int64', `\t\tlineageTag: ${GUID(2)}`, `\t\tsourceLineageTag: ${GUID(3)}`, '\t\tsummarizeBy: none', ''].join('\n');
const schema = JSON.stringify({ tables: [{ id: GUID(1), name: 'A' }] });
const files = new Map([['definition/tables/A.tmdl', table], ['Copilot/schema.json', schema]]);
const info = { id: 'model', displayName: 'Test model' };
const model = (loaded = files, rows = [{ value: 1 }]) => ({ workspaceId: 'workspace', modelId: 'model', loadDefinition: async () => loaded, executeDax: async () => ({ rowCount: rows.length, rows }) });
const sectionOf = (id, ids) => ({ id, title: 'Section', scope: 'model', notes: [], items: ids.map((itemId) => ({ id: itemId, text: `Check ${itemId}`, critical: false })) });
const tool = (name, args, call_id = name) => ({ type: 'function_call', name, arguments: JSON.stringify(args), call_id });
const verdict = (item_id) => ({ item_id, status: 'pass', headline: 'Fine', evidence: '- ok', recommendation: '', fixable: false });
const usage = (input, cached, output, reasoning) => ({ input_tokens: input, input_tokens_details: { cached_tokens: cached }, output_tokens: output, output_tokens_details: { reasoning_tokens: reasoning } });

/** A native harness that answers the rounds in order and keeps every request the app makes. */
function harness(rounds) {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return new Response(JSON.stringify({ id: 'conversation' }));
    requests.push(JSON.parse(init.body).input);
    const { output, used } = rounds[Math.min(requests.length, rounds.length) - 1];
    return new Response(JSON.stringify({ id: `response-${requests.length}`, status: 'completed', output, ...(used ? { usage: used } : {}) }));
  };
  return requests;
}
const native = { endpoint: 'https://test.services.ai.azure.com/api/projects/test', runtime: 'copilot', getToken: async () => 'test-token' };
const run = (section, itemIds, options = {}, loaded = files) => reviewSection(native, { section, itemIds, model: model(loaded), info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 100_000, ...options });
const outputsOf = (requests) => requests.slice(1).flatMap((input) => (Array.isArray(input) ? input.map((entry) => entry.output) : []));

test('the identifier lines of the TMDL files are emptied, line for line, and nothing else is touched', () => {
  const compact = compactDefinition(files);
  const text = compact.get('definition/tables/A.tmdl');
  assert.doesNotMatch(text, /lineageTag/i);
  assert.equal(text.split('\n').length, table.split('\n').length, 'the numbering of the lines is the file\'s own');
  assert.deepEqual(text.split('\n').filter(Boolean), ['table A', '\tcolumn ID', '\t\tdataType: int64', '\t\tsummarizeBy: none']);
  assert.equal(compact.get('Copilot/schema.json'), schema, 'the AI configuration names its objects by those identifiers and stays whole');
  assert.equal(files.get('definition/tables/A.tmdl'), table, 'the files of the model are not changed');
  const crlf = compactDefinition(new Map([['definition/model.tmdl', 'model Model\r\n\tlineageTag: x\r\n\tculture: en-US\r\n']])).get('definition/model.tmdl');
  assert.equal(crlf, 'model Model\r\n\r\n\tculture: en-US\r\n');
  const mentioned = '\tmeasure M = 1\n\t\tdescription: "the lineageTag: of a column"\n';
  assert.equal(compactDefinition(new Map([['definition/tables/B.tmdl', mentioned]])).get('definition/tables/B.tmdl'), mentioned, 'only a property line is an identifier line');
});

test('a query result of several rows names its columns once, and anything else is returned as it is', () => {
  const result = { rowCount: 3, rows: [{ 'A[Name]': 'x', '[Total]': 1 }, { 'A[Name]': 'y', '[Total]': null }, { 'A[Name]': 'z', '[Total]': 2.5 }], isTruncated: false, executionTimeMs: 12 };
  const compact = compactResult(result);
  assert.deepEqual(compact, { rowCount: 3, isTruncated: false, executionTimeMs: 12, columns: ['A[Name]', '[Total]'], rows: [['x', 1], ['y', null], ['z', 2.5]] });
  assert.deepEqual(Object.keys(compact), ['rowCount', 'isTruncated', 'executionTimeMs', 'columns', 'rows'], 'the columns come before the rows');
  assert.ok(JSON.stringify(compact).length < JSON.stringify(result).length);
  assert.equal(result.rows.length, 3);
  assert.ok(!('columns' in result), 'the result of the query is not changed');
  const single = { rowCount: 1, rows: [{ '[Total]': 1 }] };
  assert.equal(compactResult(single), single, 'one value keeps the shape it always had');
  const irregular = { rowCount: 3, rows: [{ a: 1 }, { a: 2, b: 3 }, { a: 3 }] };
  assert.equal(compactResult(irregular), irregular);
  const reordered = { rowCount: 3, rows: [{ a: 1, b: 2 }, { b: 2, a: 1 }, { a: 1, b: 2 }] };
  assert.equal(compactResult(reordered), reordered);
  const scalar = { rowCount: 3, rows: [1, 2, 3] };
  assert.equal(compactResult(scalar), scalar);
  const empty = { rowCount: 0, rows: [] };
  assert.equal(compactResult(empty), empty);
});

test('run_dax gives the compact result only when asked to, and keeps the errors and the hints as they were', async () => {
  const rows = [{ 'A[Name]': 'x', '[Total]': 1 }, { 'A[Name]': 'y', '[Total]': 2 }, { 'A[Name]': 'z', '[Total]': 3 }];
  const query = { query: 'EVALUATE A' };
  const signal = new AbortController().signal;
  assert.deepEqual(JSON.parse(await modelTools(model(files, rows), files).run_dax(query, signal)), { rowCount: 3, rows });
  assert.deepEqual(JSON.parse(await modelTools(model(files, rows), files, { compactResults: true }).run_dax(query, signal)), { rowCount: 3, columns: ['A[Name]', '[Total]'], rows: [['x', 1], ['y', 2], ['z', 3]] });
  const failing = { ...model(), executeDax: async () => { throw new Error("Query (1, 1) Column 'X' cannot be found"); } };
  await assert.rejects(modelTools(failing, files, { compactResults: true }).run_dax(query, signal), /Hint: INFO functions expose a fixed set of columns/);
});

test('nothing is left out of what the agent reads unless it is asked for', () => {
  assert.deepEqual(economyOf(), DEFAULT_ECONOMY);
  assert.deepEqual(economyOf({}), DEFAULT_ECONOMY);
  assert.deepEqual([DEFAULT_ECONOMY.compactDefinition, DEFAULT_ECONOMY.compactResults], [false, false]);
  assert.deepEqual(economyOf({ compactDefinition: true }), { compactDefinition: true, compactResults: false });
  assert.deepEqual(economyOf({ compactResults: true }), { compactDefinition: false, compactResults: true });
});

test('the agent of a model check reads the definition whole unless it is asked for the compact one, and then without its identifiers, line for line', async () => {
  const lines = async (options) => {
    const requests = harness([
      { output: [tool('read_model_file', { path: 'definition/tables/A.tmdl' }, 'read'), tool('search_model', { pattern: 'lineageTag' }, 'search'), tool('list_model_files', {}, 'list')] },
      { output: [tool('record_item_result', verdict('i01'))] },
    ]);
    const result = await run(sectionOf('s1', ['i01']), ['i01'], options);
    assert.deepEqual([...result.findings.keys()], ['i01']);
    const [read, search, list] = outputsOf(requests).map((output) => output.split('\n\n[Application status')[0]);
    return { prompt: requests[0], read, search, list };
  };
  const whole = await lines();
  assert.equal(whole.read, table, 'as it always was');
  assert.match(whole.search, /lineageTag/);
  assert.match(whole.prompt, /lineageTag/);
  const compact = await lines({ economy: { compactDefinition: true } });
  assert.doesNotMatch(compact.read, /lineageTag/i);
  assert.equal(compact.read.split('\n').length, table.split('\n').length);
  assert.equal(compact.search, 'No matches.');
  assert.match(compact.list, new RegExp(`definition/tables/A.tmdl\\t${compact.read.length}$`, 'm'), 'the sizes are those of what the agent reads');
  assert.doesNotMatch(compact.prompt, /lineageTag/i, 'the snapshot in the task is the compact one too');
  assert.match(compact.prompt, /definition\/tables\/A\.tmdl \(/);
});

test('the compact definition is for the agents of the model and the DAX checks: the agent of the Prep for AI configuration reads it whole, and the digests of the application are made from it whole', async () => {
  const lines = async (section, ids, options) => {
    const requests = harness([
      { output: [tool('read_model_file', { path: 'definition/tables/A.tmdl' }, 'read')] },
      { output: ids.map((id) => tool('record_item_result', verdict(id), id)) },
    ]);
    await run(section, ids, options);
    return { prompt: requests[0], read: outputsOf(requests)[0] };
  };
  const compact = { economy: { compactDefinition: true } };
  const whole = await lines(sectionOf('s3', ['i23']), ['i23'], compact);
  assert.match(whole.read, new RegExp(`lineageTag: ${GUID(1)}`), 'the agent of the Prep for AI configuration reads the identifiers the AI schema names its objects by');
  const configuration = await lines(sectionOf('s2', ['i10']), ['i10'], compact);
  assert.doesNotMatch(configuration.read, /lineageTag/, 'a check of the model that reads that configuration gets the model without the identifiers');
  // The digests of the application (here the one of the Prep for AI configuration) come from the whole definition either way: only what the agent reads is compact.
  const uncompacted = await lines(sectionOf('s2', ['i10']), ['i10']);
  const beforeFiles = (prompt) => prompt.split('Files of the model definition')[0].replace(/Execution budget: \d+ seconds/, '');
  assert.equal(beforeFiles(configuration.prompt), beforeFiles(uncompacted.prompt));
  assert.match(beforeFiles(configuration.prompt), /Prep for AI configuration of this model/);
});

test('what the agent of a step used of the model deployment is added up from every response', async () => {
  harness([
    { output: [tool('read_model_file', { path: 'definition/tables/A.tmdl' }, 'read')], used: usage(1000, 400, 50, 20) },
    { output: [tool('record_item_result', verdict('i01'))], used: usage(1500, 1000, 70, 30) },
  ]);
  const result = await run(sectionOf('s1', ['i01']), ['i01']);
  assert.deepEqual(result.usage, { responses: 2, input: 2500, cached: 1400, output: 120, reasoning: 50 });
  harness([{ output: [tool('record_item_result', verdict('i01'))] }]);
  assert.deepEqual((await run(sectionOf('s1', ['i01']), ['i01'])).usage, { responses: 0, input: 0, cached: 0, output: 0, reasoning: 0 }, 'a service that reports nothing adds nothing');
});
