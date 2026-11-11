import type { RunStatus, Route, SetSource, Verdict } from '@/eval-data';

/** The words the page uses for what the server reports, in one place. */

export const VERDICT_LABEL: Record<Verdict, string> = { pass: 'Passed', partial: 'Partial', fail: 'Failed', error: 'Error', abstained: 'Abstained' };
export const VERDICT_HELP: Record<Verdict, string> = {
  pass: 'The assistant returned the expected result.',
  partial: 'Part of the expected result was right, for example some extra rows, or a column that is missing.',
  fail: 'The assistant returned something different, or answered a question the model cannot answer.',
  error: 'The assistant could not finish, or its query failed. This says little about the model: run the question again.',
  abstained: 'The question can be read in more than one way, so the assistant asked what was meant. That earns 75 %.',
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
};
export const tagLabel = (tag: string) => TAG_INFO[tag]?.label ?? tag;

export const ROUTE_LABEL: Record<Route, string> = {
  'agent-editable': 'App can fix',
  'user-config': 'You configure in Prep data for AI',
  'data-agent': 'Data Agent setting',
  'service-only': 'Power BI service only',
  process: 'Process',
};

export const RUN_STATUS_LABEL: Record<RunStatus, string> = { running: 'In progress', complete: 'Finished', stopped: 'Stopped', error: 'Stopped by an error' };

export const SOURCE_LABEL: Record<SetSource, string> = {
  none: '', generated: 'Written by the assistant', edited: 'Written by the assistant and edited by you', imported: 'Imported from a file', mixed: 'From several sources',
};

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
export const difficultyLabel = capital;
export const categoryLabel = (category: string) => capital(category.replace(/-/g, ' '));
export const backendLabel = (backend: string) => (backend === 'simulated' ? 'Simulated assistant' : capital(backend));

export const ASSISTANT_STATUS_LABEL: Record<string, string> = {
  answered: 'Gave an answer', needs_clarification: 'Asked what was meant', cannot_answer: 'Said it cannot answer', none: 'Gave no answer',
};
