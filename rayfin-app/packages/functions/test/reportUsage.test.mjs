import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyChange } from '../dist/core/changeSet.js';
import { impactOf, measuresDependingOn, modelGraphOf, readReportUsage, targetsOf } from '../dist/reportUsage.js';

const MODEL = '00000000-0000-4000-8000-00000000c001';
const json = (value) => JSON.stringify(value);

// ---- Report definitions ----

const field = (kind, entity, property) => ({ [kind]: { Expression: { SourceRef: { Entity: entity } }, Property: property } });
const projection = (inner) => ({ field: inner, queryRef: 'x' });
const connection = (modelId) => json({ version: '4.0', datasetReference: { byConnection: { connectionString: `Data Source=powerbi://api.powerbi.com/v1.0/myorg/Lab;initial catalog=Model;semanticmodelid=${modelId}` } } });

/** A report in the PBIR layout: two pages, three visuals, filters of the report and of a page, a bookmark and a report-level measure. */
function pbirReport() {
  const files = new Map();
  files.set('definition.pbir', connection(MODEL));
  files.set('definition/report.json', json({ filterConfig: { filters: [{ name: 'f0', field: field('Column', 'Product', 'Category'), type: 'Categorical' }] } }));
  files.set('definition/pages/p1/page.json', json({ name: 'p1', displayName: 'Overview', filterConfig: { filters: [{ name: 'f1', field: field('Column', 'Date', 'Year') }] } }));
  files.set('definition/pages/p2/page.json', json({ name: 'p2', displayName: 'Detail' }));
  files.set('definition/pages/p1/visuals/v1/visual.json', json({
    name: 'v1',
    visual: {
      visualType: 'clusteredColumnChart',
      query: {
        queryState: {
          Category: { projections: [projection(field('Column', 'Plants', 'Name'))] },
          Y: { projections: [projection(field('Measure', 'Business Measures', 'Total Sales')), projection({ Aggregation: { Expression: field('Column', 'Sales', 'Amount'), Function: 0 } })] },
        },
        sortDefinition: { sort: [{ field: field('Measure', 'Business Measures', 'Total Sales'), direction: 'Descending' }] },
      },
    },
    // A filter written with an alias: the table is named once, by `From`.
    filterConfig: { filters: [{
      name: 'f2', field: field('Column', 'Product', 'Region'), type: 'Categorical',
      filter: { Version: 2, From: [{ Name: 'p', Entity: 'Product', Type: 0 }], Where: [{ Condition: { In: { Expressions: [{ Column: { Expression: { SourceRef: { Source: 'p' } }, Property: 'Region' } }], Values: [] } } }] },
    }] },
  }));
  files.set('definition/pages/p2/visuals/v2/visual.json', json({
    name: 'v2',
    visual: {
      visualType: 'card',
      query: { queryState: { Values: { projections: [projection(field('Measure', 'Business Measures', 'Total Sales'))] } } },
      // Conditional formatting that is driven by a measure and by a hierarchy level.
      objects: { values: [{ properties: { color: { solid: { color: { expr: { FillRule: { Input: field('Measure', 'Business Measures', 'Margin %') } } } } } } }] },
    },
  }));
  files.set('definition/pages/p2/visuals/v3/visual.json', json({
    name: 'v3',
    visual: {
      visualType: 'tableEx',
      query: { queryState: { Rows: { projections: [projection({ HierarchyLevel: { Expression: { Hierarchy: { Expression: { SourceRef: { Entity: 'Date' } }, Hierarchy: 'Calendar' } }, Level: 'Year' } }), projection(field('Measure', 'Sales', 'Report Margin'))] } } },
    },
  }));
  // A group of visuals has no fields at all and is not a visual that shows data.
  files.set('definition/pages/p2/visuals/g1/visual.json', json({ name: 'g1', visualGroup: { displayName: 'Group' } }));
  files.set('definition/bookmarks/b1.bookmark.json', json({ name: 'b1', explorationState: { sections: { p1: { visualContainers: { v1: { filters: { byExpr: [{ expression: field('Column', 'Plants', 'Region') }] } } } } } } }));
  files.set('definition/reportExtensions.json', json({ name: 'extension', entities: [{ name: 'Sales', measures: [{ name: 'Report Margin', dataType: 'Double', expression: "DIVIDE([Total Profit], SUM(Sales[Amount]) + COUNTROWS('Plant Sites'))" }] }] }));
  return files;
}

const byName = (usage) => Object.fromEntries(usage.fields.map((entry) => [`${entry.kind}:${entry.table}[${entry.name}]`, entry]));

test('a report in the PBIR layout: the fields of its visuals, sort orders, filters, formatting, bookmarks and own measures are found, once each', () => {
  const usage = readReportUsage('r1', 'Sales overview', pbirReport());
  assert.equal(usage.modelId, MODEL);
  assert.deepEqual([usage.format, usage.pages, usage.visuals, usage.truncated], ['PBIR', 2, 3, false]);
  const fields = byName(usage);
  const sales = fields['measure:Business Measures[Total Sales]'];
  assert.deepEqual([sales.visuals, sales.pages, sales.shared], [2, ['Detail', 'Overview'], false], 'a measure is counted in each visual that uses it, and the sort order of a visual is not another visual');
  assert.equal(fields['column:Sales[Amount]'].visuals, 1, 'an aggregation only wraps a column');
  assert.deepEqual(fields['column:Plants[Name]'].pages, ['Overview']);
  assert.equal(fields['measure:Business Measures[Margin %]'].visuals, 1, 'conditional formatting that a measure drives is a use of it');
  assert.equal(fields['column:Product[Region]'].visuals, 1, 'a filter that names its table through an alias is read through the alias');
  const year = fields['column:Date[Year]'];
  assert.deepEqual([year.visuals, year.pages, year.shared], [0, ['Overview'], true], 'a filter of a page is shared, not a visual');
  assert.deepEqual([fields['column:Product[Category]'].shared, fields['column:Product[Category]'].pages], [true, []], 'a filter of the report belongs to no page');
  assert.equal(fields['column:Plants[Region]'].shared, true, 'a bookmark is shared');
  assert.equal(fields['hierarchy:Date[Calendar]'].visuals, 1, 'a hierarchy level is a use of its hierarchy');
});

test("a report-level measure is the report's own, and the model fields its DAX uses are used through it", () => {
  const usage = readReportUsage('r1', 'Sales overview', pbirReport());
  const fields = byName(usage);
  assert.equal(Object.keys(fields).some((key) => key.endsWith('[Report Margin]')), false, 'it is not a field of the model');
  assert.deepEqual(fields['measure:[Total Profit]']?.measures ?? fields['measure:Business Measures[Total Profit]']?.measures, ['Report Margin']);
  assert.deepEqual(fields['column:Sales[Amount]'].measures, ['Report Margin']);
  assert.deepEqual(fields['table:Plant Sites[]']?.measures ?? usage.fields.find((entry) => entry.kind === 'table' && entry.table === 'Plant Sites')?.measures, ['Report Margin']);
});

test('a report in the older layout keeps its visual settings, filters and queries as JSON strings, with aliases for the tables', () => {
  const select = (kind, source, property) => ({ [kind]: { Expression: { SourceRef: { Source: source } }, Property: property }, Name: `${source}.${property}` });
  const container = (name, query) => ({ x: 0, config: json({ name, singleVisual: { visualType: 'columnChart', prototypeQuery: query } }), filters: '[]' });
  const legacy = new Map([
    ['definition.pbir', connection(MODEL)],
    ['report.json', json({
      config: json({ version: '5.0' }),
      filters: json([{ expression: field('Column', 'Date', 'Year'), type: 'Categorical' }]),
      sections: [
        {
          name: 'ReportSection', displayName: 'Page 1', filters: '[]',
          visualContainers: [
            container('a', { Version: 2, From: [{ Name: 's', Entity: 'Sales', Type: 0 }, { Name: 'p', Entity: 'Plants', Type: 0 }], Select: [select('Column', 'p', 'Name'), select('Measure', 's', 'Total Sales')] }),
            container('b', { Version: 2, From: [{ Name: 's', Entity: 'Sales', Type: 0 }], Select: [{ Aggregation: { Expression: { Column: { Expression: { SourceRef: { Source: 's' } }, Property: 'Amount' } }, Function: 0 }, Name: 'Sum(Sales.Amount)' }] }),
          ],
        },
        { name: 'ReportSection2', displayName: 'Page 2', filters: json([{ expression: field('Column', 'Plants', 'Region') }]), visualContainers: [] },
      ],
    })],
  ]);
  const usage = readReportUsage('r2', 'Old report', legacy);
  assert.deepEqual([usage.format, usage.pages, usage.visuals], ['PBIR-Legacy', 2, 2]);
  const fields = byName(usage);
  assert.deepEqual([fields['column:Plants[Name]'].visuals, fields['column:Plants[Name]'].pages], [1, ['Page 1']]);
  assert.equal(fields['measure:Sales[Total Sales]'].visuals, 1);
  assert.equal(fields['column:Sales[Amount]'].visuals, 1);
  assert.deepEqual([fields['column:Date[Year]'].shared, fields['column:Plants[Region]'].shared, fields['column:Plants[Region]'].pages], [true, true, ['Page 2']]);
});

test('a definition that is empty, broken or hostile gives a report that uses nothing, and never throws', () => {
  for (const files of [new Map(), new Map([['definition.pbir', '{oops'], ['definition/pages/p/visuals/v/visual.json', '[1,']]), new Map([['report.json', '{"sections": "no"}']])]) {
    const usage = readReportUsage('r', 'Broken', files);
    assert.deepEqual([usage.fields, usage.modelId], [[], undefined]);
  }
  assert.equal(readReportUsage('r', 'Empty', new Map()).format, 'unknown');
  // Nesting that goes on for ever is cut, and a string that only looks like JSON is not JSON.
  let nested = field('Column', 'Deep', 'Field');
  for (let level = 0; level < 200; level += 1) nested = { wrap: nested };
  const hostile = new Map([
    ['definition.pbir', connection(MODEL)],
    ['definition/pages/p/page.json', json({ displayName: 'P' })],
    ['definition/pages/p/visuals/v/visual.json', json({ visual: { query: nested }, note: '[Not a field]', text: '{"a":' })],
  ]);
  const usage = readReportUsage('r', 'Hostile', hostile);
  assert.deepEqual(usage.fields, []);
  assert.equal(usage.visuals, 1);
});

// ---- A model, and what changes in it ----

const TABLES = {
  'definition/tables/Sales.tmdl': [
    'table Sales', '\tlineageTag: t1', '',
    '\tcolumn Amount', '\t\tdataType: decimal', '\t\tlineageTag: c2', '\t\tsourceColumn: Amount', '',
    '\tcolumn PlantID', '\t\tdataType: int64', '\t\tlineageTag: c3', '\t\tsourceColumn: PlantID', '',
    "\tmeasure 'Total Sales' = SUM(Sales[Amount])", '\t\tlineageTag: m1', '',
    "\tmeasure 'Sales per Plant' = DIVIDE([Total Sales], DISTINCTCOUNT(Sales[PlantID]))", '\t\tlineageTag: m2', '',
    "\tmeasure 'Plant Rank' = RANKX(ALL(Plants), [Sales per Plant])", '\t\tlineageTag: m3', '',
    "\tmeasure 'Unrelated' = COUNTROWS(Plants)", '\t\tlineageTag: m4', '',
  ].join('\n'),
  'definition/tables/Plants.tmdl': ['table Plants', '\tlineageTag: t2', '', '\tcolumn ID', '\t\tdataType: int64', '\t\tlineageTag: c4', '\t\tsourceColumn: ID', '', '\tcolumn Name', '\t\tdataType: string', '\t\tlineageTag: c5', '\t\tsourceColumn: Name', ''].join('\n'),
  'definition/tables/Date.tmdl': ['table Date', '\tlineageTag: t3', '', '\tcolumn Year', '\t\tdataType: int64', '\t\tlineageTag: c6', '\t\tsourceColumn: Year', ''].join('\n'),
  'definition/relationships.tmdl': ['relationship r1', '\tfromColumn: Sales.PlantID', '\ttoColumn: Plants.ID', ''].join('\n'),
};
const before = () => new Map(Object.entries(TABLES));
const edited = (mutate) => {
  const after = before();
  mutate(after);
  return classifyChange(before(), after);
};
const graph = modelGraphOf(before());
const SALES_FILE = 'definition/tables/Sales.tmdl';

test('the measures that depend on a measure or a column are found through the measures between them, and not before the change itself', () => {
  assert.deepEqual(measuresDependingOn(graph, { measure: 'Total Sales' }), ['Sales per Plant', 'Plant Rank']);
  assert.deepEqual(measuresDependingOn(graph, { measure: 'Sales per Plant' }), ['Plant Rank']);
  assert.deepEqual(measuresDependingOn(graph, { table: 'Sales', column: 'PlantID' }), ['Sales per Plant', 'Plant Rank']);
  assert.deepEqual(measuresDependingOn(graph, { table: 'Plants', column: 'Name' }), []);
  assert.deepEqual([...graph.tables.values()].sort(), ['Date', 'Plants', 'Sales']);
});

test('a rename breaks what uses the old name, whether it is a measure, a column or a table, and the DAX that follows it is not another change', () => {
  const measure = targetsOf(edited((files) => files.set(SALES_FILE, TABLES[SALES_FILE].replaceAll("'Total Sales'", "'Sales Total'").replaceAll('[Total Sales]', '[Sales Total]'))), graph);
  assert.deepEqual(measure.targets.map((target) => [target.type, target.label, target.effect, target.change]), [['measure', '[Total Sales]', 'breaks', 'renamed to [Sales Total]']]);
  const column = targetsOf(edited((files) => files.set(SALES_FILE, TABLES[SALES_FILE].replace('column Amount', 'column Revenue').replace('Sales[Amount]', 'Sales[Revenue]'))), graph);
  assert.deepEqual(column.targets.map((target) => [target.type, target.label, target.change]), [['column', 'Sales[Amount]', 'renamed to Sales[Revenue]']]);
  const table = targetsOf(edited((files) => {
    files.set('definition/tables/Plants.tmdl', TABLES['definition/tables/Plants.tmdl'].replace('table Plants', 'table Sites'));
    files.set('definition/relationships.tmdl', TABLES['definition/relationships.tmdl'].replace('Plants.ID', 'Sites.ID'));
    files.set(SALES_FILE, TABLES[SALES_FILE].replaceAll('Plants', 'Sites'));
  }), graph);
  assert.deepEqual(table.targets.filter((target) => target.effect === 'breaks').map((target) => [target.type, target.label, target.change]), [['table', 'Plants', 'renamed to Sites']]);
  assert.equal(table.unmapped, 0);
});

test('a change of DAX changes the numbers of the measure and of every measure that depends on it; a data type reaches the measures that use the column', () => {
  const dax = targetsOf(edited((files) => files.set(SALES_FILE, TABLES[SALES_FILE].replace('SUM(Sales[Amount])', 'SUMX(Sales, Sales[Amount])'))), graph);
  assert.deepEqual(dax.targets.map((target) => [target.label, target.effect, target.via ?? '']), [['[Total Sales]', 'numbers', ''], ['[Sales per Plant]', 'numbers', '[Total Sales]'], ['[Plant Rank]', 'numbers', '[Total Sales]']]);
  const type = targetsOf(edited((files) => files.set(SALES_FILE, TABLES[SALES_FILE].replace('column PlantID\n\t\tdataType: int64', 'column PlantID\n\t\tdataType: string'))), graph);
  assert.deepEqual(type.targets.map((target) => [target.label, target.change, target.via ?? '']), [
    ['Sales[PlantID]', 'data type changes', ''], ['[Sales per Plant]', 'its numbers change with Sales[PlantID]', 'Sales[PlantID]'], ['[Plant Rank]', 'its numbers change with Sales[PlantID]', 'Sales[PlantID]'],
  ]);
});

test('a relationship reaches the fields of both its tables, a sort column changes the order, and a change nobody can place is counted, not guessed', () => {
  const relationship = targetsOf(edited((files) => files.set('definition/relationships.tmdl', TABLES['definition/relationships.tmdl'].replace('fromColumn', 'isActive: false\n\tfromColumn'))), graph);
  assert.deepEqual(relationship.targets.map((target) => [target.type, target.tables, target.effect]), [['relationship', ['Sales', 'Plants'], 'numbers']]);
  const sort = targetsOf(edited((files) => files.set('definition/tables/Plants.tmdl', TABLES['definition/tables/Plants.tmdl'].replace('column Name\n\t\tdataType: string', 'column Name\n\t\tdataType: string\n\t\tsortByColumn: ID'))), graph);
  assert.deepEqual(sort.targets.map((target) => [target.label, target.effect]), [['Plants[Name]', 'order']]);
  const strange = targetsOf([{ kind: 'other', risk: 'review', object: 'role Admin' }, { kind: 'dax', risk: 'review', object: 'Sales > Item' }, { kind: 'relationship', risk: 'review', object: 'relationship r9' }], graph);
  assert.deepEqual([strange.targets, strange.unmapped], [[], 3]);
});

test('what cannot reach a report is not a target: descriptions, formats, a new measure, a new column, an annotation and a blocked change', () => {
  const calm = targetsOf([
    { kind: 'description', risk: 'safe', object: '[Total Sales]' }, { kind: 'formatString', risk: 'safe', object: '[Total Sales]' }, { kind: 'newMeasure', risk: 'safe', object: '[New]' },
    { kind: 'newColumn', risk: 'review', object: 'Sales[Margin]' }, { kind: 'annotation', risk: 'review', object: 'annotation x on Sales' }, { kind: 'partition', risk: 'blocked', object: 'Sales (partition P)' },
  ], graph);
  assert.deepEqual([calm.targets, calm.unmapped], [[], 0]);
});

// ---- Which reports a change reaches ----

const reports = () => [
  readReportUsage('r1', 'Sales overview', pbirReport()),
  readReportUsage('r2', 'Plant dashboard', new Map([
    ['definition.pbir', connection(MODEL)], ['definition/pages/p/page.json', json({ displayName: 'Plants' })],
    ['definition/pages/p/visuals/v/visual.json', json({ visual: { query: { queryState: { Rows: { projections: [projection(field('Column', 'Plants', 'Name')), projection(field('Measure', 'Sales', 'Sales per Plant'))] } } } } })],
  ])),
  readReportUsage('r3', 'Quiet', new Map([['definition.pbir', connection(MODEL)]])),
];

test('a measure is found by its name wherever the report says it is kept, a column by its table and name, and a table by any of its fields', () => {
  const found = (entries) => impactOf(entries, graph, reports()).reports.map((report) => [report.name, report.uses.map((use) => `${use.field}:${use.visuals}`)]);
  assert.deepEqual(found([{ kind: 'rename', risk: 'review', object: '[Total Sales] -> [Sales Total]' }]), [['Sales overview', ['[Total Sales]:2']]]);
  assert.deepEqual(found([{ kind: 'rename', risk: 'review', object: 'Plants[Name] -> Plants[Plant]' }]), [['Plant dashboard', ['Plants[Name]:1']], ['Sales overview', ['Plants[Name]:1']]]);
  assert.deepEqual(found([{ kind: 'rename', risk: 'review', object: 'Plants -> Sites' }]).map(([name]) => name), ['Plant dashboard', 'Sales overview'], 'the most used first, then by name');
  assert.deepEqual(found([{ kind: 'rename', risk: 'review', object: 'Date -> Calendar' }]), [['Sales overview', ['Date[Calendar]:1', 'Date[Year]:0']]], 'a table is used by each of its fields, even by a filter');
});

test('a report that uses many fields of a changed table lists the first of them and counts the rest', () => {
  const wide = { id: 'w', name: 'Wide', format: 'PBIR', pages: 1, visuals: 30, truncated: false, fields: Array.from({ length: 11 }, (_, index) => ({ kind: 'column', table: 'Plants', name: `C${index}`, visuals: 11 - index, pages: ['P'], shared: false, measures: [] })) };
  const [hit] = impactOf([{ kind: 'rename', risk: 'review', object: 'Plants -> Sites' }], graph, [wide]).reports;
  assert.deepEqual([hit.uses.length, hit.more, hit.uses[0].field], [8, 3, 'Plants[C0]']);
});

test('a change of DAX reaches the reports that use the measure that depends on it, and says which one it came through', () => {
  const impact = impactOf([{ kind: 'dax', risk: 'review', object: '[Total Sales]' }], graph, reports());
  assert.deepEqual(impact.reports.map((report) => report.name), ['Sales overview', 'Plant dashboard'], 'the one with the most visuals first');
  const dashboard = impact.reports[1];
  assert.deepEqual(dashboard.uses.map((use) => [use.field, use.label, use.via, use.change]), [['[Sales per Plant]', '[Sales per Plant]', '[Total Sales]', 'its numbers change with [Total Sales]']]);
  assert.deepEqual(impact.targets.map((target) => target.label), ['[Total Sales]', '[Sales per Plant]', '[Plant Rank]']);
});

test('a relationship reaches every report that uses a field of either of its tables, and a report that uses neither is not named', () => {
  const impact = impactOf([{ kind: 'relationship', risk: 'review', object: 'Sales[PlantID] -> Plants[ID]' }], graph, reports());
  assert.deepEqual(impact.reports.map((report) => report.name).sort(), ['Plant dashboard', 'Sales overview']);
  assert.equal(impact.reports.some((report) => report.name === 'Quiet'), false);
  const none = impactOf([{ kind: 'rename', risk: 'review', object: '[Unrelated] -> [Other]' }], graph, reports());
  assert.deepEqual([none.reports, none.targets.length], [[], 1], 'a proposal can reach nothing: the answer is "no report uses it", not "unknown"');
});

// ---- What a report can use without naming it, and what must not be hidden ----

const variation = (expression) => ({ HierarchyLevel: { Expression: { Hierarchy: { Expression: { PropertyVariationSource: expression }, Hierarchy: 'Date Hierarchy' } }, Level: 'Year' } });

test('the date hierarchy that Power BI makes for a date column uses the date column, in both layouts, and a rename of that column reaches the report', () => {
  const pbir = new Map([
    ['definition.pbir', connection(MODEL)], ['definition/pages/p/page.json', json({ displayName: 'Dates' })],
    ['definition/pages/p/visuals/v/visual.json', json({ visual: { query: { queryState: { Category: { projections: [projection(variation({ Expression: { SourceRef: { Entity: 'Sales' } }, Name: 'Variation', Property: 'OrderDate' }))] } } } } })],
  ]);
  const usage = readReportUsage('r', 'Dates', pbir);
  assert.deepEqual(usage.fields.map((entry) => [entry.kind, entry.table, entry.name, entry.visuals, entry.pages]), [['column', 'Sales', 'OrderDate', 1, ['Dates']]]);
  const query = { Version: 2, From: [{ Name: 's', Entity: 'Sales', Type: 0 }], Select: [{ ...variation({ Expression: { SourceRef: { Source: 's' } }, Name: 'Variation', Property: 'OrderDate' }), Name: 'Sales.Date Hierarchy' }] };
  const legacy = readReportUsage('l', 'Old dates', new Map([
    ['definition.pbir', connection(MODEL)],
    ['report.json', json({ sections: [{ name: 's', displayName: 'Page', visualContainers: [{ config: json({ singleVisual: { prototypeQuery: query } }) }] }] })],
  ]));
  assert.deepEqual(legacy.fields.map((entry) => [entry.kind, entry.table, entry.name]), [['column', 'Sales', 'OrderDate']]);
  const impact = impactOf([{ kind: 'rename', risk: 'review', object: 'Sales[OrderDate] -> Sales[Date]' }], graph, [usage, legacy]);
  assert.deepEqual(impact.reports.map((report) => [report.name, report.uses[0].effect]), [['Dates', 'breaks'], ['Old dates', 'breaks']]);
});

test('a change of the DAX of a calculated column reaches the measures that are made of it, like a change of its data type', () => {
  const withMargin = new Map([...before(), [SALES_FILE, `${TABLES[SALES_FILE]}\tmeasure 'Total Margin' = SUM(Sales[Margin])\n\t\tlineageTag: m5\n\n\tmeasure 'Margin Rank' = RANKX(ALL(Plants), [Total Margin])\n\t\tlineageTag: m6\n`]]);
  const { targets } = targetsOf([{ kind: 'dax', risk: 'review', object: 'Sales[Margin]' }], modelGraphOf(withMargin));
  assert.deepEqual(targets.map((target) => [target.label, target.via ?? '']), [['Sales[Margin]', ''], ['[Total Margin]', 'Sales[Margin]'], ['[Margin Rank]', 'Sales[Margin]']]);
});

const used = (kind, table, name, visuals) => ({ kind, table, name, visuals, pages: ['P'], shared: false, measures: [] });
const reportOf = (id, fields, visuals = 10) => ({ id, name: `Report ${id}`, format: 'PBIR', pages: 1, visuals, truncated: false, fields });

test('the worst thing that happens to a report is listed first however many uses there are, and is known for the reports that are not listed', () => {
  const entries = [{ kind: 'rename', risk: 'review', object: 'Plants[Name] -> Plants[Plant]' }, { kind: 'relationship', risk: 'review', object: 'Sales[PlantID] -> Plants[ID]' }];
  const busy = reportOf('busy', [used('column', 'Plants', 'Name', 1), ...Array.from({ length: 12 }, (_, index) => used('column', 'Sales', `C${index}`, 9))]);
  const [hit] = impactOf(entries, graph, [busy]).reports;
  assert.deepEqual([hit.uses.length, hit.more, hit.uses[0].effect, hit.uses[0].field], [8, 6, 'breaks', 'Plants[Name]'], 'a name that stops working is not buried under numbers that change');
  assert.ok(hit.uses.slice(1).every((use) => use.effect === 'numbers'));

  // Sixty reports use something that changes the numbers; the one that would stop working has the fewest visuals, so it is the one that is not listed.
  const crowd = Array.from({ length: 59 }, (_, index) => reportOf(`r${String(index).padStart(2, '0')}`, [used('column', 'Sales', 'Amount', 10)]));
  const impact = impactOf(entries, graph, [...crowd, reportOf('last', [used('column', 'Plants', 'Name', 1)])]);
  assert.deepEqual([impact.reports.length, impact.moreReports, impact.worst], [50, 10, 'breaks']);
  assert.equal(impact.reports.some((report) => report.id === 'last'), false);
  assert.equal(impactOf(entries, graph, []).worst, undefined);
});

test('a report that was read in part says so: a limit that stopped the reading is not a report that uses little', () => {
  let nested = field('Column', 'Deep', 'Field');
  for (let level = 0; level < 200; level += 1) nested = { wrap: nested };
  const deep = readReportUsage('d', 'Deep', new Map([
    ['definition.pbir', connection(MODEL)], ['definition/pages/p/page.json', json({ displayName: 'P' })], ['definition/pages/p/visuals/v/visual.json', json({ visual: { query: nested } })],
  ]));
  assert.equal(deep.truncated, true, 'nesting that is cut');
  const large = readReportUsage('b', 'Large', new Map([
    ['definition.pbir', connection(MODEL)], ['report.json', json({ sections: [{ name: 's', visualContainers: [{ config: `{"note":"${'x'.repeat(1_600_000)}"}` }] }] })],
  ]));
  assert.equal(large.truncated, true, 'a string of settings that is too large to read');
  assert.equal(readReportUsage('ok', 'Fine', pbirReport()).truncated, false);
});
