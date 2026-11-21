// The report of "Aurora Retail - AI Ready" and the verified answers that are made from its visuals.
//
// A verified answer is a visual that a person approved, with the questions that trigger it. Power BI makes one from a visual of a report that is bound to the model, in the Power BI service (the visual's
// "More options" menu, "Set up a verified answer") or in Power BI Desktop, and keeps it in the model's Prep data for AI settings. The definition API neither returns nor accepts verified answers, so the
// answers themselves are made by a person (docs/demo-models.md says how); what this file gives them is the report to start from: one page with five visuals, one per answer, and the answers' trigger
// phrases and filters, which are the contract between the report and the model's AI instructions.
//
// Rules of Prep data for AI that the report keeps (checked by checkReport and by the tests): a visual uses only the columns and measures of the model that the AI can see, never a measure of the report,
// no slicer is used (slicers are not carried into a verified answer), the visuals do not filter each other (an answer made from a visual keeps whatever another visual's selection put on it), each
// visual carries up to three filters with no value chosen (those are the filters a user can ask for in the question), and each answer has five to seven trigger phrases that are complete questions,
// in formal and in conversational wording.
import { createHash } from 'node:crypto';
import { GUID } from '../lib/cli.mjs';

export const REPORT_NAME = 'Aurora Retail - AI Ready Overview';
export const REPORT_KEY = 'ai-ready-report';
const SCHEMA = 'https://developer.microsoft.com/json-schemas/fabric/item/report';
const PAGE = { width: 1280, height: 720 };
/** Where the five visuals go: three on the top row, two wider ones below. */
const GRID = [
  { x: 20, y: 20, width: 400, height: 320 },
  { x: 440, y: 20, width: 400, height: 320 },
  { x: 860, y: 20, width: 400, height: 320 },
  { x: 20, y: 360, width: 610, height: 340 },
  { x: 650, y: 360, width: 610, height: 340 },
];
/** The visual types that a verified answer can be made from and that this report uses. */
export const SUPPORTED_VISUALS = ['barChart', 'columnChart', 'lineChart'];
export const MIN_TRIGGERS = 5;
export const MAX_TRIGGERS = 7;
export const MAX_FILTERS = 3;

const column = (entity, property) => ({ kind: 'Column', entity, property });
const measure = (entity, property) => ({ kind: 'Measure', entity, property });
const named = ({ entity, property }) => `${entity}[${property}]`;

/**
 * The five visuals, in reading order, each with the verified answer that is made from it. `sort` is the field of the sort (the measure, or the category of a trend) and `order` its direction.
 * `filters` are the columns that a user may ask for ("... for 2024", "... in the Online channel"): they are put on the visual with no value chosen, so Power BI offers them under "Available to viewers".
 */
export const VISUALS = [
  {
    key: 'net-sales-by-category', type: 'barChart', title: 'Net sales by product category',
    category: column('Product', 'Category'), value: measure('Sales', 'Net Sales'), sort: measure('Sales', 'Net Sales'), order: 'Descending',
    answer: {
      triggers: [
        'What are net sales by product category?',
        'Show me net sales for each product category',
        'Which product categories sell the most?',
        'How do sales compare across categories?',
        'Which category brings in the most revenue?',
        'Break down net sales by category',
      ],
      filters: [column('Date', 'Year'), column('Store', 'Sales Channel'), column('Store', 'Region')],
    },
  },
  {
    key: 'net-sales-by-month', type: 'lineChart', title: 'Net sales by month',
    category: column('Date', 'Year Month'), value: measure('Sales', 'Net Sales'), sort: column('Date', 'Year Month'), order: 'Ascending',
    answer: {
      triggers: [
        'What are net sales by month?',
        'Show me the monthly net sales trend',
        'How have sales changed over time?',
        'How is revenue trending month by month?',
        'Are monthly sales going up or down?',
        'What does the sales trend look like for each month?',
      ],
      filters: [column('Date', 'Year'), column('Product', 'Category'), column('Store', 'Sales Channel')],
    },
  },
  {
    key: 'return-rate-by-brand', type: 'barChart', title: 'Return rate by brand',
    category: column('Product', 'Brand'), value: measure('Sales', 'Return Rate'), sort: measure('Sales', 'Return Rate'), order: 'Descending',
    answer: {
      triggers: [
        'What is the return rate by brand?',
        'Which brands have the highest return rate?',
        'Show me returned units as a share of units sold by brand',
        'Which brand has the highest percentage of units returned?',
        'How do return rates compare across brands?',
        'What percentage of units sold gets returned for each brand?',
      ],
      filters: [column('Date', 'Year'), column('Product', 'Category'), column('Store', 'Sales Channel')],
    },
  },
  {
    key: 'units-on-hand-by-warehouse', type: 'columnChart', title: 'Units on hand by warehouse',
    category: column('Warehouse', 'Warehouse Name'), value: measure('Inventory Snapshot', 'Units on Hand'), sort: measure('Inventory Snapshot', 'Units on Hand'), order: 'Descending',
    answer: {
      triggers: [
        'How many units are in stock by warehouse?',
        'What is the current inventory by warehouse?',
        'Show me units on hand for each warehouse',
        'Which warehouse holds the most stock?',
        'How much stock do we have in each warehouse?',
        'What are the stock levels by warehouse?',
      ],
      filters: [column('Product', 'Category'), column('Date', 'Year Month'), column('Warehouse', 'Country')],
    },
  },
  {
    key: 'on-time-delivery-by-supplier', type: 'barChart', title: 'On-time delivery rate by supplier',
    category: column('Supplier', 'Supplier Name'), value: measure('Purchase Orders', 'On-Time Delivery %'), sort: measure('Purchase Orders', 'On-Time Delivery %'), order: 'Descending',
    answer: {
      triggers: [
        'What is the on-time delivery rate by supplier?',
        'How reliable is each supplier on delivery?',
        'Show me supplier on-time delivery performance',
        'How often does each supplier deliver on time?',
        'How does OTD compare across suppliers?',
        'What percentage of purchase order lines arrive on time for each supplier?',
      ],
      filters: [column('Date', 'Year'), column('Product', 'Category'), column('Warehouse', 'Warehouse Name')],
    },
  },
];

/** The verified answers to make from the visuals: what a person types and chooses in Prep data for AI. */
export const VERIFIED_ANSWERS = VISUALS.map(({ key, title, type, category, value, answer }) => ({
  key, title, visualType: type, by: named(category), measure: named(value), triggers: answer.triggers, filters: answer.filters.map(named),
}));

/** Every field the report uses (visuals and filters), once, as { kind, entity, property }. */
export function reportFields(visuals = VISUALS) {
  const seen = new Map();
  for (const visual of visuals) {
    for (const field of [visual.category, visual.value, visual.sort, ...visual.answer.filters]) seen.set(`${field.kind}:${named(field)}`, field);
  }
  return [...seen.values()];
}

const visibleInAi = (object) => !(object.hidden || object.aiHidden);

/**
 * What is wrong with the report for the model it is bound to, in sentences: a field that does not exist, is hidden from the AI (a verified answer does not work with hidden fields) or is
 * a measure of another table, a visual or an answer that breaks a rule of Prep data for AI, a name used twice, and a visual that leaves the page or lies on another.
 */
export function checkReport(spec, visuals = VISUALS) {
  const problems = [];
  const tables = new Map(spec.tables.map((table) => [table.name, table]));
  const seenKeys = new Set();
  for (const visual of visuals) {
    if (seenKeys.has(visual.key)) problems.push(`The visual ${visual.key} is defined twice.`);
    seenKeys.add(visual.key);
    if (!SUPPORTED_VISUALS.includes(visual.type)) problems.push(`${visual.key}: ${visual.type} is not a visual type that a verified answer can be made from here (${SUPPORTED_VISUALS.join(', ')}).`);
    const { triggers, filters } = visual.answer;
    if (triggers.length < MIN_TRIGGERS || triggers.length > MAX_TRIGGERS) problems.push(`${visual.key}: ${triggers.length} trigger phrases; Prep data for AI advises ${MIN_TRIGGERS} to ${MAX_TRIGGERS}.`);
    if (new Set(triggers.map((phrase) => phrase.toLowerCase())).size !== triggers.length) problems.push(`${visual.key}: a trigger phrase is used twice.`);
    for (const phrase of triggers) if (phrase.length > 500 || !/^[A-Z]/.test(phrase) || phrase.trim().split(/\s+/).length < 4) problems.push(`${visual.key}: "${phrase}" is not a complete question or request.`);
    if (filters.length < 1 || filters.length > MAX_FILTERS) problems.push(`${visual.key}: ${filters.length} filters; a verified answer takes one to ${MAX_FILTERS}.`);
    if (new Set(filters.map(named)).size !== filters.length) problems.push(`${visual.key}: a filter is listed twice.`);
    for (const filter of filters) if (filter.kind !== 'Column') problems.push(`${visual.key}: the filter ${named(filter)} is not a column.`);
  }
  for (const field of reportFields(visuals)) {
    const table = tables.get(field.entity);
    if (!table) { problems.push(`${named(field)}: the model has no table ${field.entity}.`); continue; }
    if (table.aiHidden) problems.push(`${named(field)}: the table is hidden from the AI.`);
    const found = (field.kind === 'Column' ? table.columns : table.measures ?? []).find((candidate) => candidate.name === field.property);
    if (!found) problems.push(`${named(field)}: the ${field.kind.toLowerCase()} does not exist in ${field.entity}.`);
    else if (!visibleInAi(found)) problems.push(`${named(field)}: the ${field.kind.toLowerCase()} is hidden, and a verified answer does not work with hidden fields.`);
  }
  visuals.forEach((visual, index) => {
    const box = GRID[index];
    if (!box) { problems.push(`${visual.key}: the page has room for ${GRID.length} visuals.`); return; }
    if (box.x < 0 || box.y < 0 || box.x + box.width > PAGE.width || box.y + box.height > PAGE.height) problems.push(`${visual.key}: the visual leaves the page.`);
  });
  for (let i = 0; i < Math.min(visuals.length, GRID.length); i++) {
    for (let j = i + 1; j < Math.min(visuals.length, GRID.length); j++) {
      const a = GRID[i];
      const b = GRID[j];
      if (a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height) problems.push(`${visuals[i].key} and ${visuals[j].key} lie on each other.`);
    }
  }
  return problems;
}

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
/** A name that is the same for the same text, so that the report is the same every time it is built. */
const id = (text) => createHash('sha1').update(`aurora-report|${text}`).digest('hex').slice(0, 20);
const fieldOf = ({ kind, entity, property }) => ({ [kind]: { Expression: { SourceRef: { Entity: entity } }, Property: property } });
const projection = (field) => ({ field: fieldOf(field), queryRef: `${field.entity}.${field.property}`, nativeQueryRef: field.property });
const literal = (value) => ({ expr: { Literal: { Value: value } } });
const text = (value) => literal(`'${String(value).replace(/'/g, "''")}'`);

function visualPart(visual, index) {
  const box = GRID[index];
  const z = 1000 * (index + 1);
  return {
    $schema: `${SCHEMA}/definition/visualContainer/2.0.0/schema.json`,
    name: id(`visual|${visual.key}`),
    position: { x: box.x, y: box.y, z, height: box.height, width: box.width, tabOrder: z },
    visual: {
      visualType: visual.type,
      query: {
        queryState: {
          Category: { projections: [{ ...projection(visual.category), active: true }] },
          Y: { projections: [projection(visual.value)] },
        },
        sortDefinition: { sort: [{ field: fieldOf(visual.sort), direction: visual.order }] },
      },
      objects: { labels: [{ properties: { show: literal('true') } }] },
      visualContainerObjects: { title: [{ properties: { show: literal('true'), text: text(visual.title) } }] },
      drillFilterOtherVisuals: true,
    },
    filterConfig: {
      filters: visual.answer.filters.map((filter) => ({ name: id(`filter|${visual.key}|${named(filter)}`), field: fieldOf(filter), type: 'Categorical', howCreated: 'User' })),
    },
  };
}

/** What a report says about each of its visuals, by the name of the visual: its type, its title, the fields it shows and the filters it carries. */
function describeVisuals(parts) {
  const visuals = new Map();
  for (const part of parts) {
    if (!/\/visuals\/[^/]+\/visual\.json$/.test(part.path)) continue;
    let json;
    try { json = JSON.parse(part.text); } catch { continue; }
    const fields = [];
    const collect = (node) => {
      if (!node || typeof node !== 'object') return;
      for (const kind of ['Column', 'Measure']) {
        const field = node[kind];
        if (field?.Expression?.SourceRef?.Entity && field.Property) fields.push(`${kind}:${field.Expression.SourceRef.Entity}[${field.Property}]`);
      }
      for (const value of Object.values(node)) collect(value);
    };
    collect(json.visual?.query?.queryState);
    const filters = [];
    for (const filter of json.filterConfig?.filters ?? []) { const before = fields.length; collect(filter.field); filters.push(...fields.splice(before)); }
    visuals.set(json.name, { type: json.visual?.visualType, fields: [...new Set(fields)].sort(), filters: [...new Set(filters)].sort() });
  }
  return visuals;
}

/** The interactions that a page sets between its visuals, as sorted `source>target:type` texts; a visual that has none says nothing, so that is the Power BI default. */
function describeInteractions(parts) {
  const interactions = [];
  for (const part of parts) {
    if (!/\/pages\/[^/]+\/page\.json$/.test(part.path)) continue;
    try {
      for (const { source, target, type } of JSON.parse(part.text).visualInteractions ?? []) interactions.push(`${source}>${target}:${type}`);
    } catch { /* a page that is not JSON has none */ }
  }
  return interactions.sort();
}

/**
 * Compares the report that was sent with the one that Fabric returns: a visual that did not come back, one that changed its type, its fields or its filters, interactions between the visuals
 * that were dropped, and a report that is no longer bound to the model. { summary, problems }.
 */
export function compareReportRoundTrip(sent, returned, modelId) {
  const problems = [];
  const want = describeVisuals(sent);
  const got = describeVisuals(returned);
  for (const [name, visual] of want) {
    const back = got.get(name);
    if (!back) { problems.push(`the visual ${name} did not come back`); continue; }
    if (back.type !== visual.type) problems.push(`the visual ${name} came back as ${back.type}, not ${visual.type}`);
    if (back.fields.join('|') !== visual.fields.join('|')) problems.push(`the fields of the visual ${name} changed: ${back.fields.join(', ')} instead of ${visual.fields.join(', ')}`);
    if (back.filters.join('|') !== visual.filters.join('|')) problems.push(`the filters of the visual ${name} changed: ${back.filters.join(', ')} instead of ${visual.filters.join(', ')}`);
  }
  const interactions = describeInteractions(sent);
  const interactionsBack = new Set(describeInteractions(returned));
  const lost = interactions.filter((interaction) => !interactionsBack.has(interaction));
  if (lost.length) problems.push(`${lost.length} of the ${interactions.length} interactions between the visuals did not come back, so a selection in one visual could filter another`);
  const pbir = returned.find((part) => part.path === 'definition.pbir')?.text ?? '';
  if (!pbir.toLowerCase().includes(String(modelId).toLowerCase())) problems.push('definition.pbir does not name the semantic model');
  return {
    summary: `${returned.length} parts, ${[...want.keys()].filter((name) => got.has(name)).length} of ${want.size} visuals came back with their fields and filters, and ${interactions.length - lost.length} of ${interactions.length} interactions between them`,
    problems,
  };
}

/**
 * The files of the report (PBIR) as { path, text }[], bound to the semantic model with this id: one page "Overview" with the five visuals. Visuals have descriptive titles (the checklist reads them),
 * use only fields of the model, and carry the filters that their verified answer offers.
 */
export function buildReport({ modelId, visuals = VISUALS } = {}) {
  if (!GUID.test(String(modelId))) throw new Error('buildReport needs the id of the semantic model the report is bound to.');
  const page = id('page|overview');
  const parts = [];
  const add = (path, value) => parts.push({ path, text: json(value) });
  add('definition.pbir', {
    $schema: `${SCHEMA}/definitionProperties/2.0.0/schema.json`,
    version: '4.0',
    datasetReference: { byConnection: { connectionString: `semanticmodelid=${modelId}` } },
  });
  add('definition/version.json', { $schema: `${SCHEMA}/definition/versionMetadata/1.0.0/schema.json`, version: '2.0.0' });
  add('definition/report.json', {
    $schema: `${SCHEMA}/definition/report/3.1.0/schema.json`,
    themeCollection: { baseTheme: { name: 'CY24SU10', reportVersionAtImport: { visual: '2.0.0', report: '3.1.0', page: '2.0.0' }, type: 'SharedResources' } },
    settings: { useStylableVisualContainerHeader: true, defaultFilterActionIsDataFilter: true, defaultDrillFilterOtherVisuals: true, allowChangeFilterTypes: true, useEnhancedTooltips: true },
  });
  add('definition/pages/pages.json', { $schema: `${SCHEMA}/definition/pagesMetadata/1.0.0/schema.json`, pageOrder: [page], activePageName: page });
  // A selection in one visual must not filter or highlight the others: Power BI makes a verified answer from a visual as it is shown, and an answer made after a click on a bar of another
  // visual would keep that bar as a filter (a TREATAS in its DAX query) instead of being the plain visual that its trigger phrases describe.
  const names = visuals.map((visual) => id(`visual|${visual.key}`));
  const visualInteractions = names.flatMap((source) => names.filter((target) => target !== source).map((target) => ({ source, target, type: 'NoFilter' })));
  add(`definition/pages/${page}/page.json`, { $schema: `${SCHEMA}/definition/page/2.0.0/schema.json`, name: page, displayName: 'Overview', displayOption: 'FitToPage', height: PAGE.height, width: PAGE.width, visualInteractions });
  visuals.forEach((visual, index) => add(`definition/pages/${page}/visuals/${id(`visual|${visual.key}`)}/visual.json`, visualPart(visual, index)));
  return parts;
}
