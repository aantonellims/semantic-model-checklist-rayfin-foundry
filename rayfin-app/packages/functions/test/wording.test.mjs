import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadChecklist } from '../dist/core/checklist.js';
import { foundryGuidance } from '../dist/foundryGuidance.js';
import { AGENT_WORDING, checklist, scoped, withAgentWording } from '../dist/runs.js';
import { resourceDir } from '../dist/resources.js';

after(() => rmSync(resourceDir(), { recursive: true, force: true }));

const published = () => loadChecklist(join(resourceDir(), 'checklist.md'), join(resourceDir(), 'checklist-extra.md')).flatMap((section) => section.items);
const served = () => checklist().flatMap((section) => section.items);

test('every reworded row still matches the published text it replaces, so a checklist update cannot leave a stale wording behind', () => {
  const items = new Map(published().map((item) => [item.id, item]));
  for (const wording of AGENT_WORDING) {
    const item = items.get(wording.id);
    assert.ok(item, `${wording.id} is no longer in the checklist`);
    assert.match(item.text, wording.published, `${wording.id}: ${item.text}`);
  }
});

test('only the reworded rows differ from the published checklist: ids and order are unchanged, and so are the flags apart from the three rows this edition decides', () => {
  const before = published();
  const after = served();
  assert.deepEqual(after.map((item) => item.id), before.map((item) => item.id));
  const reworded = new Set(AGENT_WORDING.map((wording) => wording.id));
  // A star schema is only strongly recommended, and the names and the descriptions are required (see readiness.ts): `critical` says showstopper once the checklist is served.
  const decided = new Map([['i01', false], ['i08', true], ['i09', true]]);
  for (const [index, item] of after.entries()) {
    const original = before[index];
    assert.equal(item.critical, decided.has(item.id) ? decided.get(item.id) : original.critical, item.id);
    if (reworded.has(item.id)) assert.notEqual(item.text, original.text, item.id);
    else if (item.id === 'i01') assert.equal(item.text, original.text.replace(/^\u26A0\uFE0F?/u, ''), 'the warning sign of a row that is no longer critical is dropped, and nothing else');
    else assert.equal(item.text, original.text, item.id);
  }
});

test('no row served to the app sends a person to a notebook, and the notebook rows say that the agent does the work', () => {
  for (const item of served()) assert.doesNotMatch(item.text, /\bin a (?:Fabric )?notebook\b/i, `${item.id}: ${item.text}`);
  const byId = new Map(served().map((item) => [item.id, item.text]));
  assert.match(byId.get('i02'), /Best Practice Analyzer/);
  assert.match(byId.get('i02'), /run by the agent/);
  assert.match(byId.get('i03'), /Memory Analyzer/);
  assert.match(byId.get('i03'), /run by the agent/);
});

test('the Data Agent rows are reworded too, and only when the review has a Data Agent', () => {
  const withAgent = scoped('https://app.fabric.microsoft.com/groups/w/aiskills/a').flatMap((section) => section.items);
  const without = scoped('').flatMap((section) => section.items);
  assert.match(withAgent.find((item) => item.id === 'i51').text, /Python SDK is not used/);
  assert.match(withAgent.find((item) => item.id === 'i52').text, /not available to this app/);
  assert.equal(without.some((item) => item.id === 'i51' || item.id === 'i52'), false);
  assert.match(without.find((item) => item.id === 'i02').text, /no notebook needed/);
});

test('the Best Practice Analyzer finding says which rules the agent assessed, and never presents its own assessment as the notebook\'s output', async () => {
  const { how } = foundryGuidance('i02');
  assert.match(how, /evidence = first one line "\*\*Rules assessed:\*\* <the rule families you checked/);
  assert.match(how, /then a markdown table with columns Severity \| Rule \(plain words\)/);
  assert.match(how, /never present it as the output of the Best Practice Analyzer notebook or of Tabular Editor/);
  assert.match(how, /headline = "N rule violations found \(X high, Y medium, Z low\)"/, 'the headline format of the published guidance is kept');
});

test('the marker that flags a critical row is kept in front of the new wording, and an unrelated row with the same id is left alone', () => {
  const critical = withAgentWording({ id: 'i02', text: '\u26A0\uFE0F Run Best Practice Analyzer in a Fabric notebook', critical: true });
  assert.match(critical.text, /^\u26A0\uFE0F Assess the model against Best Practice Analyzer rules/);
  assert.equal(critical.critical, true);
  const other = { id: 'i02', text: 'Something else entirely', critical: false };
  assert.equal(withAgentWording(other), other);
});
