import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadChecklist, parseChecklist } from '../dist/core/checklist.js';
import { agentForSection } from '../dist/engine.js';
import { resourceDir } from '../dist/resources.js';

after(() => rmSync(resourceDir(), { recursive: true, force: true }));
const served = () => loadChecklist(join(resourceDir(), 'checklist.md'), join(resourceDir(), 'checklist-extra.md'));
const itemsOf = (sections) => sections.flatMap((section) => section.items);

test('item ids are positional and contiguous, and the published checklist still has the 56 items the guidance is keyed to', () => {
  const ids = itemsOf(served()).map((item) => item.id).sort();
  assert.deepEqual(ids, Array.from({ length: ids.length }, (_, index) => `i${String(index + 1).padStart(2, '0')}`));
  // The guidance of every item is keyed by its position: a row added upstream would shift every id after it, so this is the place to notice.
  const published = itemsOf(parseChecklist(readFileSync(join(resourceDir(), 'checklist.md'), 'utf8')));
  assert.equal(published.length, 56, 'checklist.md changed: the ids after a new or removed row shift, so re-key the guidance and update this number');
  assert.equal(ids.length, 56 + itemsOf(parseChecklist(readFileSync(join(resourceDir(), 'checklist-extra.md'), 'utf8'))).length);
});

test('a section is about a Data Agent when a marker line says so, and the sections Microsoft publishes are recognised by their title', () => {
  const sections = parseChecklist([
    '## Tuning', '- [ ] one',
    '## Agent configured', '**A note about it**', '<!-- scope: dataagent -->', '- [ ] two',
    '## Data Agent Configuration', '- [ ] three',
    '## Testing and Validation', '<!-- scope: model -->', '- [ ] four',
  ].join('\n'));
  assert.deepEqual(sections.map((section) => section.scope), ['model', 'dataagent', 'dataagent', 'model']);
  assert.deepEqual(itemsOf(sections).map((item) => item.text), ['one', 'two', 'three', 'four'], 'a marker is neither an item nor a note');
  assert.deepEqual(sections[1].notes, ['A note about it']);
  assert.equal(parseChecklist('<!-- scope: dataagent -->\n## Late\n- [ ] x')[0].scope, 'model', 'a marker applies to the section it sits in');
});

test('the sections this edition adds follow the first one, AI Readiness needs no Data Agent, and the Data Agent sections stay the Microsoft ones', () => {
  const sections = served();
  assert.deepEqual(sections.slice(0, 4).map((section) => section.title), ['Semantic Model Optimization', 'DAX Best Practices', 'Question-to-DAX Validation (run by the agent)', 'AI Readiness']);
  assert.deepEqual(sections[2].items.map((item) => item.id), ['i70', 'i71', 'i72', 'i73', 'i74', 'i75', 'i76', 'i77']);
  assert.deepEqual(sections[3].items.map((item) => [item.id, item.critical]), [['i78', false], ['i79', false]], 'the Q&A setting is important, not a showstopper: it is retiring and the app often cannot read it');
  assert.deepEqual(sections.filter((section) => section.scope === 'dataagent').map((section) => section.title), ['Data Agent Configuration', 'Testing and Validation']);
  assert.equal(sections[3].id, 's9', 'the new section is the ninth');
  assert.deepEqual(['s8', 's9'].map(agentForSection), ['dax', 'prepai'], 'the phrasing and value checks go to the DAX agent, the Q&A and visual title checks to the Prep for AI agent');
});
