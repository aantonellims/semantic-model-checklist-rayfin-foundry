import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LIMITS, SIMULATED_ITEMS, coverageRows, evidenceSources, fixOf, renderCoverage } from '../dist/coverage.js';
import { checklist } from '../dist/runs.js';
import { foundryGuidance } from '../dist/foundryGuidance.js';
import { PREP_FOR_AI_ITEMS } from '../dist/prepForAi.js';
import { AI_FACT_ITEMS, AI_SCOPE_ITEMS } from '../dist/aiScope.js';
import { DATA_AGENT_ITEMS, FINDINGS_ITEMS, GIT_ITEMS, REPORT_ITEMS, VISUAL_ITEMS } from '../dist/engine.js';
import { resourceDir } from '../dist/resources.js';

after(() => rmSync(resourceDir(), { recursive: true, force: true }));
const file = fileURLToPath(new URL('../../../../docs/task-coverage.md', import.meta.url));

test('docs/task-coverage.md is up to date: regenerate it with `node scripts/coverage.mjs` after changing the checklist, the guidance or the evidence', () => {
  assert.equal(readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), renderCoverage(checklist()));
});

test('the coverage lists every item once, each with the evidence it gets, and no item is left to a person', () => {
  const sections = checklist();
  const rows = coverageRows(sections);
  const total = sections.flatMap((section) => section.items).length;
  assert.equal(rows.length, total);
  assert.equal(new Set(rows.map((row) => row.id)).size, total);
  for (const row of rows) {
    assert.ok(row.sources.includes('TMDL'), row.id);
    assert.ok(row.how.length > 40, row.id);
  }
  const text = renderCoverage(sections);
  assert.doesNotMatch(text, /\bmanual\b/i);
  assert.match(text, /\| i14 \|.*\| TMDL, report scan \|/);
  assert.match(text, /\| i79 \|.*\| TMDL, report scan \|/);
  assert.match(text, /\| i54 \|.*\| TMDL, Data Agent digest, Git \|/);
  assert.match(text, /\| i76 \|.*\| TMDL, live DAX, Prep for AI digest, AI scope, simulation \|/);
  assert.match(text, /\| i08 \|.*\| TMDL, AI scope, Computed facts \|/);
  assert.match(text, new RegExp(`Every one of the ${total} items is executed by an agent`));
});

test('each item says what the Improve page can propose for it, from the same contracts the proposals are judged by', () => {
  const text = renderCoverage(checklist());
  const fix = (id) => text.split('\n').find((line) => line.startsWith(`| ${id} |`)).split(' | ').at(-2);
  assert.equal(fixOf('i01'), 'Changes to relationships, key columns and new measures (and showing or hiding fields where the change needs them)');
  assert.equal(fix('i01'), fixOf('i01'));
  assert.equal(fixOf('i09'), 'Changes to descriptions');
  assert.equal(fixOf('i58'), 'Changes to DAX expressions (and descriptions where the change needs them)');
  assert.equal(fixOf('i03'), 'None: a step for people, not a change to the model');
  assert.equal(fixOf('i10'), 'A draft to type in Power BI Desktop (the Synonyms box of the Properties pane)');
  assert.equal(fixOf('i22'), 'A draft to paste in the Data Agent');
  assert.equal(fixOf('i78'), 'None: only the Power BI service or a report can change it');
  assert.equal(fixOf('i28'), 'Changes to showing or hiding fields; otherwise a draft to paste in Prep data for AI');
  for (const row of coverageRows(checklist())) assert.ok(row.fix, `${row.id} says what can be proposed`);
});

test('the evidence of each item follows the sets the engine uses to build the task', () => {
  for (const section of checklist()) {
    for (const item of section.items) {
      const sources = evidenceSources(item, section);
      assert.equal(sources.includes('Prep for AI digest'), PREP_FOR_AI_ITEMS.has(item.id), item.id);
      assert.equal(sources.includes('AI scope'), AI_SCOPE_ITEMS.has(item.id), item.id);
      assert.equal(sources.includes('Computed facts'), AI_FACT_ITEMS.has(item.id), item.id);
      assert.equal(sources.includes('report scan'), REPORT_ITEMS.has(item.id) || VISUAL_ITEMS.has(item.id), item.id);
      assert.equal(sources.includes('Git'), GIT_ITEMS.has(item.id), item.id);
      assert.equal(sources.includes('earlier findings'), FINDINGS_ITEMS.has(item.id), item.id);
      assert.equal(sources.includes('Data Agent digest'), section.scope === 'dataagent' || DATA_AGENT_ITEMS.has(item.id), item.id);
      assert.equal(sources.includes('simulation'), SIMULATED_ITEMS.has(item.id), item.id);
    }
  }
});

test('every limit that the coverage promises is something the guidance tells the agent to state in its evidence', () => {
  const ids = checklist().flatMap((section) => section.items.map((item) => item.id));
  for (const [id, limit] of Object.entries(LIMITS)) {
    assert.ok(ids.includes(id), `${id} is not a checklist item`);
    assert.match(foundryGuidance(id).how, limit.says, `${id}: the guidance does not make the agent state "${limit.note}"`);
  }
  for (const id of SIMULATED_ITEMS) assert.ok(LIMITS[id], `${id} is simulated but states no limit`);
});
