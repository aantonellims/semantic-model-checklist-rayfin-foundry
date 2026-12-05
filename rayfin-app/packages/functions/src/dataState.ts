import type { Verdict } from './verdicts.js';

/**
 * Whether the model holds data, as the query service answers it. A model that was published and never refreshed (its import or calculated tables were never
 * processed) has every table empty: the definition can be reviewed, but no query can return a value, so a check that judges the values the measures return would
 * judge the empty tables and call correct measures wrong. The app asks once when the model is loaded, says so on the page, and does not run those checks until the
 * model holds data; a check that needs data asks again before it runs, so a refresh made meanwhile is seen.
 */
export type DataStateKind = 'ok' | 'unprocessed' | 'empty' | 'unknown';

export interface DataState {
  state: DataStateKind;
  /** The table that the query service named, for a model whose tables were never processed. */
  table?: string;
  /** When the model was asked (ISO). */
  checkedAt: string;
  /** What the service answered when the question itself failed for another reason (`unknown`), cut short. */
  detail?: string;
}

/** The artifact that holds the data state of a review, next to the stored definition. */
export const DATA_STATE_ARTIFACT = 'data-state';

/**
 * The checks whose verdict rests on the values that queries return: the key measures, totals under slicers, the generated questions and their answers, the
 * speed of the queries and the memory of the data, and the two checks that read the state of the data on the way: the best practice rules (the state of the
 * partitions, the cardinality of the keys) and the date table (whether its dates are continuous). Without data they can only report the empty tables, never
 * the model. The checks that read the definition (names, descriptions, relationships, DAX patterns, Prep for AI) are not affected.
 */
export const DATA_ITEMS: ReadonlySet<string> = new Set(['i02', 'i03', 'i07', 'i57', 'i65', 'i69', 'i70', 'i71', 'i72', 'i73', 'i74', 'i75', 'i76', 'i77']);

/** What the query service says about a table that was never processed (or must be processed again after its definition changed). */
const UNPROCESSED = /does not hold any data because it needs to be (?:recalculated|refreshed|processed)|needs to be (?:recalculated or refreshed|processed)|(?:has|have) not been processed|is not processed/i;

/** At most this many tables are counted in the one query; a larger model is judged on its first tables, which is enough to tell whether it was ever refreshed. */
const MAX_TABLES = 60;

/** Whether a data state means that the model holds no data, so that the checks that need data cannot run. */
export const holdsNoData = (state: DataState | undefined): boolean => state?.state === 'unprocessed' || state?.state === 'empty';

/** The name of a TMDL table as DAX quotes it. */
const quoted = (name: string) => `'${name.replace(/'/g, "''")}'`;

/** The tables that Power BI Desktop generates for auto date/time: their rows are dates, not data. */
const AUTO_DATE = /^(?:LocalDateTable_|DateTableTemplate_)/i;

/** The table of a `fromColumn:` or `toColumn:` reference (`Sales.Amount`, `'Sales Lines'.'Net Amount'`). */
function tableOfReference(reference: string): string | undefined {
  const match = /^\s*(?:'((?:[^']|'')+)'|([^.'\s][^.]*))\./.exec(reference);
  return match ? (match[1] !== undefined ? match[1].replace(/''/g, "'") : match[2]).trim() : undefined;
}

/**
 * The fact tables of a definition: on the many side of a relationship and on the one side of none, auto date/time tables left out. A model whose facts are all
 * empty answers no business question, however many rows its dimensions or generated tables hold.
 */
export function factTables(files: Map<string, string>): string[] {
  const many = new Set<string>();
  const one = new Set<string>();
  const text = files.get('definition/relationships.tmdl') ?? '';
  for (const block of text.split(/^relationship\s/m).slice(1)) {
    const from = tableOfReference(/^\s*fromColumn:\s*(.+)$/m.exec(block)?.[1] ?? '');
    const to = tableOfReference(/^\s*toColumn:\s*(.+)$/m.exec(block)?.[1] ?? '');
    if (!from || !to || from === to) continue;
    (/^\s*fromCardinality:\s*one\b/im.test(block) ? one : many).add(from);
    (/^\s*toCardinality:\s*many\b/im.test(block) ? many : one).add(to);
  }
  return [...many].filter((name) => !one.has(name) && !AUTO_DATE.test(name)).sort((a, b) => a.localeCompare(b));
}

/**
 * The tables whose rows can be counted without a query to a source: import, calculated and Direct Lake tables. A DirectQuery or dual table would send the
 * query to its source, and a calculation group holds no data, so they are left out. Read from the stored TMDL files (`definition/tables/*.tmdl`).
 */
export function countableTables(files: Map<string, string>): string[] {
  const names: string[] = [];
  for (const [path, text] of files) {
    if (!/^definition\/tables\/[^/]+\.tmdl$/.test(path)) continue;
    const header = /^table\s+(?:'((?:[^']|'')+)'|(\S+))\s*$/m.exec(text);
    if (!header) continue;
    if (/^\s*calculationGroup\b/m.test(text) || /^\s*mode:\s*(?:directQuery|dual)\b/im.test(text)) continue;
    names.push(header[1] !== undefined ? header[1].replace(/''/g, "'") : header[2]);
  }
  return names.sort((a, b) => a.localeCompare(b)).slice(0, MAX_TABLES);
}

/** The DAX that counts the rows of these tables in one query, one column per table. */
export function countQuery(tables: string[]): string {
  return `EVALUATE ROW(${tables.map((name, index) => `"t${index}", COUNTROWS(${quoted(name)})`).join(', ')})`;
}

/** The table that an error of the query service names, without the markup it sometimes wraps names in. */
function namedTable(message: string): string | undefined {
  const match = /table\s+'(?:<oii>)?([^'<]+)(?:<\/oii>)?'/i.exec(message);
  return match?.[1]?.slice(0, 120);
}

/**
 * Asks the model whether it holds data: one query that counts the rows of its countable tables. It never throws: a question that could not be answered for any
 * other reason (a block, a timeout, a model without countable tables) is `unknown`, and nothing is held back then.
 */
export async function probeDataState(
  files: Map<string, string>,
  run: (dax: string, signal: AbortSignal) => Promise<{ rows: unknown[] }>,
  options: { timeoutMs?: number; now?: () => Date } = {},
): Promise<DataState> {
  const checkedAt = (options.now?.() ?? new Date()).toISOString();
  const tables = countableTables(files);
  if (!tables.length) return { state: 'unknown', checkedAt, detail: 'The model has no import, calculated or Direct Lake table to count.' };
  try {
    const { rows } = await run(countQuery(tables), AbortSignal.timeout(options.timeoutMs ?? 30_000));
    const first = rows[0];
    const entries = first && typeof first === 'object' ? Object.entries(first as Record<string, unknown>) : [];
    if (!entries.length) return { state: 'unknown', checkedAt, detail: 'The count of the rows came back empty.' };
    // Each column is named t<index> after the table it counts (see countQuery); the service may wrap the name in brackets.
    const counts = new Map(entries.map(([name, value]) => [tables[Number(/t(\d+)/.exec(name)?.[1] ?? -1)], value]));
    const holds = (table: string) => { const value = counts.get(table); return typeof value === 'number' && value > 0; };
    const facts = factTables(files).filter((table) => counts.has(table));
    if (facts.length && !facts.some(holds)) return { state: 'empty', checkedAt, detail: `The fact tables hold no rows: ${facts.slice(0, 8).join(', ')}${facts.length > 8 ? ` and ${facts.length - 8} more` : ''}` };
    return tables.some((table) => !AUTO_DATE.test(table) && holds(table)) ? { state: 'ok', checkedAt } : { state: 'empty', checkedAt };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (UNPROCESSED.test(message)) {
      const table = namedTable(message);
      return { state: 'unprocessed', checkedAt, ...(table ? { table } : {}) };
    }
    return { state: 'unknown', checkedAt, detail: message.replace(/\s+/g, ' ').slice(0, 200) };
  }
}

/** The data state as it was stored, or undefined when there is none or it cannot be read (a review loaded before the app asked). */
export function parseDataState(text: string | undefined): DataState | undefined {
  if (!text) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object') return undefined;
    const entry = value as Record<string, unknown>;
    if (!['ok', 'unprocessed', 'empty', 'unknown'].includes(String(entry.state)) || typeof entry.checkedAt !== 'string') return undefined;
    return {
      state: entry.state as DataStateKind, checkedAt: entry.checkedAt,
      ...(typeof entry.table === 'string' ? { table: entry.table.slice(0, 120) } : {}),
      ...(typeof entry.detail === 'string' ? { detail: entry.detail.slice(0, 200) } : {}),
    };
  } catch {
    return undefined;
  }
}

/** What the model holds no data means, in a few words, for a finding and for the page. */
export function noDataReason(state: DataState): string {
  if (state.state === 'unprocessed') return `Power BI says that the table ${state.table ? `'${state.table}' ` : ''}holds no data because it needs to be recalculated or refreshed: the model has not been refreshed since it was published or changed`;
  return state.detail?.startsWith('The fact tables hold no rows')
    ? `${state.detail}. The other tables hold rows, but every question about the business would return no value: the sources of those tables hold no data, or the model was not refreshed since they had some`
    : 'Power BI counted no rows in any table of the model: it was probably never refreshed after it was published, or its sources hold no data';
}

/**
 * The verdict of a check that needs data, on a model that holds none: an execution error, not an assessment, so that it neither fails nor passes the model and
 * the review says it is not finished. It names the cause and the way out.
 */
export function noDataVerdict(itemId: string, state: DataState): Verdict {
  return {
    itemId, status: 'error', fixable: false,
    headline: 'Not run: the model holds no data yet. Refresh it, then run this check again.',
    evidence: `- **Reason:** ${noDataReason(state)}. This check judges the values that queries return, so it would judge the empty tables instead of the model.`,
    recommendation: '- **Refresh the model** in Fabric (Refresh now on the semantic model), then select **Retry failed checks**. The checks that read the definition are not affected.',
  };
}
