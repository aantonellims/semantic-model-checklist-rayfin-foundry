import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { resourceDir } from '../dist/resources.js';
import { findings, scoped } from '../dist/runs.js';
import { applyCopilotApproval, approvalState, invalidateStaleSignoff, readinessReport, remediationReport, remediationState, saveRunIdentity, setItemDecision, setItemSignoff } from '../dist/remediation.js';
import { assessReadiness, percentText } from '../dist/readiness.js';
import { evalAcknowledge } from '../dist/eval.js';
import { reviewReport, reviewState } from '../dist/review.js';
import { readArtifact, writeArtifact } from '../dist/store.js';
import { validateUserToken } from '../dist/userAuth.js';
import { TENANT, SIGN_IN_CLIENT, testStore, userToken } from './helpers/store.mjs';

const originalFetch = globalThis.fetch;
let modelAccess;
let calls;
beforeEach(() => {
  modelAccess = 200;
  calls = [];
  // Every approval first asks Power BI whether the token is genuine and may still read the model.
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return String(url).includes('api.powerbi.com') ? new Response(modelAccess === 200 ? '{}' : null, { status: modelAccess }) : new Response('{}', { status: 500 });
  };
});
afterEach(() => { globalThis.fetch = originalFetch; });
after(() => rmSync(resourceDir(), { recursive: true, force: true }));

const WS = '00000000-0000-4000-8000-000000000001';
const MODEL = '00000000-0000-4000-8000-000000000002';
const modelUrl = `https://app.fabric.microsoft.com/groups/${WS}/semanticmodels/${MODEL}`;
const token = userToken();
const items = scoped('').flatMap((section) => section.items);
/** The user's acceptance of "never evaluated", which the final approval asks for when the model was not evaluated, or not well enough. */
const acceptEvaluation = async (ctx, runId) => await evalAcknowledge(ctx, runId, '', token);

/** A loaded run whose findings are all "pass" except the given overrides. */
async function seed(statuses = {}) {
  const store = testStore();
  const runId = '10000000-0000-4000-8000-000000000001';
  store.rows.ReviewRun.push({
    id: runId, owner_id: store.owner, modelUrl, dataAgentUrl: '', agentModel: 'test', displayName: 'Test model', status: 'partial', createdAt: new Date(),
  });
  for (const item of items) {
    store.rows.ReviewFinding.push({
      id: `f-${item.id}`, owner_id: store.owner, runId, itemId: item.id, status: statuses[item.id] ?? 'pass',
      headline: `Finding ${item.id}`, evidence: '- **Fact:** evidence', recommendation: statuses[item.id] ? '- Fix it.' : '', fixable: false, updatedAt: new Date('2026-02-01T00:00:00Z'),
    });
  }
  await saveRunIdentity(store.ctx, runId, validateUserToken(token, { clientId: SIGN_IN_CLIENT, tenantId: TENANT }), 'a'.repeat(64));
  return { ...store, runId };
}

test('only actionable findings can be marked done, and marking is idempotent per item', async () => {
  const { ctx, rows, runId } = await seed({ i01: 'warn', i02: 'manual', i03: 'fail', i04: 'error' });
  await assert.rejects(setItemSignoff(ctx, runId, 'i05', true), /Only warnings, failures and manual checks/);
  await assert.rejects(setItemSignoff(ctx, runId, 'i04', true), /Re-run checks that could not finish/);
  await assert.rejects(setItemSignoff(ctx, runId, 'i999', true), /Unknown or out-of-scope/);
  await assert.rejects(setItemSignoff(ctx, runId, 'i01', 'yes'), /whether it is done/);
  await assert.rejects(setItemSignoff(ctx, '99999999-9999-4999-8999-999999999999', 'i01', true), /Load the semantic model/);

  const first = JSON.parse(await setItemSignoff(ctx, runId, 'i01', true));
  assert.equal(first.signoffs.i01.done, true);
  assert.equal(first.approval.done, 1);
  assert.equal(first.approval.actionable, 3);
  assert.deepEqual(first.approval.pendingItems, ['i02', 'i03']);
  assert.deepEqual(first.approval.unverified, [{ itemId: 'i01', status: 'warn', decision: 'done' }]);
  assert.equal(rows.ReviewSignoff.length, 1);
  assert.equal(rows.ReviewSignoff[0].owner_id, 'test-owner');
  assert.equal(rows.ReviewSignoff[0].statusAtSignoff, 'warn');

  const undone = JSON.parse(await setItemSignoff(ctx, runId, 'i01', false));
  assert.equal(undone.signoffs.i01.done, false);
  assert.equal(undone.approval.done, 0);
  await setItemSignoff(ctx, runId, 'i01', true);
  assert.equal(rows.ReviewSignoff.length, 1);
});

test('a finding can be kept as it is: it counts as handled, the report says so, and the choice can be changed or taken back', async () => {
  const { ctx, rows, runId } = await seed({ i01: 'fail', i02: 'warn', i57: 'fail' });
  await assert.rejects(setItemDecision(ctx, runId, 'i01', 'maybe'), /Choose done, kept or none/);
  await assert.rejects(setItemSignoff(ctx, runId, 'i01', true, 'later'), /done or kept as it is/);
  await assert.rejects(setItemDecision(ctx, runId, 'i05', 'kept'), /can be marked done or kept as they are/);

  const before = JSON.parse(await approvalState(ctx, runId));
  const kept = JSON.parse(await setItemDecision(ctx, runId, 'i01', 'kept'));
  assert.deepEqual([kept.signoffs.i01.done, kept.signoffs.i01.decision], [true, 'kept']);
  assert.deepEqual([kept.approval.done, kept.approval.kept, kept.approval.actionable, kept.approval.pendingItems], [1, 1, 3, ['i02', 'i57']]);
  assert.deepEqual(kept.approval.unverified, [{ itemId: 'i01', status: 'fail', decision: 'kept' }]);
  assert.equal(rows.ReviewSignoff[0].decision, 'kept');
  // 35 important checks apply: the star schema (i01) that fails earned nothing, and earns its whole share once it is kept (i02 still warns, so the tier is not full).
  assert.deepEqual([before.readiness.tiers.important.points, kept.approval.readiness.tiers.important.points], [14.4, 14.8]);
  assert.equal(before.readiness.decisions, undefined);
  assert.deepEqual(kept.approval.readiness.decisions, { done: 0, kept: 1, points: 0.4 }, 'one share of 15 points over 35 checks');

  await setItemDecision(ctx, runId, 'i57', 'kept');
  await setItemDecision(ctx, runId, 'i02', 'done');
  const report = JSON.parse(await reviewReport(ctx, runId));
  assert.match(report.markdown, /3 of 3 actionable items handled by the reviewer: 1 marked done, 2 kept as they are\./);
  assert.match(report.markdown, /\| i01 .* \| fail \| Kept as it is 20\d\d-\d\d-\d\d \|/);
  assert.match(report.markdown, /\| i02 .* \| warn \| Done 20\d\d-\d\d-\d\d \(not re-verified\) \|/);
  assert.match(report.markdown, /\| i57 .* \| fail \| Fails, kept as it is by the reviewer \|/);
  assert.match(report.markdown, /Your decisions count as handled: 2 findings kept as they are and 1 finding marked done add [\d.]+ points to the score\./);
  assert.match(report.markdown, /The score is held at 39 of 50 while a showstopper that still fails counts as handled only by the reviewer's decision\./);
  assert.match(report.markdown, /_A done or keep mark is the reviewer's own decision/);

  const none = JSON.parse(await setItemDecision(ctx, runId, 'i01', 'none'));
  assert.deepEqual([none.signoffs.i01.done, none.approval.kept, none.approval.done], [false, 1, 2]);
  const done = JSON.parse(await setItemDecision(ctx, runId, 'i01', 'done'));
  assert.deepEqual([done.signoffs.i01.decision, done.approval.kept], ['done', 1]);
  assert.equal(rows.ReviewSignoff.filter((row) => row.itemId === 'i01').length, 1, 'one row per item, whatever the decision');
});

test('review state carries the sign-offs and the approval gate so a reload restores them', async () => {
  const { ctx, runId } = await seed({ i57: 'fail' });
  const before = JSON.parse(await reviewState(ctx, runId));
  assert.deepEqual(before.signoffs, {});
  assert.equal(before.approval.ready, true, 'the approval is never blocked, even by a failing showstopper');
  assert.equal(before.approval.readiness.verdict, 'blocked');
  assert.deepEqual(before.approval.readiness.blocking, ['i57']);
  assert.deepEqual(before.approval.settings, { approvedForCopilot: { state: 'not_requested' }, copilotMcpAccess: { state: 'not_requested' } });
  assert.equal(before.approval.settingsUrl, `https://app.fabric.microsoft.com/groups/${WS}/datasets/${MODEL}/details?experience=power-bi`);
  assert.equal(before.approval.copilotSettingsUrl, `https://app.fabric.microsoft.com/groups/${WS}/settings/datasets/${MODEL}?experience=power-bi`);
  assert.equal(before.sections.flatMap((section) => section.items).find((item) => item.id === 'i57').tier, 'showstopper', 'the page learns the tier of each check');
  await setItemSignoff(ctx, runId, 'i57', true);
  const after = JSON.parse(await reviewState(ctx, runId));
  assert.equal(after.signoffs.i57.done, true);
  assert.equal(after.approval.ready, true);
  assert.equal(after.approval.readiness.verdict, 'conditional');
  assert.deepEqual(after.approval.readiness.confirmed, ['i57']);
  assert.deepEqual(JSON.parse(await approvalState(ctx, runId)), after.approval);
});

test('the page learns that a star schema is strongly recommended, and that it never stops the approval however it fails', async () => {
  const { ctx, runId } = await seed({ i01: 'fail' });
  const state = JSON.parse(await reviewState(ctx, runId));
  const star = state.sections.flatMap((section) => section.items).find((item) => item.id === 'i01');
  assert.deepEqual([star.tier, star.critical, typeof star.recommended], ['important', false, 'string']);
  assert.deepEqual(state.approval.readiness.blocking, [], 'a failing star schema blocks nothing');
  assert.equal(state.approval.ready, true);
  assert.equal(state.approval.readiness.verdict, 'conditional');
  assert.equal(state.approval.readiness.showstoppers.some((entry) => entry.itemId === 'i01'), false);
  assert.deepEqual(state.approval.reasons, []);
});

test('a Done tick is withdrawn when a re-run changes the verdict and does not come back if the verdict changes back', async () => {
  const { ctx, rows, runId } = await seed({ i02: 'warn' });
  await setItemSignoff(ctx, runId, 'i02', true);
  assert.equal(JSON.parse(await approvalState(ctx, runId)).done, 1);

  const finding = rows.ReviewFinding.find((row) => row.itemId === 'i02');
  finding.status = 'fail';
  finding.updatedAt = new Date();
  const stale = (await remediationState(ctx, runId));
  assert.equal(stale.approval.done, 0, 'a tick made against the old verdict no longer counts');
  assert.deepEqual(stale.approval.pendingItems, ['i02']);
  assert.equal(stale.signoffs.i02.done, false, 'and it is no longer shown as ticked');

  await invalidateStaleSignoff(ctx, runId, 'i02', 'fail');
  assert.equal(rows.ReviewSignoff[0].done, false, 'the stored confirmation is withdrawn, not only hidden');
  finding.status = 'warn';
  assert.equal(JSON.parse(await approvalState(ctx, runId)).done, 0, 'reverting the verdict does not resurrect the old confirmation');

  await setItemSignoff(ctx, runId, 'i02', true);
  await invalidateStaleSignoff(ctx, runId, 'i02', 'warn');
  assert.equal(rows.ReviewSignoff[0].done, true, 'a re-run that reaches the same verdict keeps a fresh confirmation');
  await invalidateStaleSignoff(ctx, runId, 'i03', 'warn');
  assert.equal(rows.ReviewSignoff.length, 1, 'an item that was never ticked is left alone');
});

test('a showstopper that fails is advice and never blocks the approval, and a tick made against an older verdict does not count', async () => {
  const { ctx, rows, runId } = await seed({ i57: 'fail', i02: 'fail', i03: 'warn' });
  const blocked = (await remediationState(ctx, runId)).approval;
  assert.equal(blocked.ready, true);
  assert.deepEqual(blocked.reasons, ['1 showstopper still fails (i57). Fixing it first makes Copilot\'s answers more reliable, but the decision is yours.']);
  assert.deepEqual(blocked.pendingItems, ['i02', 'i03', 'i57'], 'the items that are not showstoppers wait for a tick too, but nobody has to give it');

  await setItemSignoff(ctx, runId, 'i57', true);
  const marked = (await remediationState(ctx, runId)).approval;
  assert.equal(marked.ready, true);
  assert.deepEqual(marked.reasons, [], 'a tick clears the advice');
  assert.deepEqual(marked.unverified, [{ itemId: 'i57', status: 'fail', decision: 'done' }]);

  const finding = rows.ReviewFinding.find((row) => row.itemId === 'i57');
  finding.status = 'pass';
  finding.updatedAt = new Date();
  await invalidateStaleSignoff(ctx, runId, 'i57', 'pass');
  const fixed = (await remediationState(ctx, runId)).approval;
  assert.deepEqual([fixed.ready, fixed.readiness.confirmed, fixed.readiness.blocking], [true, [], []]);

  finding.status = 'fail';
  finding.updatedAt = new Date();
  await invalidateStaleSignoff(ctx, runId, 'i57', 'fail');
  const again = (await remediationState(ctx, runId)).approval;
  assert.deepEqual([again.ready, again.readiness.blocking], [true, ['i57']], 'the old tick was withdrawn when the verdict changed, so it does not come back');
});

test('the names and the descriptions of the model are showstoppers: while one fails the readiness is blocked but the approval is not, whatever the star schema looks like', async () => {
  const { ctx, runId } = await seed({ i08: 'fail', i09: 'warn', i01: 'fail' });
  const gate = (await remediationState(ctx, runId)).approval;
  assert.equal(gate.ready, true);
  assert.deepEqual(gate.readiness.blocking, ['i08'], 'a warning does not block the verdict, and neither does the star schema');
  assert.deepEqual(gate.reasons, ['1 showstopper still fails (i08). Fixing it first makes Copilot\'s answers more reliable, but the decision is yours.']);
  assert.match(gate.readiness.showstoppers.find((entry) => entry.itemId === 'i08').why, /Copilot reads names literally/);
  await setItemSignoff(ctx, runId, 'i08', true);
  assert.equal((await remediationState(ctx, runId)).approval.ready, true);
});

test('final approval is always allowed: it needs only the identity to match the review', async () => {
  const { ctx, rows, runId } = await seed({ i57: 'fail' });
  assert.equal((await remediationState(ctx, runId)).approval.ready, true);
  await assert.rejects(applyCopilotApproval(ctx, runId, 'approvedForCopilot', 'attest', userToken({ oid: '44444444-4444-4444-8444-444444444444' })), /different Microsoft account/);
  await assert.rejects(applyCopilotApproval(ctx, runId, 'approvedForCopilot', 'attest', ''), /Sign in again/);
  await assert.rejects(applyCopilotApproval(ctx, runId, 'somethingElse', 'attest', token), /supported setting/);
  await assert.rejects(applyCopilotApproval(ctx, runId, 'approvedForCopilot', 'delete', token), /supported setting/);
  assert.equal(rows.ReviewApproval.length, 0);
  const approved = JSON.parse(await applyCopilotApproval(ctx, runId, 'approvedForCopilot', 'attest', token));
  assert.equal(approved.approval.settings.approvedForCopilot.state, 'attested', 'a failing showstopper and an unevaluated model do not stand in the way');
  assert.deepEqual(approved.approval.readiness.blocking, ['i57']);
});

test('manual confirmation is recorded as attested with the signed-in identity, never as verified', async () => {
  const { ctx, rows, runId } = await seed();
  await acceptEvaluation(ctx, runId);
  const result = JSON.parse(await applyCopilotApproval(ctx, runId, 'approvedForCopilot', 'attest', token));
  assert.equal(result.approval.settings.approvedForCopilot.state, 'attested');
  assert.equal(result.approval.settings.approvedForCopilot.method, 'manual');
  assert.match(result.approval.settings.approvedForCopilot.message, /Confirmed manually by Test User/);
  assert.equal(result.approval.settings.copilotMcpAccess.state, 'not_requested');
  const trail = rows.ReviewApproval.filter((row) => row.setting !== 'evaluationAck');
  assert.equal(trail.length, 1);
  assert.equal(trail[0].actor, 'Test User');
  assert.equal(trail[0].modelFingerprint, 'a'.repeat(64));
  assert.equal(trail[0].owner_id, 'test-owner');
  assert.equal(JSON.stringify(rows).includes(token), false);
  assert.ok(calls.some((call) => call.includes(`/datasets/${MODEL}`)), 'the token was proven genuine before anything was recorded');
});

test('the final approval never waits for the evaluation: not evaluated, out of date or low is advice and needs no acceptance', async () => {
  const { ctx, rows, runId } = await seed();
  const before = (await remediationState(ctx, runId)).approval;
  assert.deepEqual([before.ready, before.evaluation.state, before.evaluation.ackRequired, before.evaluation.acknowledged, before.evaluation.threshold], [true, 'none', false, false, 0.8]);
  assert.equal(JSON.parse(await approvalState(ctx, runId)).evaluation.state, 'none', 'every approval payload carries the evaluation');
  assert.equal(JSON.parse(await reviewState(ctx, runId)).approval.evaluation.ackRequired, false);
  const approved = JSON.parse(await applyCopilotApproval(ctx, runId, 'approvedForCopilot', 'attest', token));
  assert.equal(approved.approval.settings.approvedForCopilot.state, 'attested');
  assert.deepEqual(rows.ReviewApproval.map((row) => row.setting), ['approvedForCopilot'], 'no acknowledgment is needed or recorded');
  await acceptEvaluation(ctx, runId);
  const after = (await remediationState(ctx, runId)).approval;
  assert.deepEqual([after.evaluation.state, after.evaluation.acknowledged], ['none', false], 'accepting is a no-op now that nothing waits for it');
  assert.deepEqual(Object.keys(after.settings).sort(), ['approvedForCopilot', 'copilotMcpAccess']);
  assert.deepEqual(rows.ReviewApproval.map((row) => row.setting), ['approvedForCopilot']);
});

test('a token that passes the claim checks but is not genuine, or has lost access, never records an attestation', async () => {
  const { ctx, rows, runId } = await seed();
  await acceptEvaluation(ctx, runId);
  const acknowledged = rows.ReviewApproval.length;
  modelAccess = 401;
  await assert.rejects(applyCopilotApproval(ctx, runId, 'approvedForCopilot', 'attest', userToken({ name: 'Forged Approver' })), /Sign in again/);
  modelAccess = 403;
  await assert.rejects(applyCopilotApproval(ctx, runId, 'copilotMcpAccess', 'api', token), /does not have access to this semantic model/);
  modelAccess = 404;
  await assert.rejects(applyCopilotApproval(ctx, runId, 'approvedForCopilot', 'attest', token), /does not have access/);
  modelAccess = 500;
  await assert.rejects(applyCopilotApproval(ctx, runId, 'approvedForCopilot', 'attest', token), /could not confirm your access/);
  assert.equal(rows.ReviewApproval.length, acknowledged);
});

test('Approved for Copilot has no API route, refused before any network call, and the MCP setting records what Power BI actually answered', async () => {
  const { ctx, rows, runId } = await seed();
  await acceptEvaluation(ctx, runId);
  const acknowledged = rows.ReviewApproval.length;
  calls.length = 0;
  await assert.rejects(applyCopilotApproval(ctx, runId, 'approvedForCopilot', 'api', token), /no setting API for Approved for Copilot/);
  assert.equal(rows.ReviewApproval.length, acknowledged);
  assert.equal(calls.length, 0);
  const answers = [{ status: 204 }, { status: 403 }];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('api.powerbi.com')) return new Response(JSON.stringify({ '@odata.context': 'https://wabi-test-a-primary-redirect.analysis.windows.net/v1.0/myorg/$metadata' }));
    if (init.method === 'POST') { const answer = answers.shift(); return new Response(null, { status: answer.status }); }
    return new Response(JSON.stringify({ model: { id: 7 } }));
  };
  const accepted = JSON.parse(await applyCopilotApproval(ctx, runId, 'copilotMcpAccess', 'api', token));
  assert.equal(accepted.approval.settings.copilotMcpAccess.state, 'requested');
  assert.equal(accepted.approval.settings.copilotMcpAccess.method, 'api');
  assert.match(accepted.approval.settings.copilotMcpAccess.message, /cannot confirm the value/);

  const refused = JSON.parse(await applyCopilotApproval(ctx, runId, 'copilotMcpAccess', 'api', token));
  assert.equal(refused.approval.settings.copilotMcpAccess.state, 'failed');
  assert.match(refused.approval.settings.copilotMcpAccess.message, /manual steps/);
  assert.equal(rows.ReviewApproval.length, acknowledged + 2);
  assert.equal(JSON.stringify(rows).includes(token), false);
});

test('a nice-to-have finding that an earlier edition saved as a failure is read as it was saved: it earns nothing, and it neither stops the approval nor holds the score', async () => {
  const { ctx, runId } = await seed({ i24: 'fail', i79: 'fail', i57: 'fail' });
  const state = JSON.parse(await approvalState(ctx, runId));
  assert.deepEqual(state.readiness.blocking, ['i57'], 'only a showstopper stops the approval');
  assert.equal(state.readiness.tiers.nice.failed, 2, 'the score, the page and the reports all read the finding as it was saved, so that a sign-off or a proposal made against it stays valid');
  const read = new Map((await findings(ctx, runId)).map((row) => [row.itemId, row.status]));
  assert.deepEqual(['i24', 'i79'].map((id) => read.get(id)), ['fail', 'fail']);
});

test('a report never says that a score under the threshold is the threshold', () => {
  const sections = [{ items: items.filter((item) => item.tier === 'showstopper' || ['i02', 'i05'].includes(item.id)) }];
  const findings = sections[0].items.map((item) => ({ itemId: item.id, status: 'pass' }));
  const evaluation = (score) => ({ state: 'low', score, threshold: 0.8, ackRequired: true, acknowledged: false });
  const readiness = assessReadiness({ sections, findings, signoffs: [], evaluation: evaluation(0.796) });
  assert.match(readiness.caveats.join(' '), /The last evaluation scored 79\.6 %, below the 80 % threshold/);
  assert.match(readinessReport(sections, readiness, evaluation(0.796)).markdown, /\| Evaluation \| 79\.6 %, below the 80 % threshold \|/);
  assert.match(readinessReport(sections, readiness, evaluation(0.6)).markdown, /\| Evaluation \| 60 %, below the 80 % threshold \|/, 'a score far from the threshold is a whole number');
  assert.equal(percentText(0.7999999, 0.8), '79.9 %', 'a score just under the threshold stays under it');
  assert.equal(percentText(0.8, 0.8), '80 %');
  assert.equal(percentText(0.864), '86 %');
});

test('the first complete read keeps what each check earned, once: a later fix says what it earned, on the page and in the report, while the score stays held', async () => {
  const { ctx, rows, runId } = await seed({ i57: 'fail', i02: 'warn' });
  const partial = JSON.parse(await approvalState(ctx, runId)).readiness;
  assert.equal(partial.since, undefined);
  await assert.rejects(readArtifact(ctx, runId, 'score-baseline'), /not available/, 'a review that is not complete yet keeps nothing');
  rows.ReviewRun[0].status = 'complete';
  const first = JSON.parse(await approvalState(ctx, runId)).readiness;
  assert.deepEqual([first.cap?.reason, first.gains], ['blocked', undefined], 'the read that keeps the baseline has nothing to compare with yet');
  const baseline = await readArtifact(ctx, runId, 'score-baseline');
  assert.equal(JSON.parse(baseline).credits.i02, 0.5, 'a warning that counted nothing earned half of its share');
  rows.ReviewFinding.find((row) => row.itemId === 'i02').status = 'pass';
  const fixed = JSON.parse(await approvalState(ctx, runId)).readiness;
  assert.deepEqual([fixed.cap?.reason, fixed.exact, fixed.gains.map((entry) => entry.itemId)], ['blocked', first.exact, ['i02']], 'the number shown does not move, and the fix of i02 is named');
  assert.ok(fixed.gains[0].points > 0 && fixed.earned > first.earned);
  await writeArtifact(ctx, runId, 'summary', '### Verdict\nThe summary written when the checks finished.');
  const report = JSON.parse(await reviewReport(ctx, runId));
  assert.match(report.markdown, /Underneath, the points earned are [\d.]+ of 50: every fix still adds to them/);
  assert.match(report.markdown, /Since the review was first complete \(\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\), the checks gained [\d.]+ points?, underneath the hold: i02 \+[\d.]+\./);
  assert.match(report.html, /Since the review was first complete/);
  assert.equal(await readArtifact(ctx, runId, 'score-baseline'), baseline, 'the baseline is kept once, never replaced');
});

test('a report that opens with the executive summary says that the summary is older than the readiness that follows it', async () => {
  const { ctx, rows, runId } = await seed({ i57: 'fail' });
  rows.ReviewRun[0].status = 'complete';
  await writeArtifact(ctx, runId, 'summary', '### Verdict\n**The model should not be enabled for Copilot yet.** i57 has to be fixed first.');
  const before = JSON.parse(await reviewReport(ctx, runId));
  assert.match(before.markdown, /should not be enabled for Copilot yet/);
  assert.match(before.markdown, /## Copilot readiness\n\n\*\*Not ready yet: 39 of 50 from the checks alone \(medium\)\.[^\n]*\*\*\n\n_The summary at the top of this report was written when the checks finished\. This section says where the model stands now, with your sign-offs and the evaluation\._\n/);
  assert.match(before.markdown, /\*\*Not ready yet: 39 of 50 from the checks alone \(medium\)\. The score is held at 39 of 50 while a showstopper still fails \(i57\)\.(?: Underneath, the points earned are [\d.]+ of 50: every fix still adds to them, and the score shows them once nothing holds it\.)? Putting that showstopper right would lift it to about \d+ of 50\.\*\*/, 'the report says what the fix is worth, in the points the card shows, and that a failing showstopper keeps the score out of the high band');
  assert.match(before.html, /<p><em>The summary at the top of this report was written when the checks finished\. This section says where the model stands now/);

  await setItemSignoff(ctx, runId, 'i57', true);
  const after = JSON.parse(await reviewReport(ctx, runId));
  assert.match(after.markdown, /should not be enabled for Copilot yet/, 'the summary is the one written when the checks finished');
  assert.match(after.markdown, /## Copilot readiness\n\n\*\*Can be enabled, with caveats: /, 'and the readiness is the one of now');
});

test('the report says "Almost ready" for a blocked model that answers well, with what the fix is worth, and why a score is held', () => {
  const sections = [{ items: items.filter((item) => item.tier === 'showstopper' || ['i02', 'i05'].includes(item.id)) }];
  const findings = sections[0].items.map((item) => ({ itemId: item.id, status: item.id === 'i57' ? 'fail' : 'pass' }));
  const evaluation = (score, state = 'ok') => ({ state, score, threshold: 0.8, ackRequired: false, acknowledged: true });
  const close = assessReadiness({ sections, findings, signoffs: [], evaluation: evaluation(0.9) });
  const report = readinessReport(sections, close, evaluation(0.9));
  assert.match(report.markdown, /\*\*Almost ready: \d+ % \(medium\)\. The score is held at 79 % while a showstopper still fails \(i57\)\. Underneath, the points earned are [\d.]+ %: every fix still adds to them, and the score shows them once nothing holds it\. Putting that showstopper right would lift it to about \d+ %\.\*\*/);
  assert.match(report.html, /<strong>Almost ready: \d+ % \(medium\)\./);
  const far = assessReadiness({ sections, findings, signoffs: [], evaluation: evaluation(0.5, 'low') });
  assert.match(readinessReport(sections, far, evaluation(0.5, 'low')).markdown, /\*\*Not ready yet: [\d.]+ % \(\w+\)\./);
  const low = assessReadiness({ sections, findings: findings.map((entry) => ({ ...entry, status: 'pass' })), signoffs: [], evaluation: evaluation(0.62, 'low') });
  assert.equal(low.cap?.reason, 'evaluation');
  assert.match(readinessReport(sections, low, evaluation(0.62, 'low')).markdown, /The score is held at 79 % while the last evaluation is below its threshold\./);
});

test('the exported report lists what was remediated, what is pending, the approval trail and the evaluation', async () => {
  const { ctx, runId } = await seed({ i57: 'warn', i02: 'manual' });
  await setItemSignoff(ctx, runId, 'i57', true);
  const report = JSON.parse(await reviewReport(ctx, runId));
  assert.match(report.markdown, /## Remediation sign-off/);
  // The showstopper that warns was marked done: it counts as handled (its whole share), and it is no longer worth a look.
  assert.match(report.markdown, /## Copilot readiness\n\n\*\*Can be enabled, with caveats: 49\.8 of 50 from the checks alone \(high\)\.\*\*\n\nYour decisions count as handled: 1 finding marked done adds 1\.9 points to the score\.\n/, 'the score has one decimal, and 49.8 is never rounded up to 50');
  assert.match(report.markdown, /\| Showstoppers \| 7 of 8 pass, 1 warn \| 30 of 30 \|/);
  assert.match(report.markdown, /\| Evaluation \| not evaluated \| 0 of 50 \|/);
  assert.match(report.markdown, /\| i57 .* \| warn \| Warning, marked done by the reviewer \(not re-verified\) \|/);
  assert.doesNotMatch(report.markdown, /showstopper has a warning/);
  assert.match(report.html, /<h2>Copilot readiness<\/h2>/);
  assert.doesNotMatch(report.markdown, /written when the checks finished/, 'a partial review has no executive summary to set the readiness against');
  assert.match(report.markdown, /1 of 2 actionable items marked done/);
  assert.match(report.markdown, /\| i57 .* \| warn \| Done 20\d\d-\d\d-\d\d \(not re-verified\) \|/);
  assert.match(report.markdown, /\| i02 .* \| manual \| Pending \|/);
  assert.match(report.markdown, /Approved for Copilot: not requested/);
  assert.match(report.markdown, /- Evaluation of the model with a simulated AI assistant: not evaluated\n/);
  assert.match(report.html, /Evaluation of the model with a simulated AI assistant: not evaluated/);
  await acceptEvaluation(ctx, runId);
  assert.doesNotMatch(JSON.parse(await reviewReport(ctx, runId)).markdown, /accepted by the reviewer/, 'nothing is accepted any more: the approval never waits for the evaluation');
  assert.match(report.html, /Remediation sign-off/);
  assert.match(report.html, /<\/section>/);
  const { signoffs, approval } = await remediationState(ctx, runId);
  const unsafe = remediationReport([{ items: [{ id: 'i01', text: '<img src=x onerror=alert(1)> | pipe' }] }], { i01: { status: 'warn' } }, { signoffs, approval });
  assert.equal(unsafe.html.includes('<img'), false);
  assert.match(unsafe.html, /&lt;img/);
  assert.match(unsafe.markdown, /\\\|/);
  const withScores = (evaluation) => remediationReport([], {}, { signoffs: {}, approval: { ...approval, evaluation: { threshold: 0.8, ackRequired: true, acknowledged: false, ...evaluation } } }).markdown;
  assert.match(withScores({ state: 'ok', score: 0.86, ackRequired: false }), /Evaluation of the model with a simulated AI assistant: 86 % on the current model/);
  assert.match(withScores({ state: 'low', score: 0.62 }), /62 %, below the 80 % threshold\n/);
  assert.match(withScores({ state: 'low', score: 0.62, acknowledged: true }), /below the 80 % threshold, accepted by the reviewer/);
  assert.match(withScores({ state: 'stale', score: 0.9, acknowledged: true }), /90 % before the model changed, so out of date, accepted by the reviewer/);
  assert.match(remediationReport([], {}, { signoffs: {}, approval: { ...approval, evaluation: undefined } }).markdown, /simulated AI assistant: not evaluated\n/, 'a review saved before evaluations existed');
});
