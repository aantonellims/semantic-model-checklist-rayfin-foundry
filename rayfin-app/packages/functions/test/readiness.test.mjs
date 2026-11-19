import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BLOCKED_CAP, CONFIRMED_CAP, NICE_TO_HAVE, POINTS, REQUIRED, SHOWSTOPPER_WHY, STRONGLY_RECOMMENDED, VERDICT_TITLES, assessReadiness, recommendedWhy, tierOf } from '../dist/readiness.js';
import { loadChecklist } from '../dist/core/checklist.js';
import { checklist, scoped } from '../dist/runs.js';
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

// Two showstoppers (22.5 points each at best), four important checks (3.75 each) and two nice-to-have ones (2.5 each).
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

test('the score is 100 points: 45 for the showstoppers, 35 for the evaluation, 15 for the important checks and 5 for the nice-to-have ones', () => {
  assert.deepEqual(POINTS, { foundation: 45, tested: 35, quality: 15, polish: 5 });
  const perfect = assess({}, { evaluation: evaluated(1) });
  assert.deepEqual([perfect.verdict, perfect.score, perfect.band, perfect.caveats], ['ready', 100, 'high', []]);
  assert.deepEqual(points(perfect), [45, 35, 15, 5]);

  // Nothing but the evaluation changes: a warning earns half of its share, a failure nothing, and what does not apply is left out.
  const mixed = assess({ i02: 'warn', i05: 'fail', i03: 'warn', i04: 'not_applicable' }, { evaluation: evaluated(0.8) });
  assert.deepEqual(points(mixed), [45, 28, 9.4, 2.5]);
  assert.deepEqual([mixed.tiers.important.passed, mixed.tiers.important.warned, mixed.tiers.important.failed, mixed.tiers.important.applicable], [2, 1, 1, 4]);
  assert.deepEqual([mixed.tiers.nice.total, mixed.tiers.nice.applicable], [2, 1], 'a check that does not apply is not in the denominator');
  assert.equal(mixed.score, 85);
});

test('a showstopper that fails blocks the verdict and holds the score below the medium band, until the person marks it done', () => {
  const blocked = assess({ i01: 'fail' }, { evaluation: evaluated(0.8) });
  assert.deepEqual([blocked.verdict, blocked.blocking, blocked.cap, blocked.score, blocked.band], ['blocked', ['i01'], { at: BLOCKED_CAP, reason: 'blocked' }, BLOCKED_CAP, 'low']);
  assert.equal(points(blocked)[0], 22.5, 'the points are still earned honestly: only the number shown is held');
  assert.equal(blocked.showstoppers.find((entry) => entry.itemId === 'i01').state, 'failing');

  const done = assess({ i01: 'fail' }, { evaluation: evaluated(0.8), signoffs: [{ itemId: 'i01', done: true }] });
  assert.equal(points(done)[0], 33.8, 'a showstopper that still fails but was marked done earns half, like a warning, until a run confirms it');
  assert.deepEqual([done.verdict, done.blocking, done.confirmed, done.cap, done.score, done.band], ['conditional', [], ['i01'], { at: CONFIRMED_CAP, reason: 'confirmed' }, CONFIRMED_CAP, 'medium'], 'the person\'s word cannot take the score into the high band');
  assert.match(done.caveats.join(' '), /still reports a problem and is cleared only because you marked it done \(i01\)/);
  assert.equal(done.showstoppers.find((entry) => entry.itemId === 'i01').state, 'confirmed');

  const low = assess({ i01: 'fail', i02: 'fail', i05: 'fail', i06: 'fail', i08: 'fail' }, { evaluation: evaluated(0.6, 'low'), signoffs: [{ itemId: 'i01', done: true }] });
  assert.deepEqual([low.cap, low.score, low.band], [undefined, 60, 'medium'], 'a score that is under the cap anyway is shown as it is');

  const others = assess({ i02: 'fail' }, { evaluation: evaluated(0.8), signoffs: [{ itemId: 'i02', done: true }] });
  assert.equal(others.tiers.important.points, 11.3, 'a tick on a check that is not a showstopper earns nothing: only results do');
});

test('a showstopper with a warning is a caveat, and so is a missing, old or low evaluation; none of them stops the approval', () => {
  const warning = assess({ i01: 'warn' }, { evaluation: evaluated(0.9) });
  assert.deepEqual([warning.verdict, warning.blocking, warning.score, warning.band], ['conditional', [], 85, 'high']);
  assert.match(warning.caveats.join(' '), /1 showstopper has a warning \(i01\)/);

  const untested = assess({});
  assert.deepEqual([untested.verdict, untested.score, untested.band, untested.evaluation.counted], ['conditional', 65, 'medium', false]);
  assert.match(untested.caveats[0], /has not been tested with questions yet.*up to 35 more points/);

  const stale = assess({}, { evaluation: evaluated(0.95, 'stale') });
  assert.deepEqual([stale.evaluation.counted, stale.evaluation.points, stale.score], [false, 0, 65], 'an evaluation of an older version of the model earns nothing');
  assert.match(stale.caveats[0], /changed since its last evaluation/);

  const low = assess({}, { evaluation: evaluated(0.6, 'low') });
  assert.deepEqual([low.verdict, low.evaluation.counted, low.evaluation.points, low.score], ['conditional', true, 21, 86]);
  assert.match(low.caveats[0], /scored 60 %, below the 80 % threshold/);
});

test('ready needs the showstoppers to pass, an evaluation of the current model at 80 % or more, and nothing left to say', () => {
  assert.equal(assess({}, { evaluation: evaluated(0.8) }).verdict, 'ready');
  assert.equal(assess({}, { evaluation: evaluated(0.79, 'low') }).verdict, 'conditional');
  const careful = assess({ i02: 'fail', i05: 'fail', i06: 'fail', i08: 'fail' }, { evaluation: evaluated(0.8) });
  assert.deepEqual([careful.verdict, careful.score], ['conditional', 45 + 28 + 0 + 5]);
  assert.match(careful.caveats[0], /The score is 78 % \(medium\)/, 'when the score is the only reason, it says so');
  const nearly = assessReadiness({ sections: small, findings: results(), signoffs: [], evaluation: evaluated(0.9886) });
  assert.equal(nearly.score, 99, 'a score below 100 points is never rounded up to 100');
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
  assert.equal(noAgent.tiers.showstopper.points, 45);
  const everything = assess({ i01: 'not_applicable', i17: 'not_applicable' });
  assert.deepEqual([everything.tiers.showstopper.applicable, everything.tiers.showstopper.points], [0, 45], 'nothing to fail is nothing lost');
  assert.deepEqual(points(assess({ i02: 'manual' }, { evaluation: evaluated(1) })), [45, 35, 13.1, 5]);
  assert.equal(assess({ i01: 'manual' }).showstoppers[0].state, 'warning');
});

test('the verdicts have a title each, and the readiness is plain data that survives a round trip through JSON', () => {
  assert.deepEqual(Object.keys(VERDICT_TITLES).sort(), ['blocked', 'conditional', 'incomplete', 'ready']);
  const readiness = assess({ i01: 'fail', i05: 'warn' }, { evaluation: evaluated(0.7, 'low') });
  assert.deepEqual(JSON.parse(JSON.stringify(readiness)), readiness);
  const keys = ['band', 'blocking', 'caveats', 'confirmed', 'errored', 'evaluation', 'missing', 'score', 'showstoppers', 'tiers', 'verdict'];
  assert.deepEqual(Object.keys(readiness).sort(), [...keys, 'cap'].sort(), 'a score that was held says so');
  assert.deepEqual(Object.keys(assess({}, { evaluation: evaluated(1) })).sort(), keys, 'and one that was not says nothing');
  assert.deepEqual(Object.keys(readiness.tiers), ['showstopper', 'important', 'nice']);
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
