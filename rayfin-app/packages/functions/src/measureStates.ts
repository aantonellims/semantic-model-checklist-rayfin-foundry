import { scanModel } from './core/modelAreas.js';

/**
 * The "Valid" of the Definition of done in Microsoft's semantic-model-authoring Skill ("no measure is in an error state"), checked after an apply. Fabric accepts a
 * definition whose DAX cannot be bound: the model loads and the measure is left invalid. INFO.VIEW.MEASURES says so without any data being needed, in one read-only
 * query through the REST API with the person's own token: its State is "Valid", or the error ("InvalidExpression" when a reference cannot be resolved). A measure
 * that only refers to a broken one is still "Valid" there, so the measures that are not valid after the change are compared with those that were not valid before.
 */
export const MEASURE_STATES_QUERY = 'EVALUATE FILTER(SELECTCOLUMNS(INFO.VIEW.MEASURES(), "Table", [Table], "Name", [Name], "State", [State]), [State] <> "Valid")';

export type Run = (dax: string, signal: AbortSignal) => Promise<{ rows: unknown[] }>;
export interface InvalidMeasure { ref: string; state: string }
export interface MeasureCheck { ok: boolean; problems?: string[]; notes?: string[] }

/** The states are read within this time; asking the engine why a measure is not valid, within the other. Both fit in a step of the apply. */
const STATES_MS = 20_000;
const REASON_MS = 8_000;
/** How many of the measures that are not valid the engine is asked about: the others are counted. */
const EXPLAINED = 2;

export const measureRef = (table: string, name: string): string => `'${table.replace(/'/g, "''")}'[${name.replace(/]/g, ']]')}]`;
const keyOf = (ref: string) => ref.toLowerCase();
const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

/** What the engine says, without the way the app reports a query that failed, the engine's position marker and its tags around names. */
export function engineText(text: string): string {
  return text.replace(/^Power BI MCP:\s*/i, '').replace(/^DAX query execution failed:\s*/i, '').replace(/^MdxScript\([^)]*\)\s*(?:\(\d+,\s*\d+\)\s*)?/i, '')
    .replace(/<\/?oii>/gi, '').replace(/\s+/g, ' ').trim().slice(0, 240);
}

/** The measures of the model that are not valid now. Fails when the states cannot be read. */
export async function invalidMeasures(run: Run, timeoutMs = STATES_MS): Promise<InvalidMeasure[]> {
  const { rows } = await run(MEASURE_STATES_QUERY, AbortSignal.timeout(timeoutMs));
  return rows.map((row) => {
    const entry = row && typeof row === 'object' ? row as Record<string, unknown> : {};
    const table = entry['[Table]'];
    const name = entry['[Name]'];
    if (typeof table !== 'string' || typeof name !== 'string') throw new Error('The states of the measures came back in a form this app does not read.');
    const state = entry['[State]'];
    return { ref: measureRef(table, name), state: typeof state === 'string' && state ? state.slice(0, 60) : 'unknown' };
  });
}

/** The measures that a change makes or changes: the new ones and those whose DAX is not the same text. */
export function changedMeasures(before: Map<string, string>, after: Map<string, string>): string[] {
  const index = (files: Map<string, string>) => {
    const measures = new Map<string, { ref: string; expression: string }>();
    for (const table of scanModel(files).tables.values()) {
      for (const measure of table.measures) {
        const ref = measureRef(table.name, measure.name);
        measures.set(keyOf(ref), { ref, expression: measure.expression.trim() });
      }
    }
    return measures;
  };
  const earlier = index(before);
  return [...index(after)].filter(([key, measure]) => earlier.get(key)?.expression !== measure.expression).map(([, measure]) => measure.ref);
}

/** Why the engine will not evaluate the measure, in its own words, or nothing when it does evaluate it. */
async function reasonOf(run: Run, ref: string): Promise<string> {
  try {
    await run(`EVALUATE ROW("value", ${ref})`, AbortSignal.timeout(REASON_MS));
    return '';
  } catch (error) {
    return engineText(error instanceof Error ? error.message : '');
  }
}

/**
 * After an apply, on the model as Fabric holds it: no measure is invalid that was valid before (`invalidBefore`, read before the change). When the states before the
 * change are not known, the measures that the change made or changed must be valid. A check that cannot run does not undo a change that Fabric accepted and the app
 * verified file by file: it says that it did not run, and never that the measures passed.
 */
export async function checkMeasuresAfterApply(options: { run: Run; before: Map<string, string>; after: Map<string, string>; invalidBefore?: readonly string[] }): Promise<MeasureCheck> {
  const changed = changedMeasures(options.before, options.after);
  let invalid: InvalidMeasure[];
  try {
    invalid = await invalidMeasures(options.run);
  } catch (error) {
    const why = engineText(error instanceof Error ? error.message : '');
    return { ok: true, notes: [`The measures were not checked after the change: their states could not be read${why ? ` (${why.replace(/[.\s]+$/, '')})` : ''}. Open the model to see that its measures still work.`] };
  }
  const earlier = options.invalidBefore ? new Set(options.invalidBefore.map(keyOf)) : undefined;
  const touched = new Set(changed.map(keyOf));
  const broken = invalid.filter((entry) => (earlier ? !earlier.has(keyOf(entry.ref)) : touched.has(keyOf(entry.ref))));
  if (broken.length) {
    const problems: string[] = [];
    for (const entry of broken.slice(0, EXPLAINED)) {
      const reason = await reasonOf(options.run, entry.ref);
      problems.push(`${entry.ref} is not valid in Fabric after the change (${entry.state})${reason ? `: ${reason.replace(/[.\s]+$/, '')}` : ''}`);
    }
    const more = broken.length - EXPLAINED;
    if (more > 0) problems.push(`${more} other ${plural(more, 'measure is', 'measures are')} not valid either: ${broken.slice(EXPLAINED, EXPLAINED + 5).map((entry) => entry.ref).join(', ')}${more > 5 ? ', …' : ''}`);
    return { ok: false, problems };
  }
  const made = changed.length
    ? `The ${changed.length === 1 ? 'measure' : `${changed.length} measures`} that the change made or changed ${plural(changed.length, 'is', 'are')} valid in Fabric`
    : 'The change made or changed no measure';
  const listed = (count: number) => `${invalid.slice(0, 3).map((entry) => entry.ref).join(', ')}${count > 3 ? ', …' : ''}`;
  if (earlier) {
    const notes = [`${made}, and no other measure became invalid.`];
    if (invalid.length) notes.push(`${invalid.length} ${plural(invalid.length, 'measure was', 'measures were')} already not valid before the change: ${listed(invalid.length)}.`);
    return { ok: true, notes };
  }
  // Without the states from before the change, an invalid measure that it did not touch may be old or may come from it (a renamed column): say so, and decide nothing.
  const notes = [`${made}.`];
  if (invalid.length) notes.push(`${invalid.length} other ${plural(invalid.length, 'measure is', 'measures are')} not valid in Fabric: ${listed(invalid.length)}. Whether the change caused it is not known: the states from before it could not be read.`);
  return { ok: true, notes };
}
