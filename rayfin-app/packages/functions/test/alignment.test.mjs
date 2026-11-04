import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_AGENT_ITEMS, FINDINGS_ITEMS, GIT_ITEMS, REPORT_ITEMS, VISUAL_ITEMS } from '../dist/engine.js';
import { foundryGuidance } from '../dist/foundryGuidance.js';
import { PREP_FOR_AI_ITEMS } from '../dist/prepForAi.js';
import { loadChecklist } from '../dist/core/checklist.js';
import { resourceDir } from '../dist/resources.js';

after(() => rmSync(resourceDir(), { recursive: true, force: true }));
const sections = () => loadChecklist(join(resourceDir(), 'checklist.md'), join(resourceDir(), 'checklist-extra.md'));

// The review function groups the checks of a section into steps of its own, so the evidence an item needs has to be attached to the
// item itself, not to the section: a step with only that item must still carry it.
const CARRIES = [
  ['the Prep for AI configuration', /Prep for AI configuration (of this task|in the task)|in the Prep for AI configuration of this task|task's Prep for AI configuration|overlap analysis in the digest|from the AI data schema|AI data schema marks/, (item) => PREP_FOR_AI_ITEMS.has(item.id)],
  ['the Data Agent digest', /Data Agent digest/, (item, section) => section.scope === 'dataagent' || DATA_AGENT_ITEMS.has(item.id)],
  ['the report-level measures', /report-level measures/, (item) => REPORT_ITEMS.has(item.id)],
  ['the report visuals', /snapshot of the report visuals/, (item) => VISUAL_ITEMS.has(item.id)],
  ['the Git connection', /Git connection/, (item) => GIT_ITEMS.has(item.id)],
  ['the findings so far', /findings of this review so far/, (item) => FINDINGS_ITEMS.has(item.id)],
];

test('an item whose guidance points at evidence in the task is handed that evidence on its own, whatever it is grouped with', () => {
  const problems = [];
  for (const section of sections()) {
    for (const item of section.items) {
      const { how } = foundryGuidance(item.id);
      for (const [name, pattern, carried] of CARRIES) if (pattern.test(how) && !carried(item, section)) problems.push(`${item.id} refers to ${name}, which its step would not carry`);
    }
  }
  assert.deepEqual(problems, []);
});

test('an item that is handed a digest or a scan has guidance that says what to do with it', () => {
  const guidance = new Map(sections().flatMap((section) => section.items.map((item) => [item.id, foundryGuidance(item.id).how])));
  const needs = [
    [PREP_FOR_AI_ITEMS, /Prep for AI configuration|AI data schema|verified answers?|AI instructions|synonyms|digest/i, 'the Prep for AI configuration'],
    [DATA_AGENT_ITEMS, /Data Agent digest/, 'the Data Agent digest'],
    [REPORT_ITEMS, /report-level measures/, 'the report scan'],
    [VISUAL_ITEMS, /snapshot of the report visuals/, 'the report visuals'],
    [GIT_ITEMS, /Git connection/, 'the Git connection'],
    [FINDINGS_ITEMS, /findings of this review so far/, 'the findings so far'],
  ];
  for (const [ids, pattern, name] of needs) {
    for (const id of ids) {
      assert.ok(guidance.has(id), `${id} is not a checklist item`);
      assert.match(guidance.get(id), pattern, `${id} is handed ${name} but its guidance does not mention it`);
    }
  }
});

test('the Data Agent tests that start from the verified answers or the AI data schema read the same Prep for AI configuration as the model checks', () => {
  for (const id of ['i29', 'i40', 'i45', 'i49', 'i50']) assert.ok(PREP_FOR_AI_ITEMS.has(id), id);
});
