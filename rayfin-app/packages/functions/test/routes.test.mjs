import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ROUTES, ROUTE_LABELS, ROUTE_PLACES, isDraftable, isProposable, routeOf, withRoute } from '../dist/routes.js';
import { foundryGuidance } from '../dist/foundryGuidance.js';
import { fixOf } from '../dist/coverage.js';
import { INSTRUCTION_ITEMS, OUTSIDE_DEFINITION_ITEMS, SERVICE_ONLY_ITEMS, EXAMPLE_PROMPTS_ITEM } from '../dist/prepForAi.js';
import { loadChecklist } from '../dist/core/checklist.js';
import { resourceDir } from '../dist/resources.js';

after(() => rmSync(resourceDir(), { recursive: true, force: true }));
const items = () => loadChecklist(join(resourceDir(), 'checklist.md'), join(resourceDir(), 'checklist-extra.md'))
  .flatMap((section) => section.items.map((item) => ({ ...item, section })));

test('every one of the 79 checklist items has a known route, whether or not a definition edit can fix it', () => {
  const all = items();
  assert.equal(all.length, 79);
  for (const item of all) {
    for (const fixable of [true, false]) assert.ok(ROUTES.includes(routeOf(item.id, fixable)), `${item.id} fixable=${fixable}`);
  }
  assert.deepEqual(Object.keys(ROUTE_LABELS).sort(), [...ROUTES].sort());
});

test('model structure, naming, descriptions, summarization and DAX checks are fixed by the app only when a definition edit can do it', () => {
  for (const id of ['i01', 'i02', 'i05', 'i06', 'i08', 'i09', 'i11', 'i12', 'i13', 'i14', 'i15', 'i57', 'i58', 'i60', 'i69', 'i75']) {
    assert.equal(routeOf(id, true), 'agent-editable', id);
    assert.equal(routeOf(id, false), 'process', id);
  }
  for (const id of ['i04', 'i07']) for (const fixable of [true, false]) assert.equal(routeOf(id, fixable), 'process', id);
});

test('a check that no edit of the definition can resolve is a process step whatever the reviewer says: the memory analysis and the steps that only gather evidence', () => {
  for (const id of ['i03', 'i70', 'i71']) for (const fixable of [true, false]) assert.equal(routeOf(id, fixable), 'process', `${id} fixable=${fixable}`);
  assert.deepEqual(withRoute({ itemId: 'i03', status: 'warn', fixable: true, headline: 'h', evidence: 'e', recommendation: 'r' }), {
    itemId: 'i03', status: 'warn', fixable: false, headline: 'h', evidence: 'e', recommendation: 'r', route: 'process', draftable: false,
  });
  assert.equal(isProposable(routeOf('i03', true), true), false);
});

test('what Microsoft says the user configures in Prep data for AI is never a definition edit: AI data schema, verified answers, AI instructions', () => {
  for (const id of ['i17', 'i18', 'i19', 'i20', 'i21', 'i23', 'i24', 'i25', 'i26', 'i27', 'i30', 'i31', 'i32', 'i33', 'i34', 'i35', 'i36', 'i37', 'i38']) {
    for (const fixable of [true, false]) assert.equal(routeOf(id, fixable), 'user-config', `${id} fixable=${fixable}`);
  }
});

test('synonyms are typed in Power BI Desktop, never in Prep data for AI, which has no synonyms editor: the check of synonyms has a route and a label of its own', () => {
  for (const fixable of [true, false]) assert.equal(routeOf('i10', fixable), 'desktop-config', `fixable=${fixable}`);
  assert.equal(ROUTE_LABELS['desktop-config'], 'You configure in Power BI Desktop');
  assert.deepEqual(withRoute({ itemId: 'i10', status: 'warn', fixable: true, headline: 'h', evidence: 'e', recommendation: 'r' }), {
    itemId: 'i10', status: 'warn', fixable: false, headline: 'h', evidence: 'e', recommendation: 'r', route: 'desktop-config', draftable: true,
  });
  assert.match(fixOf('i10'), /Power BI Desktop \(the Synonyms box of the Properties pane\)/);
  assert.doesNotMatch(foundryGuidance('i10').how, /(?:in|open|opens|to|at) Prep data for AI|Prep (?:data )?for AI ?>/, 'the guidance never sends the owner to Prep data for AI');
});

/** What sends the owner to a place: a check never sends the owner to the place of another route than its own. */
const SENDS_TO = {
  'user-config': /(?:in|open|opens|to|at) Prep data for AI|Prep (?:data )?for AI ?>/,
  'desktop-config': /Synonyms box/,
  'data-agent': /in the Data Agent\b/,
};

test('every route badge agrees with the text of its checks: the guidance, the note to the agent and the coverage table name the place of the badge, never another', () => {
  for (const item of items()) {
    for (const fixable of [true, false]) {
      const route = routeOf(item.id, fixable);
      const place = ROUTE_PLACES[route];
      if (!place) continue;
      assert.ok(ROUTE_LABELS[route].includes(place), `the label of ${route} names ${place}`);
      if (route === routeOf(item.id, true)) assert.ok(foundryGuidance(item.id).how.includes(place), `${item.id}: its guidance names ${place}, the place of its badge`);
      if (route === routeOf(item.id, false)) assert.ok(fixOf(item.id).includes(place), `${item.id}: the coverage table names ${place}`);
      for (const [other, sends] of Object.entries(SENDS_TO)) {
        if (other !== route && route === routeOf(item.id, true)) assert.doesNotMatch(foundryGuidance(item.id).how, sends, `${item.id} (${ROUTE_LABELS[route]}) never sends the owner to the place of ${ROUTE_LABELS[other]}`);
      }
    }
  }
});

test('the sets the Prep for AI code already keeps agree with the routes', () => {
  for (const id of SERVICE_ONLY_ITEMS) assert.equal(routeOf(id, true), 'user-config', id);
  for (const id of INSTRUCTION_ITEMS) assert.equal(routeOf(id, true), 'user-config', id);
  assert.equal(routeOf(EXAMPLE_PROMPTS_ITEM, true), 'user-config');
  for (const id of OUTSIDE_DEFINITION_ITEMS) assert.equal(routeOf(id, true), 'service-only', id);
});

test('Data Agent settings, and the visibility of fields a verified answer needs, have their own routes', () => {
  for (const id of ['i22', 'i39', 'i41', 'i42', 'i43', 'i44', 'i55', 'i56']) assert.equal(routeOf(id, true), 'data-agent', id);
  assert.equal(routeOf('i40', true), 'user-config', 'what the baseline test finds is closed in Prep data for AI: the Data Agent passes no instruction of its own to the DAX of a semantic model');
  assert.equal(routeOf('i28', true), 'agent-editable');
  assert.equal(routeOf('i28', false), 'user-config');
  for (const id of ['i16', 'i29', 'i45', 'i46', 'i47', 'i50', 'i53', 'i54']) assert.equal(routeOf(id, true), 'process', id);
  assert.equal(routeOf('i76', true), 'agent-editable');
  assert.equal(routeOf('i76', false), 'user-config');
  assert.equal(routeOf('i77', false), 'user-config');
});

test('an unknown or malformed item id is a process step, never a change the app offers', () => {
  for (const id of ['', 'x', 'i0', 'i', 'i200', 'i80', 'i-1', 'I05']) assert.equal(routeOf(id, true), 'process', id);
});

test('only definition edits and drafts can be proposed, and drafts are for settings the user configures', () => {
  assert.equal(isDraftable('user-config'), true);
  assert.equal(isDraftable('desktop-config'), true);
  assert.equal(isDraftable('data-agent'), true);
  for (const route of ['agent-editable', 'service-only', 'process']) assert.equal(isDraftable(route), false, route);
  assert.equal(isProposable('agent-editable', true), true);
  assert.equal(isProposable('agent-editable', false), false);
  assert.equal(isProposable('user-config', false), true);
  assert.equal(isProposable('data-agent', false), true);
  assert.equal(isProposable('service-only', true), false);
  assert.equal(isProposable('process', true), false);
});

test('a finding that asks for action gets its route, a fix flag that means a definition edit, and a draft flag; a finding that does not stays plain', () => {
  const base = { itemId: 'i09', headline: 'h', evidence: 'e', recommendation: 'r', updatedAt: 't' };
  assert.deepEqual(withRoute({ ...base, status: 'warn', fixable: true }), { ...base, status: 'warn', fixable: true, route: 'agent-editable', draftable: false });
  assert.deepEqual(withRoute({ ...base, itemId: 'i35', status: 'fail', fixable: true }), { ...base, itemId: 'i35', status: 'fail', fixable: false, route: 'user-config', draftable: true });
  assert.deepEqual(withRoute({ ...base, itemId: 'i78', status: 'warn', fixable: false }), { ...base, itemId: 'i78', status: 'warn', fixable: false, route: 'service-only', draftable: false });
  for (const status of ['pass', 'not_applicable', 'error']) {
    const plain = withRoute({ ...base, status, fixable: true });
    assert.equal(plain.route, undefined, status);
    assert.equal(plain.fixable, false, status);
  }
  assert.equal(withRoute({ ...base, status: 'manual', fixable: false }).route, 'process');
});
