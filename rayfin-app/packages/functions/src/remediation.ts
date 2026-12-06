import { randomUUID } from 'node:crypto';
import { parseModelUrl } from './core/fabric.js';
import { ACTIONABLE_STATUSES, SETTINGS, copilotSettingsUrl, evaluateGate, requestCopilotMcpAccess, settingStates, settingsUrl, verifyModelAccess, type SettingKey } from './approval.js';
import { evaluationGate } from './eval.js';
import { DECISIONS, decisionOf, percentText, scoreText as shownScore, TIER_LABELS, verdictTitle, type Decision, type Readiness, type ScoreBaseline, type ShowstopperEntry, type ShowstopperState } from './readiness.js';
import { findings, loadRun, scoped, skippedCounts } from './runs.js';
import { withRetry } from './resilience.js';
import { deterministicId, ownerId, readArtifact, writeArtifact, type StoreContext } from './store.js';
import { requiredUserAuth, validateUserToken, type UserIdentity } from './userAuth.js';

export interface RunIdentity { oid: string; tid: string; fingerprint: string }

/** Ties a review to the Microsoft identity that loaded the model, so later steps cannot run under someone else's token. */
export async function saveRunIdentity(ctx: StoreContext, runId: string, identity: UserIdentity, fingerprint: string): Promise<void> {
  await writeArtifact(ctx, runId, 'run-identity', JSON.stringify({ oid: identity.oid, tid: identity.tenantId, fingerprint } satisfies RunIdentity));
}

async function readRunIdentity(ctx: StoreContext, runId: string): Promise<RunIdentity | undefined> {
  let raw: string;
  try {
    raw = await readArtifact(ctx, runId, 'run-identity');
  } catch (error) {
    // Only a review that has no identity is "from before per-user sign-in": a database that did not answer must not pass for that.
    if (error instanceof Error && /artifact is not available\.$/.test(error.message)) return undefined;
    throw error;
  }
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object') return undefined;
  const { oid, tid, fingerprint } = value as Record<string, unknown>;
  return typeof oid === 'string' && typeof tid === 'string' && typeof fingerprint === 'string' ? { oid, tid, fingerprint } : undefined;
}

/** Whether the review records the Microsoft account that loaded the model; reviews from before per-user sign-in cannot be continued. */
export async function hasRunIdentity(ctx: StoreContext, runId: string): Promise<boolean> {
  return (await readRunIdentity(ctx, runId)) !== undefined;
}

export async function requireRunIdentity(ctx: StoreContext, runId: string, identity: UserIdentity): Promise<RunIdentity> {
  const stored = await readRunIdentity(ctx, runId);
  if (!stored) throw new Error('This review was started before per-user sign-in. Load the model again to start a new review under your own access.');
  if (stored.oid !== identity.oid || stored.tid !== identity.tenantId) {
    throw new Error('This review was started by a different Microsoft account. Sign in with that account or load the model again.');
  }
  return stored;
}

async function signoffRows(ctx: StoreContext, runId: string) {
  return await withRetry('read the sign-offs', () => ctx.getDataClient().ReviewSignoff.select(['id', 'itemId', 'done', 'decision', 'statusAtSignoff', 'findingUpdatedAt', 'updatedAt'])
    .where({ runId: { eq: runId } }).first(200).execute());
}

/** Each sign-off as the page and the report read it: whether it stands, what it means ("done" or "kept") and when it was made. */
export function signoffMap(rows: { itemId: string; done: boolean; decision?: string | null; updatedAt: Date | string }[]): Record<string, { done: boolean; decision: Decision; updatedAt: string }> {
  return Object.fromEntries(rows.map((row) => [row.itemId, { done: row.done, decision: decisionOf(row.decision), updatedAt: new Date(row.updatedAt).toISOString() }]));
}

export async function approvalSummary(
  ctx: StoreContext, runId: string,
  known: { run?: Promise<Awaited<ReturnType<typeof loadRun>>>; results?: Promise<Awaited<ReturnType<typeof findings>>> } = {},
) {
  // None of these reads depends on another, so they are asked for together: a throttled capacity delays every round of requests by 20 s. A caller that
  // is reading the review and its findings itself hands them over, so that they are read once.
  const [run, results, signoffs, approvals, evaluation, stored] = await Promise.all([
    known.run ?? loadRun(ctx, runId), known.results ?? findings(ctx, runId), signoffRows(ctx, runId),
    withRetry('read the approvals', () => ctx.getDataClient().ReviewApproval.select(['id', 'setting', 'outcome', 'method', 'message', 'createdAt'])
      .where({ runId: { eq: runId } }).first(200).execute()),
    evaluationGate(ctx, runId), readBaseline(ctx, runId),
  ]);
  // A tick only counts for the finding it was made against: a re-run that changed the verdict needs a fresh confirmation.
  const statusOf = new Map(results.map((result) => [result.itemId, result.status]));
  const current = signoffs.map((row) => ({ ...row, done: row.done && row.statusAtSignoff === statusOf.get(row.itemId) }));
  const { workspaceId, modelId } = parseModelUrl(run.modelUrl);
  const gate = evaluateGate({
    sections: scoped(run.dataAgentUrl, run.scope), findings: results, signoffs: current, evaluation, skipped: skippedCounts(run.dataAgentUrl, run.scope),
    ...(stored.state === 'found' ? { baseline: stored.baseline } : {}),
  });
  // The first read that finds every check with a result keeps what each one earned then, once: what a fix earns later is measured against it.
  const { readiness } = gate;
  if (stored.state === 'none' && run.status === 'complete' && !readiness.missing && !readiness.errored && Object.keys(readiness.impact).length) {
    const credits = Object.fromEntries(Object.entries(readiness.impact).map(([itemId, impact]) => [itemId, impact.credit]));
    await writeArtifact(ctx, runId, SCORE_BASELINE, JSON.stringify({ at: new Date().toISOString(), credits } satisfies ScoreBaseline)).catch(() => undefined);
  }
  return {
    ...gate, evaluation, settingsUrl: settingsUrl(workspaceId, modelId), copilotSettingsUrl: copilotSettingsUrl(workspaceId, modelId), settings: settingStates(approvals), signoffs: signoffMap(current),
  };
}

const SCORE_BASELINE = 'score-baseline';

/**
 * What the checks earned when the review was first complete (see `ScoreBaseline`). `none` when it was never written, which lets the next complete read write
 * it; `unknown` when the database did not answer, which writes nothing, so that a baseline that exists is never replaced.
 */
async function readBaseline(ctx: StoreContext, runId: string): Promise<{ state: 'found'; baseline: ScoreBaseline } | { state: 'none' | 'unknown' }> {
  let raw: string;
  try {
    raw = await readArtifact(ctx, runId, SCORE_BASELINE);
  } catch (error) {
    return { state: error instanceof Error && /artifact is not available\.$/.test(error.message) ? 'none' : 'unknown' };
  }
  try {
    const value: unknown = JSON.parse(raw);
    const { at, credits } = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    if (typeof at !== 'string' || !credits || typeof credits !== 'object') return { state: 'unknown' };
    const numbers = Object.entries(credits as Record<string, unknown>).filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]));
    return { state: 'found', baseline: { at, credits: Object.fromEntries(numbers) } };
  } catch {
    return { state: 'unknown' };
  }
}

export async function remediationState(ctx: StoreContext, runId: string, known?: Parameters<typeof approvalSummary>[2]) {
  const { signoffs, ...approval } = await approvalSummary(ctx, runId, known);
  return { signoffs, approval };
}

export async function approvalState(ctx: StoreContext, runId: string): Promise<string> {
  return JSON.stringify((await remediationState(ctx, runId)).approval);
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string);
const SETTING_LABELS: Record<SettingKey, string> = { approvedForCopilot: 'Approved for Copilot', copilotMcpAccess: "Copilot and Microsoft's MCP tools" };

/** The evaluation as the report states it, in the words of the approval panel. A review saved before evaluations existed has none. */
function evaluationText(gate: Awaited<ReturnType<typeof evaluationGate>> | undefined): string {
  if (!gate) return 'not evaluated';
  const percent = (value: number) => `${Math.round(value * 100)} %`;
  const accepted = gate.ackRequired && gate.acknowledged ? ', accepted by the reviewer' : '';
  if (gate.state === 'ok') return `${percent(gate.score ?? 0)} on the current model`;
  if (gate.state === 'low') return `${percentText(gate.score ?? 0, gate.threshold)}, below the ${percent(gate.threshold)} threshold${accepted}`;
  if (gate.state === 'stale') return `${gate.score === undefined ? 'evaluated' : `${percent(gate.score)}`} before the model changed, so out of date${accepted}`;
  return `not evaluated${accepted}`;
}

const STATE_TEXT: Record<ShowstopperState, string> = {
  passed: 'Passed', not_applicable: 'Not applicable', not_assessed: 'Not assessed', warning: 'Warning: worth a look', 
  failing: 'Fails: worth fixing first', confirmed: 'Fails, marked done by the reviewer (not re-verified)',
};
/** What the report says about a showstopper: a decision of the reviewer changes the words of a warning or a failure. */
function stateText(entry: ShowstopperEntry): string {
  if (entry.decision === 'kept') return entry.state === 'confirmed' ? 'Fails, kept as it is by the reviewer' : entry.state === 'warning' ? 'Warning, kept as it is by the reviewer' : STATE_TEXT[entry.state];
  if (entry.decision === 'done' && entry.state === 'warning') return 'Warning, marked done by the reviewer (not re-verified)';
  return STATE_TEXT[entry.state];
}
/** "Your decisions count as handled: 2 findings kept as they are and 1 marked done add 1.4 points to the score.": how much of the score is the reviewer's word. */
export function decisionsText(decisions: NonNullable<Readiness['decisions']>): string {
  const parts = [
    ...(decisions.kept ? [`${decisions.kept} ${decisions.kept === 1 ? 'finding kept as it is' : 'findings kept as they are'}`] : []),
    ...(decisions.done ? [`${decisions.done} ${decisions.done === 1 ? 'finding marked done' : 'findings marked done'}`] : []),
  ];
  return `Your decisions count as handled: ${parts.join(' and ')} ${decisions.done + decisions.kept === 1 ? 'adds' : 'add'} ${decisions.points} ${decisions.points === 1 ? 'point' : 'points'} to the score.`;
}
const plainTitle = (text: string) => text.replace(/^(?:\s|\u26A0\uFE0F?|\u{1F6AB})+/u, '');

/** How a tier stands, in a few words: "14 of 36 pass, 8 warn". When some warnings or failures counted what is already in place, it says how far along they are. */
function tierResult(tier: Readiness['tiers'][keyof Readiness['tiers']]): string {
  if (!tier.applicable) return tier.total ? 'none applies' : tier.skipped ? `skipped by choice (${tier.skipped} ${tier.skipped === 1 ? 'check' : 'checks'})` : 'none';
  const parts = [`${tier.passed} of ${tier.applicable} pass`, ...(tier.warned ? [`${tier.warned} warn`] : []), ...(tier.failed ? [`${tier.failed} fail`] : []), ...(tier.notAssessed ? [`${tier.notAssessed} not assessed`] : [])];
  const counted = tier.counted && tier.inPlace !== undefined
    ? ` (already in place: ${tier.inPlace} % ${tier.counted === 1 ? 'in the open check that measures it' : `on average in the ${tier.counted} open checks that measure it`})` : '';
  return `${parts.join(', ')}${counted}`;
}

const HELD_TEXT: Record<NonNullable<Readiness['cap']>['reason'], string> = {
  blocked: 'while a showstopper still fails',
  confirmed: 'while a showstopper that still fails counts as handled only by the reviewer\'s decision',
  evaluation: 'while the last evaluation is below its threshold',
};

/** The readiness for Copilot as the report states it: the verdict, where the score comes from, what to look at, and every showstopper. */
export function readinessReport(
  sections: { items: { id: string; text: string }[] }[], readiness: Readiness, evaluation: Awaited<ReturnType<typeof evaluationGate>> | undefined, summarised = false,
): { markdown: string; html: string } {
  const text = new Map(sections.flatMap((section) => section.items).map((item) => [item.id, plainTitle(item.text)]));
  // The card says "40 of 50" before an evaluation counts, so the report does too, rather than "40 %"; both show the score with one decimal (38.3 of 50).
  const scoreText = (value: number) => (readiness.checksOnly ? `${shownScore(value)} of ${readiness.checksMax ?? 50}` : `${shownScore(value)} %`);
  // A held score says what was earned underneath: a fix still adds to it while the number does not move.
  const underneath = readiness.cap && readiness.earned > readiness.cap.at ? ` Underneath, the points earned are ${scoreText(readiness.earned)}: every fix still adds to them, and the score shows them once nothing holds it.` : '';
  const held = readiness.cap ? ` The score is held at ${scoreText(readiness.cap.at)} ${HELD_TEXT[readiness.cap.reason]}${readiness.cap.reason === 'blocked' && readiness.blocking.length ? ` (${readiness.blocking.join(', ')})` : ''}.${underneath}` : '';
  const signed = (points: number) => `${points > 0 ? '+' : '−'}${shownScore(Math.abs(points))}`;
  const gains = readiness.gains ?? [];
  const total = Math.round(gains.reduce((sum, entry) => sum + entry.points, 0) * 10) / 10;
  const gained = gains.length && readiness.since
    ? `Since the review was first complete (${readiness.since.slice(0, 16).replace('T', ' ')} UTC), the checks ${total >= 0 ? 'gained' : 'lost'} ${shownScore(Math.abs(total))} ${Math.abs(total) === 1 ? 'point' : 'points'}${readiness.cap ? ', underneath the hold' : ''}: ${gains.map((entry) => `${entry.itemId} ${signed(entry.points)}`).join(', ')}.`
    : '';
  const shown = readiness.exact;
  const worth = readiness.potential === undefined || readiness.potential <= shown ? ''
    : ` Putting ${readiness.blocking.length === 1 ? 'that showstopper' : `those ${readiness.blocking.length} showstoppers`} right would lift it to about ${scoreText(readiness.potential)}.`;
  const headline = `${verdictTitle(readiness)}: ${scoreText(shown)}${readiness.checksOnly ? ' from the checks alone' : ''} (${readiness.band}).${held}${worth}`;
  const parts = [
    { name: `${TIER_LABELS.showstopper}s`, result: tierResult(readiness.tiers.showstopper), points: `${readiness.tiers.showstopper.points} of ${readiness.tiers.showstopper.max}` },
    { name: 'Evaluation', result: evaluationText(evaluation), points: `${readiness.evaluation.points} of ${readiness.evaluation.max}` },
    { name: `${TIER_LABELS.important} checks`, result: tierResult(readiness.tiers.important), points: `${readiness.tiers.important.points} of ${readiness.tiers.important.max}` },
    { name: `${TIER_LABELS.nice} checks`, result: tierResult(readiness.tiers.nice), points: `${readiness.tiers.nice.points} of ${readiness.tiers.nice.max}` },
  ];
  const rows = readiness.showstoppers.map((entry) => ({ title: `${entry.itemId} ${text.get(entry.itemId) ?? ''}`.trim(), status: entry.status, state: stateText(entry) }));
  const decided = readiness.decisions ? decisionsText(readiness.decisions) : '';
  const note = 'The score is a guide, not a certification: a showstopper that fails is worth fixing first but never blocks the final approval, every other open item only lowers the score, and the evaluation is a simulation of an AI assistant.';
  // The executive summary is written once, when the checks finish; sign-offs and evaluations come later, so the report says which of the two verdicts is the current one.
  const dated = summarised ? 'The summary at the top of this report was written when the checks finished. This section says where the model stands now, with your sign-offs and the evaluation.' : '';
  const markdown = [
    '## Copilot readiness', '', `**${headline}**`, '',
    ...(gained ? [gained, ''] : []),
    ...(decided ? [decided, ''] : []),
    ...(dated ? [`_${dated}_`, ''] : []),
    '| Part | Result | Points |', '| --- | --- | ---: |', ...parts.map((part) => `| ${part.name} | ${part.result.replace(/\|/g, '\\|')} | ${part.points} |`), '',
    ...(readiness.caveats.length ? ['Caveats:', '', ...readiness.caveats.map((caveat) => `- ${caveat}`), ''] : []),
    ...(rows.length ? ['| Showstopper | Status | State |', '| --- | --- | --- |', ...rows.map((row) => `| ${row.title.replace(/\|/g, '\\|')} | ${row.status} | ${row.state} |`), ''] : []),
    `_${note}_`, '',
  ].join('\n');
  const html = `<section><h2>Copilot readiness</h2><p><strong>${escapeHtml(headline)}</strong></p>${gained ? `<p>${escapeHtml(gained)}</p>` : ''}${decided ? `<p>${escapeHtml(decided)}</p>` : ''}${dated ? `<p><em>${escapeHtml(dated)}</em></p>` : ''}<table><thead><tr><th>Part</th><th>Result</th><th>Points</th></tr></thead><tbody>${parts.map((part) => `<tr><td>${escapeHtml(part.name)}</td><td>${escapeHtml(part.result)}</td><td>${escapeHtml(part.points)}</td></tr>`).join('')}</tbody></table>${readiness.caveats.length
    ? `<p>Caveats:</p><ul>${readiness.caveats.map((caveat) => `<li>${escapeHtml(caveat)}</li>`).join('')}</ul>` : ''}${rows.length
    ? `<table><thead><tr><th>Showstopper</th><th>Status</th><th>State</th></tr></thead><tbody>${rows.map((row) => `<tr><td>${escapeHtml(row.title)}</td><td>${escapeHtml(row.status)}</td><td>${escapeHtml(row.state)}</td></tr>`).join('')}</tbody></table>` : ''}<p><em>${escapeHtml(note)}</em></p></section>`;
  return { markdown, html };
}

/** The sign-off and approval trail appended to the exported report, so the file shows what was acted on and what was not. `summarised` says that the report opens with an executive summary. */
export function remediationReport(
  sections: { items: { id: string; text: string }[] }[], results: Record<string, { status: string }>,
  state: { signoffs: Record<string, { done: boolean; decision?: Decision; updatedAt: string }>; approval: Omit<Awaited<ReturnType<typeof approvalSummary>>, 'signoffs'> },
  summarised = false,
): { markdown: string; html: string } {
  const rows = sections.flatMap((section) => section.items).filter((item) => ACTIONABLE_STATUSES.has(results[item.id]?.status ?? ''))
    .map((item) => {
      const status = results[item.id].status;
      const signed = state.signoffs[item.id];
      const unverified = state.approval.unverified.some((entry) => entry.itemId === item.id);
      const remediation = !signed?.done ? 'Pending'
        : signed.decision === 'kept' ? `Kept as it is ${signed.updatedAt.slice(0, 10)}`
          : `Done ${signed.updatedAt.slice(0, 10)}${unverified ? ' (not re-verified)' : ''}`;
      return { id: item.id, text: item.text, status, remediation };
    });
  const settings = SETTINGS.map((setting) => {
    const current = state.approval.settings[setting];
    const text = current.state === 'not_requested' ? 'not requested'
      : `${current.state}${current.method ? ` (${current.method})` : ''}${current.at ? ` ${current.at.slice(0, 10)}` : ''}`;
    return { label: SETTING_LABELS[setting], text };
  });
  const kept = state.approval.kept ?? 0;
  const heading = kept
    ? `${state.approval.done} of ${state.approval.actionable} actionable items handled by the reviewer: ${state.approval.done - kept} marked done, ${kept} kept as ${kept === 1 ? 'it is' : 'they are'}.`
    : `${state.approval.done} of ${state.approval.actionable} actionable items marked done by the reviewer.`;
  const evaluation = evaluationText(state.approval.evaluation);
  const caution = 'A done or keep mark is the reviewer\'s own decision, and "requested" means Power BI accepted a request it cannot read back; neither is an independent verification. The evaluation is a simulation, not Copilot.';
  const markdown = [
    '## Remediation sign-off', '', heading, '',
    ...(rows.length ? ['| Item | Status | Remediation |', '| --- | --- | --- |', ...rows.map((row) => `| ${row.id} ${row.text.replace(/\|/g, '\\|')} | ${row.status} | ${row.remediation} |`)] : ['No items needed remediation.']),
    '', '## Final Copilot approval', '',
    ...settings.map((setting) => `- ${setting.label}: ${setting.text}`),
    `- Evaluation of the model with a simulated AI assistant: ${evaluation}`,
    '', `_${caution}_`, '',
  ].join('\n');
  const html = `<section><h2>Remediation sign-off</h2><p>${escapeHtml(heading)}</p>${rows.length
    ? `<table><thead><tr><th>Item</th><th>Status</th><th>Remediation</th></tr></thead><tbody>${rows.map((row) => `<tr><td>${escapeHtml(`${row.id} ${row.text}`)}</td><td>${escapeHtml(row.status)}</td><td>${escapeHtml(row.remediation)}</td></tr>`).join('')}</tbody></table>`
    : '<p>No items needed remediation.</p>'}<h2>Final Copilot approval</h2><ul>${settings.map((setting) => `<li>${escapeHtml(setting.label)}: ${escapeHtml(setting.text)}</li>`).join('')}<li>${escapeHtml(`Evaluation of the model with a simulated AI assistant: ${evaluation}`)}</li></ul><p><em>${escapeHtml(caution)}</em></p></section>`;
  // A state that was built without the readiness (an older caller) is reported as it always was.
  const readiness = state.approval.readiness ? readinessReport(sections, state.approval.readiness, state.approval.evaluation, summarised) : undefined;
  return { markdown: `${readiness ? `${readiness.markdown}\n` : ''}${markdown}`, html: `${readiness?.html ?? ''}${html}` };
}

const signoffRowId = (runId: string, itemId: string) => deterministicId(`signoff:${runId}:${itemId}`);

/** A re-run that changed an item's verdict withdraws the old confirmation for good, even if the verdict later changes back. */
export async function invalidateStaleSignoff(ctx: StoreContext, runId: string, itemId: string, status: string): Promise<void> {
  const data = ctx.getDataClient();
  const id = signoffRowId(runId, itemId);
  await withRetry(`withdraw the sign-off of ${itemId}`, async () => {
    const [row] = await data.ReviewSignoff.select(['id', 'done', 'statusAtSignoff']).where({ id: { eq: id } }).first(1).execute();
    if (row?.done && row.statusAtSignoff !== status) await data.ReviewSignoff.update({ id }, { done: false, updatedAt: new Date() });
  }, { kind: 'write' });
}

export async function setItemSignoff(ctx: StoreContext, runId: string, itemId: string, done: boolean, decision: Decision = 'done'): Promise<string> {
  if (typeof itemId !== 'string' || typeof done !== 'boolean') throw new Error('Provide a checklist item and whether it is done.');
  if (!DECISIONS.includes(decision)) throw new Error('Choose whether the item is done or kept as it is.');
  const run = await loadRun(ctx, runId);
  if (!scoped(run.dataAgentUrl, run.scope).some((section) => section.items.some((item) => item.id === itemId))) throw new Error('Unknown or out-of-scope checklist item.');
  const finding = (await findings(ctx, runId)).find((candidate) => candidate.itemId === itemId);
  if (!finding || !ACTIONABLE_STATUSES.has(finding.status)) {
    throw new Error('Only warnings, failures and manual checks can be marked done or kept as they are. Re-run checks that could not finish.');
  }
  const data = ctx.getDataClient();
  const id = signoffRowId(runId, itemId);
  const fields = { done, decision, statusAtSignoff: finding.status, findingUpdatedAt: new Date(finding.updatedAt), updatedAt: new Date() };
  const existing = await data.ReviewSignoff.select(['id']).where({ id: { eq: id } }).first(1).execute();
  if (existing.length) await data.ReviewSignoff.update({ id }, fields);
  else await data.ReviewSignoff.create({ id, owner_id: ownerId(ctx), runId, itemId, ...fields });
  return JSON.stringify(await remediationState(ctx, runId));
}

/**
 * What the person decided about a finding that asks for action: "done" (fixed, or checked), "kept" (reviewed, and the model stays as it is) or "none"
 * (no decision). Either decision counts the check as handled in the readiness; "none" takes it back.
 */
export async function setItemDecision(ctx: StoreContext, runId: string, itemId: string, decision: string): Promise<string> {
  if (decision === 'none') return await setItemSignoff(ctx, runId, itemId, false);
  if (!(DECISIONS as readonly string[]).includes(decision)) throw new Error('Choose done, kept or none.');
  return await setItemSignoff(ctx, runId, itemId, true, decision as Decision);
}

export async function applyCopilotApproval(ctx: StoreContext, runId: string, setting: string, method: string, userToken: string): Promise<string> {
  if (!(SETTINGS as readonly string[]).includes(setting) || !['api', 'attest'].includes(method)) throw new Error('Choose a supported setting and method.');
  if (method === 'api' && setting !== 'copilotMcpAccess') throw new Error('Power BI has no setting API for Approved for Copilot. Use the manual steps and confirm them here.');
  const identity = validateUserToken(userToken, requiredUserAuth(ctx));
  const stored = await requireRunIdentity(ctx, runId, identity);
  const run = await loadRun(ctx, runId);
  const { workspaceId, modelId } = parseModelUrl(run.modelUrl);
  // The claims were not signature-checked here, so prove the token is genuine (and still has access) before recording who acted.
  await verifyModelAccess(userToken, workspaceId, modelId);
  let outcome: 'requested' | 'attested' | 'failed';
  let message: string;
  if (method === 'api') {
    const result = await requestCopilotMcpAccess(userToken, workspaceId, modelId);
    outcome = result.ok ? 'requested' : 'failed';
    message = result.message;
  } else {
    outcome = 'attested';
    message = `Confirmed manually by ${identity.name}.`;
  }
  await ctx.getDataClient().ReviewApproval.create({
    id: randomUUID(), owner_id: ownerId(ctx), runId, setting: setting as SettingKey, outcome, method: method === 'api' ? 'api' : 'manual',
    actor: identity.name, message: message.slice(0, 500), modelFingerprint: stored.fingerprint, createdAt: new Date(),
  });
  return JSON.stringify({ approval: (await remediationState(ctx, runId)).approval });
}
