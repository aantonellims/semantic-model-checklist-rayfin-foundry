import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BLOCKED_CAP, CLOSE_BLOCKERS, CLOSE_TITLE, CONFIRMED_CAP, EVALUATION_CAP, NICE_TO_HAVE, POINTS, REQUIRED, SHOWSTOPPER_WHY, STRONGLY_RECOMMENDED, VERDICT_TITLES, assessReadiness, recommendedWhy, tierOf, verdictTitle } from '../dist/readiness.js';
import { loadChecklist } from '../dist/core/checklist.js';
import { checklist, scoped, scopeText, scopeTiers, skippedCounts } from '../dist/runs.js';
import { resourceDir } from '../dist/resources.js';

after(() => rmSync(resourceDir(), { recursive: true, force: true }));

const served = () => checklist().flatMap((section) => section.items);
const idsOf = (tier, items = served()) => items.filter((item) => item.tier === tier).map((item) => item.id).sort();

const SHOWSTOPPERS = ['i08', 'i09', 'i17', 'i22', 'i25', 'i39', 'i44', 'i57', 'i70', 'i71'];
const NICE = [
  'i03', 'i04', 'i10', 'i11', 'i23', 'i24', 'i26', 'i27', 'i34', 'i35', 'i40', 'i45', 'i47', 'i48', 'i51', 'i52', 'i53', 'i54', 'i55', 'i56',
  'i59', 'i61', 'i63', 'i64', 'i66', 'i67', 'i68', 'i79',
];

test('the checklist has ten showstoppers, 28 nice-to-have checks and 41 important ones, and every row carries its tier', () => {
  const items = served();
  assert.equal(items.length, 79);
  assert.deepEqual(idsOf('showstopper', items), SHOWSTOPPERS);
  assert.deepEqual(idsOf('nice', items), NICE);
  assert.equal(idsOf('important', items).length, 41);
  assert.ok(items.every((item) => item.tier === tierOf(item)));
  assert.deepEqual(items.filter((item) => item.critical).map((item) => item.id).sort(), SHOWSTOPPERS, 'once the checklist is served, critical says showstopper and nothing else');
  const model = scoped('').flatMap((section) => section.items);
  assert.deepEqual(['showstopper', 'important', 'nice'].map((tier) => idsOf(tier, model).length), [8, 35, 18], 'without a Data Agent: 61 checks');
});

test('the names and the descriptions are required although the checklist does not mark them, and a star schema is strongly recommended although it does', () => {
  const published = loadChecklist(join(resourceDir(), 'checklist.md'), join(resourceDir(), 'checklist-extra.md')).flatMap((section) => section.items);
  const marked = published.filter((item) => item.critical).map((item) => item.id).sort();
  assert.deepEqual(marked, ['i01', 'i17', 'i22', 'i25', 'i39', 'i44', 'i57', 'i70', 'i71'], 'the checklist file is untouched: its own marks are the nine of Microsoft and of the extra sections');

  const items = served();
  const of = (id) => items.find((item) => item.id === id);
  assert.deepEqual([of('i08').tier, of('i08').critical, of('i09').tier, of('i09').critical], ['showstopper', true, 'showstopper', true]);
  assert.match(of('i08').text, /clear, business-friendly names/);
  assert.match(of('i09').text, /Add descriptions to tables, columns, and measures/);
  assert.deepEqual([of('i01').tier, of('i01').critical], ['important', false], 'a star schema never stops the approval');
  assert.ok(!/^\W*\u26A0/u.test(of('i01').text), 'it loses the warning sign that marks a critical row, so that the reports do not print it');
  assert.match(of('i01').text, /^Use star schema with clear fact and dimension tables/);
  assert.ok(of('i17').critical && /^\u26A0/u.test(of('i17').text), 'the other critical rows keep theirs');

  assert.deepEqual(items.filter((item) => item.recommended).map((item) => item.id), ['i01'], 'strongly recommended is the label of one check');
  assert.equal(of('i01').recommended, STRONGLY_RECOMMENDED.i01.why);
  assert.match(of('i01').recommended, /never stops you/);
  assert.equal(items.filter((item) => item.recommended && item.tier !== 'important').length, 0, 'and it is always an important check');
});

test('every showstopper says why, and a required, a strongly recommended and a nice-to-have check is recognised by the words of its row and by no other row', () => {
  const items = served();
  assert.deepEqual(Object.keys(SHOWSTOPPER_WHY).sort(), SHOWSTOPPERS, 'a reason for each showstopper and for nothing else');
  for (const [id, published] of Object.entries(REQUIRED)) {
    assert.deepEqual(items.filter((item) => published.test(item.text)).map((item) => item.id), [id], `${id}: its words match its own row only`);
  }
  assert.deepEqual(Object.keys(REQUIRED).sort(), ['i08', 'i09']);
  for (const [id, { published, why }] of Object.entries(STRONGLY_RECOMMENDED)) {
    assert.ok(why.length > 20, id);
    assert.deepEqual(items.filter((item) => published.test(item.text)).map((item) => item.id), [id], `${id}: its words match its own row only`);
  }
  for (const [id, { published, why }] of Object.entries(NICE_TO_HAVE)) {
    assert.ok(why.length > 4, id);
    assert.deepEqual(items.filter((item) => published.test(item.text)).map((item) => item.id), [id], `${id}: its words match its own row only`);
  }
  assert.deepEqual(Object.keys(NICE_TO_HAVE).sort(), NICE);
});

test('a row whose words changed is never given a tier by its id alone: it stays important, the cautious default', () => {
  assert.equal(tierOf({ id: 'i03', text: 'Something else entirely', critical: false }), 'important');
  assert.equal(tierOf({ id: 'i03', critical: false }), 'important');
  assert.equal(tierOf({ id: 'i03', text: 'Analyze model size and memory as the Semantic Model Memory Analyzer does', critical: false }), 'nice');
  assert.equal(tierOf({ id: 'i77', text: 'whatever', critical: true }), 'showstopper');
  assert.equal(tierOf({ id: 'i01', critical: true, tier: 'important' }), 'important', 'a tier that is given is kept');
  assert.equal(tierOf({ id: 'i12' }), 'important');
  // What this edition decided is decided by the words of the row: another row at the same id is judged by the checklist's own mark.
  assert.equal(tierOf({ id: 'i08', text: 'Use clear, business-friendly names for tables, columns, and measures (not TR_AMT, CustName)', critical: false }), 'showstopper');
  assert.equal(tierOf({ id: 'i08', text: 'Something else entirely', critical: false }), 'important');
  assert.equal(tierOf({ id: 'i09', critical: false }), 'important');
  assert.equal(tierOf({ id: 'i01', text: '\u26A0\uFE0FUse star schema with clear fact and dimension tables', critical: true }), 'important');
  assert.equal(tierOf({ id: 'i01', text: '\u26A0\uFE0FSomething else entirely', critical: true }), 'showstopper', 'a critical mark on a row this edition did not decide stands');
  assert.equal(tierOf({ id: 'i01', critical: true }), 'showstopper');
  assert.equal(recommendedWhy({ id: 'i01', text: 'Use star schema with clear fact and dimension tables' }), STRONGLY_RECOMMENDED.i01.why);
  assert.equal(recommendedWhy({ id: 'i01', text: 'Something else entirely' }), undefined);
  assert.equal(recommendedWhy({ id: 'i02', text: 'Use star schema' }), undefined);
});

// Two showstoppers (15 points each at best), four important checks (3.75 each) and two nice-to-have ones (2.5 each).
const item = (id, over = {}) => ({ id, text: `Check ${id}`, critical: false, ...over });
const small = [{ items: [
  item('i01', { critical: true }), item('i17', { critical: true }),
  item('i02'), item('i05'), item('i06'), item('i08'),
  item('i03', { text: 'Run Semantic Model Memory Analyzer' }), item('i04', { text: 'If using Direct Lake semantic model' }),
] }];
const results = (overrides = {}, rest = 'pass') => small[0].items.map(({ id }) => ({ itemId: id, status: overrides[id] ?? rest }))
  .filter((entry) => entry.status !== 'not run');
const evaluated = (score, state = 'ok') => ({ state, score, threshold: 0.8 });
const assess = (overrides, extra = {}) => assessReadiness({ sections: small, findings: results(overrides), signoffs: [], ...extra });
const points = (readiness) => [readiness.tiers.showstopper.points, readiness.evaluation.points, readiness.tiers.important.points, readiness.tiers.nice.points];

// Five showstoppers (6 points each at best): enough of them for one that fails to leave a score high enough to be held back.
const wide = [{ items: [
  ...['i01', 'i17', 'i22', 'i57', 'i70'].map((id) => item(id, { critical: true })),
  item('i02'), item('i05'), item('i06'), item('i08'),
  item('i03', { text: 'Run Semantic Model Memory Analyzer' }), item('i04', { text: 'If using Direct Lake semantic model' }),
] }];
const assessWide = (overrides = {}, extra = {}) => assessReadiness({
  sections: wide, signoffs: [], ...extra,
  findings: wide[0].items.map(({ id }) => ({ itemId: id, status: overrides[id] ?? 'pass' })).filter((entry) => entry.status !== 'not run'),
});

test('the score is 100 points: 30 for the showstoppers, 50 for the evaluation, 15 for the important checks and 5 for the nice-to-have ones', () => {
  assert.deepEqual(POINTS, { foundation: 30, tested: 50, quality: 15, polish: 5 });
  const perfect = assess({}, { evaluation: evaluated(1) });
  assert.deepEqual([perfect.verdict, perfect.score, perfect.band, perfect.caveats], ['ready', 100, 'high', []]);
  assert.deepEqual(points(perfect), [30, 50, 15, 5]);

  // Nothing but the evaluation changes: a warning earns half of its share, a failure nothing, and what does not apply is left out.
  const mixed = assess({ i02: 'warn', i05: 'fail', i03: 'warn', i04: 'not_applicable' }, { evaluation: evaluated(0.8) });
  assert.deepEqual(points(mixed), [30, 40, 9.4, 2.5]);
  assert.deepEqual([mixed.tiers.important.passed, mixed.tiers.important.warned, mixed.tiers.important.failed, mixed.tiers.important.applicable], [2, 1, 1, 4]);
  assert.deepEqual([mixed.tiers.nice.total, mixed.tiers.nice.applicable], [2, 1], 'a check that does not apply is not in the denominator');
  assert.equal(mixed.score, 82);
});

test('a warning or a failure that counted what is in place earns that much of its share, and one that counted nothing earns what it always did', () => {
  const part = (done, of) => [{ what: 'columns', done, of }];
  const withProgress = (entries, extra = {}) => assessReadiness({ sections: small, signoffs: [], ...extra, findings: results(Object.fromEntries(entries.map(([id, status]) => [id, status]))).map((entry) => {
    const found = entries.find(([id]) => id === entry.itemId);
    return found?.[2] ? { ...entry, progress: found[2] } : entry;
  }) });

  // i01 is one of two showstoppers (15 points at best): three quarters in place earns three quarters of its share instead of a half.
  const base = assess({ i01: 'warn' });
  const most = withProgress([['i01', 'warn', part(3, 4)]]);
  assert.deepEqual([base.tiers.showstopper.points, most.tiers.showstopper.points], [22.5, 26.3], '30 x (0.5 + 1) / 2 before, 30 x (0.75 + 1) / 2 now');
  assert.deepEqual([most.score, base.score], [46, 43]);

  // A warning is never worth less than it was, and never as much as a pass.
  assert.equal(withProgress([['i01', 'warn', part(1, 4)]]).tiers.showstopper.points, 22.5, 'a quarter in place: the half it always earned');
  assert.ok(Math.abs(withProgress([['i01', 'warn', part(999, 1000)]]).tiers.showstopper.points - 29.25) < 0.06, 'nearly all in place: at most 95 % of the share, so 30 x (0.95 + 1) / 2');

  // A failure earns what is in place, up to 45 %, and nothing when it counted nothing.
  const failing = assess({ i01: 'fail' });
  const started = withProgress([['i01', 'fail', part(1, 4)]]);
  assert.deepEqual([failing.tiers.showstopper.points, started.tiers.showstopper.points], [15, 18.8], '30 x (0 + 1) / 2 before, 30 x (0.25 + 1) / 2 now');
  assert.ok(Math.abs(withProgress([['i01', 'fail', part(3, 4)]]).tiers.showstopper.points - 21.75) < 0.06, 'a failure never earns more than 45 %');
  assert.equal(withProgress([['i01', 'pass', part(1, 4)]]).tiers.showstopper.points, 30, 'a pass is a pass whatever is attached to it');
  assert.equal(withProgress([['i01', 'not_applicable', part(1, 4)]]).tiers.showstopper.applicable, 1);

  // The same checks in the other tiers: three important checks warn at 75 %, 50 % and nothing counted.
  const tiered = withProgress([['i02', 'warn', part(3, 4)], ['i05', 'warn', part(1, 2)], ['i06', 'warn']]);
  assert.equal(tiered.tiers.important.points, 10.3, 'of four important checks: 15 x (0.75 + 0.5 + 0.5 + pass) / 4 = 10.3125');
  assert.deepEqual([tiered.tiers.important.counted, tiered.tiers.important.inPlace], [2, 63], 'two counted, 75 % and 50 % in place: 63 % on average');
  assert.deepEqual([tiered.tiers.showstopper.counted, tiered.tiers.nice.counted], [undefined, undefined], 'a tier where nothing was counted says nothing about it');

  // What is stored in the database is the JSON text, and a progress that cannot be used is the same as none.
  const stored = withProgress([['i01', 'warn', JSON.stringify(part(3, 4))]]);
  assert.equal(stored.tiers.showstopper.points, 26.3);
  assert.equal(withProgress([['i01', 'warn', '[{"what":"columns","done":9,"of":4}]']]).tiers.showstopper.points, 22.5, 'more done than of: half, as before');
  assert.equal(withProgress([['i01', 'warn', '']]).tiers.showstopper.points, 22.5);
});

test('a showstopper that counted what is in place is worth less to put right, and a person\'s word is worth at least half', () => {
  const part = [{ what: 'columns', done: 3, of: 4 }];
  const warn = assessReadiness({ sections: small, signoffs: [], findings: results({ i01: 'warn' }).map((entry) => (entry.itemId === 'i01' ? { ...entry, progress: part } : entry)) });
  assert.equal(warn.showstoppers.find((entry) => entry.itemId === 'i01').gain, 3.8, 'a quarter of 15 points is still to earn: 3.75');
  assert.equal(assess({ i01: 'warn' }).showstoppers.find((entry) => entry.itemId === 'i01').gain, 7.5, 'and half of it when nothing was counted');

  const quarter = [{ what: 'columns', done: 1, of: 4 }];
  const failing = (progress, signoffs = []) => assessReadiness({
    sections: wide, signoffs, evaluation: evaluated(0.9),
    findings: wide[0].items.map(({ id }) => ({ itemId: id, status: id === 'i01' ? 'fail' : 'pass', ...(id === 'i01' && progress ? { progress } : {}) })),
  });
  const none = failing(undefined);
  const counted = failing(quarter);
  assert.equal(none.showstoppers[0].gain, 6, 'nothing counted: the whole share of six points');
  assert.equal(counted.showstoppers[0].gain, 4.5, 'a quarter in place: three quarters of six points');
  assert.deepEqual([none.tiers.showstopper.points, counted.tiers.showstopper.points], [24, 25.5], 'and what is in place has been earned');
  assert.deepEqual([none.potential, counted.potential], [95, 95], 'so putting it right reaches the same score, from a higher one');
  const confirmed = failing(quarter, [{ itemId: 'i01', done: true }]);
  assert.equal(confirmed.showstoppers[0].gain, 3, 'marked done: at least half of its share, whatever was counted');
  assert.equal(confirmed.showstoppers[0].state, 'confirmed');
});

test('a showstopper that fails blocks the verdict and keeps the score out of the high band, but never lower than the points that were earned', () => {
  assert.deepEqual([BLOCKED_CAP, CONFIRMED_CAP, EVALUATION_CAP], [79, 79, 79], 'one below the high band');
  const blocked = assessWide({ i01: 'fail' }, { evaluation: evaluated(0.9) });
  assert.deepEqual([blocked.verdict, blocked.blocking, blocked.cap, blocked.score, blocked.band], ['blocked', ['i01'], { at: BLOCKED_CAP, reason: 'blocked' }, BLOCKED_CAP, 'medium']);
  assert.equal(points(blocked)[0], 24, 'the points are still earned honestly: only the number shown is held');
  assert.equal(blocked.showstoppers.find((entry) => entry.itemId === 'i01').state, 'failing');

  const modest = assess({ i01: 'fail' }, { evaluation: evaluated(0.8) });
  assert.deepEqual([modest.verdict, modest.cap, modest.score, modest.band], ['blocked', undefined, 75, 'medium'], 'a score that is under the cap is shown as it is: a model that answers well is not shown as Low');

  const done = assess({ i01: 'fail' }, { evaluation: evaluated(0.8), signoffs: [{ itemId: 'i01', done: true }] });
  assert.equal(points(done)[0], 22.5, 'a showstopper that still fails but was marked done earns half, like a warning, until a run confirms it');
  assert.deepEqual([done.verdict, done.blocking, done.confirmed, done.cap, done.score, done.band], ['conditional', [], ['i01'], { at: CONFIRMED_CAP, reason: 'confirmed' }, CONFIRMED_CAP, 'medium'], 'the person\'s word cannot take the score into the high band');
  assert.match(done.caveats.join(' '), /still reports a problem and is cleared only because you marked it done \(i01\)/);
  assert.equal(done.showstoppers.find((entry) => entry.itemId === 'i01').state, 'confirmed');

  const low = assess({ i01: 'fail', i02: 'fail', i05: 'fail', i06: 'fail', i08: 'fail' }, { evaluation: evaluated(0.6, 'low'), signoffs: [{ itemId: 'i01', done: true }] });
  assert.deepEqual([low.cap, low.score, low.band], [undefined, 58, 'low'], 'a score that is under the cap anyway is shown as it is');

  const others = assess({ i02: 'fail' }, { evaluation: evaluated(0.8), signoffs: [{ itemId: 'i02', done: true }] });
  assert.equal(others.tiers.important.points, 15, 'a tick on a check that is not a showstopper counts it as handled: it earns its whole share');
  assert.deepEqual(others.decisions, { done: 1, kept: 0, points: 3.8 }, 'and the readiness says how much of the score is the person\'s word: 15 / 4 = 3.75 points');
});

test('a finding that the person keeps as it is counts as handled like one marked done, and only a showstopper that still fails keeps the score out of the high band', () => {
  // An important check that fails and is kept as it is: the whole share, nothing worth a look, and the model can be ready.
  const kept = assess({ i02: 'fail' }, { evaluation: evaluated(0.9), signoffs: [{ itemId: 'i02', done: true, decision: 'kept' }] });
  assert.deepEqual(points(kept), [30, 45, 15, 5]);
  assert.deepEqual([kept.verdict, kept.score, kept.band, kept.caveats, kept.cap], ['ready', 95, 'high', [], undefined]);
  assert.deepEqual(kept.decisions, { done: 0, kept: 1, points: 3.8 });
  const open = assess({ i02: 'fail' }, { evaluation: evaluated(0.9) });
  assert.deepEqual([open.tiers.important.points, open.score, open.decisions], [11.3, 91, undefined], 'the same review without the decision');

  // A showstopper that still fails and is kept: it counts as handled but earns half, the score stays below High, and the caveat says why.
  const showstopper = assessWide({ i57: 'fail' }, { evaluation: evaluated(0.95), signoffs: [{ itemId: 'i57', done: true, decision: 'kept' }] });
  assert.deepEqual([showstopper.verdict, showstopper.blocking, showstopper.confirmed, showstopper.cap, showstopper.score], ['conditional', [], ['i57'], { at: CONFIRMED_CAP, reason: 'confirmed' }, CONFIRMED_CAP]);
  assert.deepEqual(showstopper.showstoppers.find((entry) => entry.itemId === 'i57'), { itemId: 'i57', status: 'fail', state: 'confirmed', why: SHOWSTOPPER_WHY.i57, gain: 3, decision: 'kept' });
  assert.deepEqual(showstopper.caveats, ['1 showstopper still fails and was kept as it is by your decision (i57): it counts as handled, but the score stays below High while it fails.']);
  assert.deepEqual(showstopper.decisions, { done: 0, kept: 1, points: 3 }, 'half of a showstopper share of six points');

  // A showstopper that warns and is kept or marked done: the whole share, and it is no longer worth a look.
  for (const decision of ['kept', 'done']) {
    const warned = assessWide({ i17: 'warn' }, { evaluation: evaluated(0.95), signoffs: [{ itemId: 'i17', done: true, decision }] });
    assert.equal(warned.tiers.showstopper.points, 30, decision);
    assert.equal(warned.showstoppers.find((entry) => entry.itemId === 'i17').decision, decision);
    assert.deepEqual([warned.verdict, warned.caveats], ['ready', []], `${decision}: a warning the person looked at is not worth a look any more`);
  }
  const undecided = assessWide({ i17: 'warn' }, { evaluation: evaluated(0.95) });
  assert.match(undecided.caveats.join(' '), /1 showstopper has a warning \(i17\)/);
  assert.equal(undecided.showstoppers.find((entry) => entry.itemId === 'i17').decision, undefined);

  // A tick that no longer stands (the server leaves it out, done: false) and a tick on a check that passes or does not apply decide nothing.
  const ignored = assess({ i05: 'not_applicable' }, { signoffs: [{ itemId: 'i02', done: false, decision: 'kept' }, { itemId: 'i06', done: true, decision: 'kept' }, { itemId: 'i05', done: true }] });
  assert.equal(ignored.decisions, undefined);
  // A tick saved before decisions existed meant "done".
  assert.deepEqual(assess({ i02: 'warn' }, { signoffs: [{ itemId: 'i02', done: true, decision: null }] }).decisions, { done: 1, kept: 0, points: 1.9 });
});

test('a blocked model says what its showstoppers are worth, and is almost ready when its evaluation is good and few of them stand in the way', () => {
  assert.deepEqual([CLOSE_TITLE, CLOSE_BLOCKERS], ['Almost ready', 2]);
  const blocked = assessWide({ i01: 'fail', i17: 'warn' }, { evaluation: evaluated(0.9) });
  assert.deepEqual(blocked.showstoppers.map((entry) => [entry.itemId, entry.state, entry.gain]), [['i01', 'failing', 6], ['i17', 'warning', 3], ['i22', 'passed', 0], ['i57', 'passed', 0], ['i70', 'passed', 0]],
    'a failure that is put right gains the whole share of 30 points, a warning half of it, and what passes nothing');
  assert.deepEqual([blocked.score, blocked.potential, blocked.close, verdictTitle(blocked), blocked.verdict], [79, 92, true, 'Almost ready', 'blocked'], 'almost ready is still blocked: the verdict waits for the showstopper, the approval never does');
  assert.equal(VERDICT_TITLES.blocked, 'Not ready yet');
  const marked = assessWide({ i01: 'fail' }, { evaluation: evaluated(0.9), signoffs: [{ itemId: 'i01', done: true }] });
  assert.equal(marked.showstoppers[0].gain, 3, 'a showstopper that was only marked done still has half of its share to earn');
  assert.deepEqual([marked.potential, marked.close], [undefined, undefined], 'and nothing blocks the model any more');
  const held = assessWide({ i01: 'fail', i17: 'fail' }, { evaluation: evaluated(0.9), signoffs: [{ itemId: 'i17', done: true }] });
  assert.deepEqual([held.verdict, held.score, held.potential], ['blocked', 79, 79], 'the score that fixing the showstopper would show keeps the caps that still hold: a showstopper that is only marked done');
  const exact = assessWide({ i01: 'fail' }, { evaluation: evaluated(0.99) });
  assert.equal(exact.potential, 99, 'a score below 100 points is never promised as 100');

  const many = (count) => Object.fromEntries(['i01', 'i17', 'i22', 'i57', 'i70'].slice(0, count).map((id) => [id, 'fail']));
  assert.equal(assessWide(many(CLOSE_BLOCKERS), { evaluation: evaluated(0.9) }).close, true, 'as many as CLOSE_BLOCKERS stand in the way');
  for (const [reason, overrides, extra] of [
    ['no evaluation', { i01: 'fail' }, {}],
    ['an evaluation below its threshold', { i01: 'fail' }, { evaluation: evaluated(0.7, 'low') }],
    ['an evaluation of an older version', { i01: 'fail' }, { evaluation: evaluated(0.95, 'stale') }],
    ['more showstoppers than that', many(CLOSE_BLOCKERS + 1), { evaluation: evaluated(0.9) }],
    ['a check that has no result', { i01: 'fail', i02: 'not run' }, { evaluation: evaluated(0.9) }],
  ]) {
    const far = assessWide(overrides, extra);
    assert.deepEqual([far.verdict, far.close, verdictTitle(far)], ['blocked', undefined, 'Not ready yet'], reason);
  }
  assert.equal(verdictTitle(assessWide({}, { evaluation: evaluated(0.9) })), 'Ready to enable', 'the title of a model that is not blocked is the one of its verdict');
  assert.equal(assessWide({}, { evaluation: evaluated(0.9) }).potential, undefined);
});

test('a last evaluation below its threshold keeps the score out of the high band too, so that the number and the caveat say the same', () => {
  const low = assessWide({}, { evaluation: evaluated(0.6, 'low') });
  assert.deepEqual([low.verdict, low.cap, low.score, low.band, low.evaluation.points], ['conditional', { at: EVALUATION_CAP, reason: 'evaluation' }, EVALUATION_CAP, 'medium', 30]);
  assert.match(low.caveats[0], /scored 60 %, below the 80 % threshold/);
  assert.match(assessWide({}, { evaluation: evaluated(0.796, 'low') }).caveats[0], /scored 79\.6 %, below the 80 % threshold/, 'a score below the threshold is never rounded up to it');
  assert.match(assessWide({}, { evaluation: evaluated(0.58, 'low') }).caveats[0], /scored 58 %, below/, 'and a score that is not near it is a whole number');
  const fine = assessWide({}, { evaluation: evaluated(0.8) });
  assert.deepEqual([fine.verdict, fine.cap, fine.score, fine.band], ['ready', undefined, 90, 'high']);
  const modest = assessWide({ i01: 'fail' }, { evaluation: evaluated(0.79, 'low') });
  assert.deepEqual([modest.cap, modest.score], [{ at: BLOCKED_CAP, reason: 'blocked' }, BLOCKED_CAP], 'a failing showstopper is what is said first');
});

test('a showstopper with a warning is a caveat, and so is a missing, old or low evaluation; none of them blocks the approval, which is never blocked', () => {
  const warning = assess({ i01: 'warn' }, { evaluation: evaluated(0.9) });
  assert.deepEqual([warning.verdict, warning.blocking, warning.score, warning.band], ['conditional', [], 88, 'high']);
  assert.match(warning.caveats.join(' '), /1 showstopper has a warning \(i01\)/);

  const untested = assess({});
  assert.deepEqual([untested.verdict, untested.score, untested.band, untested.evaluation.counted], ['conditional', 50, 'high', false]);
  assert.match(untested.caveats[0], /has not been tested with questions yet.*up to 50 more points/);

  const stale = assess({}, { evaluation: evaluated(0.95, 'stale') });
  assert.deepEqual([stale.evaluation.counted, stale.evaluation.points, stale.score], [false, 0, 50], 'an evaluation of an older version of the model earns nothing');
  assert.match(stale.caveats[0], /changed since its last evaluation \(95 %\), so that result does not count until you evaluate it again/);

  const low = assess({}, { evaluation: evaluated(0.6, 'low') });
  assert.deepEqual([low.verdict, low.evaluation.counted, low.evaluation.points, low.score], ['conditional', true, 30, EVALUATION_CAP]);
  assert.match(low.caveats[0], /scored 60 %, below the 80 % threshold/);
});

test('ready needs the showstoppers to pass, an evaluation of the current model at 80 % or more, and nothing left to say', () => {
  assert.equal(assess({}, { evaluation: evaluated(0.8) }).verdict, 'ready');
  assert.equal(assess({}, { evaluation: evaluated(0.79, 'low') }).verdict, 'conditional');
  const careful = assess({ i02: 'fail', i05: 'fail', i06: 'fail', i08: 'fail' }, { evaluation: evaluated(0.8) });
  assert.deepEqual([careful.verdict, careful.score], ['conditional', 30 + 40 + 0 + 5]);
  assert.match(careful.caveats[0], /The score is 75 % \(medium\)/, 'when the score is the only reason, it says so');
  const nearly = assessReadiness({ sections: small, findings: results(), signoffs: [], evaluation: evaluated(0.9886) });
  assert.equal(nearly.score, 99, 'a score below 100 points is never rounded up to 100');
});

test('without an evaluation that counts the checks are scored out of 50 and the band judges the score against that', () => {
  const perfect = assess({});
  assert.deepEqual([perfect.checksOnly, perfect.checksMax, perfect.score, perfect.band], [true, 50, 50, 'high'], 'a model with perfect checks is not "Low" for not having been tested yet');
  // i02 and i05 fail: important earns 7.5 of 15, so raw is 30 + 7.5 + 5 = 42.5 and 42.5 / 50 = 85 %.
  const good = assess({ i02: 'fail', i05: 'fail' });
  assert.deepEqual([good.score, good.band, good.checksOnly], [43, 'high', true]);
  // i02, i05, i06 fail: raw 30 + 3.8 + 5 = 38.8 -> 78 % medium. All four fail: raw 35 -> 70 % medium. Showstoppers warn and others fail: raw 15 + 0 + 5 -> 40 % low.
  assert.deepEqual([assess({ i02: 'fail', i05: 'fail', i06: 'fail' }).band, assess({ i02: 'fail', i05: 'fail', i06: 'fail', i08: 'fail' }).band], ['medium', 'medium']);
  const weak = assess({ i01: 'warn', i17: 'warn', i02: 'fail', i05: 'fail', i06: 'fail', i08: 'fail', i03: 'fail', i04: 'fail' });
  assert.deepEqual([weak.score, weak.band], [15, 'low']);
  for (const state of ['none', 'stale']) {
    const readiness = assess({}, { evaluation: { state, score: 0.9, threshold: 0.8 } });
    assert.deepEqual([readiness.checksOnly, readiness.checksMax, readiness.evaluation.counted], [true, 50, false], state);
  }
  const tested = assess({}, { evaluation: evaluated(0.9) });
  assert.deepEqual([tested.checksOnly, tested.checksMax], [undefined, undefined], 'once an evaluation counts, the score is out of 100 and has no checksOnly marker');
  assert.equal(assess({ i02: 'fail', i05: 'fail', i06: 'fail', i08: 'fail' }, { evaluation: evaluated(0) }).band, 'low', 'a counted evaluation of 0 % is judged out of 100: 35 points is Low');
});

test('a failing showstopper keeps the checks out of the high band before an evaluation as well: 79 of 100 is 39 of 50', () => {
  // One showstopper of five fails: the checks earn 44 of 50 (88 %), which would be "High" next to a verdict that says "Not ready yet".
  const failing = assessWide({ i57: 'fail' });
  assert.deepEqual([failing.checksOnly, failing.verdict, failing.score, failing.band, failing.cap], [true, 'blocked', 39, 'medium', { at: 39, reason: 'blocked' }]);
  assert.equal(failing.potential, 50, 'what the fix is worth is said in the same points');
  // The word of the person is not evidence either: a showstopper marked done still keeps the score out of the high band until a run confirms it.
  const confirmed = assessWide({ i57: 'fail' }, { signoffs: [{ itemId: 'i57', done: true }] });
  assert.deepEqual([confirmed.verdict, confirmed.score, confirmed.band, confirmed.cap?.reason], ['conditional', 39, 'medium', 'confirmed']);
  // Nothing is held when nothing fails, or when the score is under the bar anyway.
  assert.deepEqual([assessWide({}).score, assessWide({}).band, assessWide({}).cap], [50, 'high', undefined]);
  const lower = assessWide({ i57: 'fail', i02: 'fail', i05: 'fail', i06: 'fail' });
  assert.deepEqual([lower.score, lower.band, lower.cap], [33, 'medium', undefined]);
  // A band does not depend on how the checks round: 39.4 of 50 and 39 of 50 are both under the bar of 40.
  assert.equal(assessWide({ i57: 'fail' }).band, assessWide({ i57: 'fail', i04: 'warn' }).band);
  // Once an evaluation counts the score is out of 100 and the cap is the old one.
  const tested = assessWide({ i57: 'fail' }, { evaluation: evaluated(0.9) });
  assert.deepEqual([tested.checksOnly, tested.score, tested.cap], [undefined, BLOCKED_CAP, { at: BLOCKED_CAP, reason: 'blocked' }]);
});

test('a review that is not complete is incomplete, a failing showstopper still wins, and an empty checklist is incomplete too', () => {
  const partial = assessReadiness({ sections: small, findings: results({ i02: 'not run', i05: 'not run', i06: 'error' }), signoffs: [], evaluation: evaluated(1) });
  assert.deepEqual([partial.verdict, partial.missing, partial.errored, partial.tiers.important.notAssessed], ['incomplete', 2, 1, 3]);
  const early = assessReadiness({ sections: small, findings: results({ i01: 'fail', i02: 'not run' }), signoffs: [], evaluation: evaluated(1) });
  assert.deepEqual([early.verdict, early.blocking, early.missing], ['blocked', ['i01'], 1], 'a showstopper that fails is worth saying before the review is complete');
  assert.equal(assessReadiness({ sections: [], findings: [], signoffs: [] }).verdict, 'incomplete');
  const nothing = assessReadiness({ sections: small, findings: [], signoffs: [] });
  assert.deepEqual([nothing.verdict, nothing.score, nothing.missing], ['incomplete', 0, 8]);
});

test('a showstopper that does not apply is shown as such and leaves the others their full share; manual counts as a warning', () => {
  const noAgent = assess({ i01: 'not_applicable', i17: 'pass' });
  assert.equal(noAgent.showstoppers.find((entry) => entry.itemId === 'i01').state, 'not_applicable');
  assert.equal(noAgent.tiers.showstopper.points, 30);
  const everything = assess({ i01: 'not_applicable', i17: 'not_applicable' });
  assert.deepEqual([everything.tiers.showstopper.applicable, everything.tiers.showstopper.points], [0, 30], 'nothing to fail is nothing lost');
  assert.deepEqual(points(assess({ i02: 'manual' }, { evaluation: evaluated(1) })), [30, 50, 13.1, 5]);
  assert.equal(assess({ i01: 'manual' }).showstoppers[0].state, 'warning');
});

test('the score that is shown has one decimal, and the band and the caps judge that number', () => {
  const withFindings = (over, progress = {}) => assessReadiness({
    sections: wide, signoffs: [], findings: wide[0].items.map(({ id }) => ({ itemId: id, status: over[id] ?? 'pass', ...(progress[id] ? { progress: progress[id] } : {}) })),
  });
  const warned = assess({ i02: 'warn' });
  assert.deepEqual([warned.exact, warned.score], [48.1, 48], 'one decimal for the page, whole points for the pages built before it');
  assert.equal(assess({}).exact, 50);
  const boundary = withFindings({ i02: 'warn', i05: 'fail', i06: 'fail', i03: 'fail' }, { i02: [{ what: 'columns', done: 9, of: 10 }] });
  assert.deepEqual([boundary.exact, boundary.band], [39.6, 'medium'], '39.6 of 50 is below 80 %: the band judges the number that is shown, never a rounded 40');
  const held = withFindings({ i01: 'fail', i06: 'fail', i03: 'warn' });
  assert.deepEqual([held.exact, held.score, held.cap], [39, 39, { at: 39, reason: 'blocked' }], '39.1 of 50 with a failing showstopper is held at 39, and says so');
});

test('every check that applies says what it weighs, what its result costs and what is still to earn, and a decision never changes what it costs', () => {
  // `small`: two showstoppers (15 points each), four important checks (3.75 each) and two nice-to-have ones (5 each when one of them does not apply).
  const open = assess({ i02: 'fail', i04: 'not_applicable', i17: 'warn' });
  assert.deepEqual(open.impact.i02, { weight: 3.8, cost: 3.8, gain: 3.8, credit: 0, share: 3.75, earns: 0 });
  assert.deepEqual(open.impact.i17, { weight: 15, cost: 7.5, gain: 7.5, credit: 0.5, share: 15, earns: 7.5 }, 'a warning that counted nothing has earned half');
  assert.deepEqual(open.impact.i01, { weight: 15, cost: 0, gain: 0, credit: 1, share: 15, earns: 15 }, 'a pass costs nothing');
  assert.equal(open.impact.i04, undefined, 'a check that does not apply weighs nothing');
  assert.equal(open.impact.i03.weight, 5, 'the share of a nice-to-have check is read out of the ones that apply');
  const decided = assess({ i02: 'fail', i04: 'not_applicable', i17: 'fail' }, { signoffs: [{ itemId: 'i02', done: true, decision: 'kept' }, { itemId: 'i17', done: true, decision: 'kept' }] });
  assert.deepEqual(decided.impact.i02, { weight: 3.8, cost: 3.8, gain: 0, credit: 0, share: 3.75, earns: 3.75 }, 'kept: what the result costs does not change (the row stays where it is), and nothing is left to earn');
  assert.deepEqual(decided.impact.i17, { weight: 15, cost: 15, gain: 7.5, credit: 0, share: 15, earns: 7.5 }, 'a showstopper that still fails and is kept: half counts now, the rest when a run confirms it');
  assert.deepEqual(assess({ i02: 'not run' }).impact.i02, { weight: 3.8, cost: 3.8, gain: 3.8, credit: 0, share: 3.75, earns: 0 }, 'a check without a result costs its whole share');
});

test('the unrounded shares of the checks add up to what the checks can earn, and what they earn to the points of the checks', () => {
  // 6 showstoppers, 27 important and 12 nice-to-have checks: 15 / 27 rounds to 0.6 and 5 / 12 to 0.4, so the rounded weights add up to 51, not 50.
  const many = [{ items: [
    ...Array.from({ length: 6 }, (_, n) => item(`i${101 + n}`, { critical: true })),
    ...Array.from({ length: 27 }, (_, n) => item(`i${201 + n}`)),
    ...Array.from({ length: 12 }, (_, n) => item(`i${301 + n}`, { tier: 'nice' })),
  ] }];
  const status = (id) => ({ i101: 'fail', i102: 'warn', i201: 'warn', i202: 'fail', i203: 'warn', i301: 'warn', i302: 'warn' })[id] ?? 'pass';
  const readiness = assessReadiness({ sections: many, signoffs: [], findings: many[0].items.map(({ id }) => ({ itemId: id, status: status(id) })) });
  const sum = (pick) => Object.values(readiness.impact).reduce((total, impact) => total + pick(impact), 0);
  assert.equal(Math.round(sum((impact) => impact.weight) * 10) / 10, 51, 'the rounded weights do not add up');
  assert.ok(Math.abs(sum((impact) => impact.share) - 50) < 0.01, 'the shares add up to the 50 points of the checks');
  const tiers = readiness.tiers.showstopper.points + readiness.tiers.important.points + readiness.tiers.nice.points;
  assert.ok(Math.abs(sum((impact) => impact.earns) - tiers) < 0.1, 'what the checks earn adds up to the points of the tiers');
  assert.equal(readiness.earned, Math.round(tiers * 10) / 10);
});

test('while a showstopper holds the score, the points earned underneath are said, and what each check gained or lost since the review was first complete', () => {
  // The review when it was first complete: i57 fails, so the score is held; i02 and i05 warn.
  const first = assessWide({ i57: 'fail', i02: 'warn', i05: 'warn' });
  assert.deepEqual([first.cap, first.exact, first.earned], [{ at: 39, reason: 'blocked' }, 39, 40.3], 'held at 39 of 50, with 40.3 earned underneath');
  assert.deepEqual([first.since, first.gains], [undefined, undefined], 'without a baseline, nothing is said about gains');
  const baseline = { at: '2026-12-06T10:00:00.000Z', credits: Object.fromEntries(Object.entries(first.impact).map(([id, impact]) => [id, impact.credit])) };
  // A fix of i02 (warn to pass): the number shown does not move, the points underneath do, and the readiness says which check earned them.
  const fixed = assessWide({ i57: 'fail', i05: 'warn' }, { baseline });
  assert.deepEqual([fixed.exact, fixed.cap?.at, fixed.since], [39, 39, baseline.at]);
  assert.deepEqual(fixed.gains, [{ itemId: 'i02', points: 1.9 }]);
  assert.ok(fixed.earned > first.earned && Math.abs(fixed.earned - first.earned - 1.9) <= 0.1, 'what the check gained is what the points underneath gained');
  // A fix that makes another check worse shows as a loss, next to the gain.
  assert.deepEqual(assessWide({ i57: 'fail', i05: 'fail' }, { baseline }).gains, [{ itemId: 'i02', points: 1.9 }, { itemId: 'i05', points: -1.9 }]);
  // A decision of the person is not a fix: marking i05 done gains nothing here, its points are counted by the decisions.
  assert.deepEqual(assessWide({ i57: 'fail', i02: 'warn', i05: 'warn' }, { baseline, signoffs: [{ itemId: 'i05', done: true }] }).gains, []);
  // Once the showstopper passes, nothing holds the score: it shows the points, and the showstopper's fix is the largest gain.
  const released = assessWide({ i05: 'warn' }, { baseline });
  assert.deepEqual([released.cap, released.exact === released.earned], [undefined, true]);
  assert.deepEqual(released.gains, [{ itemId: 'i57', points: 6 }, { itemId: 'i02', points: 1.9 }]);
});

test('a check with no result now neither gained nor lost since the review was first complete: the score is provisional until it runs again', () => {
  const first = assessWide({ i57: 'fail', i02: 'warn', i05: 'warn' });
  const baseline = { at: '2026-12-06T10:00:00.000Z', credits: Object.fromEntries(Object.entries(first.impact).map(([id, impact]) => [id, impact.credit])) };
  // After a restore or an apply, the checks that the change touched run again: until they do, they have no result, which is not a loss.
  const rerunning = assessWide({ i01: 'not run', i05: 'error', i57: 'error', i02: 'pass' }, { baseline });
  assert.deepEqual([rerunning.verdict, rerunning.missing, rerunning.errored], ['incomplete', 1, 2]);
  assert.deepEqual(rerunning.gains, [{ itemId: 'i02', points: 1.9 }], 'only the check that has a result is said to have gained or lost');
  // Once they ran again, a real loss shows.
  assert.deepEqual(assessWide({ i57: 'fail', i02: 'pass', i05: 'fail' }, { baseline }).gains, [{ itemId: 'i02', points: 1.9 }, { itemId: 'i05', points: -1.9 }]);
});

test('the verdicts have a title each, and the readiness is plain data that survives a round trip through JSON', () => {
  assert.deepEqual(Object.keys(VERDICT_TITLES).sort(), ['blocked', 'conditional', 'incomplete', 'ready']);
  const readiness = assessWide({ i01: 'fail', i05: 'warn' }, { evaluation: evaluated(0.9) });
  assert.deepEqual(JSON.parse(JSON.stringify(readiness)), readiness);
  const keys = ['band', 'blocking', 'caveats', 'confirmed', 'earned', 'errored', 'evaluation', 'exact', 'impact', 'missing', 'score', 'showstoppers', 'tiers', 'verdict'];
  assert.deepEqual(Object.keys(readiness).sort(), [...keys, 'cap', 'close', 'potential'].sort(), 'a score that was held says so, and a model that is blocked says what its fixes are worth and whether it is close');
  assert.deepEqual(Object.keys(assessWide({ i01: 'fail' }, { evaluation: evaluated(0.5, 'low') })).sort(), [...keys, 'potential'].sort(), 'a model that is blocked and far says only what its fixes are worth');
  assert.deepEqual(Object.keys(assess({}, { evaluation: evaluated(1) })).sort(), keys, 'and one that is neither says nothing');
  assert.deepEqual(Object.keys(readiness.tiers), ['showstopper', 'important', 'nice']);
  assert.ok(readiness.showstoppers.every((entry) => typeof entry.gain === 'number'));
});

test('a kind of check that the review left out by choice is not scored: what was checked is read out of what could be, and the review is no longer ready', () => {
  // `small` without its two nice-to-have checks: two showstoppers (30 points), four important checks (15) and nothing else to earn.
  const kept = [{ items: small[0].items.filter((entry) => !['i03', 'i04'].includes(entry.id)) }];
  const without = (overrides = {}, extra = {}) => assessReadiness({
    sections: kept, signoffs: [], skipped: { nice: 2 }, findings: kept[0].items.map(({ id }) => ({ itemId: id, status: overrides[id] ?? 'pass' })), ...extra,
  });
  const perfect = without({}, { evaluation: evaluated(1) });
  assert.deepEqual(points(perfect), [30, 50, 15, 0]);
  assert.deepEqual([perfect.score, perfect.band, perfect.verdict], [100, 'high', 'conditional'], 'a perfect score out of what was checked; but something was not looked at, so it is not "ready"');
  assert.deepEqual(perfect.tiers.nice, { tier: 'nice', total: 0, applicable: 0, passed: 0, warned: 0, failed: 0, notAssessed: 0, points: 0, max: 0, skipped: 2 });
  assert.match(perfect.caveats[0], /^2 checks were skipped by choice \(nice to have\), so the score covers only the checks that ran\. Include them again to complete the review\.$/);

  // The 5 points of the nice-to-have checks are not handed out and not held against the model: what was earned is read out of the 95 that could be.
  const mixed = without({ i02: 'warn', i05: 'fail' }, { evaluation: evaluated(0.8) });
  assert.deepEqual(points(mixed), [30, 40, 9.4, 0]);
  assert.equal(mixed.score, 84, '(30 + 40 + 9.4) x 100 / 95 = 83.6');
  const same = assess({ i02: 'warn', i05: 'fail' }, { evaluation: evaluated(0.8) });
  assert.equal(same.score, 84, 'which is what the review of every check says when the nice-to-have checks pass (30 + 40 + 9.4 + 5)');

  // What a fix is worth is told on the same scale.
  const failing = without({ i01: 'fail' }, { evaluation: evaluated(0.9) });
  assert.deepEqual([failing.verdict, failing.score, failing.cap, failing.potential], ['blocked', 79, undefined, 95], '(15 + 15 + 45) x 100 / 95 = 78.9, under the cap');
  assert.equal(failing.showstoppers.find((entry) => entry.itemId === 'i01').gain, 15.8, '15 points of 95, read out of 100');

  // Before an evaluation counts the checks are scored out of what they can earn: 45, not 50, and the caps and the band follow.
  const checks = without({});
  assert.deepEqual([checks.checksOnly, checks.checksMax, checks.score, checks.band], [true, 45, 45, 'high']);
  const wideKept = [{ items: wide[0].items.filter((entry) => !['i03', 'i04'].includes(entry.id)) }];
  const held = assessReadiness({
    sections: wideKept, signoffs: [], skipped: { nice: 2 }, findings: wideKept[0].items.map(({ id }) => ({ itemId: id, status: id === 'i57' ? 'fail' : 'pass' })),
  });
  assert.deepEqual([held.checksMax, held.cap, held.score, held.band], [45, { at: 35, reason: 'blocked' }, 35, 'medium'], '79 of 100 is 35 of 45: the checks earned 39 of 45, which would read as High next to "Not ready yet"');
});

test('a review that leaves out only some of the checks of a kind scores the others as usual, and says how many it skipped', () => {
  const partial = [{ items: small[0].items.filter((entry) => entry.id !== 'i04') }];
  const readiness = assessReadiness({
    sections: partial, signoffs: [], skipped: { nice: 1 }, evaluation: evaluated(1),
    findings: partial[0].items.map(({ id }) => ({ itemId: id, status: id === 'i03' ? 'warn' : 'pass' })),
  });
  assert.deepEqual([readiness.tiers.nice.total, readiness.tiers.nice.skipped, readiness.tiers.nice.max, readiness.tiers.nice.points], [1, 1, 5, 2.5], 'the kind is still worth its 5 points, over the check that ran');
  assert.deepEqual([readiness.score, readiness.verdict], [98, 'conditional']);
  assert.match(readiness.caveats[0], /^1 check was skipped by choice \(nice to have\), so the score covers only the checks that ran\. Include it again/);
  // A kind that was not left out says nothing about it, and so does a count that is not usable.
  for (const skipped of [undefined, {}, { nice: 0 }, { important: -3 }, { nice: Number.NaN }]) {
    const none = assessReadiness({ sections: small, signoffs: [], skipped, findings: results(), evaluation: evaluated(1) });
    assert.deepEqual([none.verdict, none.score, none.tiers.nice.skipped, none.caveats], ['ready', 100, undefined, []], JSON.stringify(skipped));
  }
  // Both kinds can be left out: only the showstoppers are scored, out of their 30 points.
  const core = [{ items: small[0].items.filter((entry) => ['i01', 'i17'].includes(entry.id)) }];
  const only = assessReadiness({ sections: core, signoffs: [], skipped: { important: 4, nice: 2 }, findings: core[0].items.map(({ id }) => ({ itemId: id, status: 'pass' })) });
  assert.deepEqual([only.checksMax, only.score, only.verdict], [30, 30, 'conditional']);
  assert.match(only.caveats[0], /^6 checks were skipped by choice \(important and nice to have\)/);
});

test('the scope of a review: the showstoppers always run, nothing stored is every kind, and the checks that are left out are counted by kind', () => {
  const every = ['showstopper', 'important', 'nice'];
  for (const stored of [undefined, null, '', '  ', 'showstopper,important,nice', 'nice, important', 42]) assert.deepEqual([...scopeTiers(stored)], every, `${JSON.stringify(stored)} runs every kind`);
  assert.deepEqual([...scopeTiers('important')], ['showstopper', 'important'], 'the showstoppers are never left out');
  assert.deepEqual([...scopeTiers('nice')], ['showstopper', 'nice']);
  assert.deepEqual([...scopeTiers('bogus')], ['showstopper'], 'a name that is not a kind runs nothing more');
  assert.deepEqual([scopeText(scopeTiers(undefined)), scopeText(new Set(every))], ['', ''], 'every kind is stored as nothing');
  assert.equal(scopeText(new Set(['nice', 'showstopper'])), 'showstopper,nice', 'in the order of the kinds');

  const ids = (sections) => sections.flatMap((section) => section.items);
  assert.equal(ids(scoped('')).length, 61);
  assert.equal(ids(scoped('', undefined)).length, 61);
  const lean = scoped('', 'showstopper,important');
  assert.deepEqual([ids(lean).length, ids(lean).some((entry) => entry.tier === 'nice')], [43, false]);
  assert.ok(lean.every((section) => section.items.length > 0), 'a section that has nothing left is not shown');
  assert.deepEqual([ids(scoped('', 'showstopper')).length, ids(scoped('', 'showstopper')).every((entry) => entry.tier === 'showstopper')], [8, true], 'without a Data Agent, the eight showstoppers that apply to a model');
  assert.deepEqual([ids(scoped('https://agent', 'showstopper')).length, ids(scoped('https://agent')).length], [10, 79], 'with a Data Agent: its showstoppers too');

  assert.deepEqual([skippedCounts(''), skippedCounts('', ''), skippedCounts('', 'showstopper,important,nice')], [{}, {}, {}]);
  assert.deepEqual(skippedCounts('', 'showstopper,important'), { nice: 18 });
  assert.deepEqual(skippedCounts('', 'showstopper,nice'), { important: 35 });
  assert.deepEqual(skippedCounts('', 'showstopper'), { important: 35, nice: 18 });
  assert.deepEqual(skippedCounts('https://agent', 'showstopper'), { important: 41, nice: 28 }, 'the Data Agent checks count when the review has a Data Agent');
});

const guide = fileURLToPath(new URL('../../../../docs/readiness.md', import.meta.url));
const idsIn = (markdown, heading) => {
  const section = markdown.split(/^## /m).find((part) => part.startsWith(heading)) ?? '';
  return [...section.matchAll(/^\| (i\d\d) /gm)].map((match) => match[1]).sort();
};

test('docs/readiness.md lists exactly the showstoppers, the strongly recommended and the nice-to-have checks of the app, each with its reason', () => {
  const markdown = readFileSync(guide, 'utf8').replace(/\r\n/g, '\n');
  assert.deepEqual(idsIn(markdown, 'The showstoppers'), SHOWSTOPPERS);
  assert.deepEqual(idsIn(markdown, 'Strongly recommended'), Object.keys(STRONGLY_RECOMMENDED).sort());
  assert.deepEqual(idsIn(markdown, 'The nice-to-have checks'), NICE);
  for (const [id, { why }] of Object.entries(NICE_TO_HAVE)) assert.ok(markdown.includes(why), `${id}: the guide gives the reason the app has`);
  for (const [id, why] of Object.entries(SHOWSTOPPER_WHY)) assert.ok(markdown.includes(why), `${id}: the guide gives the reason the app has`);
  for (const [id, { why }] of Object.entries(STRONGLY_RECOMMENDED)) assert.ok(markdown.includes(why), `${id}: the guide gives the reason the app has`);
});
