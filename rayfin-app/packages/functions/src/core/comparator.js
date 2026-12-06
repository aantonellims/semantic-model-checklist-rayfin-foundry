import { cleanColumnName, formatCell } from './questions.js';

/**
 * The deterministic grader of the evaluation: it compares what the assistant's query returned with the frozen ground truth and says whether the
 * answer is right, partly right or wrong, and why. No model is involved, so the same inputs always give the same verdict.
 * Pure JavaScript with no dependency.
 */

export const DEFAULT_REL_TOL = 1e-6;
export const DEFAULT_ABS_TOL = 1e-9;
/** How a difficulty counts in the confidence: a complex question is worth three simple ones. */
export const WEIGHTS = { simple: 1, medium: 2, complex: 3, 'very-complex': 4 };
export const HIGH_CONFIDENCE = 0.8;
export const MEDIUM_CONFIDENCE = 0.6;
/**
 * The share of the weight of the questions of a run that has to be scored for its confidence to stand. What is missing is mostly the hardest questions (Power BI
 * stops answering during a run), so a count of questions would not say how much of the run is missing: with this share, even a model that failed every question
 * that was not scored would still have earned 80 %, the line of a high confidence, from a run that was perfect where it could be scored.
 */
export const MIN_SCORED_WEIGHT = 0.8;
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
 * @typedef {{ row: string, column: string, expected: unknown, actual: unknown, wrongNumber?: boolean }} ValueMismatch
 * @typedef {{
 *   mapping: Mapped[], columnCoverage: number, missingColumns: string[], missingNumeric: string[], matchedNumeric: number, extraColumns: string[], ambiguousExtras: boolean,
 *   expectedRows: number, actualRows: number, matchedRows: number, recall: number, precision: number, orderOk: boolean | null,
 *   missingRows: number[], extraRows: number[], valueMismatches: ValueMismatch[], unitMismatch: { factor: number } | null, scaledThroughout: boolean, reshaped: boolean,
 *   relabelled: string, untiedRows: number, stated?: Stated, topN?: number, contradicted?: { value: number, percent: boolean },
 * }} Comparison
 * @typedef {{ kind: 'difference' | 'relative' | 'percentage', figures: number[], value: number, inText: boolean }} Stated
 * @typedef {'answered' | 'needs_clarification' | 'cannot_answer' | 'none'} AnswerStatus
 * @typedef {'pass' | 'partial' | 'fail' | 'error' | 'abstained'} Verdict
 * @typedef {'agent-editable' | 'user-config' | 'desktop-config' | 'data-agent' | 'service-only' | 'process'} Route
 * @typedef {{ tables?: string[], columns?: string[], measures?: string[] }} HiddenObjects
 */

// ---- Normalising a result ----

const NUMERIC_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
/** Codes such as 007 are text, not numbers: reading them as 7 would make different codes equal. */
const LEADING_ZERO_CODE = /^[+-]?0\d/;
/** A number holds 15 digits exactly: a longer whole number is an identifier, and two of them that differ in the last digit must stay different. */
const LONG_INTEGER = /^[+-]?\d{16,}$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;
const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_WORD = `(${[...MONTH_NAMES, ...MONTH_NAMES.map((name) => name.slice(0, 3)), 'sept'].join('|')})\\.?`;
const MONTH_YEAR = new RegExp(`^${MONTH_WORD}[\\s,-]+(\\d{4})$`, 'i');
const YEAR_MONTH = new RegExp(`^(\\d{4})[\\s,-]+${MONTH_WORD}$`, 'i');

/** A month written out ("March 2026", "Mar-2026", "2026 March") is the month "2026-03", the way a calendar column often writes it: the same month in another notation is the same answer. @param {string} text */
function canonicalMonth(text) {
  const forward = MONTH_YEAR.exec(text);
  const backward = forward ? null : YEAR_MONTH.exec(text);
  const [name, year] = forward ? [forward[1], forward[2]] : backward ? [backward[2], backward[1]] : [];
  if (!name || !year) return null;
  const index = MONTH_NAMES.findIndex((full) => full.slice(0, 3) === name.toLowerCase().slice(0, 3));
  return index < 0 ? null : `${year}-${String(index + 1).padStart(2, '0')}`;
}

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
 * A cell as it is compared: blank and empty text are null, a numeric string is the number, a midnight date-time is the date, a month written out is
 * its year and month, a boolean is "true" or "false", and any other text is trimmed and case-folded.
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
  return date ? canonicalDate(date) : canonicalMonth(text) ?? folded;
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
    // The same row (every label of it is the one expected) with another number: a wrong number, not a row that is missing.
    const labels = pairs.filter((pair) => !expected.numeric[pair.e]);
    const sameLabels = labels.length > 0 && labels.every((pair) => cellsEqual(expected.rows[e][pair.e], actual.rows[best][pair.a], tolerance));
    for (const pair of pairs) {
      if (cellsEqual(expected.rows[e][pair.e], actual.rows[best][pair.a], tolerance)) continue;
      mismatches.push({
        row: labelColumn === undefined ? '' : formatCell(expected.display[e][labelColumn]), column: cleanColumnName(expected.columns[pair.e]),
        expected: expected.display[e][pair.e], actual: actual.display[best][pair.a], wrongNumber: sameLabels && expected.numeric[pair.e],
      });
    }
  }
  // `complete` says that every difference is listed: a unit mismatch is only claimed for a list that is whole.
  return { mismatches: mismatches.slice(0, MAX_LISTED * 5), paired, complete: mismatches.length <= MAX_LISTED * 5 };
}

/** Whether every wrong number is the right one times 100 (or divided by 100), and nothing else is wrong. A number written as text counts as a number. @param {ValueMismatch[]} mismatches */
function detectUnitMismatch(mismatches) {
  if (!mismatches.length) return null;
  /** @type {number | undefined} */
  let factor;
  for (const mismatch of mismatches) {
    const expected = normalizeCell(mismatch.expected);
    const actual = normalizeCell(mismatch.actual);
    if (typeof expected !== 'number' || typeof actual !== 'number' || expected === 0 || actual === 0) return null;
    const ratio = actual / expected;
    const found = [100, 0.01].find((candidate) => Math.abs(ratio / candidate - 1) <= RATIO_TOLERANCE);
    if (found === undefined || (factor !== undefined && factor !== found)) return null;
    factor = found;
  }
  return factor === undefined ? null : { factor };
}

/** Numbers that a chance match is unlikely for: a figure with decimals, a whole number of a thousand or more, or three different values that are not all small. @param {Normalized} result @param {number} index */
function isDistinctive(result, index) {
  const values = result.rows.map((row) => row[index]).filter((cell) => typeof cell === 'number').map(Number);
  if (values.some((value) => !Number.isInteger(value) || Math.abs(value) >= 1000)) return true;
  return values.length >= 3 && new Set(values).size >= 3 && Math.max(...values.map(Math.abs)) >= 100;
}

/**
 * Whether `long` holds the figures of `wide` in another layout: `wide` is one row with a column for each period or category ("Margin 2024", "Margin 2025"),
 * and `long` is a row for each of them, with the figure next to what it is about (2024, 0.31). Every figure of the one row must be found in its own row of the
 * other result, with a label that the header of its column says; so a coincidence of numbers is not enough, and nothing is claimed for a result with
 * another number of rows.
 * @param {Normalized} wide @param {Normalized} long @param {Tolerance} tolerance
 */
function isLaidOutAs(wide, long, tolerance) {
  const width = wide.columns.length;
  if (wide.rows.length !== 1 || width < 2 || long.rows.length !== width || !wide.rows[0].every((cell) => typeof cell === 'number')) return false;
  const taken = new Set();
  return wide.columns.every((header, column) => {
    const words = headerWords(header);
    const figure = wide.rows[0][column];
    const row = long.rows.findIndex((cells, index) => !taken.has(index) && cells.some((cell, value) => {
      if (typeof cell !== 'number' || !cellsEqual(cell, figure, tolerance)) return false;
      return cells.some((label, at) => {
        if (at === value || label === null || (typeof label === 'number' && !Number.isInteger(label))) return false;
        const tokens = String(label).match(/[\p{L}\p{N}]+/gu) ?? [];
        return tokens.length > 0 && tokens.every((token) => words.has(token));
      });
    }));
    if (row < 0) return false;
    taken.add(row);
    return true;
  });
}

// ---- One label written another way ----

/** How two label cells are written as one ("2024" and "Q1" as "2024 Q1"). */
const LABEL_JOINS = [' ', '-', ' - ', '/', ''];
/** A cell of a label as it is written. @param {unknown} value */
const labelText = (value) => (value === null || value === undefined ? '' : String(value).trim());

/**
 * Rebuilds `source` with columns `drop` replaced by one column, `header`, whose cells are `cells` (written as `shown`).
 * @param {Normalized} source @param {number[]} drop @param {string} header @param {Cell[]} cells @param {string[]} shown
 * @returns {Normalized}
 */
function withLabelColumn(source, drop, header, cells, shown) {
  const keep = (/** @type {any[]} */ row) => row.filter((_, index) => !drop.includes(index));
  return {
    normalized: true, columns: [...keep(source.columns), header], rows: source.rows.map((row, at) => [...keep(row), cells[at]]),
    display: source.display.map((row, at) => [...keep(row), shown[at]]), numeric: [...keep(source.numeric), false], rowCount: source.rowCount, truncated: source.truncated,
  };
}

/**
 * One label column of `target` that `source` writes as two ("2024 Q1" against a year and a quarter side by side): when each row of two columns of `source` that nothing
 * paired, joined in either order with a space, a hyphen, a slash or nothing, gives exactly the values of a label column of `target` that nothing paired, `source` is
 * rebuilt with the two columns as that one. Same label, other layout.
 * @param {Normalized} target @param {Normalized} source @param {Set<number>} targetPaired @param {Set<number>} sourcePaired @param {Tolerance} tolerance
 * @returns {{ result: Normalized, parts: [string, string], whole: string } | null}
 */
function joinedLabel(target, source, targetPaired, sourcePaired, tolerance) {
  if (source.rows.length < 1 || source.rows.length !== target.rows.length) return null;
  const free = source.columns.map((_, index) => index).filter((index) => !sourcePaired.has(index));
  for (let t = 0; t < target.columns.length; t++) {
    if (targetPaired.has(t) || target.numeric[t]) continue;
    const wanted = sortedColumn(target.rows, t);
    for (const i of free) {
      for (const j of free) {
        if (i === j) continue;
        for (const join of LABEL_JOINS) {
          const shown = source.display.map((row) => `${labelText(row[i])}${join}${labelText(row[j])}`);
          const cells = shown.map(normalizeCell);
          if (!containsAll(wanted, [...cells].sort(compareCells), tolerance)) continue;
          return { result: withLabelColumn(source, [i, j], target.columns[t], cells, shown), parts: [cleanColumnName(source.columns[i]), cleanColumnName(source.columns[j])], whole: cleanColumnName(target.columns[t]) };
        }
      }
    }
  }
  return null;
}

/** A part that labels may leave unsaid when the question fixes it: a year, or a fiscal year. */
const FIXED_PART = /^(?:fy\s?)?(?:19|20)\d{2}$/i;

/** The year that every label shares at its start or its end ("2025" in "2025 Q1" and "2025 Q2"), up to a space, a hyphen or a slash. @param {string[]} labels */
function sharedPart(labels) {
  if (labels.length < 2) return null;
  let prefix = labels[0];
  let suffix = labels[0];
  for (const label of labels) {
    while (!label.startsWith(prefix)) prefix = prefix.slice(0, -1);
    while (!label.endsWith(suffix)) suffix = suffix.slice(1);
  }
  const start = /^(.*[\s\-/])/.exec(prefix)?.[1] ?? '';
  const end = /([\s\-/].*)$/.exec(suffix)?.[1] ?? '';
  const year = (/** @type {string} */ part) => FIXED_PART.test(part.replace(/^[\s\-/]+|[\s\-/]+$/g, ''));
  if (year(start) && labels.every((label) => label.length > start.length)) return { cut: (/** @type {string} */ label) => label.slice(start.length), part: start.trim() };
  if (year(end) && labels.every((label) => label.length > end.length)) return { cut: (/** @type {string} */ label) => label.slice(0, -end.length), part: end.trim() };
  return null;
}

/**
 * A label column of `target` whose every value carries the same year ("2025 Q1" ... "2025 Q4": the period the question fixes), against a label column of
 * `source` that holds the rest ("Q1" ... "Q4"): `target` is rebuilt without the year. Same label, the part that cannot vary left unsaid.
 * @param {Normalized} target @param {Normalized} source @param {Set<number>} targetPaired @param {Set<number>} sourcePaired @param {Tolerance} tolerance
 * @returns {{ result: Normalized, label: string, whole: string, year: string } | null}
 */
function trimmedLabel(target, source, targetPaired, sourcePaired, tolerance) {
  if (target.rows.length < 2 || source.rows.length !== target.rows.length) return null;
  const free = source.columns.map((_, index) => index).filter((index) => !sourcePaired.has(index) && !source.numeric[index]);
  for (let t = 0; t < target.columns.length; t++) {
    if (targetPaired.has(t) || target.numeric[t]) continue;
    const labels = target.display.map((row) => labelText(row[t]));
    const shared = sharedPart(labels);
    if (!shared) continue;
    const shown = labels.map(shared.cut).map((label) => label.trim());
    const cells = shown.map(normalizeCell);
    const sorted = [...cells].sort(compareCells);
    const s = free.find((index) => containsAll(sorted, sortedColumn(source.rows, index), tolerance));
    if (s === undefined) continue;
    return { result: withLabelColumn(target, [t], target.columns[t], cells, shown), label: cleanColumnName(source.columns[s]), whole: cleanColumnName(target.columns[t]), year: shared.part };
  }
  return null;
}

/**
 * Compares what was expected with what the assistant's query returned. Columns are paired first; then the rows are matched on the paired columns
 * (one to one, numbers within the tolerance). Extra columns and extra rows are reported but not held against recall. The same figures laid out in rows
 * where the expected result has columns, or the other way round, are the same answer (`reshaped`), and so is a label written another way (`relabelled`):
 * in two columns where the other result has one ("2024" and "Q1" for "2024 Q1"), or without the year that every row of the other shares ("Q1" for
 * "2025 Q1", the year the question fixes).
 * @param {unknown} expectedInput a result as `normalizeResult` accepts it
 * @param {unknown} actualInput
 * @param {{ ordered?: boolean, relTol?: number, absTol?: number, relabelled?: string }} [options]
 * @returns {Comparison}
 */
export function compareResults(expectedInput, actualInput, { ordered = false, relTol = DEFAULT_REL_TOL, absTol = DEFAULT_ABS_TOL, relabelled = '' } = {}) {
  const expected = normalizeResult(expectedInput);
  const actual = normalizeResult(actualInput);
  const tolerance = { relTol, absTol };
  if (isLaidOutAs(expected, actual, tolerance) || isLaidOutAs(actual, expected, tolerance)) return { ...compareResults(expected, expected, { ordered: false, relTol, absTol }), reshaped: true };
  const pairs = mapColumns(expected, actual, tolerance);
  if (!relabelled) {
    // Once, so that a label is rewritten at most one way.
    const pairedExpected = new Set(pairs.map(({ e }) => e));
    const pairedActual = new Set(pairs.map(({ a }) => a));
    const again = (/** @type {Normalized} */ e, /** @type {Normalized} */ a, /** @type {string} */ note) => compareResults(e, a, { ordered, relTol, absTol, relabelled: note });
    const twoInAnswer = joinedLabel(expected, actual, pairedExpected, pairedActual, tolerance);
    if (twoInAnswer) return again(expected, twoInAnswer.result, `It shows ${twoInAnswer.parts[0]} and ${twoInAnswer.parts[1]} in two columns where the expected result has ${twoInAnswer.whole}: the same label.`);
    const oneInAnswer = joinedLabel(actual, expected, pairedActual, pairedExpected, tolerance);
    if (oneInAnswer) return again(oneInAnswer.result, actual, `It shows ${oneInAnswer.whole} in one column where the expected result has ${oneInAnswer.parts[0]} and ${oneInAnswer.parts[1]}: the same label.`);
    const yearLeftOut = trimmedLabel(expected, actual, pairedExpected, pairedActual, tolerance);
    if (yearLeftOut) return again(yearLeftOut.result, actual, `It names each ${yearLeftOut.label} without the year that every row of the expected result shares (${yearLeftOut.year}): the same label.`);
    const yearAdded = trimmedLabel(actual, expected, pairedActual, pairedExpected, tolerance);
    if (yearAdded) return again(expected, yearAdded.result, `It names each ${yearAdded.whole} with the year that the expected result leaves out (${yearAdded.year}): the same label.`);
  }
  const matchOf = matchRows(expected, actual, pairs, tolerance);
  const usedActual = new Set(matchOf.filter((index) => index >= 0));
  const missingRows = matchOf.map((a, e) => (a < 0 ? e : -1)).filter((e) => e >= 0);
  const extraRows = actual.rows.map((_, a) => a).filter((a) => !usedActual.has(a));
  const matchedRows = usedActual.size;
  const mappedExpected = new Set(pairs.map(({ e }) => e));
  const mappedActual = new Set(pairs.map(({ a }) => a));
  const missingIndexes = expected.columns.map((_, e) => e).filter((e) => !mappedExpected.has(e));
  const { mismatches, paired, complete } = findMismatches(expected, actual, pairs, missingRows, extraRows, tolerance);
  // A unit mismatch is only claimed when every row that is not right is the scaled form of an expected row: no row came back that nothing expected.
  const unitMismatch = complete && paired === missingRows.length && extraRows.length === paired ? detectUnitMismatch(mismatches) : null;
  // Whether the scaled columns are scaled in every row: a row that matched without the scale (a zero has none) means that the answer mixes the two units.
  const scaledColumns = new Set(mismatches.map((mismatch) => mismatch.column));
  const scaledIndexes = pairs.filter(({ e }) => scaledColumns.has(cleanColumnName(expected.columns[e]))).map(({ e }) => e);
  const scaledThroughout = !!unitMismatch && matchOf.every((a, e) => a < 0 || scaledIndexes.every((index) => Number(expected.rows[e][index]) === 0));
  // A number that was matched only by its value, without a word of its name in common with the column it was found in, may have been found in the wrong column when the
  // answer has another number column next to it: a small whole number is too common to tell, so such an answer is not told apart from one that has a column too many.
  const sharesWords = (/** @type {number} */ e, /** @type {number} */ a) => { const wanted = headerWords(expected.columns[e]); return [...headerWords(actual.columns[a])].some((word) => wanted.has(word)); };
  const ambiguousExtras = actual.columns.some((_, a) => !mappedActual.has(a) && actual.numeric[a])
    && pairs.some(({ e, a, by }) => by !== 'header' && expected.numeric[e] && !isDistinctive(expected, e) && !sharesWords(e, a));
  // The rows that differ other than by a tie: a missing row that no extra row ties with (the same numbers), and an extra row that ties with no expected row.
  // In a ranking, rows that tie at its edge may take each other's place, so they are no difference.
  const numericPairs = pairs.filter(({ e }) => expected.numeric[e]);
  const ties = (/** @type {Cell[]} */ wanted, /** @type {Cell[]} */ got) => numericPairs.length > 0 && numericPairs.every(({ e, a }) => cellsEqual(wanted[e], got[a], tolerance));
  const untiedRows = missingRows.filter((e) => !extraRows.some((a) => ties(expected.rows[e], actual.rows[a]))).length
    + extraRows.filter((a) => !expected.rows.some((row) => ties(row, actual.rows[a]))).length;
  return {
    mapping: pairs.map(({ e, a, by }) => ({ expected: cleanColumnName(expected.columns[e]), actual: cleanColumnName(actual.columns[a]), by })),
    columnCoverage: expected.columns.length ? pairs.length / expected.columns.length : 1,
    missingColumns: missingIndexes.map((e) => cleanColumnName(expected.columns[e])),
    missingNumeric: missingIndexes.filter((e) => expected.numeric[e]).map((e) => cleanColumnName(expected.columns[e])),
    matchedNumeric: pairs.filter(({ e }) => expected.numeric[e]).length,
    extraColumns: actual.columns.filter((_, a) => !mappedActual.has(a)).map(cleanColumnName),
    ambiguousExtras,
    expectedRows: expected.rows.length, actualRows: actual.rows.length, matchedRows,
    recall: expected.rows.length ? matchedRows / expected.rows.length : 1,
    precision: actual.rows.length ? matchedRows / actual.rows.length : (expected.rows.length ? 0 : 1),
    orderOk: ordered ? orderIsRight(expected, actual, pairs, matchOf, tolerance) : null,
    missingRows, extraRows, valueMismatches: mismatches, unitMismatch, scaledThroughout, reshaped: false, relabelled, untiedRows,
  };
}

// ---- Scoring ----

/**
 * What a comparison earns. Pass: every expected column and row is there, in order, with no row that was not asked for; a column that was not asked
 * for (the entity the question names, the two years next to their difference) does no harm and is only noted, unless it is a number column next to a
 * number that could have come from it (`ambiguousExtras`). Surplus rows and "partly right" (half the rows or more, or only a label column missing)
 * are partial. A number that is right up to a factor of 100 is partial too, when nothing else is missing: the answer is right and the unit is what the
 * model leaves unsaid; but when the question asks for a percentage (`asksPercentage`), a figure that is 100 times the fraction that the model holds is
 * the percentage that was asked for, and passes. A missing number or a wrong number is a fail, except that an answer which gives some of the expected
 * numbers and gets all of them right is only incomplete: the expected result may carry columns the question never asked for, such as a sort key or a
 * difference next to a percentage. A number that came back for a row that is there (its labels are the expected ones) and is not the expected number is a
 * wrong number, and fails whatever else is right. A question that asks for a ranking of a given size (`topN`: "which 5 products sold the most") fails
 * unless its list is the expected one, where only rows that tie may take each other's place, in order when the order is asked; then it passes.
 * @param {Comparison} comparison
 * @param {{ asksPercentage?: boolean, topN?: number }} [options]
 * @returns {{ verdict: Verdict, score: number }}
 */
export function gradeComparison(comparison, { asksPercentage = false, topN = 0 } = {}) {
  const { missingColumns, missingNumeric, matchedNumeric, ambiguousExtras, recall, precision, orderOk, unitMismatch, scaledThroughout, valueMismatches } = comparison;
  const fail = { verdict: /** @type {Verdict} */ ('fail'), score: SCORES.fail };
  const onlyIncomplete = matchedNumeric > 0 && recall === 1 && !valueMismatches.length;
  if (missingNumeric.length && !onlyIncomplete) return fail;
  if (unitMismatch) {
    const asked = asksPercentage && unitMismatch.factor === 100 && scaledThroughout && !missingColumns.length && orderOk !== false;
    return asked ? { verdict: 'pass', score: SCORES.pass } : { verdict: 'partial', score: SCORES.partial };
  }
  if (valueMismatches.some((mismatch) => mismatch.wrongNumber)) return fail;
  const inOrder = orderOk !== false;
  if (topN > 0) {
    if (comparison.untiedRows || !inOrder || missingColumns.length) return fail;
    return ambiguousExtras ? { verdict: 'partial', score: SCORES.surplus } : { verdict: 'pass', score: SCORES.pass };
  }
  if (!missingColumns.length && recall === 1 && inOrder) {
    return precision === 1 && !ambiguousExtras ? { verdict: 'pass', score: SCORES.pass } : { verdict: 'partial', score: SCORES.surplus };
  }
  return recall >= 0.5 ? { verdict: 'partial', score: SCORES.partial } : fail;
}

/** How many a word or a numeral names. */
const COUNT_WORDS = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20 };
const RANKING_WORDS = /\b(?:top|bottom|most|least|highest|lowest|largest|smallest|biggest|best|worst|leading)\b/i;
const ASKED_COUNT = /\b(?:top|bottom|first|last|which|what|the|list|name|show)\s+(\d{1,3}|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty)\b(?!\s*(?:%|percent|per cent))/i;

/**
 * The size of the ranking a question asks for ("Which 5 products sold the most units?", "the top ten brands"), or 0 when it asks for none: then the members of
 * its answer are graded as any breakdown is.
 * @param {{ text?: string, category?: string }} question
 */
export function askedCount(question) {
  const text = String(question.text ?? '');
  if (question.category !== 'ranking' && !RANKING_WORDS.test(text)) return 0;
  const match = ASKED_COUNT.exec(text);
  if (!match) return 0;
  const count = /^\d+$/.test(match[1]) ? Number(match[1]) : COUNT_WORDS[/** @type {keyof typeof COUNT_WORDS} */ (match[1].toLowerCase())];
  return count > 0 ? count : 0;
}

// ---- What the answer's text states ----

/**
 * The numbers written in a text: their size, the decimals shown, whether a percent sign follows, a sign written next to them, and where they are. A number
 * inside a word ("Q2", "FY2025", "10k") is not one, so that a label is never read as a figure.
 * @param {string} text
 */
function writtenNumbers(text) {
  /** @type {{ value: number, decimals: number, percent: boolean, sign: number, at: number, end: number }[]} */
  const found = [];
  const pattern = /(?<![\p{L}\p{N}.,])([-\u2212\u2013+]?)(\d{1,3}(?:[,\u00a0\u202f]\d{3})+|\d+)(?:\.(\d+))?(?![\p{L}\p{N}])\s*(%|percent\b|per cent\b)?/giu;
  for (const match of String(text ?? '').matchAll(pattern)) {
    const value = Number(`${match[2].replace(/[,\u00a0\u202f]/g, '')}${match[3] ? `.${match[3]}` : ''}`);
    if (!Number.isFinite(value)) continue;
    const at = match.index ?? 0;
    found.push({ value, decimals: match[3]?.length ?? 0, percent: !!match[4], sign: match[1] === '+' ? 1 : match[1] ? -1 : 0, at, end: at + match[0].length });
  }
  return found;
}

const FALLS = /\b(?:decreas\w*|declin\w*|fell|fall(?:s|ing)?|drop\w*|down|lower\w*|less|fewer|shr[iau]nk\w*|lost|los(?:s|ing)|reduc\w*|negative)\b/gi;
const RISES = /\b(?:increas\w*|rose|ris(?:e|es|ing)|grew|grow\w*|up|higher|more|gain\w*|positive|added)\b/gi;

/**
 * Which way a text says a number moved: the sign written next to it, else the last word of direction before it in its sentence ("a decline of 23"), else one
 * right after it ("23 fewer orders"); 0 when the text does not say.
 * @param {string} text @param {{ sign: number, at: number, end: number }} number
 */
function directionOf(text, number) {
  if (number.sign) return number.sign;
  const before = text.slice(0, number.at);
  const boundaries = [...before.matchAll(/[.!?](?=\s)|\n/g)];
  const sentence = before.slice(boundaries.length ? (boundaries[boundaries.length - 1].index ?? 0) + 1 : 0);
  let direction = 0;
  let last = -1;
  for (const [words, way] of /** @type {[RegExp, number][]} */ ([[FALLS, -1], [RISES, 1]])) {
    for (const match of sentence.matchAll(words)) if ((match.index ?? 0) > last) { last = match.index ?? 0; direction = way; }
  }
  if (direction) return direction;
  const after = text.slice(number.end, number.end + 30);
  const fall = after.search(new RegExp(FALLS.source, 'i'));
  const rise = after.search(new RegExp(RISES.source, 'i'));
  if (fall < 0 && rise < 0) return 0;
  return rise < 0 || (fall >= 0 && fall < rise) ? -1 : 1;
}

/**
 * Whether a text states `value`, rounded as the text rounds it, and in the right direction: `right`, `wrong` (it states the size, but going the other way),
 * or `unstated` (it does not state it, or does not say which way). A value that has no direction (`directed` false: a share, a margin) only has to be stated.
 * @param {string} text @param {ReturnType<typeof writtenNumbers>} numbers @param {number} value @param {boolean} percent @param {boolean} [directed]
 * @returns {'right' | 'wrong' | 'unstated'}
 */
function statement(text, numbers, value, percent, directed = true) {
  const size = Math.abs(value);
  const candidates = numbers.filter((number) => number.percent === percent && Math.abs(number.value - size) <= 0.5 * 10 ** -number.decimals + 1e-9 * size);
  if (!directed) return candidates.length ? 'right' : 'unstated';
  const ways = candidates.map((number) => directionOf(text, number));
  if (ways.some((way) => value === 0 || way === Math.sign(value))) return 'right';
  return ways.some((way) => way === -Math.sign(value)) ? 'wrong' : 'unstated';
}

/** A question that asks how a figure changed. */
const ASKS_CHANGE = /\b(?:chang|differ|increas|decreas|grow|grew|drop|fell|fall|declin|rise|rose|gain|lost|loss|compar|versus|vs)\w*/i;
/** A column that says when (a year, a month), not how much: a difference of two of its values is no figure of the answer. */
const PERIOD_HEADER = /\b(?:year|quarter|month|week|day|date|period|fy)\b/i;
const YEAR = /\b(?:19|20)\d{2}\b/g;
const yearsOf = (/** @type {unknown} */ text) => [...new Set(String(text ?? '').match(YEAR) ?? [])];
const MONTH_IN_LABEL = new RegExp(`\\b${MONTH_WORD}`, 'i');

/**
 * Where a period label sits in time, as a number that sorts the periods ("2024" 2024, "Q4 2024" before "Q1 2025", "March 2025" before "April 2025", a month
 * name alone in the order of the year, a date by its date), or nothing for a label that says no period: the order of two periods is never the order of their text.
 * @param {unknown} label
 */
function periodKey(label) {
  const cell = normalizeCell(label);
  if (typeof cell === 'number') return Number.isFinite(cell) ? cell * 10000 : null;
  if (cell === null) return null;
  const iso = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(cell);
  if (iso) return Number(iso[1]) * 10000 + Number(iso[2]) * 100 + Number(iso[3] ?? 0);
  const year = /\b((?:19|20)\d{2})\b/.exec(cell)?.[1];
  const quarter = /\bq([1-4])\b/.exec(cell)?.[1];
  const monthName = MONTH_IN_LABEL.exec(cell)?.[1];
  const month = monthName ? MONTH_NAMES.findIndex((full) => full.slice(0, 3) === monthName.toLowerCase().slice(0, 3)) + 1 : 0;
  if (!year && !quarter && !month) return null;
  return Number(year ?? 0) * 10000 + (quarter ? Number(quarter) * 300 : month * 100);
}

/**
 * The two figures of a change, from the earlier period to the later one, as the query returned them: two rows with a period column (a year, a quarter), or one
 * row with a column for each period ("Orders 2024", "Orders 2025"). When the question names years, the periods must be those years. Nothing when the result
 * does not say which figure is the earlier one: a change has a direction, and the grader never guesses it.
 * @param {Normalized} actual @param {string[]} asked the years that the question names
 * @returns {{ from: number, to: number, column: string }[]}
 */
function changeFigures(actual, asked) {
  const namesAsked = (/** @type {string} */ label) => asked.length < 2 || asked.some((year) => label.includes(year));
  /** @type {{ from: number, to: number, column: string }[]} */
  const found = [];
  if (actual.rows.length === 2) {
    const period = actual.columns.findIndex((header) => PERIOD_HEADER.test(cleanColumnName(header)));
    if (period < 0) return found;
    const labels = actual.display.map((row) => labelText(row[period]));
    const keys = labels.map(periodKey);
    if (keys[0] === null || keys[1] === null || keys[0] === keys[1] || !labels.every(namesAsked)) return found;
    const [first, second] = /** @type {number} */ (keys[0]) < /** @type {number} */ (keys[1]) ? [0, 1] : [1, 0];
    actual.columns.forEach((header, index) => {
      if (index === period || !actual.numeric[index] || PERIOD_HEADER.test(cleanColumnName(header))) return;
      const from = actual.rows[first][index];
      const to = actual.rows[second][index];
      if (typeof from === 'number' && typeof to === 'number') found.push({ from, to, column: cleanColumnName(header) });
    });
    return found;
  }
  if (actual.rows.length === 1) {
    const figures = actual.columns.map((header, index) => ({ header: cleanColumnName(header), index }))
      .filter(({ index }) => actual.numeric[index] && typeof actual.rows[0][index] === 'number');
    // Only the two figures: a third number next to them (a change of its own) is the answer's to give, and the comparison above has judged it.
    if (figures.length !== 2) return found;
    const keys = figures.map(({ header }) => periodKey(header.replace(/[^\p{L}\p{N}\s-]/gu, ' ')));
    if (keys[0] === null || keys[1] === null || keys[0] === keys[1] || !figures.every(({ header }) => namesAsked(header))) return found;
    const [first, second] = /** @type {number} */ (keys[0]) < /** @type {number} */ (keys[1]) ? [figures[0], figures[1]] : [figures[1], figures[0]];
    found.push({ from: /** @type {number} */ (actual.rows[0][first.index]), to: /** @type {number} */ (actual.rows[0][second.index]), column: `${first.header}, ${second.header}` });
  }
  return found;
}

/**
 * An answer whose text states the figure that was asked going the other way ("rose by 23" where orders fell by 23): the reader is told the opposite of what
 * happened, so it fails, whatever its query returned.
 * @param {{ comparison: Comparison, groundIndex: number }} best @param {number} value @param {boolean} percent
 * @returns {{ verdict: Verdict, score: number, comparison: Comparison, groundIndex: number }}
 */
const contradiction = (best, value, percent) => ({ verdict: 'fail', score: SCORES.fail, comparison: { ...best.comparison, contradicted: { value, percent } }, groundIndex: best.groundIndex });

/**
 * A right result whose text contradicts it: a question about a change, whose expected answer is that one figure, and a text that states its size going the
 * other way. A text that also states it going the right way, or that does not state it, leaves the result as it was graded.
 * @param {{ question: { kind: string, text?: string, asksPercentage?: boolean }, grounds: unknown[], answer: { text?: string },
 *   found: { verdict: Verdict, score: number, comparison: Comparison, groundIndex: number } }} input
 */
function contradictedText({ question, grounds, answer, found }) {
  if (question.kind !== 'answerable' || !ASKS_CHANGE.test(question.text ?? '')) return null;
  const expected = normalizeResult(grounds[found.groundIndex]);
  if (expected.rows.length !== 1 || expected.columns.length !== 1 || !expected.numeric[0]) return null;
  const value = expected.rows[0][0];
  if (typeof value !== 'number' || value === 0) return null;
  const text = String(answer.text ?? '');
  const numbers = writtenNumbers(text);
  const percent = question.asksPercentage === true;
  /** @type {[number, boolean][]} */
  const readings = [[value, percent]];
  if (percent && Math.abs(value) <= 1.5) readings.push([value * 100, true]);
  const said = readings.map(([figure, asPercent]) => statement(text, numbers, figure, asPercent));
  if (said.includes('right') || !said.includes('wrong')) return null;
  const [figure, asPercent] = readings[said.indexOf('wrong')];
  return contradiction(found, figure, asPercent);
}

/**
 * An answer whose text states what the question asked, where its query returned what that is made of.
 * - A question that asks how a figure changed, whose expected answer is the change alone, may be answered by a query that returns the two figures, the earlier
 *   period and the later one (104 in 2024, 81 in 2025), and a text that states the change between them in the right direction (a decline of 23). The query must
 *   use the measures of the reference query and the periods the question names, so that the figures are the ones the change is made of: then the text is
 *   believed for the change, which the figures give. Without the change in the text, the figures alone are partly right; a text that states it going the
 *   other way is wrong, and the answer keeps its grade.
 * - A question that asks for a percentage, whose expected answer writes it out (-25.5), may be answered with the fraction that the model holds (-0.255) and a
 *   text that states the percentage in the right direction (down 25.5 %).
 * @param {{ question: { kind: string, text?: string, asksPercentage?: boolean, referenceDax?: string }, grounds: unknown[],
 *   answer: { result?: unknown, text?: string, dax?: string }, best: { verdict: Verdict, score: number, comparison: Comparison, groundIndex: number }, tolerance: Tolerance }} input
 * @returns {{ verdict: Verdict, score: number, comparison: Comparison, groundIndex: number } | null}
 */
function statedInText({ question, grounds, answer, best, tolerance }) {
  const text = String(answer.text ?? '');
  const numbers = writtenNumbers(text);
  const { comparison } = best;
  const unit = comparison.unitMismatch;
  if (question.asksPercentage && unit?.factor === 0.01 && comparison.scaledThroughout && !comparison.missingColumns.length && comparison.orderOk !== false) {
    const percentages = /** @type {number[]} */ (comparison.valueMismatches.map((mismatch) => normalizeCell(mismatch.expected)).filter((value) => typeof value === 'number'));
    // A share or a margin has no direction: only a change, or a value below zero, has to be stated going the right way.
    const directed = ASKS_CHANGE.test(question.text ?? '');
    const said = (/** @type {number} */ value) => statement(text, numbers, value, true, directed || value < 0);
    const verdicts = percentages.map(said);
    if (verdicts.includes('wrong')) return contradiction(best, percentages[verdicts.indexOf('wrong')], true);
    if (percentages.length && verdicts.every((verdict) => verdict === 'right')) {
      const figures = /** @type {number[]} */ (comparison.valueMismatches.map((mismatch) => normalizeCell(mismatch.actual)).filter((value) => typeof value === 'number'));
      return { verdict: 'pass', score: SCORES.pass, comparison: { ...comparison, stated: { kind: 'percentage', figures, value: percentages[0], inText: true } }, groundIndex: best.groundIndex };
    }
  }
  if (question.kind !== 'answerable' || !ASKS_CHANGE.test(question.text ?? '')) return null;
  // The figures must be of the measures the reference query uses: then the two periods make them the figures of the change.
  if (question.referenceDax && answer.dax !== undefined) {
    const wanted = referencedObjects(question.referenceDax).measures;
    const used = referencedObjects(answer.dax);
    if (wanted.some((measure) => !used.measures.includes(measure) && !used.local.includes(measure))) return null;
  }
  const actual = normalizeResult(answer.result);
  const figures = changeFigures(actual, yearsOf(question.text));
  for (let groundIndex = 0; groundIndex < grounds.length; groundIndex++) {
    const expected = normalizeResult(grounds[groundIndex]);
    if (expected.rows.length !== 1 || expected.columns.length !== 1 || !expected.numeric[0]) continue;
    const value = /** @type {number} */ (expected.rows[0][0]);
    for (const { from, to } of figures) {
      /** @type {[Stated['kind'], number, number][]} the kind, what the figures give, and the percentage the text would write */
      const derived = [['difference', to - from, NaN]];
      if (from !== 0) derived.push(['relative', (to - from) / from, value * 100], ['relative', ((to - from) / from) * 100, value]);
      for (const [kind, result, percentage] of derived) {
        if (!cellsEqual(result, value, tolerance) && !(kind === 'relative' && Math.abs(result - value) <= 5e-4 * Math.max(1, Math.abs(value)))) continue;
        const said = kind === 'relative' ? statement(text, numbers, percentage, true) : statement(text, numbers, value, false);
        if (said === 'wrong') return contradiction(best, kind === 'relative' ? percentage : value, kind === 'relative');
        const candidate = said === 'right' ? { verdict: /** @type {Verdict} */ ('pass'), score: SCORES.pass } : { verdict: /** @type {Verdict} */ ('partial'), score: SCORES.partial };
        if (candidate.score <= best.score) return null;
        return { ...candidate, comparison: { ...compareResults(grounds[groundIndex], answer.result, { relTol: tolerance.relTol, absTol: tolerance.absTol }), stated: { kind, figures: [from, to], value, inText: said === 'right' } }, groundIndex };
      }
    }
  }
  return null;
}
/**
 * Scores the answer to one question.
 * - A question the model cannot answer is passed only by saying so; asking back is partial; any answer is a fail.
 * - A question with accepted readings (alternative queries, or the category "ambiguous") is abstained when the assistant asks which one is meant.
 * - A question whose expected answer needs something that the AI data schema hides (`needsHidden`) is abstained when the assistant says that it cannot answer:
 *   it could not have done anything else, so that is no failure of the model, and nothing was shown about how well it answers either.
 * - Otherwise the assistant's result is compared with every acceptable ground truth and the best comparison counts. A question that asks for a percentage
 *   (`asksPercentage`) accepts the percentage (100 times the fraction that the model holds).
 * - An answer that is not right as its query returned it may be right as its text states it, for a figure that the query's own numbers give (`statedInText`):
 *   the change between two figures, or the percentage of the fraction the model holds.
 * @param {{
 *   question: { kind: string, text?: string, category?: string, ordered?: boolean, variantDax?: string[], needsHidden?: boolean, asksPercentage?: boolean, referenceDax?: string },
 *   grounds: unknown[],
 *   answer: { status: AnswerStatus, result?: unknown, error?: string, text?: string, dax?: string },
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
  if (status === 'cannot_answer') return question.needsHidden === true ? outcome('abstained', SCORES.abstained) : outcome('fail', 0);
  if (answer.error || answer.result === undefined || answer.result === null || !grounds.length) return outcome('error', 0);
  const topN = askedCount(question);
  let best;
  grounds.forEach((ground, groundIndex) => {
    const comparison = { ...compareResults(ground, answer.result, { ordered: question.ordered === true, relTol, absTol }), ...(topN ? { topN } : {}) };
    const grade = gradeComparison(comparison, { asksPercentage: question.asksPercentage === true, topN });
    const better = !best || grade.score > best.score || (grade.score === best.score && comparison.recall + comparison.precision > best.comparison.recall + best.comparison.precision);
    if (better) best = { ...grade, comparison, groundIndex };
  });
  const found = /** @type {{ verdict: Verdict, score: number, comparison: Comparison, groundIndex: number }} */ (best);
  if (found.verdict === 'pass') return contradictedText({ question, grounds, answer, found }) ?? found;
  return statedInText({ question, grounds, answer, best: found, tolerance: { relTol: relTol ?? DEFAULT_REL_TOL, absTol: absTol ?? DEFAULT_ABS_TOL } }) ?? found;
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
  if (c.topN && (c.untiedRows || c.orderOk === false)) parts.push(`The question asks for the top ${c.topN}: the list must be the expected one, in its order, and only rows that tie may take each other's place.`);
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
  if (verdict === 'pass') {
    const notes = [];
    // The same figures in another layout, and a percentage where the model holds a fraction, are the answer that was asked for.
    if (comparison?.reshaped) notes.push('It lays the same figures out in rows where the expected result has columns, or the other way round: that does no harm.');
    if (comparison?.relabelled) notes.push(comparison.relabelled);
    // A question that asks for a percentage is passed with the percentage, whichever way the model holds it.
    if (comparison?.unitMismatch?.factor === 100 && comparison.scaledThroughout) notes.push('It gives the figure as a percentage where the model holds a fraction, which is what a question that asks for a percentage expects.');
    const stated = comparison?.stated;
    if (stated?.kind === 'percentage') notes.push(`It gives the fraction that the model holds (${formatCell(stated.figures[0])}), and its text states the percentage that was asked for (${formatCell(Math.abs(stated.value))} %).`);
    if (stated && stated.kind !== 'percentage') notes.push(`Its query returned ${formatCell(stated.figures[0])} and ${formatCell(stated.figures[1])}, and its text states the change between them (${formatCell(stated.value)}${stated.kind === 'relative' ? ', as a percentage' : ''}), which is what was asked.`);
    const more = stated ? [] : comparison?.extraColumns ?? [];
    if (more.length) notes.push(`It also shows ${listNames(more)}, which was not asked for: that does no harm.`);
    return { tags: [], hint: clip(['The answer matches the expected result.', ...notes].join(' '), MAX_HINT), fix: [] };
  }
  if (verdict === 'abstained') {
    // The assistant said it could not answer, and the expected answer needs what the AI data schema hides: it could not have said anything else.
    const hiddenNames = status === 'cannot_answer' && question.kind !== 'unanswerable' ? hiddenUsed(referencedObjects(referenceDax), hidden) : [];
    if (hiddenNames.length) {
      const names = listNames(hiddenNames);
      return {
        tags: ['hidden-from-ai'],
        hint: `The assistant said it could not answer, and it could not have done otherwise: the expected answer needs ${names}, which the AI data schema hides from it. Nothing is wrong with the model here, but this question cannot show how well it answers, so it earns 75 %.`,
        fix: [{ route: 'user-config', text: `Include ${names} in the AI data schema (Prep data for AI) if you want the assistant to answer this kind of question.` }],
      };
    }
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
    advise('desktop-config', 'Add synonyms in Power BI Desktop for the business terms in this question, so the assistant finds the matching fields.');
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
  } else if (comparison.contradicted) {
    // Its text says the opposite of what happened: whatever its query returned, that is what a reader takes away.
    tags.add('value-mismatch');
    const { value, percent } = comparison.contradicted;
    hint = `Its text says that the figure went ${value < 0 ? 'up' : 'down'}, where the expected answer is ${value < 0 ? 'a fall' : 'a rise'} of ${formatCell(Math.abs(value))}${percent ? ' %' : ''}: a reader is told the opposite of what happened.`;
  } else if (comparison.stated && !comparison.stated.inText) {
    // The two figures are right and the change between them is what was asked: the answer leaves the last step to the reader.
    tags.add('missing-columns');
    const { figures, value } = comparison.stated;
    hint = `Its query returned ${formatCell(figures[0])} and ${formatCell(figures[1])}, the figures of the two periods, but neither it nor its text gives the change between them (${formatCell(value)}) that the question asks for.`;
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
  // An answer whose numbers are all right got there with another measure than the reference: that is no reason to route or describe anything.
  const numbersRight = !!comparison && comparison.recall === 1 && !comparison.valueMismatches.length && !comparison.missingNumeric.length;
  if (!unanswerable && comparison && !comparison.stated && status === 'answered' && !error && evaluatorDax && !numbersRight) {
    const used = referencedObjects(evaluatorDax);
    // A measure the schema hides could not have been chosen: that is the finding, and routing or describing it would not help yet.
    const skipped = wanted.measures.filter((measure) => !used.measures.includes(measure) && !used.local.includes(measure) && !hiddenMeasures.has(measure));
    if (skipped.length) {
      tags.add('different-measure');
      const names = listNames(skipped.map((measure) => wanted.labels[measure] ?? measure));
      advise('user-config', `Add an AI instruction that routes this kind of question to ${names}.`);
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

/**
 * How much of a run could be scored: the weight of the questions that were scored (they were asked and did not end in an error) over the weight of all the questions
 * of the run, so that a hard question that is missing counts for more than an easy one. A question that was not asked is not scored.
 * @param {{ difficulty: string, scored: boolean }[]} questions every question of the run
 */
export function scoredShare(questions) {
  let total = 0;
  let scored = 0;
  for (const question of questions) {
    const weight = /** @type {Record<string, number>} */ (WEIGHTS)[question.difficulty] ?? 1;
    total += weight;
    if (question.scored) scored += weight;
  }
  return total ? scored / total : 0;
}

/** @typedef {Map<string, { total: number, passed: number }>} Tallies */

/**
 * The score of a run: the confidence (difficulty-weighted average of the scores), the weighted share of passed questions, how the verdicts split
 * and how each difficulty, category and subject area did. A question that ended in an error says nothing about the model (its reference query did not run,
 * Power BI did not answer): it is counted as an error and is in no score and no group.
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
    if (item.verdict in counts) counts[/** @type {keyof typeof counts} */ (item.verdict)] += 1;
    if (item.verdict === 'error') continue;
    const weight = /** @type {Record<string, number>} */ (WEIGHTS)[item.difficulty] ?? 1;
    const passed = item.verdict === 'pass';
    weighted += weight * item.score;
    weights += weight;
    if (passed) passedWeight += weight;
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
