import { foundryGuidance } from './foundryGuidance.js';
import { PREP_FOR_AI_ITEMS } from './prepForAi.js';
import { AI_FACT_ITEMS, AI_SCOPE_ITEMS } from './aiScope.js';
import { DATA_AGENT_ITEMS, FINDINGS_ITEMS, GIT_ITEMS, REPORT_ITEMS, VISUAL_ITEMS, type Item, type Section } from './engine.js';
import { contractOf, wordsOf } from './core/fixContracts.js';
import { TIER_LABELS, recommendedWhy, tierOf, type Tier } from './readiness.js';
import { isDraftable, routeOf, type Route } from './routes.js';

/**
 * How each checklist item is verified in this edition: the evidence it gets and the limit its finding states. The table in
 * docs/task-coverage.md is generated from this and from the guidance the agents receive, so it cannot drift from what they are told.
 */

/** Checks whose evidence is a simulation or a replay by the agent, and what the finding discloses about it. `says` must appear in the guidance of the item. */
export const LIMITS: Record<string, { note: string; says: RegExp }> = {
  i02: { note: 'Own assessment of the rule families, not the output of the Best Practice Analyzer notebook or Tabular Editor', says: /never present it as the output of the Best Practice Analyzer notebook/ },
  i03: { note: 'Own analysis of the live storage metadata, not the output of the Memory Analyzer notebook', says: /never present it as the output of the Semantic Model Memory Analyzer notebook/ },
  i07: { note: 'Own timings of the measures (run twice, no cold cache), not Performance Analyzer output', says: /not Performance Analyzer output/ },
  i14: { note: 'Only the reports of the model\'s own workspace can be listed', says: /Reports in other workspaces cannot be listed from here: say so/ },
  i29: { note: 'Matching of questions to verified answers is simulated (Copilot\'s matcher has no API)', says: /this part is a simulation/ },
  i40: { note: 'The agent plays the Data Agent: no conversation with the real Data Agent', says: /no conversation with the real Data Agent took place/ },
  i45: { note: 'The agent plays the Data Agent: no conversation with the real Data Agent', says: /no conversation with the real Data Agent took place/ },
  i47: { note: 'Derived from this review\'s own verdicts', says: /come from this review's own earlier verdicts/ },
  i50: { note: 'Matching of questions to verified answers is simulated, not run in Copilot', says: /simulated, not run in Copilot/ },
  i51: { note: 'The Python SDK is not used: the few-shot examples are replayed with DAX', says: /Python SDK itself was not used/ },
  i52: { note: 'The diagnostics logs are not accessible: the failures are reproduced and diagnosed instead', says: /diagnostics logs were not available/ },
  i53: { note: 'Derived from this review\'s own verdicts, not from a history of iterations', says: /not from a history of earlier iterations/ },
  i54: { note: 'Deployment pipelines are not read, so only Git is verified', says: /use of deployment pipelines could not be verified/ },
  i76: { note: 'The agent writes the phrasings and the DAX itself: it shows how ambiguous the model is, not how much the real Data Agent varies between attempts', says: /not how much the real Data Agent varies from one attempt to the next/ },
  i78: { note: 'Not applicable to a model on the Copilot tooling experience, where the service makes Q&A unavailable; otherwise Q&A is being retired (announced for February 2027)', says: /Copilot tooling experience[\s\S]*February 2027/ },
  i79: { note: 'Only the reports of the model\'s own workspace can be listed', says: /Reports in other workspaces cannot be listed from here: say so/ },
};

/** The items whose evidence is a simulation or a replay. */
export const SIMULATED_ITEMS: ReadonlySet<string> = new Set(['i29', 'i40', 'i45', 'i50', 'i51', 'i52', 'i76']);

// A guidance that sends the agent to the live model (run_dax, INFO.* functions, DAX it runs). Case-sensitive on purpose: "could not run" or
// "publish_info.json" are not live queries.
const LIVE_PATTERN = /\brun_dax\b|INFO\.[A-Z]{3,}|\bRUN\b|\bRun it\b|\bexecute\b/;

export function evidenceSources(item: Pick<Item, 'id'>, section: Pick<Section, 'scope'>): string[] {
  const how = foundryGuidance(item.id).how;
  return [
    'TMDL',
    ...(LIVE_PATTERN.test(how) ? ['live DAX'] : []),
    ...(PREP_FOR_AI_ITEMS.has(item.id) ? ['Prep for AI digest'] : []),
    ...(AI_SCOPE_ITEMS.has(item.id) ? ['AI scope'] : []),
    ...(AI_FACT_ITEMS.has(item.id) ? ['Computed facts'] : []),
    ...(section.scope === 'dataagent' || DATA_AGENT_ITEMS.has(item.id) ? ['Data Agent digest'] : []),
    ...(REPORT_ITEMS.has(item.id) || VISUAL_ITEMS.has(item.id) ? ['report scan'] : []),
    ...(GIT_ITEMS.has(item.id) ? ['Git'] : []),
    ...(FINDINGS_ITEMS.has(item.id) ? ['earlier findings'] : []),
    ...(SIMULATED_ITEMS.has(item.id) ? ['simulation'] : []),
  ];
}

export interface CoverageRow { id: string; section: string; critical: boolean; tier: Tier; /** Strongly recommended: an important check with a label of its own. */ recommended: boolean; text: string; how: string; sources: string[]; fix: string; limit: string }

const OTHER_FIXES: Record<Route, string> = {
  'agent-editable': '',
  'user-config': 'A draft to paste in Prep data for AI',
  'desktop-config': 'A draft to type in Power BI Desktop (the Synonyms box of the Properties pane)',
  'data-agent': 'A draft to paste in the Data Agent',
  'service-only': 'None: only the Power BI service or a report can change it',
  process: 'None: a step for people, not a change to the model',
};

/** What the Improve page can propose for a finding of the item: the changes that count as a fix of it, or what else it offers. */
export function fixOf(id: string): string {
  const found = contractOf(id);
  const route = routeOf(id, false);
  if (!found) return OTHER_FIXES[route];
  const counts = `Changes to ${wordsOf(found.resolves)}${found.alongside.length ? ` (and ${wordsOf(found.alongside)} where the change needs them)` : ''}`;
  const draft = isDraftable(route) ? OTHER_FIXES[route] : '';
  return draft ? `${counts}; otherwise ${draft.charAt(0).toLowerCase()}${draft.slice(1)}` : counts;
}

export function coverageRows(sections: Section[]): CoverageRow[] {
  return sections.flatMap((section) => section.items.map((item) => ({
    id: item.id,
    section: section.title,
    critical: item.critical,
    tier: tierOf(item),
    recommended: !!recommendedWhy(item),
    text: item.text,
    how: foundryGuidance(item.id).how,
    sources: evidenceSources(item, section),
    fix: fixOf(item.id),
    limit: LIMITS[item.id]?.note ?? '',
  })));
}

const cell = (text: string) => text.replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');

// The first sentences of the guidance, up to about `max` characters: the full instructions are in packages/functions/src/foundryGuidance.ts.
const excerpt = (text: string, max = 300) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const sentence = cut.lastIndexOf('. ');
  return sentence > max * 0.4 ? cut.slice(0, sentence + 1) : `${cut.slice(0, cut.lastIndexOf(' '))}…`;
};

const SOURCES: [string, string][] = [
  ['TMDL', 'The agent reads the downloaded definition with `list_model_files`, `read_model_file` and `search_model`: the TMDL files, `definition.pbism` and the `Copilot/` parts of Prep for AI.'],
  ['live DAX', 'The agent queries the live model with `run_dax` (DAX and `INFO.*` functions, the returned `executionTimeMs`) with the signed-in user\'s token.'],
  ['Prep for AI digest', 'The function summarises the `Copilot/` parts (AI instructions with their length against the limit, AI data schema, example prompts, Q&A switch) and the storage mode of the tables in the task of every step that has such an item. The verified answers come from Power BI\'s own export of them (the definition API does not return the ones created in Power BI), read when the model is loaded: the digest lists each with its trigger questions, its filters, its fields and the DAX query of its visual, and the trigger overlaps; when the export could not be read it says so, and no check says that there are none. For a model prepared with the Copilot tooling experience it states that Q&A does not apply (the service makes the switch unavailable), so no check recommends turning it on.'],
  ['AI scope', 'For the checks that judge the model itself (`i01`-`i05`, `i07`-`i13`, `i15`, `i57`-`i77`) the function lists what the AI data schema leaves available and what it excludes, from the same view the evaluation of the model uses. Those checks judge what is in scope: an excluded object never lowers a verdict. `i06` (objects that nothing uses or that the tools generated) and the model-wide facts such as size judge the whole model.'],
  ['Computed facts', 'For `i08`-`i13` the function counts, from the definition, the descriptions, the synonyms, the names that look technical, the row labels and the summarization of the objects in scope, so the agent judges exact counts instead of approximating them over a hundred kilobytes of TMDL.'],
  ['Data Agent digest', 'The function reads the definition of the supplied Data Agent once and summarises it (instructions, data sources and selected tables, few-shot examples, publishing details, the runtime it is configured for, comparison with the AI data schema) for the Data Agent sections, `i16` and `i22`.'],
  ['report scan', 'The function reads the reports of the model\'s workspace and lists their report-level measures (`i14`) and the titles of their visuals, hidden pages and visuals included (`i79`).'],
  ['Git', 'The function reads the Git connection of the model\'s and the Data Agent\'s workspaces through the Fabric API (`i54`).'],
  ['earlier findings', 'The function hands over the verdicts recorded so far in the review (`i47`, `i53`).'],
  ['simulation', 'The agent replays or simulates what cannot be run for real; the finding says so.'],
];

export function renderCoverage(sections: Section[]): string {
  const rows = coverageRows(sections);
  const count = (source: string) => rows.filter((row) => row.sources.includes(source)).length;
  return [
    '# Task coverage: how the agents verify each checklist item',
    '',
    'This file is generated by `node scripts/coverage.mjs` (after `npm run functions:build` in `rayfin-app`) from `checklist.md`, `checklist-extra.md`, the guidance in `rayfin-app/packages/functions/src/foundryGuidance.ts` and the evidence sets in `engine.ts` and `prepForAi.ts`. Do not edit it by hand: a test fails when it is out of date.',
    '',
    `Every one of the ${rows.length} items is executed by an agent. The only verdicts are \`pass\`, \`warn\`, \`fail\` and \`not_applicable\`; a check the agent could not complete is shown as an error ("could not finish"), never as a verdict about the model. A check that was assessed before keeps its earlier result when a later run of it does not finish (its row says "Re-run did not finish"); only a check that never had a result shows the error. Where an item cannot be executed in full, the finding states the limit (last column).`,
    '',
    '## Evidence sources',
    '',
    '| Source | Items | What it is |',
    '|---|---:|---|',
    ...SOURCES.map(([source, meaning]) => `| ${source} | ${count(source)} | ${cell(meaning)} |`),
    '',
    'The app builds one task per step of at most three items of a checklist section, so a digest reaches every item whose guidance refers to it; the table lists those items.',
    '',
    '## Items',
    '',
    'The column *What the Improve page can propose* says which changes to the model definition count as a fix of the item (see [What counts as a fix of a check](architecture.md#what-counts-as-a-fix-of-a-check)): a proposal that changes anything else, or nothing of the kind, is not offered.',
    '',
    'The column *Tier* says how much the item weighs on enabling the model for Copilot: a **showstopper** is worth fixing first (while it fails it holds the score below High, but it never stops the final approval), **important** and **nice to have** items only move the score, and a few important ones are **strongly recommended**, never required. See [Copilot readiness](readiness.md).',
    '',
    '| Item | Section | Tier | Checklist item (as served) | How the agent verifies it | Evidence source | What the Improve page can propose | Limit stated in the finding |',
    '|---|---|:---:|---|---|---|---|---|',
    ...rows.map((row) => `| ${row.id} | ${cell(row.section)} | ${TIER_LABELS[row.tier]}${row.recommended ? ', strongly recommended' : ''} | ${cell(row.text)} | ${cell(excerpt(row.how))} | ${row.sources.join(', ')} | ${cell(row.fix)} | ${cell(row.limit)} |`),
    '',
  ].join('\n');
}
