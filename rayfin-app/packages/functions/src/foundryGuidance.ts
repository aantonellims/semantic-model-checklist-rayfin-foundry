import { guidanceFor } from './core/prompts.js';
import { EXAMPLE_PROMPTS_ITEM, INSTRUCTION_ITEMS, SERVICE_ONLY_ITEMS } from './prepForAi.js';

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
 * The shared guidance says Prep for AI settings (verified answers, AI instructions, the AI data schema) are not in the definition and answers
 * manual. They are: Fabric returns them as the Copilot/ parts, and the app puts a digest of them into the task (see prepForAi.ts). These checks
 * are therefore restated to assess the configuration itself; what is absent is "not configured", never "not visible".
 */
export const FOUNDRY_OVERRIDES: Record<string, Guidance> = {
  i10: { how: 'Synonyms live in the AI data schema (the synonym counts in the Prep for AI configuration of this task) and in the linguistic metadata of cultures/*.tmdl. Judge whether the main business objects (key measures, entity tables and the columns people filter by) carry the alternative terms users would type, not the raw count. pass = the main objects have synonyms; warn = only some do (name the important ones that lack them and propose synonyms); fail = no synonyms anywhere (propose synonyms for the key entities).' },
  i17: { how: 'Assess the AI data schema selection in the Prep for AI configuration of this task (which tables, columns and measures are selected for the AI). A lean selection keeps what answers real questions and excludes date helper and auto date tables, keys and ids, technical or audit columns, and helper or duplicate measures. fail = technical or irrelevant objects are selected in quantity (for example every table, column and measure is still selected); warn = a few remain; pass = the selection is lean. Inspect the TMDL (names, isHidden, keys, summarization) to decide which objects are technical, and give the exact tables, columns and measures to exclude and to keep in the recommendation.' },
  i21: { how: 'Using the Prep for AI configuration of this task, find fields that are hidden in the model (isHidden) or excluded from the AI data schema (Hidden) although verified answers use them or people would ask about them (measures, key dimensions, the columns the example prompts mention). fail = such a field is hidden or excluded; pass = every field needed is visible. Name each field. With no verified answers, judge the fields the example prompts and the likely common questions need.' },
  i22: { how: 'The Data Agent table selection is not part of the semantic model, so it cannot be checked here. Answer manual, and list the exact tables to select in the Data Agent: the tables marked Visible in the AI data schema of the Prep for AI configuration, and which ones to leave out.', manual: true },
  i23: { how: 'The common questions the team identified are kept as example prompts and as verified answer trigger questions (both are in the Prep for AI configuration). pass = about 5 or more specific business questions that cover the main facts of the model; warn = only a few or generic ones, or none captured (propose 5-8 common questions grounded in the actual measures and dimensions).' },
  i24: { how: 'Assess the verified answers in the Prep for AI configuration. None configured = fail: say so (and that Q&A is off when it is, since that blocks creating them) and propose 3-5 verified answers, each with the question, the visual type that suits it (card for one KPI, bar for a ranking, line for a trend, table for a list) and the exact fields. When they exist, judge each visual type against its question and check that its fields exist (the configuration lists problems): pass = all suitable; warn = some unsuitable or incomplete; fail = most are unsuitable.' },
  i25: { how: 'Count the trigger questions of each verified answer (target 5-7) and judge that each is a complete question rather than a partial phrase. No verified answers = not_applicable (the previous item already reports that none exist). pass = every answer has 5-7 (or a few more) complete questions; warn = some answers have only 3-4 or contain fragments; fail = most answers have fewer than 3 or are mostly fragments. Name the weakest answer and write 5-7 better trigger questions for it.' },
  i26: { how: 'Judge whether the trigger questions of each verified answer mix formal phrasing ("What is the scrap rate by manufacturer?") and conversational phrasing ("which machines scrap the most"). No verified answers = not_applicable. pass = both styles in every answer; warn = one style only, or the mix is missing in some answers (give examples to add).' },
  i27: { how: 'Check the filters configured on each verified answer (at most 3 are supported). No verified answers = not_applicable. pass = 1-3 sensible filters per answer (date, region, product...); warn = answers without any filter (propose the best 3 fields); fail = an answer with more than 3.' },
  i28: { how: 'Check every field used by the verified answers (the Prep for AI configuration lists each one and flags fields that are hidden in the model, excluded from the AI data schema or missing). No verified answers = not_applicable. pass = all fields visible; fail = any hidden, excluded or missing field (name it and the fix).' },
  i29: { how: 'Whether trigger questions match their verified answer can only be tested in the Copilot or Data Agent interface. No verified answers = not_applicable. Otherwise answer manual and give a concrete test plan: per verified answer the exact trigger questions, three paraphrases that should still match and two near-miss questions that should not.' },
  i30: { how: 'Assess the AI instructions in the Prep for AI configuration (the full text is shown when they exist). Look for business terminology: organisation-specific terms, abbreviations and metric definitions with the measure to use. pass = defined; warn = partly (name the missing terms); fail = no AI instructions, or no glossary, while the model has jargon (cryptic or abbreviated names, acronyms, domain terms in measure and column names); not_applicable only when the model has no organisation-specific terms. Whenever the verdict is not pass, draft the glossary lines using real object names.' },
  i31: { how: 'Check that the AI instructions define time periods: fiscal year start, the default window when a question names none, what YTD or last N days mean. Inspect the Date table and the time-intelligence measures to see what needs defining. pass = defined; fail = not defined while the model has fiscal columns, time-intelligence measures or rolling-window logic; warn = not defined, with only a plain calendar Date table; not_applicable = the model has no dates. Whenever not pass, draft the exact lines.' },
  i32: { how: 'Check that the AI instructions say which measure answers which common question. Look in the model for overlapping or near-synonymous measures (several revenue, sales, cost or yield measures, variants by unit or period). pass = a preference is stated for those; fail = nothing stated while such overlaps exist; not_applicable = one clear measure per concept. Whenever not pass, draft the mapping with real measure names.' },
  i33: { how: 'Find tables with several date columns (created, closed, due, ship, order...) in the TMDL. Check that the AI instructions say which date is the default for each. pass = stated; fail = not stated while such tables exist; not_applicable = every table has a single date. Whenever not pass, draft the default-date rules with real table and column names.' },
  i34: { how: 'Check the AI instructions for default groupings and analysis preferences (for example by month or by region, top N, sort order). pass = stated; warn = not stated (draft them from the relationships and the main dimensions).' },
  i35: { how: 'Check the AI instructions for example DAX that guides complex patterns (last N days, year over year, top N, ratio of totals). pass = present, and every table, column and measure it names exists; warn = absent while the model has such patterns, or an example names an object that does not exist; not_applicable = the model has nothing complex. Whenever not pass, draft 2-3 examples with real names.' },
  i36: { how: 'The Prep for AI configuration lists the calculation groups, field parameters and DAX user-defined functions found in the model. None = not_applicable. Otherwise pass = the AI instructions explain how to use each; fail = they do not mention them. Draft the explanation lines with real names.' },
  i37: { how: 'Judge the quality of the AI instructions: clear and specific, no conflicting or duplicated rules, not too long (hard limit 10,000 characters; the length is in the Prep for AI configuration). No AI instructions = not_applicable (the missing content is reported by the items above). pass = concise and unambiguous; warn = verbose, vague or partly conflicting; fail = over the limit or contradictory. Quote the problem lines.' },
  i38: { how: 'Compare the AI instructions with the verified answers (measure choices, definitions, date fields, filters): contradictions make the AI answer inconsistently. If either one is not configured = not_applicable. Otherwise pass = consistent; fail = a concrete contradiction (quote both sides).' },
  i39: { how: 'Call read_data_agent_definition and compare the tables selected in the Data Agent with the tables marked Visible in the AI data schema of the Prep for AI configuration. List mismatches (selected in the Data Agent but excluded in Prep for AI, or selected in Prep for AI but missing from the Data Agent). If the definition cannot be read, answer manual.' },
};

const SERVICE_ONLY_NOTE = ' Set fixable to false: verified answers are created in the Power BI service, not by editing the definition.';
const INSTRUCTIONS_FIX_NOTE = ' Set fixable to true only when Copilot/Instructions/instructions.md already exists with content (the fix preview edits existing files and cannot create one), otherwise to false.';
const EXAMPLE_PROMPTS_FIX_NOTE = ' Set fixable to true only when Copilot/examplePrompts.json already exists (the fix preview edits existing files and cannot create one), otherwise to false.';

/** Extra steps added after the shared (and rewritten) guidance of checks that also look at the AI data schema. */
const FOUNDRY_APPENDICES: Record<string, string> = {
  i18: ' Then compare with the AI data schema in the Prep for AI configuration: report every dependency that is excluded from it or hidden in the model while a measure that needs it is selected.',
  i19: ' Then say which of these helper measures are still selected (Visible) in the AI data schema of the Prep for AI configuration and which are already excluded.',
  i20: ' Then say which of these duplicate measures are still selected (Visible) in the AI data schema of the Prep for AI configuration and which are already excluded.',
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
  const override = FOUNDRY_OVERRIDES[id];
  if (override) {
    const fixNote = SERVICE_ONLY_ITEMS.has(id) ? SERVICE_ONLY_NOTE : INSTRUCTION_ITEMS.has(id) ? INSTRUCTIONS_FIX_NOTE : id === EXAMPLE_PROMPTS_ITEM ? EXAMPLE_PROMPTS_FIX_NOTE : '';
    return { ...override, how: `${override.how}${fixNote}` };
  }
  const shared = guidanceFor(id) as Guidance;
  const rewrites = FOUNDRY_REWRITES[id];
  const appendix = FOUNDRY_APPENDICES[id];
  if (!rewrites && !appendix) return shared;
  const how = (rewrites ?? []).reduce((text, [from, to]) => text.replace(from, to), shared.how);
  return { ...shared, how: `${how}${appendix ?? ''}` };
}
