import { UNANSWERABLE_EXPECTED, renderResultText, toCsv, toDataAgentEvaluationCsv, toQuestionCsv } from './questions.js';

/**
 * The files a user can take away from the Evaluate page: the question set, and the results of a run as a spreadsheet, as data and as a readable
 * report. Everything that came from a model or an agent is untrusted text, so it is escaped for the format it lands in.
 * Pure JavaScript with no dependency.
 */

/**
 * @typedef {{ id: string, text: string, difficulty: string, category: string, area?: string, kind: string, ordered: boolean, referenceDax: string, variantDax: string[], crosscheckDax: string, origin: string, status: string, invalidReason: string, expectedAnswer?: string, expectedApproved?: boolean, referenceReviewed?: boolean, ground?: { columns: string[], rowCount: number, sample: unknown[][], truncated: boolean, frozenAt: string } }} ExportQuestion
 * @typedef {{ questionId: string, verdict: string, score: number, tags: string[], evaluatorStatus: string, answer: string, assumptions: string, evaluatorDax: string, expected?: { columns: string[], rows: unknown[][], rowCount: number, truncated: boolean }, actual?: { columns: string[], rows: unknown[][], rowCount: number, truncated: boolean }, hint: string, fix: { route: string, text: string }[], durationMs: number, at: string }} ExportResult
 * @typedef {{ id: string, backend: string, status: string, createdAt: string, finishedAt?: string, current: boolean, questionCount: number, answered: number, confidence?: number, passRate?: number, label?: string, counts?: Record<string, number>, byDifficulty?: Record<string, { total: number, passed: number }>, byCategory?: Record<string, { total: number, passed: number }>, byArea?: Record<string, { total: number, passed: number }> }} ExportRun
 */

const ROUTE_WORDS = {
  'agent-editable': 'The app can fix', 'user-config': 'You configure in Prep data for AI', 'desktop-config': 'You configure in Power BI Desktop',
  'data-agent': 'Data Agent setting', 'service-only': 'Power BI service only', process: 'Process',
};

/** A name that is safe in a file name on every platform. @param {string} text @param {string} [fallback] */
export function safeFileName(text, fallback = 'model') {
  const cleaned = String(text ?? '').normalize('NFKD').replace(/[^A-Za-z0-9 _.-]/g, '').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 60).trim();
  return cleaned || fallback;
}

/** Text for a Markdown line: markup characters are escaped and line breaks become spaces. @param {unknown} value */
export function mdText(value) {
  return String(value ?? '').replace(/\r?\n|\r/g, ' ').replace(/[\\`*_{}[\]<>#|!~]/g, '\\$&').trim();
}

/** A fenced block whose fence cannot be closed by the text inside it. @param {unknown} value */
export function mdCode(value) {
  const text = String(value ?? '');
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

/** @param {number | undefined} score */
const percent = (score) => (typeof score === 'number' ? `${Math.round(score * 100)} %` : 'not complete');

/** @param {Record<string, { total: number, passed: number }> | undefined} groups @param {string} heading */
function groupTable(groups, heading) {
  const entries = Object.entries(groups ?? {});
  if (!entries.length) return [];
  return [`## ${heading}`, '', '| Group | Passed | Questions |', '| --- | --- | --- |', ...entries.map(([name, { total, passed }]) => `| ${mdText(name)} | ${passed} | ${total} |`), ''];
}

/**
 * The results of a run as a spreadsheet, one row per question. Questions that have no result yet say "not run".
 * @param {{ questions: ExportQuestion[], results: ExportResult[] }} input
 */
export function runToCsv({ questions, results }) {
  const byQuestion = new Map(results.map((result) => [result.questionId, result]));
  const header = ['id', 'question', 'difficulty', 'category', 'area', 'kind', 'verdict', 'score', 'tags', 'evaluator_status', 'answer', 'assumptions', 'evaluator_dax', 'reference_dax', 'expected', 'got', 'why', 'suggested_changes', 'duration_ms', 'oracle_provenance'];
  const rows = questions.map((question) => {
    const result = byQuestion.get(question.id);
    return [
      question.id, question.text, question.difficulty, question.category, question.area ?? '', question.kind, result?.verdict ?? 'not run', result ? result.score : '',
      result?.tags.join('; ') ?? '', result?.evaluatorStatus ?? '', result?.answer ?? '', result?.assumptions ?? '', result?.evaluatorDax ?? '', question.referenceDax,
      question.kind === 'unanswerable' ? UNANSWERABLE_EXPECTED : renderResultText(result?.expected ?? question.ground), result?.actual ? renderResultText(result.actual) : '',
      result?.hint ?? '', result?.fix.map((entry) => `[${ROUTE_WORDS[/** @type {keyof typeof ROUTE_WORDS} */ (entry.route)] ?? entry.route}] ${entry.text}`).join(' | ') ?? '', result ? result.durationMs : '',
      oracleLabel(question),
    ];
  });
  return toCsv([header, ...rows]);
}

/** @param {ExportQuestion} question */
function oracleLabel(question) {
  if (question.kind === 'unanswerable') return 'unanswerable by design';
  if (question.expectedAnswer) return question.expectedApproved ? 'supplied; user approved' : 'supplied; unapproved';
  if (question.referenceDax) return question.referenceReviewed ? 'reference DAX; user reviewed' : 'reference DAX; not reviewed';
  return 'unknown';
}

/**
 * A readable report of a run: the confidence and what it rests on, how each difficulty, category and subject area did, and every question that did not
 * pass with the reason and the changes that would most likely help.
 * @param {{ model: string, run: ExportRun, questions: ExportQuestion[], results: ExportResult[] }} input
 */
export function runToMarkdown({ model, run, questions, results }) {
  const byQuestion = new Map(results.map((result) => [result.questionId, result]));
  const counts = run.counts ?? {};
  const lines = [
    `# Evaluation report: ${mdText(model)}`, '',
    '> A simulated AI assistant that sees only what the model exposes to AI answered these questions. It approximates Copilot; it is not Copilot. Use the score to find gaps, not as a certificate.', '',
    `- **Confidence:** ${percent(run.confidence)}${run.label ? ` (${run.label})` : ''}`,
    `- **Run:** ${mdText(run.id)}, started ${mdText(run.createdAt.slice(0, 10))}${run.finishedAt ? `, finished ${mdText(run.finishedAt.slice(0, 10))}` : ''}; status ${mdText(run.status)}; backend ${mdText(run.backend)}`,
    `- **Model:** ${run.current ? 'unchanged since this run' : 'changed since this run: run the evaluation again'}`,
    `- **Questions:** ${run.questionCount}, answered ${run.answered} (${['pass', 'partial', 'fail', 'error', 'abstained'].map((verdict) => `${verdict} ${counts[verdict] ?? 0}`).join(', ')})`, '',
    `- **Expected answers:** ${questions.filter((question) => question.expectedAnswer && question.expectedApproved).length} user-approved supplied; ${questions.filter((question) => question.referenceDax && question.referenceReviewed).length} reference DAX marked reviewed; ${questions.filter((question) => question.referenceDax && !question.referenceReviewed).length} reference DAX not reviewed. Fixed answers may become outdated after a data refresh.`, '',
    ...groupTable(run.byDifficulty, 'By difficulty'), ...groupTable(run.byCategory, 'By category'), ...groupTable(run.byArea, 'By subject area'),
  ];
  const missed = questions.filter((question) => { const result = byQuestion.get(question.id); return result && result.verdict !== 'pass'; });
  const notRun = questions.filter((question) => !byQuestion.has(question.id));
  lines.push('## Questions that did not pass', '');
  if (!missed.length) lines.push(results.length ? 'Every question that was run passed.' : 'No question has a result yet.', '');
  for (const question of missed) {
    const result = /** @type {ExportResult} */ (byQuestion.get(question.id));
    lines.push(`### ${mdText(question.id)} · ${mdText(question.difficulty)} · ${mdText(question.category)}: ${mdText(result.verdict)}`, '', `**Question:** ${mdText(question.text)}`, '');
    if (question.area) lines.push(`**Subject area:** ${mdText(question.area)}`, '');
    lines.push(`**Expected-answer provenance:** ${mdText(oracleLabel(question))}`, '');
    if (result.tags.length) lines.push(`**Tags:** ${result.tags.map(mdText).join(', ')}`, '');
    if (result.hint) lines.push(`**Why:** ${mdText(result.hint)}`, '');
    if (question.kind === 'unanswerable') lines.push('**Expected:** the assistant says the model does not have this information.', '');
    else if (result.expected) lines.push('**Expected:**', '', mdCode(renderResultText(result.expected)), '');
    if (result.actual) lines.push('**Got:**', '', mdCode(renderResultText(result.actual)), '');
    else if (result.answer) lines.push(`**Assistant said:** ${mdText(result.answer)}`, '');
    if (result.assumptions) lines.push(`**Assistant's assumptions:** ${mdText(result.assumptions)}`, '');
    if (result.fix.length) lines.push('**Suggested changes:**', '', ...result.fix.map((entry) => `- ${mdText(ROUTE_WORDS[/** @type {keyof typeof ROUTE_WORDS} */ (entry.route)] ?? entry.route)}: ${mdText(entry.text)}`), '');
  }
  if (notRun.length) lines.push('## Questions without a result', '', ...notRun.map((question) => `- ${mdText(question.id)}: ${mdText(question.text)}`), '');
  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * The questions as a readable list (the format of "md" for a set that has not been run).
 * @param {{ model: string, questions: ExportQuestion[] }} input
 */
export function questionsToMarkdown({ model, questions }) {
  const lines = [`# Evaluation questions: ${mdText(model)}`, '', `${questions.length} question${questions.length === 1 ? '' : 's'}.`, ''];
  for (const question of questions) {
    lines.push(`## ${mdText(question.id)}: ${mdText(question.text)}`, '', `${mdText(question.difficulty)} · ${mdText(question.category)}${question.area ? ` · ${mdText(question.area)}` : ''} · ${question.kind === 'unanswerable' ? 'unanswerable by design' : 'answerable'}${question.ordered ? ' · order matters' : ''}${question.status === 'invalid' ? ` · **cannot be run:** ${mdText(question.invalidReason)}` : ''}`, '');
    lines.push(`**Expected-answer provenance:** ${mdText(oracleLabel(question))}`, '');
    if (question.kind === 'unanswerable') lines.push('**Expected:** the assistant says the model does not have this information.', '');
    else if (question.ground) lines.push('**Expected answer:**', '', mdCode(renderResultText(question.ground)), '');
    if (question.referenceDax) lines.push('**Reference query:**', '', mdCode(question.referenceDax), '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export { toDataAgentEvaluationCsv, toQuestionCsv };
