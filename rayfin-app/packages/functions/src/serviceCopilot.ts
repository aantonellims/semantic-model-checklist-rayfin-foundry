/**
 * What Power BI itself holds for a model and its definition does not return: the verified answers. The definition API (getDefinition) returns the
 * Copilot/VerifiedAnswers parts only for answers that were authored as files; an answer created in Power BI (the Prep data for AI dialog) is
 * missing from it, although Copilot answers with it. Power BI's own export of the verified answers (the authoring MCP server, model_operations
 * ExportVerifiedAnswers) lists every one with its example questions, the DAX query of its visual and its filters.
 */

type Json = Record<string, unknown>;

export interface ServiceAnswer {
  id: string;
  /** The example questions that trigger the answer, as Power BI lists them. */
  questions: string[];
  /** The DAX query of the answer's visual, as the export translated it ('' when it could not be translated). */
  dax: string;
  /** How the export went for this answer: `translated`, or what stopped it (for example, the visual could not be rendered). */
  status: string;
  error?: string;
  /** The filters of the answer, one readable line each. */
  filters: string[];
}

export interface ServiceCopilot {
  /**
   * `read`: Power BI answered, so the list is complete (an empty list means that there are none).
   * `unavailable`: it did not answer (a tenant setting, a permission, a timeout), so nothing is known.
   */
  state: 'read' | 'unavailable';
  /** Why nothing is known, in words fit to show. */
  reason?: string;
  verifiedAnswers: ServiceAnswer[];
  /** When Power BI was asked, as an ISO date. */
  at: string;
}

const MAX_ANSWERS = 100;
const MAX_QUESTIONS = 40;
const MAX_QUESTION = 300;
const MAX_DAX = 20_000;
const MAX_FILTERS = 20;

const isRecord = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
/** One line of text: control characters and runs of white space become one space. */
const line = (value: unknown, max: number): string => text(value, max).replace(/\s+/g, ' ');
const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, max) : '');

/** One line for a filter whatever its shape: a plain string, or an object that names its field. */
function filterLine(filter: unknown): string {
  if (typeof filter === 'string') return line(filter, 160);
  if (!isRecord(filter)) return '';
  for (const key of ['displayName', 'name', 'field', 'column', 'columnName', 'expression']) {
    const value = filter[key];
    if (typeof value === 'string' && value.trim()) return line(value, 160);
    if (isRecord(value)) {
      const inner = filterLine(value);
      if (inner) return inner;
    }
  }
  return line(JSON.stringify(filter), 160);
}

export const unavailable = (reason: string, at: string): ServiceCopilot => ({ state: 'unavailable', reason: line(reason, 300) || 'it did not answer', verifiedAnswers: [], at });

/**
 * Power BI blocks a caller that asks too often for a minute or two and says until when: "Request is blocked by the upstream service until: 11/20/2026 8:20:58 PM (UTC)".
 * The moment the block ends, as milliseconds since 1970, or undefined when the text says nothing of the kind. A refusal for another reason is not a block that will end.
 */
export function blockedUntil(reason: string | undefined): number | undefined {
  const match = /\bblocked by the upstream service until:?\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})(?:\s*(AM|PM))?/i.exec(typeof reason === 'string' ? reason : '');
  if (!match) return undefined;
  const [first, second, year, clock, minute, secondOfMinute] = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6])];
  // The date is written the way a United States locale writes it (month first); a first number that cannot be a month says that the day comes first.
  const [month, day] = first > 12 ? [second, first] : [first, second];
  const meridiem = match[7]?.toUpperCase();
  const hour = meridiem ? (clock % 12) + (meridiem === 'PM' ? 12 : 0) : clock;
  const moment = Date.UTC(year, month - 1, day, hour, minute, secondOfMinute);
  return Number.isNaN(moment) || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 ? undefined : moment;
}

/** Reads the text that ExportVerifiedAnswers returns. Anything that is not the export, a refusal included, is an error with words fit to show. */
export function parseVerifiedAnswersExport(raw: string, at: string): ServiceCopilot {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new Error('Power BI returned the verified answers in a form that is not JSON.');
  }
  if (!isRecord(body) || !Array.isArray(body.verifiedAnswers)) {
    const message = isRecord(body) && typeof body.message === 'string' ? body.message : '';
    throw new Error(message ? `Power BI answered: ${line(message, 200)}` : 'Power BI returned the verified answers in an unexpected form.');
  }
  const seen = new Set<string>();
  const verifiedAnswers: ServiceAnswer[] = [];
  for (const entry of body.verifiedAnswers.slice(0, MAX_ANSWERS)) {
    if (!isRecord(entry)) continue;
    const id = line(entry.verifiedAnswerId ?? entry.id, 80);
    if (!id || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    const questions = [...new Set((Array.isArray(entry.questions) ? entry.questions : []).map((question) => line(question, MAX_QUESTION)).filter(Boolean))].slice(0, MAX_QUESTIONS);
    const error = isRecord(entry.error) ? line(entry.error.message ?? JSON.stringify(entry.error), 300) : line(entry.error, 300);
    verifiedAnswers.push({
      id, questions, dax: text(entry.daxQuery, MAX_DAX), status: line(entry.status, 40) || 'unknown', ...(error ? { error } : {}),
      filters: (Array.isArray(entry.filters) ? entry.filters : []).map(filterLine).filter(Boolean).slice(0, MAX_FILTERS),
    });
  }
  return { state: 'read', verifiedAnswers, at };
}

/** What was stored by an earlier step, read back; anything that does not look like it is nothing. */
export function decodeServiceCopilot(value: unknown): ServiceCopilot | undefined {
  if (!isRecord(value) || (value.state !== 'read' && value.state !== 'unavailable') || !Array.isArray(value.verifiedAnswers)) return undefined;
  const verifiedAnswers: ServiceAnswer[] = [];
  for (const entry of value.verifiedAnswers.slice(0, MAX_ANSWERS)) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !entry.id) continue;
    verifiedAnswers.push({
      id: line(entry.id, 80),
      questions: (Array.isArray(entry.questions) ? entry.questions : []).map((question) => line(question, MAX_QUESTION)).filter(Boolean).slice(0, MAX_QUESTIONS),
      dax: text(entry.dax, MAX_DAX), status: line(entry.status, 40) || 'unknown', ...(typeof entry.error === 'string' && entry.error ? { error: line(entry.error, 300) } : {}),
      filters: (Array.isArray(entry.filters) ? entry.filters : []).map((filter) => line(filter, 160)).filter(Boolean).slice(0, MAX_FILTERS),
    });
  }
  const reason = line(value.reason, 300);
  return { state: value.state, ...(reason ? { reason } : {}), verifiedAnswers, at: line(value.at, 40) };
}

/**
 * The tables, columns and measures a DAX query names, in the order they first appear: `'Table'[Name]` and `Table[Name]` (a column or a measure of
 * that table) and, when no table is written, `[Name]` (a measure, or an alias that the query itself gave: the caller keeps only what the model has).
 * String literals are ignored, so that the alias of a column (`"Scrap_Rate__"`) is never taken for a field.
 */
export function daxFieldRefs(dax: string): { table?: string; name: string }[] {
  const withoutStrings = dax.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)(?:--|\/\/)[^\n]*/g, '$1').replace(/"(?:[^"]|"")*"/g, '""');
  // A variable that holds a table can be read like one (`__DS0Core[Value]`): the variables the query declares are not tables of the model.
  const variables = new Set([...withoutStrings.matchAll(/\bVAR\s+([A-Za-z_][A-Za-z0-9_]*)/gi)].map((match) => match[1].toLowerCase()));
  const found = new Map<string, { table?: string; name: string }>();
  const qualified = /(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_]*))\[((?:[^\]]|\]\])+)\]/g;
  const rest = withoutStrings.replace(qualified, (_whole, quoted: string | undefined, bare: string | undefined, name: string) => {
    const table = (quoted ?? bare ?? '').replace(/''/g, "'");
    const column = name.replace(/\]\]/g, ']');
    if (!variables.has(table.toLowerCase())) found.set(`${table.toLowerCase()}|${column.toLowerCase()}`, { table, name: column });
    return ' ';
  });
  for (const match of rest.matchAll(/\[((?:[^\]]|\]\])+)\]/g)) {
    const name = match[1].replace(/\]\]/g, ']');
    found.set(`|${name.toLowerCase()}`, { name });
  }
  return [...found.values()];
}
