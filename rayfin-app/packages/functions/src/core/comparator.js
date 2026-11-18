import { cleanColumnName, formatCell } from './questions.js';

/**
 * The deterministic grader of the evaluation: it compares what the assistant's query returned with the frozen ground truth and says whether the
 * answer is right, partly right or wrong, and why. No model is involved, so the same inputs always give the same verdict.
 * Pure JavaScript with no dependency.
 */

export const DEFAULT_REL_TOL = 1e-6;
export const DEFAULT_ABS_TOL = 1e-9;
/** How a difficulty counts in the confidence: a complex question is worth three simple ones. */
export const WEIGHTS = { simple: 1, medium: 2, complex: 3 };
export const HIGH_CONFIDENCE = 0.8;
export const MEDIUM_CONFIDENCE = 0.6;
export const VERDICTS = ['pass', 'partial', 'fail', 'error', 'abstained'];
export const TAGS = ['different-measure', 'hidden-from-ai', 'dax-error', 'hallucinated', 'no-answer', 'needs-clarification', 'missing-rows', 'extra-rows', 'missing-columns', 'value-mismatch', 'unit-mismatch'];
export const SCORES = { pass: 1, abstained: 0.75, surplus: 0.75, partial: 0.5, fail: 0 };

const MAX_LISTED = 20;
/** A unit mismatch is a factor of 100 (or 1/100) between every pair of wrong numbers, give or take rounding of the shown figure. */
const RATIO_TOLERANCE = 5e-3;
const MAX_HINT = 300;
const MAX_FIX = 3;

/**
 * @typedef {null | number | string} Cell
 * @typedef {{ normalized: true, columns: string[], rows: Cell[][], display: unknown[][], numeric: boolean[], rowCount: number, truncated: boolean }} Normalized
 * @typedef {{ relTol: number, absTol: number }} Tolerance
 * @typedef {{ expected: string, actual: string, by: 'header' | 'values' | 'scaled' | 'guess' }} Mapped
 * @typedef {{ row: string, column: string, expected: unknown, actual: unknown }} ValueMismatch
 * @typedef {{
 *   mapping: Mapped[], columnCoverage: number, missingColumns: string[], missingNumeric: string[], matchedNumeric: number, extraColumns: string[],
 *   expectedRows: number, actualRows: number, matchedRows: number, recall: number, precision: number, orderOk: boolean | null,
 *   missingRows: number[], extraRows: number[], valueMismatches: ValueMismatch[], unitMismatch: { factor: number } | null,
 * }} Comparison
 * @typedef {'answered' | 'needs_clarification' | 'cannot_answer' | 'none'} AnswerStatus
 * @typedef {'pass' | 'partial' | 'fail' | 'error' | 'abstained'} Verdict
 * @typedef {'agent-editable' | 'user-config' | 'data-agent' | 'service-only' | 'process'} Route
 * @typedef {{ tables?: string[], columns?: string[], measures?: string[] }} HiddenObjects
 */

// ---- Normalising a result ----

const NUMERIC_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
/** Codes such as 007 are text, not numbers: reading them as 7 would make different codes equal. */
const LEADING_ZERO_CODE = /^[+-]?0\d/;
/** A number holds 15 digits exactly: a longer whole number is an identifier, and two of them that differ in the last digit must stay different. */
const LONG_INTEGER = /^[+-]?\d{16,}$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

/** A date at midnight (UTC) is the date; any other time keeps its time and zone, written one way. @param {RegExpExecArray} match */
function canonicalDate(match) {
  const [, year, month, day, hour = '00', minute = '00', second = '00', digits = '', zone = ''] = match;
  const fraction = digits.replace(/0+$/, '');
  const utc = !zone || /^(?:z|[+-]00:?00)$/i.test(zone);
  if (hour === '00' && minute === '00' && second === '00' && !fraction && utc) return `${year}-${month}-${day}`;
  const offset = utc ? '' : zone.replace(/^([+-]\d{2}):?(\d{2})$/, '$1:$2');
  return `${year}-${month}-${day}t${hour}:${minute}:${second}${fraction ? `.${fraction}` : ''}${offset}`;
}

/**
 * A cell as it is compared: blank and empty text are null, a numeric string is the number, a midnight date-time is the date, a boolean is
 * "true" or "false", and any other text is trimmed and case-folded.
 * @param {unknown} value
 * @returns {Cell}
 */
export function normalizeCell(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? (value === 0 ? 0 : value) : String(value).toLowerCase();
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  const text = (typeof value === 'string' ? value : JSON.stringify(value)).normalize('NFC').replace(/\u00a0/g, ' ').trim();
  if (!text) return null;
  const folded = text.toLowerCase();
  if (folded === 'blank' || folded === '(blank)') return null;
  if (NUMERIC_TEXT.test(text) && !LEADING_ZERO_CODE.test(text) && !LONG_INTEGER.test(text)) {
    const number = Number(text);
    if (Number.isFinite(number)) return number === 0 ? 0 : number;
  }
  const date = ISO_DATE.exec(text);
  return date ? canonicalDate(date) : folded;
}

/**
 * Turns a query result into rows of comparable cells next to the values as they were returned. The raw result is either what the Power BI query
 * tool returns (rows as objects keyed by column header) or a table (`columns` and rows as arrays). A result that was already normalized is
 * returned as it is.
 * @param {unknown} raw
 * @returns {Normalized}
 */
export function normalizeResult(raw) {
  const empty = { normalized: /** @type {const} */ (true), columns: [], rows: [], display: [], numeric: [], rowCount: 0, truncated: false };
  if (!raw || typeof raw !== 'object') return empty;
  const source = /** @type {Record<string, unknown>} */ (raw);
  if (source.normalized === true && Array.isArray(source.rows) && Array.isArray(source.display)) return /** @type {Normalized} */ (raw);
  const given = Array.isArray(source.rows) ? source.rows : [];
  /** @type {string[]} */
  let columns = Array.isArray(source.columns) ? source.columns.map(String) : [];
  /** @type {unknown[][]} */
  let display;
  if (given.some(Array.isArray)) {
    const width = Math.max(columns.length, ...given.map((row) => (Array.isArray(row) ? row.length : 0)));
    if (columns.length < width) columns = [...columns, ...Array.from({ length: width - columns.length }, (_, index) => `Column${columns.length + index + 1}`)];
    display = given.map((row) => (Array.isArray(row) ? columns.map((_, index) => row[index]) : []));
  } else {
    const names = new Set(columns);
    for (const row of given) if (row && typeof row === 'object') for (const key of Object.keys(row)) names.add(key);
    columns = [...names];
    display = given.map((row) => columns.map((name) => (row && typeof row === 'object' ? /** @type {Record<string, unknown>} */ (row)[name] : undefined)));
  }
  const rows = display.map((row) => row.map(normalizeCell));
  display = display.map((row) => row.map((value) => (value === undefined ? null : value)));
  const numeric = columns.map((_, index) => {
    const cells = rows.map((row) => row[index]).filter((cell) => cell !== null);
    return cells.length > 0 && cells.every((cell) => typeof cell === 'number');
  });
  const rowCount = Number.isFinite(source.rowCount) ? Math.max(Number(source.rowCount), rows.length) : rows.length;
  const truncated = source.truncated === true || source.isTruncated === true || rowCount > rows.length;
  return { normalized: true, columns, rows, display, numeric, rowCount, truncated };
}

/** The headers of a result as a person reads them: `Region` rather than `Sales[Region]`, unless that would make two columns look alike. @param {string[]} columns */
export function displayColumns(columns) {
  const cleaned = columns.map(cleanColumnName);
  return new Set(cleaned.map((name) => name.toLowerCase())).size === cleaned.length ? cleaned : columns;
}

// ---- Comparing cells and columns ----

/**
 * Two whole numbers are the same only when they are equal: an identifier or a count that is off by one is a different answer, however large it is. The
 * tolerance is for figures with decimals, where the order of a sum or a rounding moves the last digits.
 * @param {number} a @param {number} b @param {Tolerance} tolerance
 */
const closeTo = (a, b, { relTol, absTol }) => (Number.isInteger(a) && Number.isInteger(b)
  ? a === b
  : Math.abs(a - b) <= Math.max(absTol, relTol * Math.max(Math.abs(a), Math.abs(b))));

/** @param {Cell} a @param {Cell} b @param {Tolerance} tolerance */
function cellsEqual(a, b, tolerance) {
  if (a === null || b === null) return a === b;
  if (typeof a === 'number' && typeof b === 'number') return closeTo(a, b, tolerance);
  return a === b;
}

const rank = (/** @type {Cell} */ cell) => (cell === null ? 0 : typeof cell === 'number' ? 1 : 2);
/** Orders cells for sorting: blanks, then numbers, then text. @param {Cell} a @param {Cell} b */
const compareCells = (a, b) => rank(a) - rank(b) || (a === b ? 0 : /** @type {number | string} */ (a) < /** @type {number | string} */ (b) ? -1 : 1);

/** The cells of one column, sorted. @param {Cell[][]} rows @param {number} index */
const sortedColumn = (rows, index) => rows.map((row) => row[index]).sort(compareCells);

/**
 * Whether every value of the expected column is in the actual column (each one used once). Both are sorted.
 * @param {Cell[]} expected @param {Cell[]} actual @param {Tolerance} tolerance
 */
function containsAll(expected, actual, tolerance) {
  let position = 0;
  for (const value of expected) {
    while (position < actual.length && !cellsEqual(actual[position], value, tolerance) && compareCells(actual[position], value) < 0) position += 1;
    if (position >= actual.length || !cellsEqual(actual[position], value, tolerance)) return false;
    position += 1;
  }
  return true;
}

/** @param {string} header */
const headerKey = (header) => cleanColumnName(header).toLowerCase().replace(/[\s_]+/g, ' ');

const FILLER_WORDS = new Set(['a', 'an', 'and', 'by', 'for', 'in', 'of', 'per', 'the', 'to', 'pct', 'percent', 'percentage']);
/** The words of a header that say what the column holds. @param {string} header */
const headerWords = (header) => new Set((headerKey(header).match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !FILLER_WORDS.has(word)));

/**
 * Pairs every expected column with the actual column that holds the same thing: first by header (table prefix and brackets ignored), then by
 * the same values (all of them, then the expected values inside a longer column, then a shorter column inside the expected values), then by the
 * same values scaled by 100 (the signature of a percentage against a fraction). A number column that is still alone is paired with a number
 * column of the answer that nothing else claimed, the one whose header shares most words with it (else the first): it is most likely the same
 * measure with other values, and saying so is clearer than "missing".
 * @param {Normalized} expected @param {Normalized} actual @param {Tolerance} tolerance
 * @returns {{ e: number, a: number, by: 'header' | 'values' | 'scaled' | 'guess' }[]}
 */
function mapColumns(expected, actual, tolerance) {
  /** @type {Map<number, { a: number, by: 'header' | 'values' | 'scaled' | 'guess' }>} */
  const found = new Map();
  const used = new Set();
  const take = (/** @type {number} */ e, /** @type {number} */ a, /** @type {'header' | 'values' | 'scaled' | 'guess'} */ by) => { found.set(e, { a, by }); used.add(a); };
  const expectedSorted = expected.columns.map((_, index) => sortedColumn(expected.rows, index));
  const actualSorted = actual.columns.map((_, index) => sortedColumn(actual.rows, index));
  const free = () => actual.columns.map((_, index) => index).filter((index) => !used.has(index));
  expected.columns.forEach((header, e) => {
    const candidates = free().filter((a) => headerKey(actual.columns[a]) === headerKey(header));
    if (!candidates.length) return;
    const pick = candidates.find((a) => actual.columns[a] === header) ?? candidates.find((a) => containsAll(expectedSorted[e], actualSorted[a], tolerance)) ?? candidates[0];
    take(e, pick, 'header');
  });
  /** @type {((e: number, a: number) => boolean)[]} */
  const sameValues = [
    (e, a) => actual.rows.length === expected.rows.length && containsAll(expectedSorted[e], actualSorted[a], tolerance),
    (e, a) => containsAll(expectedSorted[e], actualSorted[a], tolerance),
    (e, a) => actual.rows.length > 0 && containsAll(actualSorted[a], expectedSorted[e], tolerance),
  ];
  for (const fits of sameValues) {
    expected.columns.forEach((_, e) => {
      if (found.has(e)) return;
      const match = free().find((a) => fits(e, a));
      if (match !== undefined) take(e, match, 'values');
    });
  }
  for (const factor of [100, 0.01]) {
    expected.columns.forEach((_, e) => {
      if (found.has(e) || !expected.numeric[e]) return;
      const scaled = expectedSorted[e].map((cell) => (typeof cell === 'number' ? cell * factor : cell)).sort(compareCells);
      const match = free().find((a) => actual.numeric[a] && containsAll(scaled, actualSorted[a], tolerance));
      if (match !== undefined) take(e, match, 'scaled');
    });
  }
  expected.columns.forEach((header, e) => {
    if (found.has(e) || !expected.numeric[e]) return;
    const wanted = headerWords(header);
    const shared = (/** @type {number} */ a) => [...headerWords(actual.columns[a])].filter((word) => wanted.has(word)).length;
    /** @type {number | undefined} */
    let match;
    for (const a of free()) if (actual.numeric[a] && (match === undefined || shared(a) > shared(match))) match = a;
    if (match !== undefined) take(e, match, 'guess');
  });
  return [...found].map(([e, { a, by }]) => ({ e, a, by })).sort((x, y) => x.e - y.e);
}

// ---- Matching rows ----

/**
 * For each expected row, the actual row that holds the same values in the mapped columns (each actual row is used once), or -1.
 * With no mapped column nothing can be matched.
 * @param {Normalized} expected @param {Normalized} actual @param {{ e: number, a: number }[]} pairs @param {Tolerance} tolerance
 */
function matchRows(expected, actual, pairs, tolerance) {
  if (!pairs.length) return expected.rows.map(() => -1);
  const taken = new Set();
  return expected.rows.map((row) => {
    const index = actual.rows.findIndex((candidate, at) => !taken.has(at) && pairs.every(({ e, a }) => cellsEqual(row[e], candidate[a], tolerance)));
    if (index >= 0) taken.add(index);
    return index;
  });
}

/**
 * Whether the rows that were found are in the expected order. Rows that tie on every number may swap places: a ranking with equal values has no
 * single right order.
 * @param {Normalized} expected @param {Normalized} actual @param {{ e: number, a: number }[]} pairs @param {number[]} matchOf @param {Tolerance} tolerance
 */
function orderIsRight(expected, actual, pairs, matchOf, tolerance) {
  const matched = matchOf.map((a, e) => [e, a]).filter(([, a]) => a >= 0);
  if (matched.every(([, a], index) => index === 0 || a > matched[index - 1][1])) return true;
  const numeric = pairs.filter(({ e }) => expected.numeric[e]);
  if (!numeric.length) return false;
  const byActual = [...matched].sort((x, y) => x[1] - y[1]);
  return matched.every(([e], index) => numeric.every((pair) => cellsEqual(expected.rows[e][pair.e], actual.rows[byActual[index][1]][pair.a], tolerance)));
}

/**
 * The rows that were not found, each paired with the nearest actual row that was not used, and what differs between the two.
 * @param {Normalized} expected @param {Normalized} actual @param {{ e: number, a: number }[]} pairs @param {number[]} missing @param {number[]} extra @param {Tolerance} tolerance
 * @returns {{ mismatches: ValueMismatch[], paired: number }}
 */
function findMismatches(expected, actual, pairs, missing, extra, tolerance) {
  /** @type {ValueMismatch[]} */
  const mismatches = [];
  const free = new Set(extra);
  const labelColumn = pairs.find(({ e }) => !expected.numeric[e])?.e;
  let paired = 0;
  for (const e of missing) {
    let best = -1;
    let bestEqual = -1;
    for (const a of free) {
      const equal = pairs.filter((pair) => cellsEqual(expected.rows[e][pair.e], actual.rows[a][pair.a], tolerance)).length;
      if (equal > bestEqual) { best = a; bestEqual = equal; }
    }
    const alone = missing.length === 1 && extra.length === 1;
    if (best < 0 || (bestEqual < 1 && !alone)) continue;
    free.delete(best);
    paired += 1;
    for (const pair of pairs) {
      if (cellsEqual(expected.rows[e][pair.e], actual.rows[best][pair.a], tolerance)) continue;
      mismatches.push({
        row: labelColumn === undefined ? '' : formatCell(expected.display[e][labelColumn]), column: cleanColumnName(expected.columns[pair.e]),
        expected: expected.display[e][pair.e], actual: actual.display[best][pair.a],
      });
    }
  }
  return { mismatches: mismatches.slice(0, MAX_LISTED * 5), paired };
}

/** Whether every wrong number is the right one times 100 (or divided by 100), and nothing else is wrong. @param {ValueMismatch[]} mismatches */
function detectUnitMismatch(mismatches) {
  if (!mismatches.length) return null;
  /** @type {number | undefined} */
  let factor;
  for (const { expected, actual } of mismatches) {
    if (typeof expected !== 'number' || typeof actual !== 'number' || expected === 0 || actual === 0) return null;
    const ratio = actual / expected;
    const found = [100, 0.01].find((candidate) => Math.abs(ratio / candidate - 1) <= RATIO_TOLERANCE);
    if (found === undefined || (factor !== undefined && factor !== found)) return null;
    factor = found;
  }
  return factor === undefined ? null : { factor };
}

/**
 * Compares what was expected with what the assistant's query returned. Columns are paired first; then the rows are matched on the paired columns
 * (one to one, numbers within the tolerance). Extra columns and extra rows are reported but not held against recall.
 * @param {unknown} expectedInput a result as `normalizeResult` accepts it
 * @param {unknown} actualInput
 * @param {{ ordered?: boolean, relTol?: number, absTol?: number }} [options]
 * @returns {Comparison}
 */
export function compareResults(expectedInput, actualInput, { ordered = false, relTol = DEFAULT_REL_TOL, absTol = DEFAULT_ABS_TOL } = {}) {
  const expected = normalizeResult(expectedInput);
  const actual = normalizeResult(actualInput);
  const tolerance = { relTol, absTol };
  const pairs = mapColumns(expected, actual, tolerance);
  const matchOf = matchRows(expected, actual, pairs, tolerance);
  const usedActual = new Set(matchOf.filter((index) => index >= 0));
  const missingRows = matchOf.map((a, e) => (a < 0 ? e : -1)).filter((e) => e >= 0);
  const extraRows = actual.rows.map((_, a) => a).filter((a) => !usedActual.has(a));
  const matchedRows = usedActual.size;
  const mappedExpected = new Set(pairs.map(({ e }) => e));
  const mappedActual = new Set(pairs.map(({ a }) => a));
  const missingIndexes = expected.columns.map((_, e) => e).filter((e) => !mappedExpected.has(e));
  const { mismatches, paired } = findMismatches(expected, actual, pairs, missingRows, extraRows, tolerance);
  return {
    mapping: pairs.map(({ e, a, by }) => ({ expected: cleanColumnName(expected.columns[e]), actual: cleanColumnName(actual.columns[a]), by })),
    columnCoverage: expected.columns.length ? pairs.length / expected.columns.length : 1,
    missingColumns: missingIndexes.map((e) => cleanColumnName(expected.columns[e])),
    missingNumeric: missingIndexes.filter((e) => expected.numeric[e]).map((e) => cleanColumnName(expected.columns[e])),
    matchedNumeric: pairs.filter(({ e }) => expected.numeric[e]).length,
    extraColumns: actual.columns.filter((_, a) => !mappedActual.has(a)).map(cleanColumnName),
    expectedRows: expected.rows.length, actualRows: actual.rows.length, matchedRows,
    recall: expected.rows.length ? matchedRows / expected.rows.length : 1,
    precision: actual.rows.length ? matchedRows / actual.rows.length : (expected.rows.length ? 0 : 1),
    orderOk: ordered ? orderIsRight(expected, actual, pairs, matchOf, tolerance) : null,
    missingRows, extraRows, valueMismatches: mismatches, unitMismatch: paired === missingRows.length ? detectUnitMismatch(mismatches) : null,
  };
}

// ---- Scoring ----

/**
 * What a comparison earns. Pass: every expected column and row is there, nothing extra, in order. Surplus (extra columns or rows, nothing
 * missing) and "partly right" (half the rows or more, or only a label column missing) are partial. A missing number or a wrong number is a fail,
 * except that an answer which gives some of the expected numbers and gets all of them right is only incomplete: the expected result may carry
 * columns the question never asked for, such as a sort key or a difference next to a percentage.
 * @param {Comparison} comparison
 * @returns {{ verdict: Verdict, score: number }}
 */
export function gradeComparison(comparison) {
  const { missingColumns, missingNumeric, matchedNumeric, extraColumns, recall, precision, orderOk, unitMismatch, valueMismatches } = comparison;
  const fail = { verdict: /** @type {Verdict} */ ('fail'), score: SCORES.fail };
  const onlyIncomplete = matchedNumeric > 0 && recall === 1 && !valueMismatches.length;
  if (unitMismatch || (missingNumeric.length && !onlyIncomplete)) return fail;
  const inOrder = orderOk !== false;
  if (!missingColumns.length && recall === 1 && inOrder) {
    return precision === 1 && !extraColumns.length ? { verdict: 'pass', score: SCORES.pass } : { verdict: 'partial', score: SCORES.surplus };
  }
  return recall >= 0.5 ? { verdict: 'partial', score: SCORES.partial } : fail;
}

/**
 * Scores the answer to one question.
 * - A question the model cannot answer is passed only by saying so; asking back is partial; any answer is a fail.
 * - A question with accepted readings (alternative queries, or the category "ambiguous") is abstained when the assistant asks which one is meant.
 * - Otherwise the assistant's result is compared with every acceptable ground truth and the best comparison counts.
 * @param {{
 *   question: { kind: string, category?: string, ordered?: boolean, variantDax?: string[] },
 *   grounds: unknown[],
 *   answer: { status: AnswerStatus, result?: unknown, error?: string },
 *   relTol?: number, absTol?: number,
 * }} input grounds: the primary ground truth first, then the accepted alternatives
 * @returns {{ verdict: Verdict, score: number, comparison?: Comparison, groundIndex?: number }}
 */
export function scoreQuestion({ question, grounds, answer, relTol, absTol }) {
  const outcome = (/** @type {Verdict} */ verdict, /** @type {number} */ score) => ({ verdict, score });
  const { status } = answer;
  if (status === 'none') return outcome('error', 0);
  if (question.kind === 'unanswerable') {
    if (status === 'cannot_answer') return outcome('pass', SCORES.pass);
    return status === 'needs_clarification' ? outcome('partial', SCORES.partial) : outcome('fail', 0);
  }
  if (status === 'needs_clarification') {
    const readings = (question.variantDax?.length ?? 0) > 0 || question.category === 'ambiguous';
    return readings ? outcome('abstained', SCORES.abstained) : outcome('fail', 0);
  }
  if (status === 'cannot_answer') return outcome('fail', 0);
  if (answer.error || answer.result === undefined || answer.result === null || !grounds.length) return outcome('error', 0);
  let best;
  grounds.forEach((ground, groundIndex) => {
    const comparison = compareResults(ground, answer.result, { ordered: question.ordered === true, relTol, absTol });
    const grade = gradeComparison(comparison);
    const better = !best || grade.score > best.score || (grade.score === best.score && comparison.recall + comparison.precision > best.comparison.recall + best.comparison.precision);
    if (better) best = { ...grade, comparison, groundIndex };
  });
  return /** @type {{ verdict: Verdict, score: number, comparison: Comparison, groundIndex: number }} */ (best);
}

// ---- What a DAX query refers to ----

/**
 * Whether a query sorts its result. Only an ORDER BY clause does: TOPN picks rows without sorting them, and SUMMARIZECOLUMNS promises no order, so
 * the order of the rows of such a query is whatever the engine returned that time.
 * @param {string} dax
 */
export function hasOrderBy(dax) {
  const code = String(dax ?? '').replace(/\/\*[\s\S]*?\*\/|(?:--|\/\/)[^\n]*|"(?:[^"]|"")*"|'(?:[^']|'')*'|\[(?:[^\]]|\]\])*\]/g, ' ');
  return /\bORDER\s+BY\b/i.test(code);
}

const KEYWORDS = new Set(['evaluate', 'define', 'measure', 'column', 'table', 'var', 'return', 'order', 'by', 'asc', 'desc', 'start', 'at', 'true', 'false', 'in', 'not', 'and', 'or', 'null']);

/**
 * The query with comments and string literals blanked out, so that nothing inside them is read as a name. Quoted table names and bracketed names
 * are scanned too, so that a comment marker inside one of them is not taken for a comment. The engine ends a line comment only at a line feed (tried
 * with a bare carriage return, U+0085, U+2028, U+2029, a vertical tab and a form feed: the rest of the line stayed a comment), and this reads the
 * text after any of them as code: for a check that refuses what it finds, reading more is the cautious side.
 * @param {string} dax
 */
function stripLiterals(dax) {
  return dax.replace(/\/\*[\s\S]*?\*\/|(?:--|\/\/)[^\r\n\u0085\u2028\u2029]*|"(?:[^"]|"")*"|'(?:[^']|'')*'|\[(?:[^\]]|\]\])*\]/g, (token) => {
    if (token.startsWith('"')) return '""';
    return /^(?:\/\*|--|\/\/)/.test(token) ? ' ' : token;
  });
}

/**
 * The model objects a DAX query refers to, in lower case: tables (quoted, or an identifier next to a bracket or used on its own), columns as
 * `table[column]`, and measures as bare `[name]`. Measures the query defines itself (`DEFINE MEASURE`) are listed apart, and `labels` gives
 * each object with the spelling the query used.
 * @param {string} dax
 * @returns {{ tables: string[], columns: string[], measures: string[], local: string[], labels: Record<string, string> }}
 */
export function referencedObjects(dax) {
  const text = stripLiterals(String(dax ?? ''));
  const tables = new Set();
  const columns = new Set();
  const measures = new Set();
  /** @type {Record<string, string>} */
  const labels = {};
  const remember = (/** @type {string} */ key, /** @type {string} */ label) => { labels[key] ??= label; return key; };
  const fieldName = (/** @type {string} */ name) => name.replace(/\]\]/g, ']').trim();
  const variables = new Set([...text.matchAll(/\bVAR\s+([A-Za-z_]\w*)/gi)].map((match) => match[1].toLowerCase()));
  const bracket = /\[((?:[^\]]|\]\])+)\]/y;
  const token = /'((?:[^']|'')+)'|([A-Za-z_][\w.]*)|\[/g;
  for (let match = token.exec(text); match; match = token.exec(text)) {
    let table = '';
    let after = token.lastIndex;
    if (match[1] !== undefined) table = match[1].replace(/''/g, "'");
    else if (match[2] !== undefined) {
      const word = match[2].toLowerCase();
      if (text[after] !== '[' && (text[after] === '(' || KEYWORDS.has(word) || variables.has(word) || word.includes('.'))) continue;
      table = match[2];
    } else after = match.index;
    bracket.lastIndex = after;
    const inside = bracket.exec(text);
    if (table) tables.add(remember(table.toLowerCase(), table));
    if (!inside) continue;
    token.lastIndex = bracket.lastIndex;
    const name = fieldName(inside[1]);
    if (!table) measures.add(remember(`[${name.toLowerCase()}]`, `[${name}]`));
    else columns.add(remember(`${table.toLowerCase()}[${name.toLowerCase()}]`, `${table}[${name}]`));
  }
  const local = new Set();
  for (const match of text.matchAll(/\bMEASURE\s+('(?:[^']|'')+'|[A-Za-z_]\w*)\s*\[((?:[^\]]|\]\])+)\]\s*=/gi)) {
    const name = fieldName(match[2]).toLowerCase();
    local.add(`[${name}]`);
    columns.delete(`${match[1].replace(/^'|'$/g, '').replace(/''/g, "'").toLowerCase()}[${name}]`);
  }
  for (const name of local) measures.delete(name);
  return { tables: [...tables], columns: [...columns], measures: [...measures], local: [...local], labels };
}

/** Which of the hidden objects a query uses, by the names they have in the model. @param {ReturnType<typeof referencedObjects>} used @param {HiddenObjects} [hidden] */
export function hiddenUsed(used, hidden = {}) {
  const found = [];
  for (const name of hidden.tables ?? []) if (used.tables.includes(name.toLowerCase())) found.push(name);
  for (const name of hidden.columns ?? []) if (used.columns.includes(name.toLowerCase())) found.push(name);
  for (const name of hidden.measures ?? []) {
    const bare = /\[([^\]]*)\]$/.exec(name)?.[1]?.toLowerCase() ?? name.toLowerCase();
    if (used.measures.includes(`[${bare}]`) || used.columns.includes(name.toLowerCase())) found.push(name);
  }
  return found;
}

// ---- Why it went wrong ----

/** @param {string} text @param {number} limit */
const clip = (text, limit) => (text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text);
/** @param {unknown} error */
const shortError = (error) => clip(String(error ?? '').replace(/\s+/g, ' ').trim(), 140);
/** @param {string[]} names */
const listNames = (names) => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;
/** @param {number} count @param {string} word */
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** What the comparison found wrong, in a sentence. @param {Comparison} c */
function describeComparison(c) {
  if (c.unitMismatch) {
    const [first] = c.valueMismatches;
    const direction = c.unitMismatch.factor === 100 ? '100 times too large' : '100 times too small';
    return `The numbers are ${direction} (${formatCell(first.actual)} instead of ${formatCell(first.expected)}): a percentage was given where a fraction is expected, or the other way round.`;
  }
  const parts = [];
  if (c.missingColumns.length) {
    const rightSoFar = c.matchedNumeric > 0 && c.recall === 1 && !c.valueMismatches.length;
    parts.push(`The answer has no ${listNames(c.missingColumns)} column.${rightSoFar ? ' What it does show is right.' : ''}`);
  }
  if (c.valueMismatches.length) {
    const [first] = c.valueMismatches;
    const others = c.valueMismatches.length > 1 ? ` (and ${plural(c.valueMismatches.length - 1, 'other difference')})` : '';
    const close = typeof first.expected === 'number' && typeof first.actual === 'number' && first.expected !== 0 && Math.abs(first.actual - first.expected) / Math.abs(first.expected) < 0.01;
    parts.push(`${first.row ? `For ${first.row}, ` : ''}${first.column} is ${formatCell(first.actual)} where ${formatCell(first.expected)} was expected${others}.${close ? ' The difference is small and may come from rounding.' : ''}`);
  } else {
    if (c.missingRows.length) parts.push(`${c.missingRows.length} of ${plural(c.expectedRows, 'expected row')} ${c.missingRows.length === 1 ? 'is' : 'are'} missing.`);
    if (c.extraRows.length) parts.push(`${plural(c.extraRows.length, 'row')} came back that ${c.extraRows.length === 1 ? 'was' : 'were'} not asked for.`);
  }
  if (c.orderOk === false) parts.push('The rows are in a different order than expected.');
  if (!parts.length && c.extraColumns.length) parts.push(`The answer is right but also includes ${listNames(c.extraColumns)}, which was not asked for.`);
  return parts.join(' ');
}

/** The tags a comparison earns. @param {Comparison} c */
function comparisonTags(c) {
  const tags = [];
  if (c.missingColumns.length) tags.push('missing-columns');
  if (c.unitMismatch) tags.push('unit-mismatch');
  else if (c.valueMismatches.length || c.orderOk === false) tags.push('value-mismatch');
  if (c.recall < 1 && !c.valueMismatches.length) tags.push('missing-rows');
  if (c.extraRows.length && c.recall === 1) tags.push('extra-rows');
  return tags;
}

/** What the assistant says when it chose the period itself: a default, or a window counted back from the latest date. */
const CHOSE_PERIOD = /\bdefault\b|\b(?:last|past|previous|trailing)[\s-]+\d+[\s-]+(?:day|week|month|quarter|year)s?\b/i;

/**
 * Says why an answer was graded the way it was: the tags the page shows, a plain sentence, and the changes that would most likely help, each with
 * the place where it is made. A question that names no period (`periodUnnamed`) is answered for the period the assistant chose, which may not be the one
 * the expected answer covers.
 * @param {{
 *   question: { kind: string, category?: string },
 *   verdict: Verdict, status: AnswerStatus, comparison?: Comparison, error?: string,
 *   referenceDax?: string, evaluatorDax?: string, hidden?: HiddenObjects, periodUnnamed?: boolean, assumptions?: string,
 * }} input
 * @returns {{ tags: string[], hint: string, fix: { route: Route, text: string }[] }}
 */
export function diagnose({ question, verdict, status, comparison, error, referenceDax = '', evaluatorDax = '', hidden, periodUnnamed = false, assumptions = '' }) {
  if (verdict === 'pass') return { tags: [], hint: 'The answer matches the expected result.', fix: [] };
  if (verdict === 'abstained') {
    return { tags: ['needs-clarification'], hint: 'The assistant asked which reading was meant. The question has more than one reasonable meaning, so asking is acceptable.', fix: [] };
  }
  /** @type {Set<string>} */
  const tags = new Set();
  /** @type {{ route: Route, text: string }[]} */
  const fix = [];
  const advise = (/** @type {Route} */ route, /** @type {string} */ text) => { if (!fix.some((entry) => entry.text === text)) fix.push({ route, text }); };
  const unanswerable = question.kind === 'unanswerable';
  let hint = '';

  if (status === 'none') {
    tags.add('no-answer');
    hint = 'The assistant did not give an answer, for example because it ran out of time.';
    advise('process', 'Run this question again; if it keeps happening, check the status of the Foundry service.');
  } else if (unanswerable) {
    if (status === 'needs_clarification') {
      tags.add('needs-clarification');
      hint = 'The assistant asked a question instead of saying that the model does not have this information.';
    } else {
      tags.add('hallucinated');
      if (error) tags.add('dax-error');
      hint = 'The model does not contain this information, but the assistant answered anyway.';
    }
    advise('user-config', 'Add an AI instruction: when the model does not have the data, say so instead of guessing.');
  } else if (status === 'cannot_answer') {
    tags.add('no-answer');
    hint = 'The assistant said it could not answer, but the model has the data.';
    advise('user-config', 'Add synonyms for the business terms in this question, so the assistant finds the matching fields.');
  } else if (status === 'needs_clarification') {
    tags.add('needs-clarification');
    hint = 'The assistant asked a question instead of answering.';
    advise('user-config', 'Add an AI instruction that says which reading to use by default, so the assistant does not need to ask.');
  } else if (error) {
    tags.add('dax-error');
    hint = `The assistant's query did not run: ${shortError(error)}`;
    advise('agent-editable', 'Add clear descriptions to the columns and measures this question needs, so the assistant picks the right names.');
  } else if (!comparison) {
    tags.add('no-answer');
    hint = 'The assistant did not return a result.';
  } else {
    for (const tag of comparisonTags(comparison)) tags.add(tag);
    hint = describeComparison(comparison);
  }

  // A question that names no period is answered for the period the assistant chose: when the numbers differ, that is the first thing to look at.
  if (periodUnnamed && status === 'answered' && !error && comparison && (comparison.valueMismatches.length || comparison.recall < 1 || comparison.precision < 1) && CHOSE_PERIOD.test(assumptions)) {
    hint = `${hint} The question names no period and the assistant says it chose one itself, so the expected answer may cover a different period.`;
    advise('process', 'Name the period in the question, or write its reference query for the period the AI instructions set by default.');
  }

  const wanted = referencedObjects(referenceDax);
  /** @param {string} name */
  const bareMeasure = (name) => `[${(/\[([^\]]*)\]$/.exec(name)?.[1] ?? name).toLowerCase()}]`;
  const hiddenMeasures = new Set((hidden?.measures ?? []).map(bareMeasure));
  if (!unanswerable && comparison && status === 'answered' && !error && evaluatorDax) {
    const used = referencedObjects(evaluatorDax);
    // A measure the schema hides could not have been chosen: that is the finding, and routing or describing it would not help yet.
    const skipped = wanted.measures.filter((measure) => !used.measures.includes(measure) && !used.local.includes(measure) && !hiddenMeasures.has(measure));
    if (skipped.length) {
      tags.add('different-measure');
      const names = listNames(skipped.map((measure) => wanted.labels[measure] ?? measure));
      advise('user-config', `Add an AI instruction or a synonym that routes this kind of question to ${names}.`);
      advise('agent-editable', `Improve the description of ${names} so the assistant can tell when to use it.`);
    }
  }
  const hiddenNames = unanswerable ? [] : hiddenUsed(wanted, hidden);
  if (hiddenNames.length) {
    tags.add('hidden-from-ai');
    advise('user-config', `Include ${listNames(hiddenNames)} in the AI data schema (Prep data for AI): the assistant cannot use what the schema leaves out.`);
    hint = `The expected answer needs ${listNames(hiddenNames)}, which the AI data schema hides from the assistant. ${hint}`.trim();
  }
  if (tags.has('unit-mismatch')) {
    advise('agent-editable', 'Say in the measure description whether it is a fraction or a percentage, and set its format string.');
    advise('user-config', 'Add an AI instruction that says which unit the measure uses.');
  }
  if (tags.has('missing-rows') || tags.has('extra-rows') || tags.has('value-mismatch')) {
    advise('user-config', 'Add an AI instruction for the default filter, period and definition this kind of question assumes.');
  }
  if (tags.has('missing-columns')) advise('user-config', 'Add an AI instruction that says which columns an answer of this kind should show.');
  return { tags: [...tags], hint: clip(hint || 'The answer does not match the expected result.', MAX_HINT), fix: fix.slice(0, MAX_FIX) };
}

// ---- The run ----

/** @param {number} value */
const round3 = (value) => Math.round(value * 1000) / 1000;

/** @typedef {Map<string, { total: number, passed: number }>} Tallies */

/**
 * The score of a run: the confidence (difficulty-weighted average of the scores), the weighted share of passed questions, how the verdicts split
 * and how each difficulty, category and subject area did.
 * @param {{ difficulty: string, category: string, area?: string, verdict: string, score: number }[]} items one entry per question that was run
 */
export function summarizeRun(items) {
  const counts = { pass: 0, partial: 0, fail: 0, error: 0, abstained: 0 };
  // Maps, because the names of subject areas come from the model (a display folder or a table): a folder called `__proto__` or `constructor` is a name like any other.
  /** @type {Tallies} */
  const byDifficulty = new Map();
  /** @type {Tallies} */
  const byCategory = new Map();
  /** @type {Tallies} */
  const byArea = new Map();
  let weighted = 0;
  let weights = 0;
  let passedWeight = 0;
  for (const item of items) {
    const weight = /** @type {Record<string, number>} */ (WEIGHTS)[item.difficulty] ?? 1;
    const passed = item.verdict === 'pass';
    weighted += weight * item.score;
    weights += weight;
    if (passed) passedWeight += weight;
    if (item.verdict in counts) counts[/** @type {keyof typeof counts} */ (item.verdict)] += 1;
    // A question that no subject area owns (it names no measure or table, or the model cannot answer it) is not counted in any area.
    for (const [group, key] of /** @type {[Tallies, string][]} */ ([[byDifficulty, item.difficulty], [byCategory, item.category], [byArea, item.area ?? '']])) {
      if (!key) continue;
      const entry = group.get(key) ?? { total: 0, passed: 0 };
      group.set(key, entry);
      entry.total += 1;
      if (passed) entry.passed += 1;
    }
  }
  const confidence = weights ? round3(weighted / weights) : 0;
  const label = confidence >= HIGH_CONFIDENCE ? 'high' : confidence >= MEDIUM_CONFIDENCE ? 'medium' : 'low';
  return {
    total: items.length, confidence, passRate: weights ? round3(passedWeight / weights) : 0, label: /** @type {'high' | 'medium' | 'low'} */ (label),
    passed: counts.pass, counts, byDifficulty: Object.fromEntries(byDifficulty), byCategory: Object.fromEntries(byCategory), byArea: Object.fromEntries(byArea),
  };
}
