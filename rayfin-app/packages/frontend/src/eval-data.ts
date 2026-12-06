import { array, functionOutput, object, percentText, string } from '@/review-data';

/** Types and defensive parsers for the Evaluate page. Everything the server sends is untrusted: shapes are checked and text is bounded. */

export const ROUTES = ['agent-editable', 'user-config', 'desktop-config', 'data-agent', 'service-only', 'process'] as const;
export type Route = (typeof ROUTES)[number];
export const DIFFICULTIES = ['simple', 'medium', 'complex', 'very-complex'] as const;
/** The sizes a person may ask for and the levels they may keep: the server writes the questions to match (core/questions.js). */
export const SIZES = [10, 15, 25, 40] as const;
export type EvalSettings = { size: number; levels: Difficulty[] };
export const DEFAULT_SETTINGS: EvalSettings = { size: 25, levels: ['simple', 'medium', 'complex'] };
export type Difficulty = (typeof DIFFICULTIES)[number];
export const KINDS = ['answerable', 'unanswerable'] as const;
export type QuestionKind = (typeof KINDS)[number];
export const CATEGORIES = ['total', 'count', 'group-by', 'filter', 'ranking', 'time', 'comparison', 'ratio', 'multi-step', 'ambiguous', 'unanswerable', 'other'] as const;
export const ORIGINS = ['generated', 'user', 'imported'] as const;
export type Origin = (typeof ORIGINS)[number];
export const VERDICTS = ['pass', 'partial', 'fail', 'error', 'abstained'] as const;
export type Verdict = (typeof VERDICTS)[number];
export const EVALUATOR_STATUSES = ['answered', 'needs_clarification', 'cannot_answer', 'none'] as const;
export type EvaluatorStatus = (typeof EVALUATOR_STATUSES)[number];
export const CONFIDENCE_LABELS = ['high', 'medium', 'low'] as const;
export type ConfidenceLabel = (typeof CONFIDENCE_LABELS)[number];
export const RUN_STATUSES = ['running', 'complete', 'stopped', 'error'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const SOURCES = ['none', 'generated', 'edited', 'imported', 'mixed'] as const;
export type SetSource = (typeof SOURCES)[number];
export const GATE_STATES = ['none', 'stale', 'low', 'ok'] as const;
export type GateState = (typeof GATE_STATES)[number];

export const MAX_QUESTION_TEXT = 300;
export const MAX_CONTEXT = 2000;
/** The longest query the server keeps for a question; a longer one makes it refuse the whole list. */
export const MAX_QUERY = 6000;
const QUERY_TOO_LONG = `Keep the query to ${MAX_QUERY.toLocaleString('en-US')} characters or fewer.`;
/** The most a person can ask for in one batch of questions when the server states no limit. */
export const DEFAULT_LIMITS = { maxQuestions: 60, concurrency: 2, batches: 5 } as const;
/** However many the server allows, the page never has more than this many questions answered at once. */
export const MAX_CONCURRENCY = 4;
/** Confidence at or above these values is labelled high and medium. */
export const HIGH_AT = 0.8;
export const MEDIUM_AT = 0.6;

const MAX_DAX = 50_000;
const MAX_ROWS = 20;
const MAX_COLUMNS = 30;
const MAX_ITEMS = 500;
const MAX_FILE_CHARS = 10_000_000;
/** The longest name of an area, a measure or a table that the page shows. */
const MAX_AREA_NAME = 80;
const MAX_AREAS = 60;

export type Cell = string | number | boolean | null;
export interface GroundTruth { columns: string[]; rowCount: number; sample: Cell[][]; truncated: boolean; frozenAt: string }
export interface EvalQuestion {
  id: string; text: string; difficulty: Difficulty; category: string; kind: QuestionKind; ordered: boolean;
  /** The subject area of the model that the question is about, told by the server from its reference query; empty when it has none. */
  area: string;
  referenceDax: string; variantDax: string[]; crosscheckDax: string; origin: Origin;
  expectedAnswer?: string; expectedApproved?: boolean; referenceReviewed?: boolean;
  status: 'ok' | 'invalid'; invalidReason: string; ground?: GroundTruth;
}
export interface Tally { total: number; passed: number }
export interface VerdictCounts { pass: number; partial: number; fail: number; error: number; abstained: number }
export interface EvalRunSummary {
  id: string; backend: string; status: RunStatus; createdAt: string; finishedAt?: string; current: boolean;
  questionCount: number; answered: number; confidence?: number; passRate?: number; label?: ConfidenceLabel;
  counts?: VerdictCounts; byDifficulty?: Record<string, Tally>; byCategory?: Record<string, Tally>;
  /** How the questions of each subject area fared, with the areas the run was started with (an older run has none). */
  byArea?: Record<string, Tally>;
}
/** How many questions an area of the model has, and how much of it they touch. */
export interface CoverageArea { name: string; measures: number; exposed: number; questions: number; measuresUsed: number; mentioned: boolean }
/** How the questions of the set spread over the subject areas of the model. */
export interface EvalCoverage {
  areas: CoverageArea[];
  /** The answerable questions that the server could tell an area of, and those it could not (a query that names no measure or table of an area). */
  classified: number; unclassified: number;
  tables: { used: string[]; unused: string[] };
  /** Areas that have a measure the AI assistant can see and no question; areas none of whose measures it can see. */
  gaps: string[]; blind: string[];
  /** Present when one area has most of the questions of a model that has several. */
  concentrated?: { area: string; questions: number; share: number };
  /** Measures that are the main subject of more questions than their share of a set. */
  overused: { measure: string; questions: number }[];
}
export interface ResultTable { columns: string[]; rows: Cell[][]; rowCount: number; truncated: boolean }
export interface Fix { route: Route; text: string }
export interface EvalResult {
  questionId: string; evalRunId: string; verdict: Verdict; score: number; tags: string[]; evaluatorStatus: EvaluatorStatus;
  answer: string; assumptions: string; evaluatorDax: string; expected?: ResultTable; actual?: ResultTable;
  hint: string; fix: Fix[]; durationMs: number; at: string;
}
export interface EvaluationGate {
  state: GateState; score?: number; threshold: number; runId?: string; finishedAt?: string; ackRequired: boolean; acknowledged: boolean;
}
export interface QuestionSet { approved: boolean; source: SetSource; updatedAt?: string; context: string; targetCount: number; batchesDone: number[] }
export interface Limits { maxQuestions: number; concurrency: number; batches: number }
export interface BackendInfo { id: string; label: string; note: string }
export interface EvalState {
  questions: EvalQuestion[]; set: QuestionSet; runs: EvalRunSummary[]; latestRunId?: string; results: EvalResult[];
  sharedContext?: string;
  /** Absent when the model has no measures to make areas of, or when its definition could not be read. */
  coverage?: EvalCoverage;
  latestOracle?: { supplied: number; reviewedDax: number; unreviewedDax: number; unanswerable: number };
  gate: EvaluationGate; limits: Limits; backend: BackendInfo;
}
export interface ContextSuggestion { context: string; evidence: { path: string; quote: string }[]; unknowns: string[] }
export interface Dropped { text: string; reason: string }
export interface GenerateOutput { state: EvalState; added: number; dropped: Dropped[]; notice: string }
export interface SaveOutput { state: EvalState; notice: string }
export interface StartOutput { state: EvalState; evalRunId: string }
export interface RunQuestionOutput { result: EvalResult; progress: { done: number; total: number } }
export interface ExportOutput { filename: string; mime: string; content: string }
export interface EditableQuestion {
  id?: string; text: string; difficulty: Difficulty; category: string; kind: QuestionKind; ordered: boolean;
  referenceDax: string; variantDax?: string[]; crosscheckDax?: string; origin?: Origin;
  expectedAnswer?: string; approveExpected?: boolean; approveReference?: boolean; refreshReference?: boolean;
}

const invalid = (what: string) => new Error(`The server returned an invalid ${what}.`);

/** Text that is only displayed: longer values are cut, so one huge field cannot freeze the page. */
export function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
function shown(value: unknown, max: number): string {
  return typeof value === 'string' ? clip(value, max) : '';
}
/** Text that goes back to the server when a question is saved: it is never cut, so a value that is too long is refused. */
function kept(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string' || value.length > max) throw invalid(what);
  return value;
}
function whole(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw invalid(what);
  return value;
}
function ratio(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(what);
  return Math.min(1, Math.max(0, value));
}
function member<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) throw invalid(what);
  return value as T;
}
/** An id that is safe to send back to the server and to use in the page: letters, digits and a few separators. */
function identifier(value: unknown, what: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(value)) throw invalid(what);
  return value;
}
const optionalText = (value: unknown, max: number) => (typeof value === 'string' && value ? clip(value, max) : undefined);
function list(value: unknown, what: string, limit = MAX_ITEMS): unknown[] {
  const items = array(value);
  if (items.length > limit) throw invalid(what);
  return items;
}
/** A table that is bigger than the page shows is cut, not refused: the row count the server sends still says how big it was. */
function bounded(value: unknown, limit: number): unknown[] {
  return array(value).slice(0, limit);
}

function cellFrom(value: unknown): Cell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return clip(value, 500);
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'boolean') return value;
  try {
    return clip(JSON.stringify(value) ?? '', 500);
  } catch {
    return '';
  }
}
function rowsFrom(value: unknown): Cell[][] {
  return bounded(value, MAX_ROWS).map((row) => bounded(row, MAX_COLUMNS).map(cellFrom));
}
function columnsFrom(value: unknown): string[] {
  return bounded(value, MAX_COLUMNS).map((column) => clip(string(column), 120));
}

function groundFrom(value: unknown): GroundTruth {
  const ground = object(value);
  return {
    columns: columnsFrom(ground.columns), rowCount: whole(ground.rowCount, 'ground truth'),
    sample: rowsFrom(ground.sample), truncated: ground.truncated === true, frozenAt: shown(ground.frozenAt, 40),
  };
}

export function questionFrom(value: unknown): EvalQuestion {
  const q = object(value);
  return {
    id: identifier(q.id, 'question id'),
    text: kept(q.text, 'question text', 2_000),
    difficulty: member(q.difficulty, DIFFICULTIES, 'question difficulty'),
    category: kept(q.category, 'question category', 60),
    area: shown(q.area, MAX_AREA_NAME),
    kind: member(q.kind, KINDS, 'question kind'),
    ordered: q.ordered === true,
    referenceDax: kept(q.referenceDax ?? '', 'reference query', MAX_DAX),
    variantDax: list(q.variantDax ?? [], 'alternative queries', 5).map((entry) => kept(entry, 'alternative query', MAX_DAX)),
    crosscheckDax: kept(q.crosscheckDax ?? '', 'cross-check query', MAX_DAX),
    origin: member(q.origin ?? 'generated', ORIGINS, 'question origin'),
    status: member(q.status, ['ok', 'invalid'] as const, 'question status'),
    invalidReason: shown(q.invalidReason, 400),
    ...(typeof q.expectedAnswer === 'string' && q.expectedAnswer ? { expectedAnswer: kept(q.expectedAnswer, 'expected answer', 100_000), expectedApproved: q.expectedApproved === true } : {}),
    ...(typeof q.referenceReviewed === 'boolean' ? { referenceReviewed: q.referenceReviewed } : {}),
    ...(q.ground === undefined || q.ground === null ? {} : { ground: groundFrom(q.ground) }),
  };
}

function tallyFrom(value: unknown): Record<string, Tally> {
  return Object.fromEntries(Object.entries(object(value)).slice(0, 40).map(([key, entry]) => {
    const tally = object(entry);
    return [clip(key, 60), { total: whole(tally.total, 'tally'), passed: whole(tally.passed, 'tally') }];
  }));
}

export function runSummaryFrom(value: unknown): EvalRunSummary {
  const run = object(value);
  const counts = run.counts === undefined || run.counts === null ? undefined : object(run.counts);
  const finishedAt = optionalText(run.finishedAt, 40);
  return {
    id: identifier(run.id, 'run id'),
    backend: clip(string(run.backend), 40),
    status: member(run.status, RUN_STATUSES, 'run status'),
    createdAt: shown(run.createdAt, 40),
    ...(finishedAt ? { finishedAt } : {}),
    current: run.current === true,
    questionCount: whole(run.questionCount, 'count'),
    answered: whole(run.answered, 'count'),
    ...(run.confidence === undefined || run.confidence === null ? {} : { confidence: ratio(run.confidence, 'confidence') }),
    ...(run.passRate === undefined || run.passRate === null ? {} : { passRate: ratio(run.passRate, 'pass rate') }),
    ...(run.label === undefined || run.label === null ? {} : { label: member(run.label, CONFIDENCE_LABELS, 'confidence label') }),
    ...(counts ? {
      counts: {
        pass: whole(counts.pass, 'count'), partial: whole(counts.partial, 'count'), fail: whole(counts.fail, 'count'),
        error: whole(counts.error, 'count'), abstained: whole(counts.abstained, 'count'),
      },
    } : {}),
    ...(run.byDifficulty === undefined || run.byDifficulty === null ? {} : { byDifficulty: tallyFrom(run.byDifficulty) }),
    ...(run.byCategory === undefined || run.byCategory === null ? {} : { byCategory: tallyFrom(run.byCategory) }),
    ...(run.byArea === undefined || run.byArea === null ? {} : { byArea: tallyFrom(run.byArea) }),
  };
}

/** The names of areas, tables or measures: bounded in number and in length, and never anything but text. */
function namesFrom(value: unknown, what: string, limit = MAX_ITEMS): string[] {
  return list(value ?? [], what, limit).map((entry) => clip(string(entry), MAX_AREA_NAME));
}

export function coverageFrom(value: unknown): EvalCoverage {
  const coverage = object(value);
  const tables = object(coverage.tables ?? {});
  const concentrated = coverage.concentrated === undefined || coverage.concentrated === null ? undefined : object(coverage.concentrated);
  return {
    areas: list(coverage.areas, 'coverage areas', MAX_AREAS).map((entry) => {
      const area = object(entry);
      return {
        name: clip(string(area.name), MAX_AREA_NAME), measures: whole(area.measures, 'coverage count'), exposed: whole(area.exposed, 'coverage count'),
        questions: whole(area.questions, 'coverage count'), measuresUsed: whole(area.measuresUsed, 'coverage count'), mentioned: area.mentioned === true,
      };
    }),
    classified: whole(coverage.classified, 'coverage count'),
    unclassified: whole(coverage.unclassified, 'coverage count'),
    tables: { used: namesFrom(tables.used, 'coverage tables'), unused: namesFrom(tables.unused, 'coverage tables') },
    gaps: namesFrom(coverage.gaps, 'coverage gaps', MAX_AREAS),
    blind: namesFrom(coverage.blind, 'coverage areas', MAX_AREAS),
    ...(concentrated ? { concentrated: { area: clip(string(concentrated.area), MAX_AREA_NAME), questions: whole(concentrated.questions, 'coverage count'), share: ratio(concentrated.share, 'coverage share') } } : {}),
    overused: list(coverage.overused ?? [], 'coverage measures', MAX_ITEMS).map((entry) => {
      const measure = object(entry);
      return { measure: clip(string(measure.measure), MAX_AREA_NAME), questions: whole(measure.questions, 'coverage count') };
    }),
  };
}

function tableFrom(value: unknown): ResultTable {
  const table = object(value);
  return {
    columns: columnsFrom(table.columns), rows: rowsFrom(table.rows),
    rowCount: whole(table.rowCount, 'result table'), truncated: table.truncated === true,
  };
}

export function resultFrom(value: unknown): EvalResult {
  const result = object(value);
  return {
    questionId: identifier(result.questionId, 'question id'),
    evalRunId: identifier(result.evalRunId, 'run id'),
    verdict: member(result.verdict, VERDICTS, 'result verdict'),
    score: ratio(result.score, 'result score'),
    tags: list(result.tags ?? [], 'result tags', 20).map((tag) => clip(string(tag), 40)),
    evaluatorStatus: member(result.evaluatorStatus ?? 'none', EVALUATOR_STATUSES, 'assistant status'),
    answer: shown(result.answer, 4_000),
    assumptions: shown(result.assumptions, 2_000),
    evaluatorDax: shown(result.evaluatorDax, MAX_DAX),
    ...(result.expected === undefined || result.expected === null ? {} : { expected: tableFrom(result.expected) }),
    ...(result.actual === undefined || result.actual === null ? {} : { actual: tableFrom(result.actual) }),
    hint: shown(result.hint, 600),
    fix: list(result.fix ?? [], 'suggested fixes', 20).map((entry) => {
      const fix = object(entry);
      return { route: member(fix.route, ROUTES, 'fix route'), text: clip(string(fix.text), 600) };
    }),
    durationMs: typeof result.durationMs === 'number' && Number.isFinite(result.durationMs) ? Math.max(0, result.durationMs) : 0,
    at: shown(result.at, 40),
  };
}

export function gateFrom(value: unknown): EvaluationGate {
  const gate = object(value);
  const runId = optionalText(gate.runId, 100);
  const finishedAt = optionalText(gate.finishedAt, 40);
  return {
    state: member(gate.state, GATE_STATES, 'evaluation state'),
    ...(gate.score === undefined || gate.score === null ? {} : { score: ratio(gate.score, 'score') }),
    threshold: ratio(gate.threshold, 'threshold'),
    ...(runId ? { runId } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    ackRequired: gate.ackRequired === true,
    acknowledged: gate.acknowledged === true,
  };
}

function setFrom(value: unknown): QuestionSet {
  const set = object(value);
  const updatedAt = optionalText(set.updatedAt, 40);
  return {
    approved: set.approved === true,
    source: member(set.source ?? 'none', SOURCES, 'question source'),
    ...(updatedAt ? { updatedAt } : {}),
    context: shown(set.context, 4_000),
    targetCount: whole(set.targetCount ?? 0, 'count'),
    batchesDone: list(set.batchesDone ?? [], 'batches', 20).map((batch) => whole(batch, 'batch number')),
  };
}

/** A limit that is missing or nonsensical falls back to its default instead of making the whole page unusable. */
function limitFrom(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1_000 ? value : fallback;
}

/** What is said about the spread of the questions is advice: a payload that is not as expected hides the card and never takes the page down. */
function optionalCoverage(value: unknown): EvalCoverage | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    return coverageFrom(value);
  } catch {
    return undefined;
  }
}

export function evalStateFrom(value: unknown): EvalState {
  const state = object(value);
  const limits = state.limits === undefined || state.limits === null ? {} : object(state.limits);
  const backend = state.backend === undefined || state.backend === null ? {} : object(state.backend);
  const latestRunId = optionalText(state.latestRunId, 100);
  const oracle = state.latestOracle === undefined || state.latestOracle === null ? undefined : object(state.latestOracle);
  const coverage = optionalCoverage(state.coverage);
  return {
    questions: list(state.questions, 'question list', 200).map(questionFrom),
    set: setFrom(state.set),
    ...(typeof state.sharedContext === 'string' ? { sharedContext: kept(state.sharedContext, 'shared context', MAX_CONTEXT) } : {}),
    ...(coverage ? { coverage } : {}),
    runs: list(state.runs, 'run history', 50).map(runSummaryFrom),
    ...(latestRunId ? { latestRunId } : {}),
    ...(oracle ? { latestOracle: {
      supplied: whole(oracle.supplied, 'oracle count'), reviewedDax: whole(oracle.reviewedDax, 'oracle count'),
      unreviewedDax: whole(oracle.unreviewedDax, 'oracle count'), unanswerable: whole(oracle.unanswerable, 'oracle count'),
    } } : {}),
    results: list(state.results ?? [], 'result list', 200).map(resultFrom),
    gate: gateFrom(state.gate),
    limits: {
      maxQuestions: limitFrom(limits.maxQuestions, DEFAULT_LIMITS.maxQuestions),
      concurrency: limitFrom(limits.concurrency, DEFAULT_LIMITS.concurrency),
      batches: limitFrom(limits.batches, DEFAULT_LIMITS.batches),
    },
    backend: {
      id: shown(backend.id, 40) || 'simulated',
      label: shown(backend.label, 80) || 'Simulated assistant',
      note: shown(backend.note, 600),
    },
  };
}

export function contextSuggestionFrom(value: unknown): ContextSuggestion {
  const suggestion = object(object(functionOutput(value)).suggestion);
  return {
    context: kept(suggestion.context, 'context suggestion', MAX_CONTEXT),
    evidence: list(suggestion.evidence, 'context evidence', 6).map((entry) => {
      const evidence = object(entry);
      return { path: kept(evidence.path, 'evidence path', 400), quote: kept(evidence.quote, 'evidence quote', 600) };
    }),
    unknowns: list(suggestion.unknowns, 'context unknowns', 6).map((entry) => kept(entry, 'unknown', 400)),
  };
}

/** `evalState`, `evalFinishRun` and `evalDelete` answer `{ state }`. */
export function stateEnvelopeFrom(value: unknown): EvalState {
  return evalStateFrom(object(functionOutput(value)).state);
}
export function generateOutputFrom(value: unknown): GenerateOutput {
  const output = object(functionOutput(value));
  return {
    state: evalStateFrom(output.state),
    added: whole(output.added ?? 0, 'count'),
    dropped: list(output.dropped ?? [], 'dropped questions', 100).map((entry) => {
      const dropped = object(entry);
      return { text: shown(dropped.text, 300), reason: shown(dropped.reason, 300) };
    }),
    notice: shown(output.notice, 600),
  };
}
export function saveOutputFrom(value: unknown): SaveOutput {
  const output = object(functionOutput(value));
  return { state: evalStateFrom(output.state), notice: shown(output.notice, 600) };
}
export function startOutputFrom(value: unknown): StartOutput {
  const output = object(functionOutput(value));
  return { state: evalStateFrom(output.state), evalRunId: identifier(output.evalRunId, 'run id') };
}
export function runQuestionOutputFrom(value: unknown): RunQuestionOutput {
  const output = object(functionOutput(value));
  const progress = object(output.progress);
  return { result: resultFrom(output.result), progress: { done: whole(progress.done, 'count'), total: whole(progress.total, 'count') } };
}

const EXPORT_TYPES = new Map([
  ['text/csv', 'text/csv'], ['application/json', 'application/json'], ['text/markdown', 'text/markdown'], ['text/plain', 'text/plain'],
]);
/** A file name that cannot point outside the download folder or carry control characters. */
export function safeFileName(value: string, fallback: string): string {
  const cleaned = [...value].map((char) => (char.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(char) ? '_' : char)).join('');
  return cleaned.replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 100) || fallback;
}
export function exportOutputFrom(value: unknown): ExportOutput {
  const output = object(functionOutput(value));
  const content = string(output.content);
  if (content.length > MAX_FILE_CHARS) throw invalid('file');
  const type = typeof output.mime === 'string' ? output.mime.split(';')[0].trim().toLowerCase() : '';
  return { filename: safeFileName(string(output.filename), 'evaluation.txt'), mime: EXPORT_TYPES.get(type) ?? 'text/plain', content };
}

// ---- Questions the person writes or imports -------------------------------------------------------------------------------------------------

export function toEditable(question: EvalQuestion): EditableQuestion {
  return {
    id: question.id, text: question.text, difficulty: question.difficulty, category: question.category, kind: question.kind, ordered: question.ordered,
    referenceDax: question.referenceDax, variantDax: question.variantDax, crosscheckDax: question.crosscheckDax, origin: question.origin,
    ...(question.expectedAnswer ? { expectedAnswer: question.expectedAnswer } : {}),
  };
}
export const serializeQuestions = (questions: EditableQuestion[]): string => JSON.stringify(questions);

/** Drops the comments a query may start with, so that the first real word can be checked. */
function afterLeadingComments(dax: string): string {
  let rest = dax.replace(/^\s+/, '');
  for (;;) {
    const next = rest.replace(/^(?:\/\/[^\n]*|--[^\n]*|\/\*[\s\S]*?\*\/)\s*/, '');
    if (next === rest) return rest;
    rest = next;
  }
}
/** The server accepts only read-only queries: they start with EVALUATE (or DEFINE, for a query with its own measures). */
export function isReadOnlyDax(dax: string): boolean {
  return /^(?:EVALUATE|DEFINE)\b/i.test(afterLeadingComments(dax));
}

export type QuestionIssues = Partial<Record<'text' | 'referenceDax' | 'expectedAnswer' | 'variant0' | 'variant1' | 'crosscheckDax', string>>;
const READ_ONLY_HINT = 'It must be a read-only query that starts with EVALUATE (or DEFINE).';

/** What is wrong with a question before it is sent, in words a person can act on; empty when it can be sent. */
export function questionIssues(question: EditableQuestion): QuestionIssues {
  const issues: QuestionIssues = {};
  const text = question.text.trim();
  if (!text) issues.text = 'Write the question.';
  else if (text.length > MAX_QUESTION_TEXT) issues.text = `Keep the question to ${MAX_QUESTION_TEXT} characters or fewer.`;
  if (question.kind === 'answerable') {
    const reference = question.referenceDax.trim();
    const expected = question.expectedAnswer?.trim() ?? '';
    if (expected) {
      try {
        const parsed: unknown = JSON.parse(expected);
        const scalar = (value: unknown) => value === null || typeof value === 'boolean'
          || (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)))
          || (typeof value === 'string' && value.length <= 2_000);
        if (!scalar(parsed)) {
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('columns' in parsed) || !('rows' in parsed)
            || !Array.isArray(parsed.columns) || !Array.isArray(parsed.rows)) throw new Error();
          const columns: unknown[] = parsed.columns;
          const rows: unknown[] = parsed.rows;
          if (columns.length < 1 || columns.length > 30 || rows.length < 1 || rows.length > 100
            || !columns.every((column) => typeof column === 'string' && column.trim().length > 0 && column.length <= 120)
            || new Set(columns.map((column) => String(column).trim().toLowerCase())).size !== columns.length
            || !rows.every((row) => Array.isArray(row) && row.length === columns.length && row.every(scalar))
            || JSON.stringify(parsed).length > 100_000) throw new Error();
        }
        if (expected.length > 100_000 || reference || (question.variantDax ?? []).some((query) => query.trim()) || question.crosscheckDax?.trim()) throw new Error();
      } catch {
        issues.expectedAnswer = 'Use one JSON scalar or a complete JSON table (1–30 unique columns, 1–100 rows), without DAX. Quote integers outside -9007199254740991 to 9007199254740991.';
      }
    } else if (!reference) issues.referenceDax = 'Add a reference query or a supplied expected answer.';
    else if (reference.length > MAX_QUERY) issues.referenceDax = QUERY_TOO_LONG;
    else if (!isReadOnlyDax(reference)) issues.referenceDax = `The reference query is not allowed. ${READ_ONLY_HINT}`;
    (question.variantDax ?? []).slice(0, 2).forEach((variant, index) => {
      const key = index === 0 ? 'variant0' : 'variant1';
      if (variant.trim().length > MAX_QUERY) issues[key] = QUERY_TOO_LONG;
      else if (variant.trim() && !isReadOnlyDax(variant)) issues[key] = `This alternative query is not allowed. ${READ_ONLY_HINT}`;
    });
    const crosscheck = question.crosscheckDax?.trim() ?? '';
    if (crosscheck.length > MAX_QUERY) issues.crosscheckDax = QUERY_TOO_LONG;
    else if (crosscheck && !isReadOnlyDax(crosscheck)) issues.crosscheckDax = `The cross-check query is not allowed. ${READ_ONLY_HINT}`;
  }
  return issues;
}

/** The question as it is sent: trimmed, with no queries on a question the model should refuse to answer. */
export function cleanQuestion(question: EditableQuestion): EditableQuestion {
  const answerable = question.kind === 'answerable';
  return {
    ...(question.id ? { id: question.id } : {}),
    text: question.text.trim().replace(/\s+/g, ' '),
    difficulty: question.difficulty,
    category: question.category.trim() || 'other',
    kind: question.kind,
    ordered: question.ordered,
    referenceDax: answerable ? question.referenceDax.trim() : '',
    variantDax: answerable ? (question.variantDax ?? []).map((variant) => variant.trim()).filter(Boolean).slice(0, 2) : [],
    crosscheckDax: answerable ? (question.crosscheckDax ?? '').trim() : '',
    ...(question.origin ? { origin: question.origin } : {}),
    ...(answerable && question.expectedAnswer?.trim() ? { expectedAnswer: question.expectedAnswer.trim() } : {}),
    ...(answerable && question.approveExpected ? { approveExpected: true } : {}),
    ...(answerable && question.approveReference ? { approveReference: true } : {}),
  };
}

// ---- CSV ------------------------------------------------------------------------------------------------------------------------------------

export interface CsvProblem { row: number; message: string }
export interface CsvImport { questions: EditableQuestion[]; problems: CsvProblem[]; rows: number; notes?: CsvProblem[] }
export const MAX_CSV_CHARS = 1_000_000;

/** Counts the separators of the first line that are outside quotes, so files saved with a semicolon or a tab (a spreadsheet's regional setting) read too. */
function delimiterOf(text: string): string {
  const counts = new Map([[',', 0], [';', 0], ['\t', 0]]);
  let quoted = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && (char === '\n' || char === '\r')) break;
    else if (!quoted && counts.has(char)) counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let best = ',';
  for (const [candidate, count] of counts) if (count > (counts.get(best) ?? 0)) best = candidate;
  return best;
}

/** RFC 4180: quoted values may hold separators, line breaks and doubled quotes; records end with CRLF, LF or CR. */
export function parseCsvRecords(text: string): { records: string[][]; unterminated: boolean } {
  const source = text.replace(/^\uFEFF/, '');
  const delimiter = delimiterOf(source);
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  let started = false;
  const endField = () => { record.push(field); field = ''; started = false; };
  const endRecord = () => {
    endField();
    if (record.length > 1 || record[0] !== '') records.push(record);
    record = [];
  };
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') { field += '"'; index++; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && !started) {
      quoted = true;
      started = true;
    } else if (char === delimiter) {
      endField();
    } else if (char === '\r' || char === '\n') {
      if (char === '\r' && source[index + 1] === '\n') index++;
      endRecord();
    } else {
      field += char;
      started = true;
    }
  }
  const unterminated = quoted;
  if (started || field !== '' || record.length) endRecord();
  return { records, unterminated };
}

const COLUMN_NAMES: Record<string, string[]> = {
  text: ['question', 'text', 'question_text'],
  referenceDax: ['reference_dax', 'dax', 'referencedax', 'reference_query'],
  difficulty: ['difficulty'],
  category: ['category'],
  kind: ['kind'],
  ordered: ['ordered'],
  expectedAnswer: ['expected_answer', 'expectedanswer'],
  variant1: ['variant_dax_1', 'variantdax1', 'variant_dax'],
  variant2: ['variant_dax_2', 'variantdax2'],
  crosscheckDax: ['crosscheck_dax', 'crosscheckdax'],
};
const normalizeHeader = (name: string) => name.trim().toLowerCase().replace(/[\s-]+/g, '_');
const DIFFICULTY_WORDS: Record<string, Difficulty> = {
  simple: 'simple', easy: 'simple', medium: 'medium', moderate: 'medium', complex: 'complex', hard: 'complex', difficult: 'complex', 'very complex': 'very-complex', very_complex: 'very-complex', 'very-complex': 'very-complex', expert: 'very-complex',
};

/**
 * Reads a golden set. A supplied expected_answer is kept as unapproved JSON when there is no reference DAX.
 */
export function parseQuestionCsv(content: string, options: { room?: number } = {}): CsvImport {
  const problems: CsvProblem[] = [];
  if (content.length > MAX_CSV_CHARS) return { questions: [], problems: [{ row: 0, message: 'The file is too large. Use a file under 1 MB.' }], rows: 0 };
  const { records, unterminated } = parseCsvRecords(content);
  if (!records.length) return { questions: [], problems: [{ row: 0, message: 'The file is empty.' }], rows: 0 };
  const header = records[0].map(normalizeHeader);
  const column = (key: string) => header.findIndex((name) => COLUMN_NAMES[key].includes(name));
  const at = {
    text: column('text'), referenceDax: column('referenceDax'), expectedAnswer: column('expectedAnswer'), difficulty: column('difficulty'),
    category: column('category'), kind: column('kind'), ordered: column('ordered'), variant1: column('variant1'), variant2: column('variant2'), crosscheckDax: column('crosscheckDax'),
  };
  if (at.text < 0) {
    return { questions: [], problems: [{ row: 1, message: 'The first row must name the columns, and one of them must be "question".' }], rows: 0 };
  }
  const questions: EditableQuestion[] = [];
  const notes: CsvProblem[] = [];
  const room = options.room ?? Number.POSITIVE_INFINITY;
  const cell = (row: string[], index: number) => {
    const value = index >= 0 ? (row[index] ?? '').trim() : '';
    return /^'[=+\-@\t\r]/.test(value) ? value.slice(1) : value;
  };
  let rows = 0;
  records.slice(1).forEach((row, offset) => {
    const number = offset + 2;
    rows++;
    const text = cell(row, at.text).replace(/\s+/g, ' ');
    if (!text) { problems.push({ row: number, message: 'The question is empty.' }); return; }
    if (text.length > MAX_QUESTION_TEXT) { problems.push({ row: number, message: `The question is longer than ${MAX_QUESTION_TEXT} characters.` }); return; }
    const dax = cell(row, at.referenceDax);
    if (dax.length > MAX_QUERY) { problems.push({ row: number, message: `The reference query is longer than ${MAX_QUERY.toLocaleString('en-US')} characters.` }); return; }
    if (dax && !isReadOnlyDax(dax)) { problems.push({ row: number, message: 'The reference query must start with EVALUATE (or DEFINE).' }); return; }
    const variants = [cell(row, at.variant1), cell(row, at.variant2)].filter(Boolean);
    const crosscheck = cell(row, at.crosscheckDax);
    if ([...variants, crosscheck].some((query) => query.length > MAX_QUERY || (query && !isReadOnlyDax(query)))) {
      problems.push({ row: number, message: 'Each alternative or cross-check query must be read-only and no longer than 6,000 characters.' }); return;
    }
    if (questions.length >= room) {
      problems.push({ row: number, message: room > 0 ? `Not added: there is room for only ${plural(room, 'more question')}.` : 'Not added: the question set is full.' });
      return;
    }
    const difficultyWord = cell(row, at.difficulty).toLowerCase();
    const category = cell(row, at.category).toLowerCase().replace(/[\s_]+/g, '-').slice(0, 60) || 'other';
    const unanswerable = category === 'unanswerable' || cell(row, at.kind).toLowerCase() === 'unanswerable';
    const expectedAnswer = cell(row, at.expectedAnswer);
    if (expectedAnswer.length > 100_000) { problems.push({ row: number, message: 'The expected answer is too large.' }); return; }
    if (!unanswerable && (dax || variants.length || crosscheck) && expectedAnswer) notes.push({ row: number, message: 'DAX is used; expected_answer is informational for this row.' });
    questions.push({
      text,
      difficulty: DIFFICULTY_WORDS[difficultyWord] ?? 'medium',
      category,
      kind: unanswerable ? 'unanswerable' : 'answerable',
      ordered: /^(?:true|yes|y|1)$/i.test(cell(row, at.ordered)),
      referenceDax: unanswerable ? '' : dax,
      variantDax: unanswerable ? [] : variants,
      crosscheckDax: unanswerable ? '' : crosscheck,
      origin: 'imported',
      ...(!unanswerable && !dax && !variants.length && !crosscheck && expectedAnswer ? { expectedAnswer } : {}),
    });
  });
  if (unterminated) problems.push({ row: records.length, message: 'The file ends inside a quoted value, so the last row may be incomplete.' });
  if (!rows && !problems.length) problems.push({ row: 0, message: 'The file has a header row but no questions.' });
  return { questions, problems, rows, ...(notes.length ? { notes } : {}) };
}

// ---- Wording and numbers the page shows -----------------------------------------------------------------------------------------------------

/** The label a confidence earns, for a server that sends none. */
export function labelFor(confidence: number): ConfidenceLabel {
  return confidence >= HIGH_AT ? 'high' : confidence >= MEDIUM_AT ? 'medium' : 'low';
}
export const percentOf = (ratioValue: number) => Math.round(ratioValue * 100);
/** "86 %". Next to its label a score never rounds up to the bar it has not reached ("80 %" beside "medium" would contradict itself): it gets a decimal then, "79.6 %". */
export const percent = (ratioValue: number) => percentText(ratioValue, ratioValue >= MEDIUM_AT ? HIGH_AT : MEDIUM_AT);
export const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/**
 * What the server says about a batch that went as planned (how many questions were added, how many were dropped) is already in the headline and in the
 * list of dropped questions. What is left of a notice when those sentences are taken out is what is worth reading.
 */
export function beyondRoutine(notice: string): string {
  return notice.replace(/Added \d+ questions? \(batch \d+ of \d+\)\.\s*/g, '').replace(/\d+ questions? (?:was|were) dropped: see the list\.\s*/g, '').trim();
}

/** Worst verdict first, so the questions that need attention are the first ones read. */
export const VERDICT_ORDER: Record<Verdict, number> = { error: 0, fail: 1, partial: 2, abstained: 3, pass: 4 };

export const validQuestions = (state: EvalState) => state.questions.filter((question) => question.status === 'ok');
export function latestRunOf(state: EvalState): EvalRunSummary | undefined {
  return state.runs.find((run) => run.id === state.latestRunId) ?? state.runs[0];
}
/** The run before the latest one that finished and was scored, for the change in confidence. */
export function previousRunOf(state: EvalState, latest: EvalRunSummary): EvalRunSummary | undefined {
  const after = state.runs.slice(state.runs.indexOf(latest) + 1);
  return after.find((run) => run.status === 'complete' && run.confidence !== undefined);
}
/** The evaluation gate that the shell shows, as the server computed it. When it differs between two states, the shell's copy of it is out of date. */
export const gateSignature = (state: EvalState) => JSON.stringify(state.gate);

export interface FixGroup { route: Route; text: string; questionIds: string[] }
/** Whether a suggested fix is a change to the model or its AI settings, which the Improve page helps with, and not a step of the evaluation itself, such as running a question again. */
export const isModelFix = (fix: { route: Route }) => fix.route !== 'process';
/** The changes suggested for several questions are shown once, the most common first. */
export function groupFixes(results: EvalResult[]): FixGroup[] {
  const groups = new Map<string, FixGroup>();
  for (const result of results) {
    if (result.verdict === 'pass') continue;
    for (const fix of result.fix.filter(isModelFix)) {
      const key = `${fix.route}\u0000${fix.text}`;
      const group = groups.get(key) ?? { route: fix.route, text: fix.text, questionIds: [] };
      if (!group.questionIds.includes(result.questionId)) group.questionIds.push(result.questionId);
      groups.set(key, group);
    }
  }
  return [...groups.values()].sort((a, b) => b.questionIds.length - a.questionIds.length);
}

export type ContinueBlock = 'model-changed' | 'questions-changed';
/**
 * Why a run that did not finish cannot be carried on, or undefined when it can. The server grades a run against the model and the questions it
 * started with, so a change to either means the answers that are missing would not belong to the same test.
 */
export function whyNotContinue(state: EvalState, run: EvalRunSummary): ContinueBlock | undefined {
  if (!run.current) return 'model-changed';
  return Date.parse(state.set.updatedAt ?? '') > Date.parse(run.createdAt) ? 'questions-changed' : undefined;
}

/**
 * Whether a run was stopped although every question has an answer, because too much of it ended in an error for a score to stand: there is nothing to carry on, only
 * the questions that are still listed as an error to ask again. A run that says so with no error left in its results was not closed after they were asked again, and
 * Continue closes it.
 */
export function hasNoScore(state: EvalState, run: EvalRunSummary): boolean {
  return run.status === 'stopped' && run.answered >= run.questionCount && state.results.some((entry) => entry.evalRunId === run.id && entry.verdict === 'error');
}
