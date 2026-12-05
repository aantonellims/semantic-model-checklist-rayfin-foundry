import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseE2eArgs } from '../scripts/e2e.mjs';
import { refusalIn } from '../scripts/e2e/journey.mjs';
import { settingsPageUrl } from '../scripts/e2e/portal.mjs';
import { clock, createReport } from '../scripts/e2e/report.mjs';
import { defaultEnvironment, envelope, parameterNames, preview, recordedEnvironments, tokenKeptUntil } from '../scripts/e2e/rig.mjs';
import { groupBy, judgeRerun, readScore, waitFor } from '../scripts/e2e/ui.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const base = ['--workspace', 'SampleWorkspace', '--model', 'ManufacturingOps'];

test('the journey needs a workspace and a model, and takes its options as documented', () => {
  assert.throws(() => parseE2eArgs([]), /--workspace and --model are required/);
  assert.throws(() => parseE2eArgs(['--workspace', 'W']), /--workspace and --model are required/);
  const options = parseE2eArgs(base);
  assert.deepEqual([options.phases, options.proposals, options.reviewMinutes, options.evaluateMinutes, options.environment], [['review', 'improve', 'evaluate'], 3, 60, 45, undefined], 'no deployment is named: the rig takes the only one recorded on the machine');
  assert.equal(parseE2eArgs([...base, '--environment', 'prod']).environment, 'prod');
  const custom = parseE2eArgs([...base, '--phases', 'evaluate,review', '--proposals', '5', '--review-minutes', '90', '--wait', '30', '--headed', '--no-build']);
  assert.deepEqual([custom.phases, custom.proposals, custom.reviewMinutes, custom.wait, custom.headed, custom.noBuild], [['review', 'evaluate'], 5, 90, 30, true, true]);
  assert.equal(options.wait, 0);
  assert.equal(parseE2eArgs(['--help']).help, true);
});

test('the rig takes the agents of the only deployment recorded on the machine, and asks which when there are several or none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'smc-recorded-'));
  const record = (name, withState = true) => { mkdirSync(join(dir, name), { recursive: true }); if (withState) writeFileSync(join(dir, name, 'state.json'), '{}'); };
  try {
    assert.throws(() => defaultEnvironment(dir), /No deployment is recorded on this machine/);
    record('acceptance', false);
    record('azd', false);
    assert.throws(() => defaultEnvironment(dir), /No deployment is recorded/, 'a folder without a state is not a deployment (the logs of an acceptance run, the azd profile)');
    record('mine');
    assert.equal(defaultEnvironment(dir), 'mine');
    assert.deepEqual(recordedEnvironments(dir), ['mine']);
    record('another');
    assert.throws(() => defaultEnvironment(dir), /Several deployments are recorded on this machine \(another, mine\): say whose agents to use with --environment <name>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(recordedEnvironments(join(dir, 'missing')), [], 'a machine that never deployed has no state folder at all');
});

test('a mistyped option or value is refused, with the usage', () => {
  assert.throws(() => parseE2eArgs([...base, '--proposal', '2']), /Unknown option --proposal/);
  assert.throws(() => parseE2eArgs([...base, '--phases', 'review,deploy']), /--phases takes a list of review, improve, evaluate/);
  assert.throws(() => parseE2eArgs([...base, '--proposals', '0']), /whole number of at least 1/);
  assert.throws(() => parseE2eArgs([...base, '--proposals']), /--proposals needs a value/);
  assert.throws(() => parseE2eArgs([...base, 'extra']), /Unexpected argument "extra"/);
});

test('writing to a model has to be asked for by repeating its exact name, and a deployed app needs a signed-in browser', () => {
  assert.equal(parseE2eArgs([...base, '--apply', 'ManufacturingOps']).apply, 'ManufacturingOps');
  assert.throws(() => parseE2eArgs([...base, '--apply', 'manufacturingops']), /must repeat the model's exact name/);
  assert.throws(() => parseE2eArgs([...base, '--apply', 'ManufacturingOps', '--phases', 'review']), /belongs to the improve and approve phases/);
  // The findings of a Review are what Improve works on: a rig that starts with the command has none, a rig that is already running may.
  assert.throws(() => parseE2eArgs([...base, '--phases', 'improve']), /needs --url/);
  assert.deepEqual(parseE2eArgs([...base, '--phases', 'improve', '--url', 'http://127.0.0.1:3110/']).phases, ['improve']);
  assert.deepEqual(parseE2eArgs([...base, '--phases', 'evaluate']).phases, ['evaluate']);
  assert.throws(() => parseE2eArgs([...base, '--url', 'https://app.example']), /--url needs --cdp/);
  assert.equal(parseE2eArgs([...base, '--url', 'https://app.example', '--cdp', 'http://127.0.0.1:9333']).cdp, 'http://127.0.0.1:9333');
  // A rig started by hand has no sign-in to pass.
  assert.equal(parseE2eArgs([...base, '--url', 'http://127.0.0.1:3110/']).url, 'http://127.0.0.1:3110/');
  assert.throws(() => parseE2eArgs([...base, '--url', 'http://127.0.0.1.evil.example/']), /--url needs --cdp/);
});

test('the final approval changes the two Copilot settings, so it is asked for with --apply, and it works on the findings of a Review', () => {
  assert.throws(() => parseE2eArgs([...base, '--phases', 'review,approve']), /needs --apply "ManufacturingOps"/);
  assert.throws(() => parseE2eArgs([...base, '--phases', 'approve', '--apply', 'ManufacturingOps']), /needs --url/);
  const options = parseE2eArgs([...base, '--phases', 'approve,review,improve', '--apply', 'ManufacturingOps', '--account', 'me@example.com']);
  assert.deepEqual([options.phases, options.account], [['review', 'improve', 'approve'], 'me@example.com']);
  assert.deepEqual(parseE2eArgs([...base, '--phases', 'approve', '--apply', 'ManufacturingOps', '--url', 'https://app.example', '--cdp', 'http://127.0.0.1:9333']).phases, ['approve']);
  // Without --apply the default journey stays read-only and does not include the approval.
  assert.deepEqual(parseE2eArgs(base).phases, ['review', 'improve', 'evaluate']);
});

test('the changes of an apply can be kept instead of restored, but only for an apply of the improve phase', () => {
  assert.equal(parseE2eArgs([...base, '--apply', 'ManufacturingOps']).keepApplied, undefined, 'the apply is restored unless it is asked to be kept');
  assert.equal(parseE2eArgs([...base, '--apply', 'ManufacturingOps', '--keep-applied']).keepApplied, true);
  assert.throws(() => parseE2eArgs([...base, '--keep-applied']), /needs --apply/);
  assert.throws(() => parseE2eArgs([...base, '--apply', 'ManufacturingOps', '--phases', 'review,evaluate', '--keep-applied']), /belongs to the improve and approve phases|needs --apply/);
  assert.throws(() => parseE2eArgs([...base, '--phases', 'review,approve', '--apply', 'ManufacturingOps', '--keep-applied']), /improve in --phases/);
});

test('the Improve phase can use the quick wins of the page, with a wait of its own', () => {
  const options = parseE2eArgs([...base, '--quick-wins', '--quick-wins-minutes', '120']);
  assert.deepEqual([options.quickWins, options.quickWinsMinutes], [true, 120]);
  const defaults = parseE2eArgs(base);
  assert.deepEqual([defaults.quickWins, defaults.quickWinsMinutes], [undefined, 90]);
  assert.throws(() => parseE2eArgs([...base, '--quick-wins-minutes', '0']), /whole number of at least 1/);
});

test('the Review phase can be told how many steps to run at the same time and which kinds of check to leave out, and nothing else can', () => {
  const defaults = parseE2eArgs(base);
  assert.deepEqual([defaults.parallel, defaults.skip], [undefined, undefined], 'the page decides unless it is told');
  assert.equal(parseE2eArgs([...base, '--parallel', '1']).parallel, 1);
  assert.equal(parseE2eArgs([...base, '--parallel', '4']).parallel, 4);
  for (const value of ['0', '5', 'x', '2.5']) assert.throws(() => parseE2eArgs([...base, '--parallel', value]), /--parallel must be a whole number from 1 to 4/, value);
  assert.deepEqual(parseE2eArgs([...base, '--skip', 'nice']).skip, ['nice']);
  assert.deepEqual(parseE2eArgs([...base, '--skip', 'nice,important']).skip, ['important', 'nice'], 'in the order of the kinds, whatever the order given');
  for (const value of ['showstopper', 'important,optional', '']) assert.throws(() => parseE2eArgs([...base, '--skip', value]), /--skip takes a list of important, nice/, value);
  assert.deepEqual(parseE2eArgs([...base, '--phases', 'review,improve', '--parallel', '3', '--skip', 'nice']).phases, ['review', 'improve']);
  assert.throws(() => parseE2eArgs([...base, '--phases', 'evaluate', '--parallel', '2']), /--parallel belongs to the review and improve phases/);
  assert.equal(parseE2eArgs([...base, '--phases', 'improve', '--url', 'http://127.0.0.1:3000', '--parallel', '3']).parallel, 3, 'the proposals of the quick wins follow it too');
  assert.throws(() => parseE2eArgs([...base, '--phases', 'improve', '--url', 'http://127.0.0.1:3000', '--skip', 'nice']), /belong to the review phase/);
  assert.throws(() => parseE2eArgs([...base, '--phases', 'evaluate', '--skip', 'nice']), /belong to the review phase/);
  assert.equal(parseE2eArgs(base).reuse, undefined, 'the page decides unless it is told');
  assert.equal(parseE2eArgs([...base, '--reuse', 'on']).reuse, true);
  assert.equal(parseE2eArgs([...base, '--reuse', 'off']).reuse, false, 'off is a choice too: the page may start with the box on');
  assert.equal(parseE2eArgs([...base, '--reuse', 'on', '--parallel', '3']).parallel, 3, 'each of the steps at the same time has conversations of its own');
  for (const value of ['yes', 'true', '1', 'ON', '']) assert.throws(() => parseE2eArgs([...base, '--reuse', value]), /--reuse (must be "on" or "off"|needs a value)/, JSON.stringify(value));
  assert.throws(() => parseE2eArgs([...base, '--reuse']), /--reuse needs a value/);
  assert.throws(() => parseE2eArgs([...base, '--phases', 'evaluate', '--reuse', 'off']), /belong to the review phase/);
});

test('the portal address of a model’s settings is the page the portal itself opens from "Open settings page", not the model page that "details" leads to', () => {
  assert.equal(settingsPageUrl({ workspaceId: 'w-1', modelId: 'm-2' }), 'https://app.fabric.microsoft.com/groups/w-1/settings/datasets/m-2?experience=power-bi');
});

test('the journey knows both ways the app tells that Fabric refused a model because of its capacity, in the words the app really uses', () => {
  const errors = readFileSync(join(root, 'rayfin-app', 'packages', 'functions', 'src', 'errors.ts'), 'utf8');
  const capacity = readFileSync(join(root, 'rayfin-app', 'packages', 'frontend', 'src', 'capacity.ts'), 'utf8');
  const paused = /'(The Fabric capacity that hosts this model is paused[^']*)'/.exec(errors)?.[1];
  const over = /CAPACITY_LIMIT_TEXT = '([^']*)'/.exec(capacity)?.[1];
  assert.ok(paused && over, 'both texts are still where the app keeps them');
  assert.equal(refusalIn(paused)?.cause, 'its capacity is paused');
  assert.equal(refusalIn(over)?.cause, 'its capacity is over its limits');
  for (const text of [paused, over]) for (const advice of refusalIn(text).advice) assert.match(text, advice);
  assert.equal(refusalIn('The model did not load: something else'), undefined);
});

test('the rig reads the parameters of the functions the way the Functions host names them, the context last', () => {
  assert.deepEqual(parameterNames(async (modelUrl, userToken, ctx) => ctx), ['modelUrl', 'userToken', 'ctx']);
  assert.deepEqual(parameterNames((ctx) => ctx), ['ctx']);
  assert.deepEqual(parameterNames(async (runId, itemIds, flag = false, ctx) => [runId, itemIds, flag, ctx]), ['runId', 'itemIds', 'flag', 'ctx']);
  assert.throws(() => parameterNames(function named(a) { return a; }), /not an arrow function/);
});

test('every function of the app is registered with parameters the rig can read, and its context is the last of them', () => {
  const source = readFileSync(join(root, 'rayfin-app', 'packages', 'functions', 'src', 'function_app.ts'), 'utf8');
  const registered = [...source.matchAll(/udf\.func\('(\w+)', async \(([^)]*)\)/g)];
  assert.ok(registered.length >= 38, `the app registers its functions this way (found ${registered.length})`);
  for (const [, name, params] of registered) {
    const names = params.split(',').map((entry) => entry.split(':')[0].trim());
    assert.equal(names.at(-1), 'ctx', `${name}: the context is the last parameter`);
  }
  const compiled = join(root, 'rayfin-app', 'packages', 'functions', 'dist', 'function_app.js');
  if (existsSync(compiled)) {
    const built = [...readFileSync(compiled, 'utf8').matchAll(/udf\.func\('(\w+)', async \(([^)]*)\)/g)];
    assert.equal(built.length, registered.length, 'the build registers the same functions');
    for (const [, name, params] of built) assert.equal(params.split(',').map((entry) => entry.trim()).at(-1), 'ctx', `${name} (built)`);
  }
});

test('what the rig logs of a call never holds a token, a seal or a long text', () => {
  const logged = preview({ runId: 'r1', userToken: 'eyJabc.def.ghi', seal: 'x'.repeat(40), payload: 'y'.repeat(500), itemIds: ['i01', 'i02'], batch: 2 });
  assert.equal(logged.userToken, '[hidden]');
  assert.equal(logged.seal, '[hidden]');
  assert.match(logged.payload, /… \(500 characters\)$/);
  assert.equal(logged.itemIds, '[2 items]');
  assert.deepEqual([logged.runId, logged.batch], ['r1', 2]);
  assert.ok(!JSON.stringify(logged).includes('eyJ'));
});

test('the answer of the rig is the envelope of the Functions host', () => {
  const body = JSON.parse(envelope('capacityCheck', 'abc', 'BadRequest', '', [{ errorCode: 'UserThrown', message: 'No.', properties: {} }]));
  assert.deepEqual(Object.keys(body), ['functionName', 'invocationId', 'status', 'output', 'errors']);
  assert.equal(body.errors[0].errorCode, 'UserThrown');
});

test('a list is grouped by what is said of each entry, in the order they come', () => {
  const groups = groupBy([{ a: 'x', n: 1 }, { a: 'y', n: 2 }, { a: 'x', n: 3 }], (entry) => entry.a);
  assert.deepEqual(Object.keys(groups), ['x', 'y']);
  assert.deepEqual(groups.x.map((entry) => entry.n), [1, 3]);
  assert.deepEqual(groupBy([], (entry) => entry), {});
});

test('the score of the readiness card is read in both forms the card uses: out of 100 once an evaluation counts, and out of 50 before', () => {
  // The first real journey after the checks and the evaluation were split 50/50 read "37 of 50" as NaN % and failed a step that had nothing wrong.
  // The second one compared "40 of 50" (80 % of what the checks can earn, but 40 of the 100 points) with the cap of 79 and failed again: the cap is about the points.
  assert.deepEqual(readScore('Readiness score: 74 %'), { points: 74, outOf: 100, percent: 74, text: '74 %' });
  assert.deepEqual(readScore('Readiness score:\n37 of 50'), { points: 37, outOf: 50, percent: 74, text: '37 of 50' });
  assert.equal(readScore('Readiness score: 40 of 50').points, 40, 'out of 50 are points of the 100, which is what the cap of 79 holds');
  assert.equal(readScore('Readiness score: 40 of 50').percent, 80);
  assert.equal(readScore('Readiness score: 5 of 50').percent, 10);
  assert.equal(readScore('Readiness score: 50 of 50').percent, 100);
  assert.deepEqual(readScore('Readiness score:\n47.5 of 50'), { points: 47.5, outOf: 50, percent: 95, text: '47.5 of 50' }, 'the card gives one decimal');
  assert.deepEqual(readScore('Readiness score: 94.3 %'), { points: 94.3, outOf: 100, percent: 94, text: '94.3 %' });
  assert.equal(readScore('Readiness score:'), undefined);
  assert.equal(readScore(''), undefined);
  assert.equal(readScore(undefined), undefined);
  assert.equal(readScore('7 of 0'), undefined, 'a score out of nothing is not a score');
});

test('a re-run after a change counts against the change what it targeted or what fell two steps, and not what an untargeted check did by itself', () => {
  // The hosted journey on the generic model: the applied change targeted i06, i09, i11, i13 and i77, the re-run also ran i12 and i15 (they share an agent's step with i13),
  // and i12 said warn the first time and fail the second, with the same counts as two other reviews of the unchanged model that had said fail. The step failed on that.
  const before = { i06: 'warn', i09: 'fail', i11: 'warn', i12: 'warn', i13: 'fail', i15: 'warn', i77: 'warn' };
  const rows = (...pairs) => pairs.map(([id, status]) => ({ id, status }));
  const targeted = ['i06', 'i09', 'i11', 'i13', 'i77'];
  const seen = judgeRerun({ before, after: rows(['i06', 'warn'], ['i09', 'warn'], ['i11', 'pass'], ['i12', 'fail'], ['i13', 'warn'], ['i15', 'warn'], ['i77', 'warn']), targeted });
  assert.deepEqual(seen.better.map((entry) => entry.id), ['i09', 'i11', 'i13']);
  assert.deepEqual(seen.worse, [{ id: 'i12', from: 'warn', to: 'fail' }]);
  assert.deepEqual(seen.regressed, [], 'a borderline check that the change did not target is not a regression of the change');
  assert.deepEqual(seen.drifted.map((entry) => entry.id), ['i12']);
  assert.equal(seen.changed.length, 4);
  // The targets are not known (nothing was exported): every drop counts, as before.
  assert.deepEqual(judgeRerun({ before, after: rows(['i12', 'fail']) }).regressed.map((entry) => entry.id), ['i12']);
  // A check that the change was made for must not get worse, even by one step.
  assert.deepEqual(judgeRerun({ before: { i11: 'pass', i09: 'warn' }, after: rows(['i11', 'warn'], ['i09', 'fail']), targeted }).regressed.map((entry) => entry.id), ['i11', 'i09']);
  // A fall of two steps is not what a borderline check does, whatever its target.
  const fell = judgeRerun({ before: { i57: 'pass', i75: 'warn' }, after: rows(['i57', 'fail'], ['i75', 'fail']), targeted });
  assert.deepEqual(fell.regressed.map((entry) => entry.id), ['i57']);
  assert.deepEqual(fell.drifted.map((entry) => entry.id), ['i75']);
  // A check that does not apply any more, or that applies now, is a change and neither better nor worse; a check that had no verdict before is not compared.
  const other = judgeRerun({ before: { i22: 'pass', i25: 'not_applicable' }, after: rows(['i22', 'not_applicable'], ['i25', 'pass'], ['i99', 'warn']), targeted });
  assert.deepEqual([other.changed.length, other.better.length, other.worse.length, other.regressed.length], [2, 0, 0, 0]);
});

test('a wait goes on when the page could not be read for a moment, and stops at any other error', async () => {
  let calls = 0;
  const value = await waitFor(async () => {
    calls += 1;
    if (calls === 1) throw new Error('locator.isEnabled: Timeout 30000ms exceeded.');
    return calls === 3 ? 'ready' : false;
  }, { timeout: 5_000, every: 1 });
  assert.deepEqual([value, calls], ['ready', 3]);
  await assert.rejects(waitFor(async () => { throw new Error('Expected: something'); }, { timeout: 5_000, every: 1 }), /Expected: something/);
  await assert.rejects(
    waitFor(async () => { throw new Error('page.evaluate: Execution context was destroyed'); }, { timeout: 30, every: 5, label: 'the page' }),
    /waiting for the page\. The last read of the page failed with: page\.evaluate: Execution context was destroyed/,
  );
});

test('the report counts, keeps going after a failed step, stops at a fatal one, and says what it saw', async () => {
  let time = 0;
  const report = createReport({ title: 'Journey', target: 'W / M', mode: 'the local rig', now: () => (time += 1000) });
  report.startPhase('1. Review');
  await report.step('opens', async (entry) => { entry.detail = '8 agents'; });
  await report.step('fails', async () => { throw new Error('Expected: 61 checks\nstack line'); }, { onFail: async (name) => `screenshots/fail-${name}.png` });
  await report.step('goes on', async () => undefined);
  report.skip('apply', 'the model is read-only');
  report.metric('Review: pass / warn / fail', '6 / 30 / 5');
  report.note('One check was retried.');
  report.notVerified('The Rayfin host.');
  await assert.rejects(report.step('fatal', async () => { throw new Error('no model'); }, { fatal: true }), (error) => error.reported === true && /cannot go on: no model/.test(error.message));
  const totals = report.totals();
  assert.deepEqual([totals.passed, totals.failed, totals.skipped, totals.total], [2, 2, 1, 5]);
  const markdown = report.toMarkdown();
  assert.match(markdown, /\*\*2 of 5 steps failed\*\*/);
  assert.match(markdown, /\| PASS \| opens \| 1 s \| 8 agents \|/);
  assert.match(markdown, /\| \*\*FAIL\*\* \| fails \| 1 s \| \*\*Expected: 61 checks\*\* \(\[screenshot\]\(screenshots\/fail-fails\.png\)\) \|/);
  assert.match(markdown, /\| skip \| apply \| {2}\| the model is read-only \|/);
  assert.match(markdown, /Review: pass \/ warn \/ fail \| 6 \/ 30 \/ 5/);
  assert.match(markdown, /## Observations\n\n- One check was retried\./);
  assert.match(markdown, /## Not verified\n\n- The Rayfin host\./);
  assert.equal(clock(5), '5 s');
  assert.equal(clock(125), '2 min 05 s');
});

test('a run that met a capacity that refuses is reported as blocked by the environment, not as failed, and a real failure still wins', async () => {
  const report = createReport({ title: 'Journey', target: 'W / M', mode: 'the local rig' });
  report.startPhase('1. Open');
  await report.step('opens', async () => undefined);
  const refusal = Object.assign(new Error('Fabric refused to read the model because its capacity is paused.'), { blocked: true });
  await assert.rejects(report.step('loads the model', async () => { throw refusal; }, { fatal: true }), (error) => error.reported === true && error.blocked === true && /was blocked and the journey cannot go on/.test(error.message));
  await report.step('the app says so', async () => undefined);
  assert.deepEqual(['passed', 'failed', 'blocked'].map((key) => report.totals()[key]), [2, 0, 1]);
  assert.match(report.toMarkdown(), /\*\*Blocked by the environment, not failed:\*\* Fabric refused to read the model because its capacity is paused\.\. 2 steps passed/);
  assert.match(report.toMarkdown(), /\| \*\*BLOCKED\*\* \| loads the model \|/);
  await report.step('a real failure', async () => { throw new Error('the page broke'); });
  assert.match(report.toMarkdown(), /\*\*1 of 4 steps failed\*\* \(and 1 blocked by the environment\)/);
});

test('the rig keeps a token of the Azure CLI eight minutes at most, and never past two minutes before it expires', () => {
  const jwt = (exp) => `x.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.y`;
  const now = Date.UTC(2026, 11, 5, 17, 16, 36);
  assert.equal(tokenKeptUntil(jwt(now / 1000 + 3600), now), now + 8 * 60_000, 'a fresh token is kept eight minutes');
  assert.equal(tokenKeptUntil(jwt(now / 1000 + 8 * 60), now), now + 6 * 60_000, 'a token that the Azure CLI handed out near its end is not sent after it');
  assert.ok(tokenKeptUntil(jwt(now / 1000 + 60), now) < now, 'a token about to expire is asked for again at once');
  assert.equal(tokenKeptUntil('not-a-jwt', now), now + 8 * 60_000);
});
