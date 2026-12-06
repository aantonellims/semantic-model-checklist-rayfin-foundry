import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FAIL_CEIL, WARN_CEIL, WARN_FLOOR, checkProgress, creditOf, describeProgress, isComplete, parseProgress, progressFraction, progressLine, progressPercent, progressView, serializeProgress } from '../dist/progress.js';

const tables = (done, of) => ({ what: 'tables', done, of });
const columns = (done, of) => ({ what: 'columns', done, of });

test('what is counted is read as one to four parts of whole numbers, and what is wrong with a part is said', () => {
  assert.deepEqual(checkProgress([tables(12, 13), columns(81, 83)]), { ok: true, progress: [tables(12, 13), columns(81, 83)] });
  assert.deepEqual(checkProgress([tables(0, 1)]).ok, true, 'nothing done yet is a count too');
  for (const [value, reason] of [
    [[], /1 to 4 parts/],
    [Array.from({ length: 5 }, () => tables(1, 2)), /1 to 4 parts/],
    ['not json', /1 to 4 parts/],
    [{ what: 'tables', done: 1, of: 2 }, /1 to 4 parts/],
    [[null], /an object with what, done and of/],
    [[{ what: 'tables', done: '1', of: 2 }], /what \(text\) and done and of \(whole numbers\)/],
    [[{ what: 'tables', done: 1.5, of: 2 }], /whole numbers/],
    [[{ what: 5, done: 1, of: 2 }], /what \(text\)/],
    [[{ what: '  ', done: 1, of: 2 }], /says what is counted/],
    [[tables(1, 0)], /of must be at least 1/],
    [[tables(-1, 3)], /at least 0/],
    [[tables(4, 3)], /done \(4\) cannot be more than of \(3\)/],
    [[tables(1, 2_000_000)], /of must be at least 1/],
  ]) {
    const checked = checkProgress(value);
    assert.equal(checked.ok, false, JSON.stringify(value));
    assert.match(checked.reason, reason);
  }
});

test('the text of what is counted cannot carry markup, a line break or a table border, and is kept short', () => {
  const [part] = checkProgress([{ what: '  **dimension**\n| tables `x` <b> ', done: 1, of: 2 }]).progress;
  assert.equal(part.what, 'dimension tables x b');
  assert.equal(checkProgress([{ what: 'w'.repeat(100), done: 1, of: 2 }]).progress[0].what.length, 60);
  assert.equal(checkProgress([{ what: 'date tables marked and continuous, time-intelligence measures using built-in functions', done: 1, of: 2 }]).progress[0].what,
    'date tables marked and continuous, time-intelligence', 'a long label ends on a whole word');
});

test('a stored progress is read back from its JSON, and one that cannot be used reads as nothing instead of throwing', () => {
  const stored = serializeProgress([tables(3, 4), columns(7, 10)]);
  assert.equal(stored, '[{"what":"tables","done":3,"of":4},{"what":"columns","done":7,"of":10}]');
  assert.deepEqual(parseProgress(stored), [tables(3, 4), columns(7, 10)]);
  assert.deepEqual(parseProgress([tables(3, 4)]), [tables(3, 4)], 'the parts themselves are read as well');
  for (const value of [undefined, null, '', '   ', '{', '[]', '[{"what":"t","done":9,"of":2}]', 5]) assert.equal(parseProgress(value), undefined, String(value));
  assert.equal(serializeProgress(undefined), '', 'a finding that counted nothing is stored as an empty text');
  assert.ok(serializeProgress([tables(999_999, 1_000_000), columns(999_999, 1_000_000), { what: 'm'.repeat(60), done: 999_999, of: 1_000_000 }, { what: 'x'.repeat(60), done: 999_999, of: 1_000_000 }]).length <= 500, 'the longest progress fits the column');
});

test('how far along a check is, is the average of its parts, so that a small kind of object weighs as much as a big one', () => {
  assert.equal(progressFraction([tables(12, 13), columns(81, 83)]), (12 / 13 + 81 / 83) / 2);
  assert.equal(progressFraction([tables(1, 2), columns(0, 1000)]), 0.25, 'the thousand columns do not drown the two tables');
  assert.equal(progressPercent([tables(3, 4)]), 75);
  assert.equal(progressPercent([tables(999, 1000)]), 99);
  assert.equal(progressPercent([tables(10, 10)]), 99, 'something that is not done is never shown as 100 %');
  assert.equal(isComplete([tables(10, 10), columns(2, 2)]), true);
  assert.equal(isComplete([tables(10, 10), columns(1, 2)]), false);
  assert.equal(describeProgress([tables(12, 13), columns(81, 83)]), 'tables 12 of 13, columns 81 of 83');
});

test('a pass earns all of its share, a warning what is in place between half and 95 %, a failure what is in place up to 45 %, and a check that counted nothing what it always earned', () => {
  assert.deepEqual([WARN_FLOOR, WARN_CEIL, FAIL_CEIL], [0.5, 0.95, 0.45]);
  const quarter = [tables(1, 4)];
  const most = [tables(3, 4)];
  const nearly = [tables(999, 1000)];
  assert.equal(creditOf('pass'), 1);
  assert.equal(creditOf('pass', quarter), 1, 'a pass is a pass whatever was counted');
  assert.equal(creditOf('warn'), 0.5, 'nothing counted: half, as before');
  assert.equal(creditOf('warn', most), 0.75);
  assert.equal(creditOf('warn', quarter), 0.5, 'a warning is never worth less than it was');
  assert.equal(creditOf('warn', nearly), WARN_CEIL, 'only a pass earns all of it');
  assert.equal(creditOf('manual', most), 0.5, 'a verdict from before the checks were all run by an agent is half, as it was');
  assert.equal(creditOf('fail'), 0, 'nothing counted: nothing, as before');
  assert.equal(creditOf('fail', quarter), 0.25);
  assert.equal(creditOf('fail', most), FAIL_CEIL, 'a failure that says three quarters are in place contradicts itself: it never earns what a warning does');
  for (const status of ['error', 'not_applicable', 'not run', undefined]) assert.equal(creditOf(status, most), 0, String(status));
});

test('counting only ever adds points: whatever a check counted, it earns at least what it earned with nothing counted, and more in place never earns less', () => {
  // A live run counted "0 of 8 measures verified" under a warning that meant "could not be verified" (the agent's queries had failed): the count must not
  // take away what the warning always earned.
  const counts = [[0, 1], [0, 8], [1, 9], [3, 8], [4, 8], [7, 8], [8, 8 + 1], [22, 23], [999, 1000], [1_000_000, 1_000_000 + 1]];
  for (const status of ['pass', 'warn', 'fail', 'manual', 'error', 'not_applicable', 'not run']) {
    const uncounted = creditOf(status);
    let previous = -1;
    for (const [done, of] of counts.slice().sort(([a, b], [c, d]) => a / b - c / d)) {
      const credit = creditOf(status, [{ what: 'measures', done, of }]);
      assert.ok(credit >= uncounted, `${status} with ${done} of ${of} earns ${credit}, less than the ${uncounted} that it earns with nothing counted`);
      assert.ok(credit >= previous, `${status}: ${done} of ${of} earns less than a check with less in place`);
      previous = credit;
    }
  }
  assert.equal(creditOf('warn', [{ what: 'measures', done: 0, of: 8 }]), 0.5, 'a warning that counted none verified is still a warning, worth half');
});

test('the page and the reports say what was counted and what it earns, for a warning or a failure only', () => {
  const stored = serializeProgress([tables(12, 13), columns(81, 83)]);
  const view = progressView('warn', stored);
  assert.deepEqual(view, { parts: [tables(12, 13), columns(81, 83)], percent: 95, earns: 95 });
  assert.equal(progressLine('warn', stored), 'In place: tables 12 of 13, columns 81 of 83 (95 %). This check earns 95 % of its points.');
  assert.deepEqual(progressView('fail', serializeProgress([columns(3, 4)])), { parts: [columns(3, 4)], percent: 75, earns: 45 });
  assert.equal(progressView('warn', serializeProgress([columns(1, 4)])).earns, 50, 'and a warning that is little in place still earns its half');
  // A share that differs from what is in place says why, so that "0 % in place, earns 50 %" does not read as a mistake.
  assert.equal(progressLine('warn', serializeProgress([columns(0, 4)])), 'In place: columns 0 of 4 (0 %). This check earns 50 % of its points: a warning keeps at least half of them.');
  assert.equal(progressLine('fail', serializeProgress([columns(3, 4)])), 'In place: columns 3 of 4 (75 %). This check earns 45 % of its points: a failure earns 45 % of them at most.');
  assert.equal(progressLine('warn', serializeProgress([columns(99, 100)])), 'In place: columns 99 of 100 (99 %). This check earns 95 % of its points: a warning earns 95 % of them at most.');
  for (const status of ['pass', 'not_applicable', 'error', 'manual']) assert.equal(progressView(status, stored), undefined, status);
  assert.equal(progressView('warn', ''), undefined);
  assert.equal(progressLine('warn', null), '');
});
