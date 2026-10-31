import { guidanceFor } from './core/prompts.js';

interface Guidance { how: string; manual?: boolean }

/**
 * The shared per-item guidance was written for the local edition, which queries through a directly connected MCP server,
 * clears caches and opens Skill reference files. This edition runs every query through run_dax, cannot clear a cache and
 * its agents cannot open Skill files, so the affected phrases are restated here without changing the shared text.
 */
export const FOUNDRY_REWRITES: Record<string, [from: string, to: string][]> = {
  i02: [['against the live model via MCP', 'against the model files and live INFO queries (run_dax)']],
  i03: [['via dax_query_operations', 'via run_dax']],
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

export function foundryGuidance(id: string): Guidance {
  const shared = guidanceFor(id) as Guidance;
  const rewrites = FOUNDRY_REWRITES[id];
  if (!rewrites) return shared;
  return { ...shared, how: rewrites.reduce((how, [from, to]) => how.replace(from, to), shared.how) };
}
