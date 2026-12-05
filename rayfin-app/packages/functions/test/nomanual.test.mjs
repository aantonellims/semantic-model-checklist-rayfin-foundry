import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_STATUSES, NO_MANUAL_ANSWER, STATUSES, reviewPrompt, reviewSection } from '../dist/engine.js';
import { foundryGuidance } from '../dist/foundryGuidance.js';
import { loadChecklist } from '../dist/core/checklist.js';
import { resourceDir } from '../dist/resources.js';

const sections = () => loadChecklist(join(resourceDir(), 'checklist.md'), join(resourceDir(), 'checklist-extra.md'));
const originalFetch = globalThis.fetch;
const client = { endpoint: 'https://test.services.ai.azure.com/api/projects/test', getToken: async () => 'test-token' };
const files = new Map([['definition/tables/A.tmdl', 'table A\n\tcolumn ID\n']]);
const model = { workspaceId: 'workspace', modelId: 'model', loadDefinition: async () => files, executeDax: async () => ({ rowCount: 0, rows: [] }) };
const info = { id: 'model', displayName: 'Test model' };
const tool = (name, args, call_id = name) => ({ type: 'function_call', name, arguments: JSON.stringify(args), call_id });
const respond = (output) => new Response(JSON.stringify({ id: 'response', status: 'completed', output }));
const verdict = (status) => ({ item_id: 'i01', status, headline: 'Checked', evidence: '- **Rule:** checked', recommendation: '- **Fix it** (model): do it.', fixable: false });
beforeEach(() => { globalThis.fetch = async () => respond([]); });
afterEach(() => { globalThis.fetch = originalFetch; });
after(() => rmSync(resourceDir(), { recursive: true, force: true }));

test('no checklist item of this edition is left to a person: none of them is flagged manual or tells the agent to answer manual', () => {
  const all = sections();
  const items = all.flatMap((section) => section.items);
  assert.ok(items.length >= 79, `${items.length} items`);
  for (const item of items) {
    const { how, manual } = foundryGuidance(item.id);
    assert.notEqual(manual, true, `${item.id} is flagged manual`);
    assert.doesNotMatch(how, /\bmanual\b/i, `${item.id}: ${how.slice(0, 100)}`);
  }
  const model = { workspaceId: 'w', modelId: 'm', loadDefinition: async () => files, executeDax: async () => ({ rowCount: 0, rows: [] }) };
  for (const section of all) {
    const prompt = reviewPrompt(section, model, info, 'Workspace', 'https://app.fabric.microsoft.com/groups/w/aiskills/a');
    assert.doesNotMatch(prompt, /\bmanual\b/i, section.title);
    assert.match(prompt, /the only statuses are pass, warn, fail and not_applicable/);
  }
});

test('an agent cannot record manual: it is told to verify the check itself, and the verdict it records instead is kept', async () => {
  assert.deepEqual([...AGENT_STATUSES], ['pass', 'warn', 'fail', 'not_applicable']);
  assert.ok(STATUSES.includes('manual'), 'older saved reviews still contain manual findings');
  const outputs = [];
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body);
    if (Array.isArray(request.input)) outputs.push(...request.input.map((entry) => entry.output));
    return ++calls === 1 ? respond([tool('record_item_result', verdict('manual'), 'first')]) : respond([tool('record_item_result', verdict('warn'), 'second')]);
  };
  const section = { id: 's1', title: 'Model', scope: 'model', notes: [], items: [{ id: 'i01', text: 'Check schema', critical: false }] };
  const result = await reviewSection(client, { section, itemIds: ['i01'], model, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 5_000 });
  assert.equal(outputs[0], NO_MANUAL_ANSWER);
  assert.match(NO_MANUAL_ANSWER, /record pass, warn, fail or not_applicable/);
  assert.match(NO_MANUAL_ANSWER, /stated in the evidence \(what could not be verified and why\)/);
  assert.match(NO_MANUAL_ANSWER, /could not be read in this run, never a warn or a fail of the model/, 'it says what the verdict rules say about a limit of the run');
  assert.equal(result.findings.get('i01').status, 'warn');
  assert.equal(result.failures.size, 0);
});

test('an unknown status is refused with the statuses an agent may use', async () => {
  const outputs = [];
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body);
    if (Array.isArray(request.input)) outputs.push(...request.input.map((entry) => entry.output));
    return ++calls === 1 ? respond([tool('record_item_result', verdict('maybe'), 'first')]) : respond([tool('record_item_result', verdict('pass'), 'second')]);
  };
  const section = { id: 's1', title: 'Model', scope: 'model', notes: [], items: [{ id: 'i01', text: 'Check schema', critical: false }] };
  const result = await reviewSection(client, { section, itemIds: ['i01'], model, info, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 5_000 });
  assert.equal(outputs[0], 'Invalid status. Use one of: pass, warn, fail, not_applicable');
  assert.equal(result.findings.get('i01').status, 'pass');
});
