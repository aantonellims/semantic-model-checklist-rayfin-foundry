import { CAPACITY_TAG, QUERY_BLOCK_TAG } from '@/capacity';
import { hasNoScore, latestRunOf, plural, whyNotContinue, type EvalState, type RunStatus, type Route, type SetSource, type Verdict } from '@/eval-data';
import { progressed, type StepKind } from '@/evaluate/flights';

/** The words the page uses for what the server reports, in one place. */

export const VERDICT_LABEL: Record<Verdict, string> = { pass: 'Passed', partial: 'Partial', fail: 'Failed', error: 'Error', abstained: 'Abstained' };
export const VERDICT_HELP: Record<Verdict, string> = {
  pass: 'The assistant returned the expected result.',
  partial: 'Part of the expected result was right, for example some extra rows, or a column that is missing.',
  fail: 'The assistant returned something different, or answered a question the model cannot answer.',
  error: 'The assistant could not finish, or its query failed. This says little about the model: run the question again.',
  abstained: 'The assistant did not give an answer, and that is acceptable: the question can be read in more than one way (it asked what was meant), or what it needs is left out of the AI data schema (it said it could not answer). That earns 75 %.',
};

export const TAG_INFO: Record<string, { label: string; help: string }> = {
  'different-measure': { label: 'Used a different measure', help: 'The assistant worked the answer out with another measure than the expected one.' },
  'hidden-from-ai': { label: 'Hidden from AI', help: 'The expected answer needs a table, column or measure that is hidden from AI, so the assistant could not use it.' },
  'dax-error': { label: 'Query error', help: 'The assistant wrote a query that did not run.' },
  hallucinated: { label: 'Answered without the data', help: 'The model cannot answer this question, but the assistant gave an answer anyway.' },
  'no-answer': { label: 'No answer', help: 'The assistant did not give an answer.' },
  'needs-clarification': { label: 'Asked to clarify', help: 'The assistant asked what was meant instead of answering.' },
  'missing-rows': { label: 'Missing rows', help: 'Some expected rows are not in the answer.' },
  'extra-rows': { label: 'Extra rows', help: 'The answer has rows that were not expected.' },
  'missing-columns': { label: 'Missing columns', help: 'Some expected columns are not in the answer.' },
  'value-mismatch': { label: 'Different values', help: 'The numbers or text do not match the expected values.' },
  'unit-mismatch': { label: 'Different units', help: 'Every number is off by a factor of 100, for example a percentage against a ratio.' },
  [CAPACITY_TAG]: { label: 'Capacity limit', help: 'Fabric refused the queries because its capacity is over its limits. The question was not asked.' },
  [QUERY_BLOCK_TAG]: { label: 'Blocked by Power BI', help: 'Power BI blocked the requests of this app because one account asked too often. The question was not asked.' },
};
export const tagLabel = (tag: string) => TAG_INFO[tag]?.label ?? tag;

export const ROUTE_LABEL: Record<Route, string> = {
  'agent-editable': 'App can fix',
  'user-config': 'You configure in Prep data for AI',
  'desktop-config': 'You configure in Power BI Desktop',
  'data-agent': 'Data Agent setting',
  'service-only': 'Power BI service only',
  process: 'Process',
};

export const RUN_STATUS_LABEL: Record<RunStatus, string> = { running: 'In progress', complete: 'Finished', stopped: 'Stopped', error: 'Stopped by an error' };

export const SOURCE_LABEL: Record<SetSource, string> = {
  none: '', generated: 'Written by the assistant', edited: 'Written by the assistant and edited by you', imported: 'Imported from a file', mixed: 'From several sources',
};

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
export const difficultyLabel = (text: string) => capital(text.replace(/-/g, ' '));
export const categoryLabel = (category: string) => capital(category.replace(/-/g, ' '));
export const backendLabel = (backend: string) => (backend === 'simulated' ? 'Simulated assistant' : capital(backend));

export const ASSISTANT_STATUS_LABEL: Record<string, string> = {
  answered: 'Gave an answer', needs_clarification: 'Asked what was meant', cannot_answer: 'Said it cannot answer', none: 'Gave no answer',
};

/** The names of the two buttons that carry on a step that was not finished: the notices that point to them use the same words. */
export const GENERATE_REST_LABEL = 'Generate the remaining questions';
export const CONTINUE_LABEL = 'Continue the evaluation';

/** What the page says while it waits for a step that was running when the page was left. */
export const LOOKING_TEXT = 'The step you left was still running. Looking for its result…';
export const LOOKING_REASON: Record<StepKind, string> = {
  write: 'A batch of test questions is still being written.',
  run: 'Test questions are still being answered.',
  save: 'Your changes to the questions are still being saved.',
};
export const BLOCKED_WHILE_LOOKING = 'Wait until the step you left has finished, or choose Stop waiting.';
export const STOPPED_LOOKING = 'You stopped waiting. The step you left may still be running on the server: what it saves shows up when you open this page again.';
const EXPIRED_LOOKING = 'The step you left is taking longer than expected, so the page stopped waiting. What the server holds now is shown, and the rest shows up when you open this page again.';

/** What the page tells a person who came back to a step that was left running, once it has looked for what that step did. */
export function leftStepNotice(kind: StepKind, before: EvalState | undefined, after: EvalState, looked: 'finished' | 'expired'): string {
  if (looked === 'expired') return EXPIRED_LOOKING;
  if (!progressed(before, after)) return 'Nothing new was saved by the step you left. You can try it again.';
  if (kind === 'save') return 'The change you left has been saved.';
  if (kind === 'write') {
    const written = after.set.batchesDone.length;
    const count = plural(after.questions.length, 'question');
    if (written >= after.limits.batches) return `All ${after.limits.batches} batches are written: the set holds ${count}. Review them in step 2.`;
    return written > 0 ? `The batch you left has finished: the set holds ${count}. Choose “${GENERATE_REST_LABEL}” to write the rest.` : `The step you left has finished: the set holds ${count}.`;
  }
  const latest = latestRunOf(after);
  if (!latest) return 'The step you left has finished.';
  if (latest.status === 'complete') return 'The evaluation finished while you were away. The results are in step 4.';
  const have = `${latest.answered} of ${latest.questionCount} questions have an answer`;
  const carryOn = (latest.status === 'running' || latest.status === 'stopped') && !hasNoScore(after, latest) && !whyNotContinue(after, latest);
  return carryOn ? `The step you left has finished: ${have}. Choose “${CONTINUE_LABEL}” to answer the rest.` : `The step you left has finished: ${have}.`;
}
