import { createHash } from 'node:crypto';

/**
 * The evaluation question set: its limits and shapes, validation of what users and agents write, CSV import and export, and the plain-language
 * text of a result. Pure JavaScript with no dependency, so the same rules hold wherever a question set is read or written.
 */

export const DIFFICULTIES = ['simple', 'medium', 'complex', 'very-complex'];
export const KINDS = ['answerable', 'unanswerable'];
export const CATEGORIES = ['total', 'count', 'group-by', 'filter', 'ranking', 'time', 'comparison', 'ratio', 'multi-step', 'ambiguous', 'unanswerable', 'other'];
export const ORIGINS = ['generated', 'user', 'imported'];
/** How many questions "Generate" aims for, and the most a set can hold. */
export const TARGET_COUNT = 25;
export const MAX_QUESTIONS = 60;
export const MAX_TEXT = 300;
/** Longest DAX query kept for a question (the set is stored as one artifact, so every query counts). */
export const MAX_DAX = 6000;
export const MAX_VARIANTS = 2;
/** The business context a user may write for the question writer. */
export const MAX_CONTEXT = 2000;
/** CSV files larger than this are refused before they are parsed. */
export const MAX_CSV_CHARS = 1_000_000;

/**
 * @typedef {'simple' | 'medium' | 'complex' | 'very-complex'} Difficulty
 * @typedef {'answerable' | 'unanswerable'} Kind
 * @typedef {'generated' | 'user' | 'imported'} Origin
 * @typedef {{ id: string, text: string, difficulty: Difficulty, category: string, kind: Kind, ordered: boolean, referenceDax: string, variantDax: string[], crosscheckDax: string, origin: Origin, expectedAnswer?: string, approveExpected?: boolean, approveReference?: boolean, refreshReference?: boolean }} CleanQuestion
 * @typedef {{ difficulty: Difficulty, category: string, kind: Kind }} Slot
 * @typedef {{ columns: string[], rows?: unknown[][], sample?: unknown[][], rowCount?: number, truncated?: boolean }} TableLike
 * @typedef {{ id?: string, text: string, difficulty?: string, category?: string, kind: string, ordered?: boolean, referenceDax?: string, variantDax?: string[], crosscheckDax?: string, expectedAnswer?: string, status?: string, ground?: TableLike }} QuestionLike
 */

/**
 * The 25 questions of a full set, written five at a time (one agent step each): about 9 simple, 9 medium and 7 complex. Every slot says what
 * one question must be like, so the batches add up to a balanced set without the agent having to count.
 * @type {{ index: number, title: string, questions: Slot[] }[]}
 */
export const BATCH_PLAN = [
  { index: 0, title: 'Totals, counts and simple filters', questions: [
    { difficulty: 'simple', category: 'total', kind: 'answerable' }, { difficulty: 'simple', category: 'total', kind: 'answerable' },
    { difficulty: 'simple', category: 'count', kind: 'answerable' }, { difficulty: 'simple', category: 'count', kind: 'answerable' },
    { difficulty: 'simple', category: 'filter', kind: 'answerable' },
  ] },
  { index: 1, title: 'Breakdowns by one or two attributes', questions: [
    { difficulty: 'simple', category: 'group-by', kind: 'answerable' }, { difficulty: 'simple', category: 'group-by', kind: 'answerable' },
    { difficulty: 'simple', category: 'group-by', kind: 'answerable' },
    { difficulty: 'medium', category: 'group-by', kind: 'answerable' }, { difficulty: 'medium', category: 'group-by', kind: 'answerable' },
  ] },
  { index: 2, title: 'Rankings, time and comparisons', questions: [
    { difficulty: 'medium', category: 'ranking', kind: 'answerable' }, { difficulty: 'medium', category: 'ranking', kind: 'answerable' },
    { difficulty: 'medium', category: 'time', kind: 'answerable' }, { difficulty: 'medium', category: 'time', kind: 'answerable' },
    { difficulty: 'medium', category: 'comparison', kind: 'answerable' },
  ] },
  { index: 3, title: 'Ratios and multi-step questions', questions: [
    { difficulty: 'complex', category: 'ratio', kind: 'answerable' }, { difficulty: 'complex', category: 'ratio', kind: 'answerable' },
    { difficulty: 'complex', category: 'multi-step', kind: 'answerable' }, { difficulty: 'complex', category: 'multi-step', kind: 'answerable' },
    { difficulty: 'complex', category: 'time', kind: 'answerable' },
  ] },
  { index: 4, title: 'Comparisons, an ambiguous question and two the model cannot answer', questions: [
    { difficulty: 'complex', category: 'comparison', kind: 'answerable' }, { difficulty: 'complex', category: 'comparison', kind: 'answerable' },
    { difficulty: 'medium', category: 'ambiguous', kind: 'answerable' },
    { difficulty: 'simple', category: 'unanswerable', kind: 'unanswerable' }, { difficulty: 'medium', category: 'unanswerable', kind: 'unanswerable' },
  ] },
];

const BRIEFS = {
  total: 'one total, average or maximum of an important measure for a named period (a single row)',
  count: 'one count of business entities (customers, orders, products...) with a clear definition; name a period when what is counted happens over time (orders, tickets)',
  filter: 'one total or count restricted by an explicit filter such as a region, a product group or a year',
  'group-by': {
    simple: 'one measure broken down by one attribute, for a named period (for example sales by region in 2025)',
    medium: 'one measure broken down by one attribute with an explicit filter, or by two attributes, for a named period',
  },
  ranking: 'a top N or bottom N list for a named period; state N in the question and set ordered to true',
  time: {
    medium: 'one measure over time (by month, quarter or year) within a named range, or a year-to-date or same-period-last-year figure',
    complex: 'a trend, rolling window or period-over-period question that needs date logic',
  },
  comparison: {
    medium: 'a comparison of two groups or two periods (difference or percentage change)',
    complex: 'a comparison that combines two measures or two filtered groups over time (growth, gap, variance)',
  },
  ratio: 'a rate, margin or share that divides one measure by another (percentage of total, ratio per customer), for a named period',
  'multi-step': 'a question that needs more than one step, such as a threshold on a grouped total or an average of totals, for a named period',
  ambiguous: 'a question with a business term that can reasonably mean two different measures or periods; record the other accepted readings as variant_dax',
  unanswerable: 'a plausible business question about a metric or attribute the model does NOT contain (kind unanswerable, no DAX)',
};

/** What the question writer is told for a question of the hardest level: the category says the kind of question, this says how much harder it is. */
const VERY_COMPLEX_BRIEFS = {
  total: 'a single figure that needs two or more measures combined with a filter and a period (for example a margin on one product line in one quarter)',
  'group-by': 'a breakdown by two attributes of a measure that itself needs date logic or a filter, for a named period',
  ranking: 'a top N or bottom N by a computed ratio or growth rate, restricted by a threshold on another measure; state N and set ordered to true',
  time: 'a rolling window, a moving average or a year-over-year change by month over a named range, with a filter',
  comparison: 'a comparison of two periods or groups on a ratio or on several measures at once, with the difference and the percentage change',
  ratio: 'a ratio of two filtered measures compared across groups, or a share of a share (percentage of a subtotal within a total), for a named period',
  'multi-step': 'a question with two or more dependent steps: a threshold on a grouped computed measure, then a count or an average of the result',
};

/** @param {Slot} slot */
function briefFor(slot) {
  if (slot.difficulty === 'very-complex') {
    const hard = /** @type {Record<string, string>} */ (VERY_COMPLEX_BRIEFS)[slot.category];
    if (hard) return hard;
  }
  const brief = /** @type {Record<string, string | Record<string, string>>} */ (BRIEFS)[slot.category];
  if (typeof brief === 'string') return brief;
  return brief?.[slot.difficulty] ?? brief?.complex ?? 'a question of this kind';
}

/** What the question writer is told to produce for one batch: how many questions, and what each one must be like. */
export function describeBatch(/** @type {number} */ index, /** @type {typeof BATCH_PLAN} */ plan = BATCH_PLAN) {
  const batch = plan[index];
  if (!batch) throw new RangeError(`There is no question batch ${index}.`);
  const lines = batch.questions.map((slot, position) =>
    `${position + 1}. difficulty ${slot.difficulty}, category ${slot.category}, kind ${slot.kind}: ${briefFor(slot)}`);
  return { index, title: batch.title, count: batch.questions.length, lines };
}

// ---- How many questions, and how hard ----

/** The sizes of a set that a person may ask for, and the levels they may keep. */
export const SIZES = [10, 15, 25, 40];
export const LEVELS = DIFFICULTIES;
/** @typedef {{ size: number, levels: string[] }} EvalSettings */
/** @type {EvalSettings} */
export const DEFAULT_SETTINGS = { size: TARGET_COUNT, levels: ['simple', 'medium', 'complex'] };

/**
 * The settings of a set, as the page sends them: anything missing or unknown is the default, so that a call without settings writes the usual 25 questions.
 * @param {unknown} raw JSON text or an object
 * @returns {EvalSettings}
 */
export function normalizeSettings(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = raw.trim() ? JSON.parse(raw) : undefined; } catch { value = undefined; }
  }
  if (!value || typeof value !== 'object') return { size: DEFAULT_SETTINGS.size, levels: [...DEFAULT_SETTINGS.levels] };
  const given = /** @type {{ size?: unknown, levels?: unknown }} */ (value);
  const size = SIZES.includes(/** @type {number} */ (given.size)) ? /** @type {number} */ (given.size) : DEFAULT_SETTINGS.size;
  const chosen = Array.isArray(given.levels) ? LEVELS.filter((level) => /** @type {unknown[]} */ (given.levels).includes(level)) : [];
  return { size, levels: chosen.length ? chosen : [...DEFAULT_SETTINGS.levels] };
}

/** The categories each level draws its questions from, in the order they are used. */
const LEVEL_POOLS = {
  simple: ['total', 'count', 'group-by', 'total', 'count', 'filter', 'group-by', 'group-by'],
  medium: ['group-by', 'ranking', 'time', 'comparison', 'group-by', 'ranking', 'time'],
  complex: ['ratio', 'multi-step', 'comparison', 'time', 'ratio', 'multi-step', 'comparison'],
  'very-complex': ['multi-step', 'ratio', 'comparison', 'time', 'ranking', 'group-by', 'total'],
};
/** The batches of a set are always five, whatever its size: the page asks for each one in turn. */
const BATCH_COUNT = 5;

/**
 * The batches for a set of this size and these levels. The usual settings give the usual plan; otherwise the answerable questions are spread over the chosen
 * levels, and a few questions about a metric the model does not have and one with two readings are always part of it (at the lowest chosen level), so that the
 * score still says whether the assistant knows what it cannot answer.
 * @param {EvalSettings} settings
 * @returns {typeof BATCH_PLAN}
 */
export function planFor(settings) {
  const { size, levels } = normalizeSettings(settings);
  if (size === DEFAULT_SETTINGS.size && levels.join() === DEFAULT_SETTINGS.levels.join()) return BATCH_PLAN;
  const unanswerable = size >= 25 ? 2 : 1;
  const answerable = size - unanswerable - 1;
  const lowest = /** @type {Difficulty} */ (levels[0]);
  /** @type {Slot[]} */
  const slots = [];
  const used = new Map();
  for (let position = 0; position < answerable; position += 1) {
    const level = /** @type {Difficulty} */ (levels[position % levels.length]);
    const pool = /** @type {Record<string, string[]>} */ (LEVEL_POOLS)[level];
    const turn = used.get(level) ?? 0;
    used.set(level, turn + 1);
    slots.push({ difficulty: level, category: pool[turn % pool.length], kind: 'answerable' });
  }
  /** @type {Slot[]} */
  const extras = [{ difficulty: lowest, category: 'ambiguous', kind: 'answerable' }];
  for (let count = 0; count < unanswerable; count += 1) extras.push({ difficulty: lowest, category: 'unanswerable', kind: 'unanswerable' });
  const per = Math.ceil(size / BATCH_COUNT);
  const all = [...slots, ...extras];
  return Array.from({ length: BATCH_COUNT }, (_, index) => ({
    index,
    title: index === BATCH_COUNT - 1 ? 'The last questions, with an ambiguous one and the ones the model cannot answer' : `Questions ${index * per + 1} to ${Math.min(size, (index + 1) * per)} (${levels.join(', ')})`,
    questions: all.slice(index * per, (index + 1) * per),
  }));
}

// ---- Small text helpers ----

/** A cell as a user reads it: no thousands separators in dates, at most four decimals, blanks as "blank". @param {unknown} value */
export function formatCell(value) {
  if (value === null || value === undefined) return 'blank';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value);
    const magnitude = Math.abs(value);
    if (magnitude !== 0 && magnitude < 0.0001) return String(Number(value.toPrecision(3)));
    return new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 }).format(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.replace(/^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.0+)?Z?$/, '$1');
}

/**
 * The column name as the model names it: `Sales[Region]`, `'Dim Date'[Year]` and `[Total Sales]` all read `Region`, `Year` and `Total Sales`.
 * @param {string} header
 */
export function cleanColumnName(header) {
  const text = String(header).trim();
  const match = /^(?:'(?:[^']|'')*'|[^[\]']*)\[([\s\S]*)\]$/.exec(text);
  return (match ? match[1].replace(/\]\]/g, ']') : text).trim();
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** One line of text: control characters and line breaks become spaces, runs of spaces become one. @param {unknown} value */
function oneLine(value) {
  return typeof value === 'string' ? value.replace(CONTROL_CHARACTERS, ' ').replace(/\s+/g, ' ').trim() : '';
}

/**
 * The text of a question with its case, punctuation and spacing ignored: two questions with the same key ask the same thing.
 * @param {string} text
 */
export function questionKey(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

const MONTH_NAMES = 'january|february|march|april|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec';
const PERIOD_PATTERNS = [
  /\b(?:19|20)\d{2}\b/,
  /\b[qh][1-4]\b/i,
  /\b(?:first|second|third|fourth)\s+(?:quarter|half)\b/i,
  new RegExp(`\\b(?:${MONTH_NAMES})\\b`, 'i'),
  /\b(?:today|yesterday|tomorrow|tonight)\b/i,
  /\b(?:this|current|last|past|previous|prior|next|latest|recent|same)\s+(?:\d+\s+)?(?:hour|day|week|month|quarter|year|fiscal year|period)s?\b/i,
  /\b(?:last|past|previous|prior|next|trailing)\s+\d+\b/i,
  /\b(?:year|month|quarter|week)[\s-]+to[\s-]+date\b|\b[ymqw]td\b/i,
  /\b(?:since|until|during|between|all[\s-]time|to[\s-]date|ever)\b/i,
];

/**
 * Whether the text of a question names the period it is about: a year, a quarter, a month, a window such as "the last 30 days", "this year" or
 * "since 2020". "Overall", "in total" and a breakdown ("by month") do not: an assistant that was told which period to assume answers those for it.
 * @param {unknown} text
 */
export function namesPeriod(text) {
  const value = String(text ?? '');
  return PERIOD_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * Whether a question asks for a percentage ("what percentage of...", "the percent of...", "...%"). Its answer is then right as a percentage (38.5) as
 * well as as the fraction that a measure holds (0.385).
 * @param {unknown} text
 */
export function asksPercentage(text) {
  return /\b(?:percent|percentage|per\s?cent)\b|%/i.test(String(text ?? ''));
}

/**
 * A short hash of everything that decides what the right answer is. A result belongs to the question as it was when it ran:
 * after the text or a reference query changes, the signature changes and the old result no longer applies.
 * @param {{ text: string, kind: string, ordered: boolean, referenceDax: string, variantDax: string[], expectedAnswer?: string }} question
 */
export function questionSignature(question) {
  const parts = [question.text, question.kind, question.ordered ? 'ordered' : 'unordered', question.referenceDax.trim(), ...question.variantDax.map((query) => query.trim())];
  if (question.expectedAnswer) parts.push('manual-expected-answer', question.expectedAnswer);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

/** True for a query that only reads: after comments and blanks it starts with EVALUATE or DEFINE. @param {unknown} dax */
export function isReadOnlyDax(dax) {
  if (typeof dax !== 'string') return false;
  const start = dax.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/, '');
  return /^(EVALUATE|DEFINE)\b/i.test(start);
}

// ---- Validation ----

const ID_PATTERN = /^q(\d{2,4})$/;
const CATEGORY_ALIASES = new Map([['groupby', 'group-by'], ['multistep', 'multi-step'], ['timeseries', 'time'], ['aggregation', 'total'], ['aggregate', 'total'], ['sum', 'total']]);
const TRUE_WORDS = new Set(['true', 'yes', 'y', '1']);
const FALSE_WORDS = new Set(['false', 'no', 'n', '0']);

/** `q01`, `q02`... @param {number} number */
export const formatQuestionId = (number) => `q${String(number).padStart(2, '0')}`;

/** @param {unknown} value @returns {boolean | undefined} undefined when the value is not a yes/no */
function parseBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null) return false;
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : undefined;
  const word = String(value).trim().toLowerCase();
  if (!word) return false;
  return TRUE_WORDS.has(word) ? true : FALSE_WORDS.has(word) ? false : undefined;
}

/** @param {unknown} value */
function normalizeCategory(value) {
  const word = oneLine(value).toLowerCase().replace(/[\s_]+/g, '-');
  if (!word) return 'other';
  if (CATEGORIES.includes(word)) return word;
  return CATEGORY_ALIASES.get(word.replace(/-/g, '')) ?? 'other';
}

/**
 * Checks and cleans one question as a user or an agent wrote it. Everything that crosses this boundary is untrusted: the text is bounded and
 * made one line, the vocabulary is checked, and only read-only DAX is accepted. An empty difficulty, kind or category takes its default,
 * so that a plain list of questions can be imported; a value that is present and wrong is an error.
 * @param {unknown} input
 * @returns {{ ok: true, question: CleanQuestion } | { ok: false, errors: string[] }}
 */
export function validateQuestionInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['The question is not valid.'] };
  const raw = /** @type {Record<string, unknown>} */ (input);
  const errors = [];

  const text = oneLine(raw.text);
  if (!text) errors.push('The question text is empty.');
  else if (text.length > MAX_TEXT) errors.push(`The question text is ${text.length} characters; the limit is ${MAX_TEXT}.`);

  const difficulty = oneLine(raw.difficulty).toLowerCase() || 'medium';
  if (!DIFFICULTIES.includes(difficulty)) errors.push(`The difficulty must be ${DIFFICULTIES.join(', ')} (got "${difficulty.slice(0, 20)}").`);

  const kind = oneLine(raw.kind).toLowerCase() || 'answerable';
  if (!KINDS.includes(kind)) errors.push(`The kind must be ${KINDS.join(' or ')} (got "${kind.slice(0, 20)}").`);

  const ordered = parseBoolean(raw.ordered);
  if (ordered === undefined) errors.push('"Ordered" must be yes or no.');

  const referenceDax = typeof raw.referenceDax === 'string' ? raw.referenceDax.trim() : '';
  const variants = typeof raw.variantDax === 'string' ? [raw.variantDax] : Array.isArray(raw.variantDax) ? raw.variantDax : [];
  const variantDax = variants.filter((query) => typeof query === 'string' && query.trim()).map((query) => query.trim());
  const crosscheckDax = typeof raw.crosscheckDax === 'string' ? raw.crosscheckDax.trim() : '';
  const expectedAnswer = typeof raw.expectedAnswer === 'string' ? raw.expectedAnswer.trim() : '';
  if (raw.expectedAnswer !== undefined && raw.expectedAnswer !== null && typeof raw.expectedAnswer !== 'string') errors.push('The expected answer must be JSON text.');
  if (expectedAnswer.length > 100_000) errors.push('The expected answer is too large.');
  if (expectedAnswer && (referenceDax || variantDax.length || crosscheckDax)) errors.push('Choose either a reference query or a supplied expected answer, not both.');
  if (raw.referenceDax !== undefined && raw.referenceDax !== null && typeof raw.referenceDax !== 'string') errors.push('The reference query must be text.');
  if (variantDax.length > MAX_VARIANTS) errors.push(`A question can have at most ${MAX_VARIANTS} alternative queries.`);
  for (const [label, query] of [['reference', referenceDax], ...variantDax.map((query) => ['alternative', query]), ['cross-check', crosscheckDax]]) {
    if (!query) continue;
    if (query.length > MAX_DAX) errors.push(`The ${label} query is longer than ${MAX_DAX} characters.`);
    else if (!isReadOnlyDax(query)) errors.push(`The ${label} query must be a read-only DAX query that starts with EVALUATE or DEFINE.`);
  }

  const unanswerable = kind === 'unanswerable';
  if (unanswerable && (referenceDax || variantDax.length || crosscheckDax || expectedAnswer)) {
    errors.push('A question the model cannot answer has no reference query or expected value: clear it or change the kind to answerable.');
  }
  if (raw.refreshReference === true && (!referenceDax || expectedAnswer || unanswerable || raw.approveReference === true)) {
    errors.push('Refresh a reference query separately before reviewing its new result.');
  }
  if (errors.length) return { ok: false, errors };

  const chosen = normalizeCategory(raw.category);
  const category = unanswerable ? 'unanswerable' : chosen === 'unanswerable' ? 'other' : chosen;
  const idText = typeof raw.id === 'string' ? raw.id.trim() : '';
  const origin = ORIGINS.includes(/** @type {string} */ (raw.origin)) ? /** @type {Origin} */ (raw.origin) : 'user';
  return {
    ok: true,
    question: {
      id: ID_PATTERN.test(idText) ? idText : '', text, difficulty: /** @type {Difficulty} */ (difficulty), category, kind: /** @type {Kind} */ (kind),
      ordered: !unanswerable && ordered === true, referenceDax, variantDax: unanswerable ? [] : variantDax, crosscheckDax, origin,
      ...(expectedAnswer ? { expectedAnswer } : {}), ...(raw.approveExpected === true ? { approveExpected: true } : {}),
      ...(raw.approveReference === true ? { approveReference: true } : {}), ...(raw.refreshReference === true ? { refreshReference: true } : {}),
    },
  };
}

/**
 * Puts validated questions in order for saving: a question that repeats an earlier one (same key) is left out, the set is cut at the maximum,
 * ids that are valid and unique are kept, and every other question gets a new id. New ids always continue after the highest one used so far,
 * so an id never comes back for a different question.
 * @param {CleanQuestion[]} questions
 * @param {{ nextId?: number, maxQuestions?: number }} [options] nextId: the first number never used before
 * @returns {{ questions: CleanQuestion[], duplicates: CleanQuestion[], overflow: CleanQuestion[], nextId: number }}
 */
export function normalizeQuestionSet(questions, { nextId = 1, maxQuestions = MAX_QUESTIONS } = {}) {
  const keys = new Set();
  const usedIds = new Set();
  const kept = [];
  const duplicates = [];
  const overflow = [];
  let highest = Math.max(0, nextId - 1);
  for (const question of questions) {
    const idNumber = Number(ID_PATTERN.exec(question.id)?.[1] ?? 0);
    if (idNumber > highest) highest = idNumber;
  }
  for (const question of questions) {
    const key = questionKey(question.text);
    if (keys.has(key)) {
      duplicates.push(question);
      continue;
    }
    if (kept.length >= maxQuestions) {
      overflow.push(question);
      continue;
    }
    keys.add(key);
    const reusable = ID_PATTERN.test(question.id) && !usedIds.has(question.id);
    const id = reusable ? question.id : formatQuestionId(++highest);
    usedIds.add(id);
    kept.push({ ...question, id });
  }
  return { questions: kept, duplicates, overflow, nextId: highest + 1 };
}

// ---- CSV ----

/**
 * Cells that start like a formula are prefixed with an apostrophe so a spreadsheet shows them as text. A plain negative number is left alone.
 * @param {unknown} value
 */
export function csvCell(value) {
  let text = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (/^[=+\-@\t\r]/.test(text) && !/^-?\d+(?:\.\d+)?$/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Rows of cells as RFC 4180 text (CRLF line ends). @param {unknown[][]} rows */
export function toCsv(rows) {
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/**
 * Splits CSV text into records: quoted values may hold the delimiter, doubled quotes and line breaks.
 * @param {string} text
 * @param {string} delimiter
 * @returns {{ records: string[][], unterminated: boolean }}
 */
function parseRecords(text, delimiter) {
  /** @type {string[][]} */
  const records = [];
  /** @type {string[]} */
  let record = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;
  const endField = () => { record.push(field); field = ''; wasQuoted = false; };
  const endRecord = () => { endField(); records.push(record); record = []; };
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character !== '"') field += character;
      else if (text[index + 1] === '"') { field += '"'; index += 1; } else quoted = false;
    } else if (character === '"' && field === '' && !wasQuoted) {
      quoted = true;
      wasQuoted = true;
    } else if (character === delimiter) endField();
    else if (character === '\n' || character === '\r') {
      if (character === '\r' && text[index + 1] === '\n') index += 1;
      endRecord();
    } else field += character;
  }
  if (field !== '' || record.length || wasQuoted) endRecord();
  return { records, unterminated: quoted };
}

/** The delimiter a spreadsheet used: whichever of comma, semicolon and tab is most frequent in the header line. @param {string} text */
function sniffDelimiter(text) {
  const header = text.split(/\r\n|\r|\n/, 1)[0] ?? '';
  const counts = [',', ';', '\t'].map((delimiter) => [delimiter, header.split(delimiter).length - 1]);
  const best = counts.reduce((a, b) => (b[1] > a[1] ? b : a));
  return best[1] > 0 ? /** @type {string} */ (best[0]) : ',';
}

const HEADERS = new Map([
  ['id', 'id'], ['question', 'text'], ['questions', 'text'], ['text', 'text'], ['difficulty', 'difficulty'], ['category', 'category'], ['kind', 'kind'],
  ['ordered', 'ordered'], ['referencedax', 'referenceDax'], ['dax', 'referenceDax'], ['variantdax1', 'variant1'], ['variantdax2', 'variant2'],
  ['variantdax', 'variant1'], ['crosscheckdax', 'crosscheckDax'], ['expectedanswer', 'expectedAnswer'],
]);

/** @param {string} header */
const canonicalHeader = (header) => header.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '');
/** Undoes the apostrophe that `csvCell` puts before a cell that looks like a formula. @param {string} cell */
const unguard = (cell) => (/^'[=+\-@\t\r]/.test(cell) ? cell.slice(1) : cell);

/**
 * Reads a CSV file of questions (RFC 4180; comma, semicolon or tab separated). The header row names the columns: `question` (or `text`) is
 * required; `difficulty`, `category`, `kind`, `ordered`, `reference_dax` (or `dax`), `variant_dax_1`, `variant_dax_2` and `crosscheck_dax` are used
 * when present, and `expected_answer` is informational only. Rows that cannot be used are reported with their row number, and the others are
 * still returned.
 * @param {string} text
 * @param {{ maxQuestions?: number }} [options]
 * @returns {{ questions: (CleanQuestion & { expectedAnswer: string, row: number })[], errors: { row: number, message: string }[], ignoredColumns: string[] }}
 */
export function parseQuestionCsv(text, { maxQuestions = MAX_QUESTIONS } = {}) {
  /** @type {{ row: number, message: string }[]} */
  const errors = [];
  const empty = { questions: [], errors, ignoredColumns: [] };
  if (typeof text !== 'string' || !text.trim()) return { ...empty, errors: [{ row: 1, message: 'The file is empty.' }] };
  if (text.length > MAX_CSV_CHARS) return { ...empty, errors: [{ row: 1, message: `The file is larger than ${MAX_CSV_CHARS.toLocaleString('en-US')} characters.` }] };
  const body = text.replace(/^\uFEFF/, '');
  const { records, unterminated } = parseRecords(body, sniffDelimiter(body));
  if (unterminated) return { ...empty, errors: [{ row: records.length, message: 'A quoted value is never closed: check the quotes in the last rows.' }] };
  const header = records[0] ?? [];
  /** @type {Map<string, number>} */
  const columns = new Map();
  const ignoredColumns = [];
  header.forEach((name, index) => {
    const field = HEADERS.get(canonicalHeader(name));
    if (field && !columns.has(field)) columns.set(field, index);
    else if (name.trim()) ignoredColumns.push(name.trim().slice(0, 40));
  });
  if (!columns.has('text')) {
    return { ...empty, ignoredColumns, errors: [{ row: 1, message: 'The first row must name the columns, and one of them must be "question".' }] };
  }
  const questions = [];
  for (let index = 1; index < records.length; index += 1) {
    const record = records[index];
    const row = index + 1;
    if (record.every((cell) => !cell.trim())) continue;
    if (questions.length >= maxQuestions) {
      errors.push({ row, message: `Only the first ${maxQuestions} questions are imported; the rest were left out.` });
      break;
    }
    const cell = (/** @type {string} */ field) => unguard(columns.has(field) ? record[/** @type {number} */ (columns.get(field))] ?? '' : '');
    const checked = validateQuestionInput({
      id: cell('id'), text: cell('text'), difficulty: cell('difficulty'), category: cell('category'), kind: cell('kind'), ordered: cell('ordered'),
      referenceDax: cell('referenceDax'), variantDax: [cell('variant1'), cell('variant2')], crosscheckDax: cell('crosscheckDax'), origin: 'imported',
    });
    if (checked.ok) questions.push({ ...checked.question, expectedAnswer: cell('expectedAnswer').trim(), row });
    else errors.push({ row, message: checked.errors.join(' ') });
  }
  return { questions, errors, ignoredColumns };
}

/** The answer the model is expected to give to a question it cannot answer. */
export const UNANSWERABLE_EXPECTED = 'The model does not contain this information, so the question cannot be answered.';

/**
 * A result table as plain text: a single value on its own, or one line per row.
 * @param {TableLike | undefined} table
 * @param {{ maxRows?: number }} [options]
 */
export function renderResultText(table, { maxRows = 10 } = {}) {
  if (!table || !Array.isArray(table.columns)) return 'No result.';
  const rows = table.rows ?? table.sample ?? [];
  if (!rows.length) return 'No rows.';
  const names = table.columns.map(cleanColumnName);
  const shown = rows.slice(0, maxRows);
  const lines = shown.map((row) => {
    const cells = names.map((name, index) => [name, formatCell(row[index])]);
    if (cells.length === 1 && shown.length === 1) return cells[0][1];
    if (cells.length === 2) return `${cells[0][1]}: ${cells[1][1]}`;
    return cells.map(([name, value]) => `${name}: ${value}`).join(', ');
  });
  const total = Math.max(table.rowCount ?? rows.length, rows.length);
  if (total > shown.length) lines.push(`... and ${total - shown.length} more row${total - shown.length === 1 ? '' : 's'}`);
  return lines.join('\n');
}

/**
 * @param {QuestionLike[]} questions
 * @returns {string} the question set in a flat file that can be edited and imported again
 */
export function toQuestionCsv(questions) {
  const header = ['id', 'question', 'difficulty', 'category', 'kind', 'ordered', 'reference_dax', 'variant_dax_1', 'variant_dax_2', 'crosscheck_dax', 'expected_answer'];
  const rows = questions.map((question) => [
    question.id ?? '', question.text, question.difficulty, question.category, question.kind, question.ordered ? 'yes' : 'no', question.referenceDax ?? '',
    question.variantDax?.[0] ?? '', question.variantDax?.[1] ?? '', question.crosscheckDax ?? '',
    question.kind === 'unanswerable' ? UNANSWERABLE_EXPECTED : question.expectedAnswer ?? (question.ground ? renderResultText(question.ground) : ''),
  ]);
  return toCsv([header, ...rows]);
}

/**
 * The question set in the format of the Fabric Data Agent evaluation: two columns, `question` and `expected_answer`. Questions that cannot be
 * run (they have no ground truth) are left out.
 * @param {QuestionLike[]} questions
 */
export function toDataAgentEvaluationCsv(questions) {
  const usable = questions.filter((question) => question.status !== 'invalid' && (question.kind === 'unanswerable' || question.ground));
  return toCsv([['question', 'expected_answer'], ...usable.map((question) => [question.text, question.kind === 'unanswerable' ? UNANSWERABLE_EXPECTED : renderResultText(question.ground, { maxRows: 100 })])]);
}
