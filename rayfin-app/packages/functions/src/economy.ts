/**
 * Ways to give a review agent what it reads in fewer tokens. What a model deployment bills is mostly the input of every model call, so what the agent reads costs more than
 * what it writes. **Both are off**: each one leaves out only what no check should judge, but each also changes what the agent sees, and a change like that moved the verdicts of
 * a borderline check in the measurements (see docs/validation.md), so they are for whoever measures them on their own models (the options of `reviewSection`).
 */
export interface ReviewEconomy {
  /**
   * Leave the lines that hold only an identifier (lineageTag, sourceLineageTag) out of the TMDL files that the agent reads: 29 % of the tokens of the model that was measured,
   * and 6 to 11 % of the cost of the steps that read many files. Measured on 20 runs of one step: the borderline check `i01` got *fail* in 9, against 5 without the change.
   */
  compactDefinition: boolean;
  /**
   * Give the rows of a query result once, under the names of the columns, instead of repeating the names in every row. It could not be measured against a live model, and a check
   * that judges live results should not change its input unmeasured.
   */
  compactResults: boolean;
}

export const DEFAULT_ECONOMY: ReviewEconomy = { compactDefinition: false, compactResults: false };

export const economyOf = (options?: Partial<ReviewEconomy>): ReviewEconomy => ({
  compactDefinition: options?.compactDefinition ?? DEFAULT_ECONOMY.compactDefinition,
  compactResults: options?.compactResults ?? DEFAULT_ECONOMY.compactResults,
});

/** A property line that only holds a generated identifier; no check reads it, and the line costs about 24 tokens every time the file is read. */
const IDENTIFIER_LINE = /^[ \t]*(?:lineageTag|sourceLineageTag):[^\r\n]*/gm;

/**
 * The TMDL files with their identifier lines emptied. The lines stay (empty), so the line numbers of a search and the offsets of a read are those
 * of the file; the other files (the Copilot/ configuration, the cultures) are left as they are.
 */
export function compactDefinition(files: ReadonlyMap<string, string>): Map<string, string> {
  return new Map([...files].map(([path, text]): [string, string] => [path, /\.tmdl$/i.test(path) ? text.replace(IDENTIFIER_LINE, '') : text]));
}

/** Fewer rows than this are left as they are: the names of the columns cost little, and the single value that most queries return keeps the shape it always had. */
const MIN_COMPACT_ROWS = 3;

const isPlainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * A query result with the names of the columns said once: {"columns": [...], "rows": [[...], ...]} instead of an object per row. A result whose rows
 * do not all have the same columns, in the same order, is returned as it is.
 */
export function compactResult<T extends { rows: unknown[] }>(result: T): T | (Omit<T, 'rows'> & { columns: string[]; rows: unknown[][] }) {
  const { rows } = result;
  if (!Array.isArray(rows) || rows.length < MIN_COMPACT_ROWS || !isPlainObject(rows[0])) return result;
  const columns = Object.keys(rows[0]);
  if (!columns.length) return result;
  const same = (row: unknown): row is Record<string, unknown> => {
    if (!isPlainObject(row)) return false;
    const keys = Object.keys(row);
    return keys.length === columns.length && keys.every((key, index) => key === columns[index]);
  };
  if (!rows.every(same)) return result;
  const { rows: original, ...rest } = result;
  void original;
  return { ...rest, columns, rows: (rows as Record<string, unknown>[]).map((row) => columns.map((column) => row[column])) };
}
