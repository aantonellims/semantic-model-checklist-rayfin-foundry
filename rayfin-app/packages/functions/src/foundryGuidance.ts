import { guidanceFor } from './core/prompts.js';

interface Guidance { how: string; manual?: boolean }

/**
 * The shared per-item guidance was written for the local edition, which queries through a directly connected MCP server,
 * clears caches and opens Skill reference files. This edition runs every query through run_dax, cannot clear a cache and
 * its agents cannot open Skill files, so the affected phrases are restated here without changing the shared text.
 */
export const FOUNDRY_REWRITES: Record<string, [from: string, to: string][]> = {
  i02: [['against the live model via MCP', 'against the model files (TMDL) and, where a rule needs live metadata, INFO queries through run_dax that project only the columns that rule needs']],
  i03: [['via dax_query_operations', 'via run_dax: use the memory queries of the metadata reference (total, per table, per column) together in one round, and state sizes in MB (bytes / 1048576)']],
  i04: [['(partition_operations List or TMDL)', '(the partition definitions in the TMDL files)']],
  i07: [
    ['execute queries via dax_query_operations Execute:', 'execute queries with run_dax:'],
    ['Record cold (after ClearCache) and warm durations;', 'Run each query twice and record the returned executionTimeMs of both runs (the app cannot clear the cache, so never call a run cold or warm);'],
    ['Cold ms | Warm ms', 'Run 1 ms | Run 2 ms'],
  ],
  i17: [['through MCP (model_operations Get, annotations) and TMDL', 'in the TMDL files (annotations, the Copilot folder)']],
  i18: [['via dax_query_operations', 'via run_dax']],
  i57: [['via the powerbi-modeling MCP (total, and by Date[Year] or another key dimension)', 'with run_dax, several measures per query: one ROW query for the totals and one SUMMARIZECOLUMNS query by Date[Year] or another key dimension, each with every key measure as a column; re-run only a failing measure on its own']],
  i70: [['(references/question-to-dax.md, Step 1-2)', '(Question-to-DAX validation procedure, Steps 1-2)']],
  i71: [['via powerbi-modeling dax_query_operations Execute', 'with run_dax']],
  i74: [
    ['time each generated query cold (ClearCache) and warm;', 'run each generated query twice with run_dax and record the returned executionTimeMs of both runs (the app cannot clear the cache, so never call a run cold or warm);'],
    ['(see references/dax-best-practices.md)', '(see the DAX best practices procedure)'],
    ['Cold ms | Warm ms', 'Run 1 ms | Run 2 ms'],
  ],
};

/**
 * Checks that run live queries against the model. They routinely need most of a backend step on their own (about
 * 50-165 s each on a 13-table model), so the app gives each one a step to itself instead of sharing it.
 */
export const HEAVY_ITEMS: ReadonlySet<string> = new Set(['i02', 'i03', 'i07', 'i18', 'i48', 'i57', 'i69', 'i70', 'i71', 'i73', 'i74']);

/**
 * Column names of the INFO.* functions, verified against a live Fabric semantic model. Without them the agent guesses (INFO.VIEW
 * names on the raw INFO functions, SUM over a table expression) and every wrong guess costs a whole round of a step that is only about 190 s long.
 */
export const DAX_METADATA_REFERENCE = [
  'Metadata queries (column names verified on this engine; an INFO table exposes exactly these columns, so never guess others):',
  '- INFO.VIEW.TABLES(): Name, IsHidden, StorageMode, Description, DataCategory, Expression',
  '- INFO.VIEW.COLUMNS(): Table, Name, DataType, DataCategory, IsHidden, IsKey, IsUnique, IsNullable, SummarizeBy, SortByColumn, FormatString, DisplayFolder, Description, Type, SourceColumn, Expression',
  '- INFO.VIEW.MEASURES(): Table, Name, DataType, Expression, FormatString, IsHidden, DisplayFolder, Description',
  '- INFO.VIEW.RELATIONSHIPS(): FromTable, FromColumn, ToTable, ToColumn, IsActive, CrossFilteringBehavior, FromCardinality, ToCardinality, SecurityFilteringBehavior, RelyOnReferentialIntegrity',
  '- INFO.PARTITIONS(): TableID, Name, Type, Mode, QueryDefinition, State (TableID matches INFO.TABLES()[ID]; the TMDL files also hold every partition definition)',
  '- INFO.CALCDEPENDENCY(): OBJECT_TYPE, TABLE, OBJECT, EXPRESSION, REFERENCED_OBJECT_TYPE, REFERENCED_TABLE, REFERENCED_OBJECT',
  '- INFO.STORAGETABLES(): DIMENSION_NAME (table), ROWS_COUNT',
  '- INFO.STORAGETABLECOLUMNS(): DIMENSION_NAME (table), ATTRIBUTE_NAME (column), COLUMN_TYPE, COLUMN_ENCODING, DICTIONARY_SIZE',
  '- INFO.STORAGETABLECOLUMNSEGMENTS(): DIMENSION_NAME (table), COLUMN_ID (for example "Amount (137)"; POS_TO_ID is a table row-position structure, not a column), USED_SIZE, RECORDS_COUNT',
  'The raw INFO.TABLES/COLUMNS/MEASURES/RELATIONSHIPS use IDs (TableID, ExplicitName, FromColumnID) instead of the names above, so prefer the INFO.VIEW versions. SUM only accepts a column: total an INFO table with SUMX(INFO.X(), [col]) or GROUPBY(INFO.X(), [key], "Total", SUMX(CURRENTGROUP(), [col])).',
  'Model memory: ROW("TotalBytes", SUMX(INFO.STORAGETABLECOLUMNS(), [DICTIONARY_SIZE]) + SUMX(INFO.STORAGETABLECOLUMNSEGMENTS(), [USED_SIZE])); divide bytes by 1048576 for MB. Per table: GROUPBY(INFO.STORAGETABLECOLUMNSEGMENTS(), [DIMENSION_NAME], "DataBytes", SUMX(CURRENTGROUP(), [USED_SIZE])), and the same over INFO.STORAGETABLECOLUMNS() with [DICTIONARY_SIZE]. Per column: GROUPBY(..., [DIMENSION_NAME], [COLUMN_ID], ...) inside TOPN(10, ..., [DataBytes], DESC), where the column name is LEFT([COLUMN_ID], FIND(" (", [COLUMN_ID], 1, LEN([COLUMN_ID]) + 1) - 1).',
  'Project only the columns you need with SELECTCOLUMNS and cap long listings with TOPN: every returned row makes the next response slower. Send independent queries in one round. If a column is rejected, list the real ones once with EVALUATE TOPN(1, INFO.X()) instead of guessing again.',
].join('\n');

/** A short correction appended to a failed query so the agent fixes the cause instead of retrying variations of the same mistake. */
export function daxErrorHint(message: string): string {
  if (/Column '[^']+' cannot be found/i.test(message)) {
    return ' Hint: INFO functions expose a fixed set of columns (see the metadata reference in the task); list the real ones once with EVALUATE TOPN(1, INFO.VIEW.COLUMNS()) (or the INFO function you used) instead of guessing names.';
  }
  if (/\bSUM function only accepts a column reference/i.test(message)) {
    return ' Hint: SUM takes a column only. Over a table expression use SUMX(INFO.X(), [col]) or GROUPBY(INFO.X(), [key], "Total", SUMX(CURRENTGROUP(), [col])).';
  }
  return '';
}

export function foundryGuidance(id: string): Guidance {
  const shared = guidanceFor(id) as Guidance;
  const rewrites = FOUNDRY_REWRITES[id];
  if (!rewrites) return shared;
  return { ...shared, how: rewrites.reduce((how, [from, to]) => how.replace(from, to), shared.how) };
}
