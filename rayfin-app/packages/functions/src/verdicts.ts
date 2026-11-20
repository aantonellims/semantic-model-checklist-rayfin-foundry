import { createHmac, timingSafeEqual } from 'node:crypto';
import { STATUSES, type Finding } from './engine.js';
import { requiredSecret } from './foundry.js';
import { parseProgress } from './progress.js';
import { ownerId, type StoreContext } from './store.js';

/** What a check ended with. "error" is an execution failure: the review never counts it as an assessment. */
export type Verdict = Omit<Finding, 'status'> & { status: Finding['status'] | 'error' };

/** The verdict recorded for a check whose agent gave none. */
export const failedVerdict = (itemId: string, reason?: string): Verdict => ({
  itemId, status: 'error', fixable: false,
  headline: 'The agent could not complete this check.',
  evidence: `- **Reason:** ${(reason ?? 'no verdict was returned within the time available').slice(0, 300)}`,
  recommendation: '- **Run this check again** with the Re-run button. An execution error is not an assessment: the review is complete only when this check has a verdict.',
});

/** The evidence of a verdict that was kept because the run meant to replace it did not finish starts with this: the page recognises it by it. */
export const RERUN_FAILED_MARK = '- **Re-run did not finish';

/**
 * The evidence of a verdict that stays although a later run of its check did not finish. A run that gave no verdict says nothing about the check, so what
 * an earlier run found on the same review is not thrown away: a note above it says that the last run did not finish and why (once, however often it happens).
 */
export function keptEvidence(previous: string, attempt: Pick<Verdict, 'evidence'>, at: Date = new Date()): string {
  const reason = attempt.evidence.replace(/^- \*\*Reason:\*\*\s*/, '').replace(/\s+/g, ' ').trim() || 'no verdict was returned within the time available';
  const note = `${RERUN_FAILED_MARK} (${at.toISOString().slice(0, 16).replace('T', ' ')} UTC):** ${/[.!?]$/.test(reason) ? reason : `${reason}.`} The result below is from an earlier run on this model.`;
  const cut = previous.startsWith(RERUN_FAILED_MARK) ? previous.indexOf('\n') : -2;
  const earlier = cut === -2 ? previous : cut < 0 ? '' : previous.slice(cut + 1);
  return `${note}\n${earlier}`.slice(0, 4000);
}

/** Verdicts a step could not save, signed by the server so that the page can hand them back to be saved but cannot write verdicts of its own. */
export interface SealedVerdicts { payload: string; seal: string }
/** What the step knew about itself when it handed its verdicts back: stage names and timings, never content. The page that saves the verdicts leaves it as the trace of the step. */
export type StepDiagnostics = Record<string, unknown>;

const MAX_PAYLOAD = 200_000;
const MAX_DIAGNOSTICS = 12_000;
const REFUSED = 'These results do not come from this review, so they were not saved. Run the checks again.';

const signature = (ctx: StoreContext, runId: string, payload: string) => {
  // A key of its own, derived from the service secret, so the secret itself is never used for anything else.
  const key = createHmac('sha256', requiredSecret(ctx, 'FOUNDRY_CLIENT_SECRET')).update('smc.unsaved-verdicts.v1').digest();
  return createHmac('sha256', key).update(`${runId}\n${ownerId(ctx)}\n${payload}`).digest();
};

export function sealVerdicts(ctx: StoreContext, runId: string, verdicts: Verdict[], diagnostics: StepDiagnostics = {}, producedAt: Date = new Date()): SealedVerdicts {
  // The time the verdicts were produced is sealed with them: a verdict that is saved later never replaces one that was written after it.
  const payload = JSON.stringify({ verdicts, diagnostics, producedAt: producedAt.toISOString() });
  return { payload, seal: signature(ctx, runId, payload).toString('hex') };
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max: number) => (typeof value === 'string' && value.length <= max ? value : undefined);

/** Checks the signature (which also ties the verdicts to this run and this user) and the shape of what it covers. */
export function openVerdicts(ctx: StoreContext, runId: string, payload: unknown, seal: unknown): { verdicts: Verdict[]; diagnostics: StepDiagnostics; producedAt?: Date } {
  if (typeof payload !== 'string' || typeof seal !== 'string' || payload.length > MAX_PAYLOAD || !/^[0-9a-f]{64}$/.test(seal)) throw new Error(REFUSED);
  const expected = signature(ctx, runId, payload);
  const given = Buffer.from(seal, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error(REFUSED);
  const parsed: unknown = JSON.parse(payload);
  if (!isRecord(parsed) || !Array.isArray(parsed.verdicts) || parsed.verdicts.length < 1 || parsed.verdicts.length > 3) throw new Error(REFUSED);
  const statuses: readonly string[] = [...STATUSES, 'error'];
  const verdicts = parsed.verdicts.map((entry: unknown): Verdict => {
    if (!isRecord(entry)) throw new Error(REFUSED);
    const itemId = text(entry.itemId, 12);
    const headline = text(entry.headline, 4000);
    const evidence = text(entry.evidence, 20_000);
    const recommendation = text(entry.recommendation, 20_000);
    if (!itemId || !/^i\d{2}$/.test(itemId) || headline === undefined || evidence === undefined || recommendation === undefined
      || typeof entry.status !== 'string' || !statuses.includes(entry.status) || typeof entry.fixable !== 'boolean') throw new Error(REFUSED);
    const progress = parseProgress(entry.progress);
    return { itemId, status: entry.status as Verdict['status'], headline, evidence, recommendation, fixable: entry.fixable, ...(progress ? { progress } : {}) };
  });
  const diagnostics = isRecord(parsed.diagnostics) && JSON.stringify(parsed.diagnostics).length <= MAX_DIAGNOSTICS ? parsed.diagnostics : {};
  const stamp = typeof parsed.producedAt === 'string' ? new Date(parsed.producedAt) : undefined;
  return { verdicts, diagnostics, producedAt: stamp && Number.isFinite(stamp.getTime()) ? stamp : undefined };
}
