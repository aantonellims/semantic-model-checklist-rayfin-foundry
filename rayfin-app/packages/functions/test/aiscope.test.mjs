import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { AI_FACT_ITEMS, AI_SCOPE_ITEMS, checkDescriptionProgress, describeAiFacts, describeAiScope, descriptionCounts, technicalReasons } from '../dist/aiScope.js';
import { buildAiContext, scanDefinition } from '../dist/aiContext.js';
import { VERDICT_RULES, reviewPrompt, reviewSection } from '../dist/engine.js';
import { foundryGuidance } from '../dist/foundryGuidance.js';
import { resourceDir } from '../dist/resources.js';

const json = (value) => JSON.stringify(value);
const tmdl = (...lines) => lines.join('\n');
const info = { displayName: 'Plant ops' };

// A small model prepared for AI on purpose: the sales side is kept away from the AI, so its cryptic names, bare columns and wrong defaults must not count.
const model = tmdl('model Model', '\tculture: en-US', '\tdiscourageImplicitMeasures', '', 'annotation PBI_ProTooling = ["CopilotTooling_PrepDataForAI"]', '');
const lines = tmdl(
  '/// Production lines of the plants.',
  'table Lines',
  '\tlineageTag: t-lines',
  '',
  '\t/// The line name shown to people.',
  '\tcolumn Name',
  '\t\tdataType: string',
  '\t\tisDefaultLabel',
  '\t\tlineageTag: c-name',
  '',
  '\t/// Key of the line.',
  '\tcolumn LineID',
  '\t\tdataType: int64',
  '\t\tisKey',
  '\t\tsummarizeBy: sum',
  '',
  '\tcolumn line_code',
  '\t\tdataType: string',
  '',
);
const log = tmdl(
  '/// One row per line and day.',
  'table ProductionLog',
  '\tcolumn Day',
  '\t\tdataType: dateTime',
  '\t\tsummarizeBy: none',
  '',
  '\t/// Units made.',
  '\tcolumn Qty',
  '\t\tdataType: int64',
  '\t\tsummarizeBy: sum',
  '',
  '\t/// Scrap rate of the row.',
  '\tcolumn ScrapRate',
  '\t\tdataType: double',
  '',
  '\t/// Calendar year.',
  '\tcolumn Year',
  '\t\tdataType: int64',
  '\t\tsummarizeBy: sum',
  '',
  '\tcolumn Shift',
  '\t\tdataType: int64',
  '\t\tsummarizeBy: none',
  '',
);
const sales = tmdl(
  'table Sales',
  '\tcolumn sls_amt',
  '\t\tdataType: decimal',
  '\t\tsummarizeBy: sum',
  '',
  '\tcolumn CustKey',
  '\t\tdataType: int64',
  '',
);
const measures = tmdl(
  "table 'Business Measures'",
  '',
  '\t/// Units made in the period.',
  "\tmeasure 'Production Qty' = SUM(ProductionLog[Qty])",
  '\t\tformatString: #,##0',
  '',
  "\tmeasure 'Scrap Units' = 1",
  '\t\tformatString: #,##0',
  '',
  '\tmeasure sls_amt_x = SUM(Sales[sls_amt])',
  '',
);
const relationships = tmdl(
  'relationship r1', '\tfromColumn: ProductionLog.Day', '\ttoColumn: Lines.Name', '',
  'relationship r2', '\tfromColumn: Sales.CustKey', '\ttoColumn: ProductionLog.Qty', '',
);
const schema = (overrides = {}) => ({
  tables: [
    { id: 't1', name: 'Lines', visibility: 'Visible', synonyms: ['production line'], columns: [{ name: 'Name', visibility: 'Visible', synonyms: ['line'] }, { name: 'LineID', visibility: 'Visible' }, { name: 'line_code', visibility: 'Hidden' }], measures: [] },
    { id: 't2', name: 'ProductionLog', visibility: 'Visible', columns: [{ name: 'Day', visibility: 'Visible' }, { name: 'Qty', visibility: 'Visible' }, { name: 'ScrapRate', visibility: 'Visible' }, { name: 'Year', visibility: 'Visible' }, { name: 'Shift', visibility: 'Visible' }], measures: [] },
    { id: 't3', name: 'Sales', visibility: 'Hidden', columns: [{ name: 'sls_amt', visibility: 'Hidden' }, { name: 'CustKey', visibility: 'Hidden' }], measures: [] },
    { id: 't4', name: 'Business Measures', visibility: 'Visible', columns: [], measures: [{ name: 'Production Qty', visibility: 'Visible', synonyms: ['units made'] }, { name: 'Scrap Units', visibility: 'Visible' }, { name: 'sls_amt_x', visibility: 'Hidden' }] },
  ],
  ...overrides,
});
const parts = {
  'definition/model.tmdl': model,
  'definition/tables/Lines.tmdl': lines,
  'definition/tables/ProductionLog.tmdl': log,
  'definition/tables/Sales.tmdl': sales,
  'definition/tables/Business Measures.tmdl': measures,
  'definition/relationships.tmdl': relationships,
  'definition/cultures/en-US.tmdl': 'cultureInfo en-US\n',
};
const prepared = new Map(Object.entries({ ...parts, 'Copilot/schema.json': json(schema()) }));
const unrestricted = new Map(Object.entries(parts));

const names = (context) => ({
  tables: context.tables.map((table) => table.name).sort(),
  columns: context.tables.flatMap((table) => table.columns.map((column) => `${table.name}[${column.name}]`)).sort(),
  measures: context.tables.flatMap((table) => table.measures.map((measure) => `${table.name}[${measure.name}]`)).sort(),
});

test('the scope lists what the AI data schema leaves out, from the same view the evaluation of the model uses', () => {
  const text = describeAiScope(prepared, info);
  assert.match(text, /^AI scope of this model \(what the AI assistants/);
  assert.match(text, /- AI data schema: saved by the model owner in Prep data for AI\./);
  assert.match(text, /- In scope: 3 of 4 tables, 7 of 10 columns and 2 of 3 measures\./);
  assert.match(text, /- Excluded tables \(1, with all their columns and measures\): Sales\./);
  assert.match(text, /- Excluded columns of the tables that stay in scope \(1\): Lines\[line_code\]\./);
  assert.match(text, /- Excluded measures of the tables that stay in scope \(1\): Business Measures\[sls_amt_x\]\./);
  assert.match(text, /An excluded object cannot mislead an AI assistant: never count it in a total, never list it as a finding and never let it lower a verdict/);
  assert.match(text, /relationships between in-scope tables and the objects that an in-scope measure calls/);
  assert.match(text, /answerable with in-scope objects only/);
  // The same objects the simulated assistant of the evaluation sees: the review and the evaluation cannot disagree about what is in scope.
  const context = buildAiContext(prepared, info);
  assert.deepEqual(names(context), {
    tables: ['Business Measures', 'Lines', 'ProductionLog'],
    columns: ['Lines[LineID]', 'Lines[Name]', 'ProductionLog[Day]', 'ProductionLog[Qty]', 'ProductionLog[ScrapRate]', 'ProductionLog[Shift]', 'ProductionLog[Year]'].sort(),
    measures: ['Business Measures[Production Qty]', 'Business Measures[Scrap Units]'],
  });
});

test('with no saved schema the objects hidden in the model are the ones left out, and a model that excludes nothing says so in one line', () => {
  const hidden = new Map([...unrestricted, ['definition/tables/Sales.tmdl', tmdl('table Sales', '\tisHidden', '\tcolumn sls_amt', '\t\tdataType: decimal', '')]]);
  const text = describeAiScope(hidden, info);
  assert.match(text, /not saved, so the objects hidden in the model are the ones left out/);
  assert.match(text, /Excluded tables \(1, with all their columns and measures\): Sales\./);
  const all = describeAiScope(unrestricted, info);
  assert.match(all, /Nothing is excluded: every table, column and measure of the model is in scope \(4 tables, 10 columns, 3 measures\)\./);
  assert.doesNotMatch(all, /never let it lower a verdict/);
});

test('the scanner reads the properties the facts need and the model flag, with bare flags and quoted values', () => {
  const scan = scanDefinition(prepared);
  assert.equal(scan.discourageImplicitMeasures, true);
  assert.equal(scanDefinition(unrestricted).discourageImplicitMeasures, true);
  assert.equal(scanDefinition(new Map([['definition/model.tmdl', 'model Model\n\tculture: en-US\n']])).discourageImplicitMeasures, false);
  assert.equal(scanDefinition(new Map([['definition/model.tmdl', 'model Model\n\tdiscourageImplicitMeasures: false\n']])).discourageImplicitMeasures, false);
  const column = (table, name) => scan.tables.get(table.toLowerCase()).columns.find((entry) => entry.name === name);
  assert.deepEqual([column('Lines', 'Name').isDefaultLabel, column('Lines', 'LineID').isKey, column('Lines', 'LineID').summarizeBy, column('ProductionLog', 'ScrapRate').summarizeBy], [true, true, 'sum', '']);
  assert.equal(column('ProductionLog', 'Day').summarizeBy, 'none');
});

test('descriptions are counted over what is in scope, so the bare objects of an excluded table never count', () => {
  const facts = describeAiFacts(prepared, info, ['i09']);
  assert.match(facts, /^Facts about the objects in scope, counted from the definition/);
  assert.match(facts, /- i09 descriptions: tables 2 of 3 \(67 %\) have one; columns 5 of 7 \(71 %\); measures 1 of 2 \(50 %\)\./);
  assert.match(facts, /Without a description: tables Business Measures; columns ProductionLog\[Day\], ProductionLog\[Shift\]; measures \[Scrap Units\]\./);
  assert.doesNotMatch(facts, /sls_amt|CustKey|Sales/, 'the excluded sales side is not counted');
  // Without the schema the whole model counts: the same objects are then bare.
  assert.match(describeAiFacts(unrestricted, info, ['i09']), /measures 1 of 3 \(33 %\)/);
});

test('names that look technical are candidates by their form, and business names are not flagged', () => {
  assert.deepEqual(technicalReasons('Customer Name'), []);
  assert.deepEqual(technicalReasons('Sales Amount'), []);
  assert.deepEqual(technicalReasons('Q1 Sales'), []);
  assert.deepEqual(technicalReasons('FY24 Plan'), []);
  assert.deepEqual(technicalReasons('OEE %'), []);
  assert.deepEqual(technicalReasons('line_name'), ['underscore']);
  assert.deepEqual(technicalReasons('dim_Product'), ['underscore', 'technical prefix']);
  assert.deepEqual(technicalReasons('DimProduct'), ['technical prefix', 'joined words']);
  assert.deepEqual(technicalReasons('Factory Output'), []);
  assert.deepEqual(technicalReasons('Dimension'), []);
  assert.deepEqual(technicalReasons('gm2 pct'), ['digits inside a word']);
  assert.deepEqual(technicalReasons('CustName'), ['joined words']);
  const facts = describeAiFacts(prepared, info, ['i08']);
  assert.match(facts, /- i08 names: 3 of 12 \(25 %\) of the in-scope table, column and measure names look technical by their form: ProductionLog \(joined words\), Lines\[LineID\] \(joined words\), ProductionLog\[ScrapRate\] \(joined words\)\./);
  assert.doesNotMatch(facts, /sls_amt|line_code/, 'excluded objects are not candidates');
  assert.match(facts, /a naming convention alone .* is readable, an abbreviation that its description or synonyms explain is not cryptic/);
  assert.match(describeAiFacts(unrestricted, info, ['i08']), /Sales\[sls_amt\] \(underscore\)/);
});

test('synonyms, row labels and summarization are counted for the objects in scope', () => {
  const synonyms = describeAiFacts(prepared, info, ['i10']);
  assert.match(synonyms, /- i10 synonyms stored with the AI data schema \(Copilot\/schema\.json; the owner adds them in Power BI Desktop's Synonyms box\): tables 1 of 3 \(33 %\); columns 1 of 7 \(14 %\); measures 1 of 2 \(50 %\) have at least one\./);
  assert.match(synonyms, /linguistic metadata \(cultures\/\*\.tmdl\): synonyms stored there are not counted above, read them/);
  assert.match(describeAiFacts(new Map([...prepared].filter(([path]) => !path.includes('cultures'))), info, ['i10']), /The definition has no linguistic metadata/);

  const labels = describeAiFacts(prepared, info, ['i11']);
  assert.match(labels, /- i11 row labels: 1 dimension table in scope .*With a default label column \(isDefaultLabel\): Lines \(Name\)\. Without one: none\./);
  const none = describeAiFacts(new Map([...prepared].filter(([path]) => !path.includes('relationships'))), info, ['i11']);
  assert.match(none, /no dimension table .* was found in scope/);

  const implicit = describeAiFacts(prepared, info, ['i12']);
  assert.match(implicit, /the model sets discourageImplicitMeasures/);
  assert.match(implicit, /In-scope numeric columns: 5, of which 4 are summed .* and 3 of those are neither hidden in the model nor keys: ProductionLog\[Qty\], ProductionLog\[ScrapRate\], ProductionLog\[Year\]/);
  assert.match(implicit, /In-scope measures without a format string \(the Best Practice Analyzer check's, i02\): 0 of 2 \(0 %\): none\./);
  assert.match(describeAiFacts(unrestricted, info, ['i12']), /\[sls_amt_x\]/, 'a measure without a format string is named');

  const summarization = describeAiFacts(prepared, info, ['i13']);
  assert.match(summarization, /of 5 in-scope numeric columns, 4 are summed .*, 1 set to none and 0 use another aggregation\./);
  assert.match(summarization, /the name, the key flag or a percentage format says they should not be added up .*: Lines\[LineID\] \(sum\), ProductionLog\[ScrapRate\] \(default\), ProductionLog\[Year\] \(sum\)\./);
  assert.match(summarization, /The other summed numeric columns, which nothing marks \(1\): ProductionLog\[Qty\] \(sum\)\. Decide for every summed column, both lists included/, 'the agent judges every summed column, not only the ones a name marks');
  assert.match(summarization, /The model discourages implicit measures, so a wrong default matters less/);
  assert.doesNotMatch(summarization, /sls_amt|CustKey/);
  // A rate that no word of its name marks is known by its percentage format; a % inside quotes is literal text.
  const percent = new Map(prepared);
  const log = [...percent.keys()].find((path) => path.endsWith('ProductionLog.tmdl'));
  percent.set(log, percent.get(log).replace(/column Qty\n/, 'column Qty\n\t\tformatString: 0.0%\n'));
  assert.match(describeAiFacts(percent, info, ['i13']), /ProductionLog\[Qty\] \(sum\) \[shown as a percentage\][^]*nothing marks \(0\): none/);
  // The scope of a definition is cached by its Map: a changed definition is a new Map.
  const quoted = new Map(percent);
  quoted.set(log, percent.get(log).replace('formatString: 0.0%', 'formatString: 0" %"'));
  assert.match(describeAiFacts(quoted, info, ['i13']), /nothing marks \(1\): ProductionLog\[Qty\] \(sum\)\./);
});

test('the checks that count something tell the agent what to report as progress, and the description check says exactly which numbers', () => {
  const facts = describeAiFacts(prepared, info, ['i08', 'i09', 'i11', 'i12', 'i13']);
  assert.match(facts, /- i08 names: .* Progress to report when the verdict is warn or fail: tables, columns and measures \(the kinds that exist\), of = the in-scope count \(tables 3, columns 7, measures 2\)/);
  assert.match(facts, /- i09 descriptions: .* Progress to report for this check when the verdict is warn or fail \(it is required, and the score follows it\): one part for each kind that exists, tables \(of 3, done at most 2\), columns \(of 7, done at most 5\), measures \(of 2, done at most 1\)\. of is the number in scope, and done is how many of them have a description that says what the object is and that the model does not contradict/);
  assert.match(facts, /- i11 row labels: .* Progress to report when the verdict is warn: dimension tables, of = those that need a label \(1 at most\) and done = those that have one \(1 so far\)\./);
  assert.match(facts, /- i12 implicit measures: .* Progress to report when the verdict is warn or fail: the numeric columns that people would add up \(on joined tables\) and that already have an explicit measure\./);
  assert.match(facts, /In-scope measures without a format string \(the Best Practice Analyzer check's, i02\)/, 'format strings are counted by one check');
  assert.match(facts, /- i13 default summarization: .* Progress to report when the verdict is warn or fail: numeric columns, of = 5 and done = 5 minus the ones you judge wrongly summed\./);
  assert.doesNotMatch(describeAiFacts(prepared, info, ['i10']), /Progress to report/, 'a judgement about synonyms has nothing to count');
});

test('the progress of the description check must fit the counts of the definition: every kind that exists, once, of the number in scope, and no more done than have a description', () => {
  const counts = descriptionCounts(prepared, info);
  assert.deepEqual(counts, { tables: { total: 3, described: 2 }, columns: { total: 7, described: 5 }, measures: { total: 2, described: 1 } });
  assert.equal(descriptionCounts(null, info), undefined, 'a definition that cannot be read has no counts, and nothing is then required of the agent');

  const fitted = checkDescriptionProgress([{ what: 'Measures', done: 1, of: 2 }, { what: 'table', done: 2, of: 3 }, { what: 'columns', done: 4, of: 7 }], counts);
  assert.equal(fitted.ok, true);
  assert.deepEqual(fitted.progress, [{ what: 'tables', done: 2, of: 3 }, { what: 'columns', done: 4, of: 7 }, { what: 'measures', done: 1, of: 2 }], 'the kinds are named and ordered the way the page shows them');

  const part = (what, done, of) => ({ what, done, of });
  const all = [part('tables', 2, 3), part('columns', 4, 7), part('measures', 1, 2)];
  const refused = (progress, reason, given = counts) => {
    const checked = checkDescriptionProgress(progress, given);
    assert.equal(checked.ok, false);
    assert.match(checked.reason, reason);
    assert.match(checked.reason, /In scope: tables \(of 3, done at most 2\)/, 'and it says what the numbers are');
  };
  refused([], /progress is missing the tables/);
  refused(all.slice(0, 2), /progress is missing the measures/);
  refused([part('tables', 2, 4), ...all.slice(1)], /tables: of is 4, but the number in scope is 3/);
  refused([part('tables', 3, 3), ...all.slice(1)], /tables: done is 3, but only 2 of the 3 have a description at all/);
  refused([...all, part('relationships', 1, 2)], /counts tables, columns and measures, not "relationships"/);
  refused([...all, part('tables', 1, 3)], /tables appear twice/);
  const noMeasures = { ...counts, measures: { total: 0, described: 0 } };
  assert.equal(checkDescriptionProgress(all.slice(0, 2), noMeasures).ok, true, 'a kind that does not exist is left out');
  refused(all, /there are no measures in scope, so leave them out/, noMeasures);
  assert.equal(checkDescriptionProgress([], { tables: { total: 0, described: 0 }, columns: { total: 0, described: 0 }, measures: { total: 0, described: 0 } }).ok, true, 'a model with nothing in scope has nothing to report');
});

test('the facts only cover the checks that are asked for, and never throw', () => {
  assert.equal(describeAiFacts(prepared, info, ['i05', 'i57']), '');
  const some = describeAiFacts(prepared, info, ['i09', 'i13', 'i57']);
  assert.match(some, /- i09 descriptions/);
  assert.match(some, /- i13 default summarization/);
  assert.doesNotMatch(some, /- i08 names|- i10 synonyms/);
  assert.equal(describeAiFacts(new Map(), info, ['i09']).includes('i09 descriptions: tables 0 of 0'), true);
  const broken = new Map([['Copilot/schema.json', '{not json'], ['definition/tables/A.tmdl', 'table A\n\tcolumn X\n']]);
  assert.doesNotThrow(() => describeAiScope(broken, info));
  assert.doesNotThrow(() => describeAiFacts(broken, info, [...AI_FACT_ITEMS]));
  assert.equal(describeAiScope(null, info), '', 'a definition that cannot be read gives no block rather than an error');
  assert.equal(describeAiFacts(null, info, ['i09']), '');
});

test('the scope reaches the checks that judge the model, the facts only the checks that count', () => {
  for (const id of ['i01', 'i02', 'i08', 'i13', 'i15', 'i57', 'i65', 'i69', 'i70', 'i74', 'i77']) assert.ok(AI_SCOPE_ITEMS.has(id), id);
  for (const id of ['i06', 'i14', 'i16', 'i17', 'i21', 'i22', 'i30', 'i39', 'i78', 'i79']) assert.ok(!AI_SCOPE_ITEMS.has(id), `${id} judges the configuration, the reports or objects that are out of scope by nature, not the model`);
  assert.deepEqual([...AI_FACT_ITEMS].sort(), ['i08', 'i09', 'i10', 'i11', 'i12', 'i13']);
  assert.match(describeAiScope(prepared, info), /objects that nothing uses or that the tools generated, such as auto date\/time tables\) is judged on the whole model/);
});

test('the dimension tables are found from the relationships between tables, whatever the visibility of the key columns, and by their cardinality', () => {
  const keyed = (relationship, schemaExcludesKeys = true) => new Map(Object.entries({
    'definition/model.tmdl': 'model Model\n',
    'definition/tables/Lines.tmdl': tmdl('table Lines', '\tcolumn LineID', '\t\tdataType: int64', '\t\tisHidden', '', '\tcolumn Name', '\t\tdataType: string', '\t\tisDefaultLabel', ''),
    'definition/tables/Log.tmdl': tmdl('table Log', '\tcolumn LineID', '\t\tdataType: int64', '\t\tisHidden', '', '\tcolumn Qty', '\t\tdataType: int64', ''),
    'definition/relationships.tmdl': relationship,
    ...(schemaExcludesKeys ? { 'Copilot/schema.json': json({ tables: [
      { id: 'a', name: 'Lines', visibility: 'Visible', columns: [{ name: 'LineID', visibility: 'Hidden' }, { name: 'Name', visibility: 'Visible' }], measures: [] },
      { id: 'b', name: 'Log', visibility: 'Visible', columns: [{ name: 'LineID', visibility: 'Hidden' }, { name: 'Qty', visibility: 'Visible' }], measures: [] },
    ] }) } : {}),
  }));
  const manyToOne = tmdl('relationship r1', '\tfromColumn: Log.LineID', '\ttoColumn: Lines.LineID', '');
  // The keys are hidden in the model and excluded from the AI schema, as a lean schema has them: the evaluation's view keeps the relationship, by the names of its tables, and the dimension is found all the same.
  assert.deepEqual(buildAiContext(keyed(manyToOne), info).relationships, [{ from: 'Log', to: 'Lines', active: true, crossFilter: '', keysHidden: true }]);
  assert.match(describeAiFacts(keyed(manyToOne), info, ['i11']), /1 dimension table in scope .*With a default label column \(isDefaultLabel\): Lines \(Name\)\. Without one: none\./);
  assert.match(describeAiFacts(keyed(manyToOne, false), info, ['i11']), /Lines \(Name\)/);
  // From the one side, written with its cardinalities, the one side is the dimension; one-to-one gives two, many-to-many none.
  const fromOne = tmdl('relationship r1', '\tfromCardinality: one', '\ttoCardinality: many', '\tfromColumn: Lines.LineID', '\ttoColumn: Log.LineID', '');
  assert.match(describeAiFacts(keyed(fromOne), info, ['i11']), /1 dimension table in scope .*Lines \(Name\)\. Without one: none\./);
  const oneToOne = tmdl('relationship r1', '\tfromCardinality: one', '\ttoCardinality: one', '\tfromColumn: Log.LineID', '\ttoColumn: Lines.LineID', '');
  assert.match(describeAiFacts(keyed(oneToOne), info, ['i11']), /2 dimension tables in scope .*Lines \(Name\).*Without one: Log\./);
  const manyToMany = tmdl('relationship r1', '\tfromCardinality: many', '\ttoCardinality: many', '\tfromColumn: Log.LineID', '\ttoColumn: Lines.LineID', '');
  assert.match(describeAiFacts(keyed(manyToMany), info, ['i11']), /no dimension table .* was found in scope/);
  // A relationship with a table that is out of scope says nothing about the tables in scope.
  const toExcluded = tmdl('relationship r1', '\tfromColumn: Log.LineID', '\ttoColumn: Sales.LineID', '');
  assert.match(describeAiFacts(keyed(toExcluded), info, ['i11']), /no dimension table .* was found in scope/);
});

test('a name with extra white space is found in the definition by the name the AI context shows', () => {
  const spaced = new Map(Object.entries({
    'definition/model.tmdl': 'model Model\n',
    'definition/tables/Orders.tmdl': tmdl("table 'Sales  Orders '", "\tcolumn 'Order  ID '", '\t\tdataType: int64', '\t\tisKey', '\t\tsummarizeBy: none', '', '\tcolumn Amount', '\t\tdataType: decimal', '\t\tsummarizeBy: sum', ''),
  }));
  const summarization = describeAiFacts(spaced, info, ['i13']);
  assert.match(summarization, /of 2 in-scope numeric columns, 1 are summed .*, 1 set to none and 0 use another aggregation\./);
  assert.match(summarization, /should not be added up .*: none\./, 'the key that is set to none is not reported as summed');
});

const client = { endpoint: 'https://test.services.ai.azure.com/api/projects/test', getToken: async () => 'token', runtime: 'copilot' };
const access = (files) => ({ workspaceId: 'workspace', modelId: 'model', loadDefinition: async () => files, executeDax: async () => ({ rowCount: 0, rows: [] }) });
const verdict = (itemId) => ({ item_id: itemId, status: 'pass', headline: 'Fine', evidence: '- **Rule:** met', recommendation: '', fixable: false });
const originalFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = async () => new Response(JSON.stringify({ id: 'r', status: 'completed', output: [] })); });
afterEach(() => { globalThis.fetch = originalFetch; });
after(() => rmSync(resourceDir(), { recursive: true, force: true }));

test('a review step gets the scope for the checks that judge the model and the facts for the checks that count, and every step gets the rules for deciding a status', async () => {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/conversations?')) return new Response(JSON.stringify({ id: 'conversation' }));
    const body = JSON.parse(init.body);
    requests.push(String(body.input));
    const ids = [...String(body.input).matchAll(/^- (i\d+)[ :]/gm)].map((match) => match[1]);
    return new Response(JSON.stringify({ id: 'r', status: 'completed', output: ids.map((id) => ({ type: 'function_call', name: 'record_item_result', arguments: JSON.stringify(verdict(id)), call_id: id })) }));
  };
  const run = (section, itemIds, files = prepared) => reviewSection(client, { section, itemIds, model: access(files), info: { id: 'model', ...info }, skillsDir: join(resourceDir(), 'skills'), timeoutMs: 5_000 });
  const section = (id, scope, ids) => ({ id, title: id, scope, notes: [], items: ids.map((item) => ({ id: item, text: item, critical: false })) });

  await run(section('s1', 'model', ['i08', 'i09', 'i05']), ['i08', 'i09', 'i05']);
  assert.match(requests[0], /AI scope of this model \(what the AI assistants/);
  assert.match(requests[0], /- i08 names: /);
  assert.match(requests[0], /- i09 descriptions: /);
  assert.doesNotMatch(requests[0], /- i10 synonyms|- i13 default/, 'only the facts of the checks in this step');
  assert.ok(requests[0].includes(VERDICT_RULES));

  await run(section('s1', 'model', ['i05']), ['i05']);
  assert.match(requests[1], /AI scope of this model/);
  assert.doesNotMatch(requests[1], /Facts about the objects in scope/, 'no fact check in this step, no facts');

  await run(section('s4', 'model', ['i30']), ['i30']);
  assert.doesNotMatch(requests[2], /AI scope of this model/, 'the Prep for AI checks judge the configuration, which has its own digest');
  assert.ok(requests[2].includes(VERDICT_RULES));

  await run(section('s7', 'model', ['i60', 'i65']), ['i60', 'i65']);
  assert.match(requests[3], /AI scope of this model/);

  await run(section('s6', 'dataagent', ['i45']), ['i45']);
  assert.doesNotMatch(requests[4], /AI scope of this model/);
  assert.ok(requests[4].includes(VERDICT_RULES));
});

test('the rules for deciding a status make pass reachable, keep the item\'s own rule first and never allow a recommendation the service refuses', () => {
  assert.match(VERDICT_RULES, /where the item's own text gives a pass, warn or fail rule, that rule prevails/);
  assert.match(VERDICT_RULES, /Judge only the criterion of the item\. A problem that belongs to another item/);
  assert.match(VERDICT_RULES, /pass = the criterion is met in practice: the exceptions are few \(about one object in ten at most\)/);
  assert.match(VERDICT_RULES, /never turn a pass into a warn/);
  assert.match(VERDICT_RULES, /fail = the criterion is largely unmet \(most objects\), or the model gives wrong or impossible answers because of it/);
  assert.match(VERDICT_RULES, /one wrong result of a measure or question that people would ask about is enough; a secondary measure or an edge case is a warn/);
  assert.match(VERDICT_RULES, /What cannot be verified from here by design .* is not a gap/);
  assert.match(VERDICT_RULES, /turning on Q&A in a model prepared with the Copilot tooling experience/);
  const section = { id: 's1', title: 'Model', scope: 'model', notes: [], items: [{ id: 'i05', text: 'Fix data types', critical: false }] };
  const prompt = reviewPrompt(section, access(prepared), { id: 'model', ...info }, 'Workspace');
  assert.ok(prompt.indexOf(VERDICT_RULES) < prompt.indexOf('Assess every item below'));
});

test('the hygiene checks that could never pass now say what a pass, a warn and a fail are, in scope and with reference points', () => {
  const how = (id) => foundryGuidance(id).how;
  assert.match(how('i01'), /A model that is not a strict star schema but answers correctly is a warn at most/);
  assert.match(how('i03'), /pass = the model is small for its content/);
  assert.match(how('i05'), /How the source system formats values beyond what the model holds cannot be seen from here: that is not a gap/);
  assert.match(how('i11'), /pass or warn only/);
  assert.match(how('i12'), /discourageImplicitMeasures/);
  assert.match(how('i13'), /When the model sets discourageImplicitMeasures a wrong default matters less: a warn at most/);
  assert.match(how('i17'), /Judge what is SELECTED: whether an object that people need is missing from the selection belongs to the check about fields needed by the questions \(i21\)/);
  assert.match(how('i17'), /fail = roughly a third or more of the objects that reach the AI \(the saved selection, or the visible fields when none was saved\) are technical or helper columns/);
  assert.match(how('i17'), /Helper measures and duplicate measures are judged by the checks of their own \(i19, i20\): at most one line here, never counted/, 'one helper measure is never counted by two checks');
  assert.match(how('i21'), /Judge it by the questions that can no longer be answered/);
  assert.match(how('i65'), /Whether a time-intelligence measure returns the right value belongs to the check of the key measures \(i57\)/);
  assert.match(how('i69'), /A measure that is wrong at the grand total or under the Date table .* belongs to the check of the key measures \(i57\): do not repeat it here/);
  assert.match(how('i69'), /a Year or Month column next to the Date table\) that is in scope, that column too/);
  assert.match(how('i72'), /a term that is ambiguous or undefined .* belongs to the checks about synonyms, questions the model answers poorly and business terms/);
  assert.match(how('i74'), /pass = every query is under 1 second on its faster run by that evidence, and none timed out/);
  assert.match(how('i74'), /A request time above 1 second without executionTimeMs .* says nothing about the engine/s, 'the overhead of the REST API is never taken for a slow model');
  assert.match(how('i74'), /When the speed of a query could not be established by that evidence, record not_applicable with the headline "Query speed could not be measured in this run"/, 'a missing timing is never a warning');
  assert.match(how('i74'), /The cold cache cannot be tested here: it is never a finding/);
});

test('a numeric column of a table that no relationship joins is listed apart: a measure there would show one total for every member of a dimension', () => {
  const loose = new Map(prepared);
  loose.set('definition/tables/Summary.tmdl', 'table Summary\n\tlineageTag: s1\n\n\tcolumn Profit\n\t\tdataType: double\n\t\tlineageTag: s2\n\t\tsummarizeBy: sum\n\t\tsourceColumn: Profit\n\n\tpartition Summary = m\n\t\tmode: import\n');
  const facts = describeAiFacts(loose, info, ['i12']);
  assert.match(facts, /On tables that no relationship joins to another table \(Summary\), .* they need no explicit measure until the table is joined \(the relationships check, i01\): Summary\[Profit\]\./);
  assert.doesNotMatch(describeAiFacts(prepared, info, ['i12']), /no relationship joins/, 'nothing is listed apart when every table is joined');
});
