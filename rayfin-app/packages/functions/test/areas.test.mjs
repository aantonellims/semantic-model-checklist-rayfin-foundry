import test from 'node:test';
import assert from 'node:assert/strict';
import { AREA_MIN, allocate, batchLedger, classifyDax, coverageOf, describePlan, measureCap, modelAreas, planBatch, suggestMeasures, withContext } from '../src/core/modelAreas.js';
import { BATCH_PLAN } from '../src/core/questions.js';
import { summarizeRun } from '../src/core/comparator.js';

// ---- A model like the ones people build: facts, dimensions, a date table, and a table that only holds the measures ----

const quote = (name) => (/^[A-Za-z_]\w*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`);
const column = (name, type = 'string', ...properties) => [`\tcolumn ${quote(name)}`, `\t\tdataType: ${type}`, ...properties.map((property) => `\t\t${property}`), ''];
const measure = (name, expression, folder = '', ...properties) => [`\tmeasure ${quote(name)} = ${expression}`, ...(folder ? [`\t\tdisplayFolder: ${folder}`] : []), ...properties.map((property) => `\t\t${property}`), ''];
const table = (name, columns, measures = [], ...properties) => [`table ${quote(name)}`, ...properties.map((property) => `\t${property}`), '', ...columns.flat(), ...measures.flat()].join('\n');
const relationship = (from, to, ...properties) => [`relationship ${from.replace(/\W/g, '_')}_${to.replace(/\W/g, '_')}`, `\tfromColumn: ${from}`, `\ttoColumn: ${to}`, ...properties.map((property) => `\t${property}`), ''].join('\n');

/** Every measure sits in the display folder that says what it is about, except where a test takes the folders away. */
const holder = (folders = true) => {
  const at = (folder) => (folders ? folder : '');
  return table('Business Measures', [column('Value', 'int64', 'isHidden')], [
    measure('Total Sales', 'SUM(Sales[Amount])', at('Sales')),
    measure('Total Profit', 'SUM(Sales[Profit])', at('Sales')),
    measure('Profit Margin %', 'DIVIDE([Total Profit], [Total Sales])', at('Sales')),
    measure('Sales YTD', "TOTALYTD([Total Sales], 'Date'[Date])", at('Sales\\Time Intelligence')),
    ["\tmeasure cryptic_sales =", '\t\t\t// Sales of one product category.', '\t\t\tCALCULATE([Total Sales], Products[Category] IN { "A" })', ...(folders ? ['\t\tdisplayFolder: Sales'] : []), ''],
    measure('Stock Qty', 'SUM(Inventory[Qty])', at('Inventory')),
    measure('Below Reorder', 'SUMX(FILTER(Inventory, Inventory[Qty] < Inventory[Reorder]), Inventory[Reorder] - Inventory[Qty])', at('Inventory')),
    measure('PO Count', 'COUNTROWS(PurchaseOrders)', at('Procurement')),
    measure('PO Spend', 'SUM(PurchaseOrders[Amount])', at('Procurement')),
    measure('On Time Rate', 'DIVIDE(CALCULATE(COUNTROWS(PurchaseOrders), PurchaseOrders[OnTime] = TRUE()), [PO Count])', at('Procurement')),
    measure('Units', 'SUM(ProductionLog[Qty])', at('Production')),
    measure('Scrap', 'SUM(ProductionLog[Scrap])', at('Production')),
    measure('Scrap Rate', 'DIVIDE([Scrap], [Units])', at('Production')),
    measure('Internal', '1', at('Production'), 'isHidden'),
    measure('Title Label', '"Sales"', at('Report')),
  ]);
};
const TABLES = {
  Date: table('Date', [column('Date', 'dateTime', 'isKey'), column('Year', 'int64')], [measure('Latest Date', 'MAX(Sales[Date])', '', 'formatString: General Date')]),
  Sales: table('Sales', [column('Date', 'dateTime'), column('Amount', 'double'), column('Profit', 'double'), column('Prod'), column('Customer'), column('OrderNo')]),
  Inventory: table('Inventory', [column('Date', 'dateTime'), column('Qty', 'int64'), column('Reorder', 'int64'), column('Product'), column('Plant')]),
  PurchaseOrders: table('PurchaseOrders', [column('Date', 'dateTime'), column('Amount', 'double'), column('OnTime', 'boolean'), column('Vendor'), column('Plant')]),
  ProductionLog: table('ProductionLog', [column('Date', 'dateTime'), column('Qty', 'int64'), column('Scrap', 'int64'), column('Line'), column('Product')]),
  Products: table('Products', [column('ID', 'int64', 'isHidden', 'isKey'), column('Product Name'), column('Category')]),
  Customers: table('Customers', [column('Customer Name'), column('Segment')]),
  Vendors: table('Vendors', [column('Vendor Name'), column('Vendor Code')]),
  Plants: table('Plants', [column('Plant Name'), column('Region')]),
  Lines: table('Lines', [column('Line Name'), column('Plant')]),
};
const RELATIONSHIPS = [
  ['Sales.Date', 'Date.Date'], ['Inventory.Date', 'Date.Date'], ['PurchaseOrders.Date', 'Date.Date'], ['ProductionLog.Date', 'Date.Date'],
  ['Sales.Customer', "Customers.'Customer Name'"], ['Sales.Prod', "Products.'Product Name'"], ['Inventory.Product', "Products.'Product Name'"], ['Inventory.Plant', "Plants.'Plant Name'"],
  ['PurchaseOrders.Vendor', "Vendors.'Vendor Name'"], ['PurchaseOrders.Plant', "Plants.'Plant Name'"], ['ProductionLog.Line', "Lines.'Line Name'"], ['ProductionLog.Product', "Products.'Product Name'"],
  ['Lines.Plant', "Plants.'Plant Name'"],
].map(([from, to]) => relationship(from, to)).join('\n');
const files = ({ folders = true, extra = {}, without = [] } = {}) => new Map([
  ['definition/tables/Business Measures.tmdl', holder(folders)],
  ...Object.entries(TABLES).filter(([name]) => !without.includes(name)).map(([name, text]) => [`definition/tables/${name}.tmdl`, text]),
  ['definition/relationships.tmdl', RELATIONSHIPS],
  ...Object.entries(extra),
]);
const names = (model) => model.areas.map((area) => area.name);
const area = (model, name) => model.areas.find((candidate) => candidate.name === name);

// ---- The areas of a model ----

test('the areas are the display folders of the measures, and a measure belongs to the area of its folder whatever it is built from', () => {
  const model = modelAreas(files());
  assert.deepEqual(names(model), ['Sales', 'Procurement', 'Production', 'Inventory']);
  assert.deepEqual(area(model, 'Sales').measures.map((entry) => entry.name), ['Total Sales', 'Total Profit', 'Profit Margin %', 'Sales YTD', 'cryptic_sales']);
  assert.equal(area(model, 'Sales').measures[3].folder, 'Sales\\Time Intelligence', 'a nested folder is part of the folder of its top level');
  assert.deepEqual(area(model, 'Sales').tables, ['Sales'], 'a measure that filters by a dimension is still about the facts that it adds up, through the measures it uses');
  assert.equal(model.measureCount, 13);
  for (const left of ['Latest Date', 'Internal', 'Title Label']) assert.ok(!model.areas.some((entry) => entry.measures.some((one) => one.name === left)), `${left} is not something a person is asked about`);
});

test('the dimensions that filter the facts of an area are its slicers, nearest first, through a snowflake, with a person\'s attributes and not keys or dates', () => {
  const model = modelAreas(files());
  const slicers = (name) => area(model, name).slicers.map((slicer) => `${slicer.table}[${slicer.column}]`);
  assert.deepEqual(slicers('Sales'), ['Customers[Customer Name]', 'Customers[Segment]', 'Products[Product Name]', 'Products[Category]']);
  assert.deepEqual(slicers('Production'), ['Lines[Line Name]', 'Lines[Plant]', 'Products[Product Name]', 'Products[Category]', 'Plants[Plant Name]', 'Plants[Region]']);
  assert.deepEqual(slicers('Procurement'), ['Vendors[Vendor Name]', 'Plants[Plant Name]', 'Plants[Region]'], 'a code is not an attribute');
  assert.ok(!Object.values(model.areas).flatMap((entry) => entry.slicers).some((slicer) => slicer.table === 'Date'));
  assert.deepEqual(model.businessTables.sort(), ['Customers', 'Inventory', 'Lines', 'Plants', 'ProductionLog', 'Products', 'PurchaseOrders', 'Sales', 'Vendors']);
});

test('without folders the areas are the tables that the measures add up, through the measures they use', () => {
  const model = modelAreas(files({ folders: false }));
  assert.deepEqual(names(model).sort(), ['Inventory', 'ProductionLog', 'PurchaseOrders', 'Sales']);
  assert.deepEqual(area(model, 'Sales').measures.map((entry) => entry.name), ['Total Sales', 'Total Profit', 'Profit Margin %', 'Sales YTD', 'cryptic_sales']);
  assert.deepEqual(area(model, 'ProductionLog').measures.map((entry) => entry.name), ['Units', 'Scrap', 'Scrap Rate']);
});

test('a folder that names a technique or a convention is not a subject, and a single folder does not divide a model', () => {
  const oneFolder = modelAreas(new Map(files({ folders: false })).set('definition/tables/Business Measures.tmdl', holder(true).replace(/displayFolder: .*/g, 'displayFolder: Measures')));
  assert.deepEqual(names(oneFolder).sort(), ['Inventory', 'ProductionLog', 'PurchaseOrders', 'Sales'], 'a folder called Measures says nothing');
  const technique = modelAreas(new Map(files()).set('definition/tables/Business Measures.tmdl', holder(true).replace(/displayFolder: Sales\\Time Intelligence/, 'displayFolder: Time Intelligence')));
  assert.equal(area(technique, 'Sales').measures.length, 5, 'a measure whose folder is a technique is in the area of what it adds up');
});

test('a model with no measure has no area, and a table that holds its own measures makes the one area of a flat model', () => {
  assert.deepEqual(modelAreas(new Map([['definition/tables/T.tmdl', table('T', [column('A')])]])).areas, []);
  assert.deepEqual(modelAreas(new Map()).areas, []);
  const flat = modelAreas(new Map([['definition/tables/Sales.tmdl', table('Sales', [column('Amount', 'double')], [measure('Total', 'SUM(Sales[Amount])'), measure('Average', 'AVERAGE(Sales[Amount])')])]]));
  assert.deepEqual(flat.areas.map((entry) => [entry.name, entry.measures.length, entry.tables]), [['Sales', 2, ['Sales']]]);
});

test('the measures that the AI assistant cannot see are told apart, and an area that none of them is visible in is blind', () => {
  const visible = ['Business Measures[Total Sales]', 'Business Measures[Units]', 'Business Measures[Scrap]'];
  const model = modelAreas(files(), { exposed: visible });
  assert.deepEqual(model.areas.map((entry) => [entry.name, entry.exposedCount]), [['Sales', 1], ['Procurement', 0], ['Production', 2], ['Inventory', 0]]);
  assert.equal(area(model, 'Sales').measures[0].exposed, true);
  assert.equal(area(model, 'Sales').measures[1].exposed, false);
  assert.ok(modelAreas(files()).areas.every((entry) => entry.exposedCount === entry.measures.length), 'with no list every measure is taken as visible');
});

test('the scan reads the files as Fabric returns them: a byte-order mark, Windows line ends, spaces for tabs, a fenced expression, a table declared twice, and a table found by its category', () => {
  const fenced = ['table Sales', '\tcolumn Amount', '\t\tdataType: double', '', '\tmeasure Fenced = ```', '\t\t\tSUM(Sales[Amount])', '\t\t\t```', '\t\tdisplayFolder: Sales', '', "\tmeasure 'It''s' = SUM(Sales[Amount])", '\t\tdisplayFolder: Other thing', ''].join('\r\n');
  const spaced = ['table Stock', '    column Qty', '        dataType: int64', '    measure Held = SUM(Stock[Qty])', '        displayFolder: Stock', ''].join('\n');
  const calendar = ['table Calendar', '\tdataCategory: Time', '\tcolumn Day', '\t\tdataType: dateTime', '\t\tisKey', '\tmeasure Days = COUNTROWS(Calendar)', ''].join('\n');
  const relationships = ['relationship r1', '\tfromColumn: Stock.Day', '\ttoColumn: Calendar.Day', ''].join('\n');
  const model = modelAreas(new Map([
    ['definition/tables/Sales.tmdl', `\uFEFF${fenced}`], ['definition/tables/Stock.tmdl', spaced], ['definition/tables/Sales again.tmdl', 'table Sales\n\tmeasure Fenced = 1\n\t\tdisplayFolder: Elsewhere\n'],
    ['definition/tables/Calendar.tmdl', calendar], ['definition/relationships.tmdl', relationships], ['definition/model.tmdl', 'model Model\n\tculture: en-US\n'], ['Copilot/schema.json', 5],
  ]));
  assert.deepEqual(model.areas.map((entry) => [entry.name, entry.measures.map((one) => one.name)]).sort(), [['Other thing', ["It's"]], ['Sales', ['Fenced']], ['Stock', ['Held']]]);
  assert.deepEqual(area(model, 'Sales').tables, ['Sales'], 'the fenced expression was read');
  assert.ok(!model.areas.some((entry) => entry.measures.some((one) => one.name === 'Days')), 'a table that is the calendar of the model holds no subject');
});

test('a relationship can say which side is the many side, and an inactive one does not filter', () => {
  const sales = table('Sales', [column('Key'), column('Amount', 'double')], [measure('Total', 'SUM(Sales[Amount])', 'Sales'), measure('Count', 'COUNTROWS(Sales)', 'Counts')]);
  const regions = table('Regions', [column('Key'), column('Region Name')]);
  const reverse = ['relationship a', '\tfromColumn: Regions.Key', '\ttoColumn: Sales.Key', '\tfromCardinality: one', '\ttoCardinality: many', ''].join('\n');
  const slicersWith = (relationships) => modelAreas(new Map([['definition/tables/Sales.tmdl', sales], ['definition/tables/Regions.tmdl', regions], ['definition/relationships.tmdl', relationships]])).areas[0].slicers;
  assert.deepEqual(slicersWith(reverse).map((slicer) => slicer.table), ['Regions'], 'the table on the one side of a reversed relationship filters the other');
  assert.deepEqual(slicersWith(reverse.replace('\ttoCardinality: many', '\ttoCardinality: many\n\tisActive: false')), []);
});

// ---- Which area a question is about ----

test('a question belongs to the area of the first measure its reference query names, however the measure is written', () => {
  const model = modelAreas(files());
  const of = (dax) => classifyDax(model, dax);
  assert.deepEqual(of('EVALUATE ROW("x", [Total Sales])'), { area: 'Sales', measure: 'Total Sales', measures: ['Total Sales'], tables: ['Sales'] }, 'a measure is about the tables it adds up');
  assert.equal(of("EVALUATE ROW(\"x\", 'Business Measures'[Total Sales])").area, 'Sales', 'a measure written with its table in front is not a column');
  assert.equal(of("EVALUATE ROW(\"x\", 'business measures'[total sales])").measure, 'Total Sales');
  assert.equal(of('EVALUATE ROW("x", [total sales])').area, 'Sales', 'names are compared without regard to case');
  const ratio = of('EVALUATE SUMMARIZECOLUMNS(Lines[Line Name], "r", DIVIDE([Scrap], [Units]))');
  assert.deepEqual([ratio.area, ratio.measure, ratio.measures], ['Production', 'Scrap', ['Scrap', 'Units']]);
  const local = of('DEFINE MEASURE Sales[Mine] = 1 EVALUATE ROW("x", [Mine])');
  assert.deepEqual([local.measure, local.measures], ['', []], 'a measure the query defines itself is not the model\'s');
});

test('a question with no measure belongs to the area of the table it counts, or of the only area that a dimension filters, and otherwise to none', () => {
  const model = modelAreas(files());
  const of = (dax) => classifyDax(model, dax);
  assert.equal(of('EVALUATE ROW("n", COUNTROWS(PurchaseOrders))').area, 'Procurement');
  assert.equal(of('EVALUATE ROW("n", DISTINCTCOUNT(Sales[OrderNo]))').area, 'Sales');
  assert.equal(of('EVALUATE ROW("n", COUNTROWS(Vendors))').area, 'Procurement', 'only procurement is filtered by vendors');
  assert.equal(of('EVALUATE ROW("n", COUNTROWS(Plants))').area, '', 'plants filter several areas, so it says none');
  assert.deepEqual(of('EVALUATE ROW("x", 1)'), { area: '', measure: '', measures: [], tables: [] });
  assert.deepEqual(of(''), { area: '', measure: '', measures: [], tables: [] });
  assert.deepEqual(of(undefined), { area: '', measure: '', measures: [], tables: [] });
  assert.deepEqual(of("EVALUATE SUMMARIZECOLUMNS(Products[Category], 'Date'[Year], \"s\", [Total Sales])").tables.sort(), ['Date', 'Products', 'Sales']);
});

// ---- How many questions each area gets ----

const areas = (...measures) => measures.map((count, index) => ({ name: `Area ${index + 1}`, tables: [], measures: Array.from({ length: count }, (_, at) => ({ name: `M${index}-${at}`, folder: '', home: 'H', exposed: true })), exposedCount: count, slicers: [], mentioned: false }));
const total = (targets) => [...targets.values()].reduce((sum, value) => sum + value, 0);

test('the questions are shared out in full, every area gets its minimum, a bigger area never gets less than a smaller one, and no area takes more than its share', () => {
  for (let count = 1; count <= 8; count += 1) {
    for (let questions = 1; questions <= 60; questions += 1) {
      const set = areas(...Array.from({ length: count }, (_, index) => 1 + ((index * 7) % 13)));
      const targets = allocate(set, questions);
      assert.equal(total(targets), questions, `${count} areas, ${questions} questions`);
      if (questions >= AREA_MIN * count) for (const value of targets.values()) assert.ok(value >= AREA_MIN, `${count} areas, ${questions} questions: ${[...targets.values()]}`);
      // The share is a limit unless the areas cannot take all the questions within it (three areas and seven questions, say).
      const share = Math.max(AREA_MIN, Math.floor(0.4 * questions));
      if (count >= 3 && count * share >= questions) for (const value of targets.values()) assert.ok(value <= share, `${count} areas, ${questions} questions: ${[...targets.values()]}`);
      for (const bigger of set) for (const smaller of set) if (bigger.measures.length > smaller.measures.length) assert.ok(targets.get(bigger.name) >= targets.get(smaller.name), 'a bigger area gets at least as many');
    }
  }
  assert.deepEqual([...allocate(areas(3), 23).values()], [23], 'one area gets them all');
  assert.deepEqual([...allocate([], 23).values()], []);
  assert.deepEqual([...allocate(areas(9, 7, 5, 5, 3), 23)], [['Area 1', 6], ['Area 2', 5], ['Area 3', 4], ['Area 4', 4], ['Area 5', 4]], 'the sample of five areas');
  assert.deepEqual([...allocate(areas(9, 7, 5, 5, 3), 23)], [...allocate(areas(9, 7, 5, 5, 3), 23)], 'the same input always gives the same answer');
});

test('an area the business context names gets more, and an area whose measures the AI cannot see gets one question, so that it cannot decide the score', () => {
  const set = areas(5, 5, 5, 5);
  const plain = allocate(set, 23);
  const named = allocate(set.map((entry, index) => ({ ...entry, mentioned: index === 2 })), 23);
  assert.ok(named.get('Area 3') > plain.get('Area 3'));
  assert.equal(total(named), 23);
  const blind = areas(9, 5, 5, 5).map((entry, index) => (index > 1 ? { ...entry, exposedCount: 0 } : entry));
  const targets = allocate(blind, 23);
  assert.deepEqual([targets.get('Area 3'), targets.get('Area 4')], [1, 1]);
  assert.equal(total(targets), 23);
  assert.ok(allocate(areas(5, 5).map((entry) => ({ ...entry, exposedCount: 0 })), 23).get('Area 1') >= 0, 'a model that exposes nothing is still shared out without failing');
  const mentioned = withContext(modelAreas(files()), 'Plant managers ask about scrap and the purchase orders of procurement.');
  assert.deepEqual(mentioned.areas.filter((entry) => entry.mentioned).map((entry) => entry.name).sort(), ['Procurement', 'Production'], 'the area is named by its folder, a table, or a measure');
  assert.deepEqual(withContext(modelAreas(files()), '').areas.filter((entry) => entry.mentioned), []);
  assert.deepEqual(withContext(modelAreas(files()), 'Unit prices').areas.filter((entry) => entry.mentioned), [], 'a word is not found inside another');
});

test('no measure may be the main subject of more questions than its share, and never fewer than two', () => {
  assert.equal(measureCap(23, 29), 2);
  assert.equal(measureCap(23, 10), 4);
  assert.equal(measureCap(23, 3), 9);
  assert.equal(measureCap(23, 0), 24);
  assert.equal(measureCap(1, 100), 2);
});

test('the limit of a measure is never below what its area needs, so that a small area can have its share of the questions', () => {
  const two = (name, folder) => [`\tmeasure '${name} A' = SUM(T[X])`, `\t\tdisplayFolder: ${folder}`, '', `\tmeasure '${name} B' = SUM(T[X])`, `\t\tdisplayFolder: ${folder}`, ''];
  const model = modelAreas(new Map([
    ['definition/tables/T.tmdl', ['table T', '\tcolumn X', '\t\tdataType: int64', '', ...two('Big', 'Big'), ...two('Small', 'Small'), ...two('Tiny', 'Tiny'), ''].join('\n')],
  ]), { exposed: ['T[Big A]', 'T[Big B]'] });
  const plan = planBatch(model, { slots: SLOTS[0], existing: [], remaining: 18 });
  const targets = [...plan.targets.values()];
  assert.deepEqual([...plan.targets].find(([name]) => name === 'Big')?.[1], Math.max(...targets), 'the area that the AI can see takes the questions');
  assert.ok(plan.measureLimit >= Math.ceil(Math.max(...targets) / 2) + 1, `${plan.measureLimit} for ${targets}`);
  assert.ok(plan.measureLimit > measureCap(plan.total, model.measureCount), 'the share of the area needs more than the cap of the whole model would allow');
});

// ---- What the writer is asked for, batch after batch ----

const SLOTS = BATCH_PLAN.map((batch) => batch.questions);
const answerable = (slots) => slots.filter((slot) => slot.kind === 'answerable').length;

/** A writer that does what each line of the plan says: it writes about the area, with the first measure that is suggested. */
function follow(model, existing = []) {
  const written = [];
  const everything = [...existing];
  SLOTS.forEach((slots, batch) => {
    const remaining = SLOTS.slice(batch + 1).reduce((sum, later) => sum + answerable(later), 0);
    const plan = planBatch(model, { slots, existing: everything, remaining });
    const ledger = batchLedger(model, plan);
    slots.forEach((slot, index) => {
      const assignment = plan.assignments[index];
      if (slot.kind === 'unanswerable') return assert.equal(assignment, undefined, 'a question the model cannot answer has no area');
      const question = classifyDax(model, `EVALUATE ROW("x", [${assignment.measures[0]}])`);
      assert.deepEqual(ledger.admit(question), { ok: true }, `${assignment.area} ${assignment.measures[0]} in batch ${batch}`);
      ledger.take(question);
      everything.push(question);
      written.push({ ...question, batch });
    });
  });
  return written;
}

test('a writer that does what each line of the plan says spreads the 25 questions over every area, with no measure over its limit', () => {
  const model = modelAreas(files());
  const written = follow(model);
  assert.equal(written.length, 23);
  const per = (name) => written.filter((question) => question.area === name).length;
  assert.deepEqual(model.areas.map((entry) => per(entry.name)), [...allocate(model.areas, 23).values()], 'each area got exactly its share');
  for (const entry of model.areas) assert.ok(per(entry.name) >= AREA_MIN, entry.name);
  const uses = new Map();
  for (const question of written) uses.set(question.measure, (uses.get(question.measure) ?? 0) + 1);
  assert.ok(Math.max(...uses.values()) <= measureCap(23, model.measureCount), `${[...uses]}`);
  assert.ok(uses.size >= 10, `${uses.size} different measures are the main subject of a question`);
  const report = coverageOf(model, written.map((question) => ({ ...question, kind: 'answerable' })));
  assert.deepEqual([report.gaps, report.blind, report.overused, report.concentrated, report.unclassified], [[], [], [], undefined, 0]);
});

test('the slots of a batch go to the areas furthest below their share, so that a set that is lopsided is made up for', () => {
  const model = modelAreas(files());
  const sales = (count) => Array.from({ length: count }, () => ({ area: 'Sales', measure: 'Total Sales', measures: ['Total Sales'], tables: ['Sales'] }));
  const plan = planBatch(model, { slots: SLOTS[1], existing: sales(9), remaining: 13 });
  assert.ok(!plan.assignments.some((assignment) => assignment.area === 'Sales'), `${plan.assignments.map((assignment) => assignment.area)}`);
  assert.deepEqual([...plan.quotas.values()].reduce((sum, value) => sum + value, 0), 5);
  assert.equal(plan.measureUses.get('total sales'), 9);
  assert.equal(plan.measureLimit, measureCap(9 + 5 + 13, 13));
  const lines = plan.assignments.map((assignment) => assignment.measures.length);
  assert.ok(lines.every((count) => count >= 1 && count <= 3));
  assert.deepEqual(plan.assignments.flatMap((assignment) => assignment.slicers).filter((slicer) => !/^\w+\[[^\]]+\]$/.test(slicer)), []);
  assert.deepEqual(plan.assignments.map((assignment) => assignment.slicers.length), [2, 2, 2, 2, 2], 'a breakdown is told which attributes to use');
});

test('a model with one area is not divided: its measures are shared out and no area is refused', () => {
  const model = modelAreas(new Map([['definition/tables/Sales.tmdl', table('Sales', [column('Amount', 'double')], [measure('A', 'SUM(Sales[Amount])'), measure('B', 'AVERAGE(Sales[Amount])'), measure('C', 'MAX(Sales[Amount])')])]]));
  const plan = planBatch(model, { slots: SLOTS[0], existing: [], remaining: 18 });
  assert.equal(plan.quotas.size, 0);
  assert.deepEqual(plan.assignments.map((assignment) => assignment.measures[0]), ['A', 'B', 'C', 'A', 'B']);
  const ledger = batchLedger(model, plan);
  assert.deepEqual(ledger.admit({ area: '', measure: '', measures: [], tables: [] }), { ok: true });
  assert.deepEqual(ledger.admit({ area: 'Sales', measure: 'A', measures: ['A'], tables: ['Sales'] }), { ok: true });
});

// ---- What the writer may still record ----

const question = (name, measure = '', tables = []) => ({ area: name, measure, measures: measure ? [measure] : [], tables });

test('a question that has no room in its batch, or a measure at its limit, is refused with what to do instead', () => {
  const model = modelAreas(files());
  const plan = planBatch(model, { slots: SLOTS[0], existing: [], remaining: 18 });
  const ledger = batchLedger(model, plan);
  const [first] = plan.assignments;
  const spare = model.areas.find((entry) => !plan.quotas.has(entry.name));
  assert.ok(spare, 'five slots do not reach every area');
  const refused = ledger.admit(question(spare.name, spare.measures[0].name));
  assert.equal(refused.ok, false);
  assert.match(refused.reason, new RegExp(`^this batch has no room for another question about ${spare.name}; its questions are about .+\\. Write it about one of those areas, with the measures suggested on its line\\.$`));
  assert.ok([...plan.quotas.keys()].every((name) => refused.reason.includes(name)), 'it says where there is room');
  assert.deepEqual(ledger.admit(question(first.area, first.measures[0])), { ok: true });
  ledger.take(question(first.area, first.measures[0]));
  // The area has room in the batch, and its measure has been the main subject of as many questions as one measure may have.
  const handmade = { ...plan, quotas: new Map([['Sales', 2]]), measureUses: new Map([['total sales', 3]]), measureLimit: 3 };
  const crowded = batchLedger(model, handmade);
  const over = crowded.admit(question('Sales', 'Total Sales'));
  assert.equal(over.ok, false);
  assert.match(over.reason, /^\[Total Sales\] is already the main subject of 3 questions of the set, and no measure may be the main subject of more than 3\. Ask about another measure of Sales, for example \[/);
  assert.ok(!over.reason.includes('[Total Sales], ') && !over.reason.endsWith('[Total Sales].'), 'the measure that is refused is not suggested');
  assert.deepEqual(crowded.admit(question('Sales', 'Total Profit')), { ok: true });
  crowded.take(question('Sales', 'Total Profit'));
  crowded.take(question('Sales', 'Total Profit'));
  assert.equal(crowded.admit(question('Sales', 'Total Profit')).ok, false, 'two places in the batch, and both are taken');
});

test('a few questions that name no measure or table of an area are taken, and no more, while the model has several areas', () => {
  const model = modelAreas(files());
  const plan = planBatch(model, { slots: SLOTS[0], existing: [], remaining: 18 });
  const ledger = batchLedger(model, plan);
  const none = question('');
  assert.equal(plan.unclassifiedLimit, 4);
  for (let index = 0; index < plan.unclassifiedLimit; index += 1) {
    assert.deepEqual(ledger.admit(none), { ok: true });
    ledger.take(none);
  }
  const refused = ledger.admit(none);
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /^its reference query names no measure of the model's subject areas, and the set already has 4 questions like that\. Write it with a measure of /);
  const earlier = planBatch(model, { slots: SLOTS[1], existing: Array.from({ length: 4 }, () => none), remaining: 13 });
  assert.equal(earlier.unclassifiedUses, 4, 'the questions of the set that have no area count');
});

test('the prompt says what the set has so far, which measures are at their limit and which tables nobody has used', () => {
  const model = withContext(modelAreas(files()), 'Procurement is the area the buyers care about.');
  const existing = [...Array.from({ length: 3 }, () => question('Sales', 'Total Sales', ['Sales', 'Customers'])), question('Inventory', 'Stock Qty', ['Inventory'])];
  const plan = planBatch(model, { slots: SLOTS[1], existing, remaining: 13 });
  const lines = describePlan(model, plan, existing);
  assert.match(lines[0], /^The questions of the whole set must spread over the subject areas of this model, and the application chose the area of each question below/);
  assert.ok(lines.includes('- Sales: 5 measures, 3 questions so far'));
  assert.ok(lines.includes('- Inventory: 2 measures, 1 question so far'));
  assert.ok(lines.includes('- Procurement: 3 measures, 0 questions so far (named in the business context)'));
  assert.match(lines.at(-1), /^Tables that no question touches yet: .*Vendors.*\. Use one of them when it fits the area\.$/);
  assert.ok(!lines.at(-1).includes('Customers'), 'a table that a question touches is used');
  const tight = describePlan(model, { ...plan, measureLimit: 3 }, existing).find((line) => line.startsWith('No measure may'));
  assert.equal(tight, 'No measure may be the main subject of more than 3 questions of the set. Already at that limit: [Total Sales]. The main subject is the first measure the reference query names.');
  const roomy = describePlan(model, { ...plan, measureLimit: 4 }, existing).find((line) => line.startsWith('No measure may'));
  assert.equal(roomy, 'No measure may be the main subject of more than 4 questions of the set. The main subject is the first measure the reference query names.');
  const single = modelAreas(new Map([['definition/tables/Sales.tmdl', table('Sales', [column('Amount', 'double')], [measure('A', 'SUM(Sales[Amount])')])]]));
  assert.match(describePlan(single, planBatch(single, { slots: SLOTS[0], existing: [], remaining: 0 }), [])[0], /^The questions of the whole set must spread over the measures of this model/);
  assert.deepEqual(describePlan({ ...single, areas: [] }, plan, []), []);
});

// ---- What a set covers ----

test('the coverage of a set says where the questions are, what is missing, and when one area or one measure carries too much', () => {
  const model = modelAreas(files(), { exposed: ['Business Measures[Total Sales]', 'Business Measures[Total Profit]', 'Business Measures[Units]', 'Business Measures[Scrap]', 'Business Measures[Stock Qty]'] });
  const lopsided = [
    ...Array.from({ length: 8 }, () => ({ ...question('Sales', 'Total Sales', ['Sales', 'Customers']), kind: 'answerable' })),
    ...Array.from({ length: 2 }, () => ({ ...question('Production', 'Units', ['ProductionLog']), kind: 'answerable' })),
    { ...question(''), kind: 'answerable' }, { ...question('Production', 'Scrap', ['ProductionLog']), kind: 'unanswerable' },
  ];
  const report = coverageOf(model, lopsided);
  assert.deepEqual(report.areas.map((entry) => [entry.name, entry.questions, entry.measuresUsed]), [['Sales', 8, 1], ['Procurement', 0, 0], ['Production', 2, 1], ['Inventory', 0, 0]]);
  assert.deepEqual([report.classified, report.unclassified], [10, 1]);
  assert.deepEqual(report.gaps, ['Inventory'], 'an area with a visible measure and no question is a gap');
  assert.deepEqual(report.blind, ['Procurement'], 'an area whose measures are all hidden from the AI is told apart from a gap');
  assert.deepEqual(report.concentrated, { area: 'Sales', questions: 8, share: 0.8 });
  assert.deepEqual(report.overused, [{ measure: 'Total Sales', questions: 8 }]);
  assert.deepEqual(report.tables.used, ['Customers', 'ProductionLog', 'Sales']);
  assert.ok(report.tables.unused.includes('Vendors') && !report.tables.unused.includes('Sales'));
  const even = coverageOf(model, ['Sales', 'Production', 'Inventory', 'Procurement'].flatMap((name, index) => Array.from({ length: 3 }, (_, at) => ({ ...question(name, `M${index}${at}`), kind: 'answerable' }))));
  assert.equal(even.concentrated, undefined);
  assert.deepEqual(even.overused, []);
  assert.equal(coverageOf(model, []).classified, 0);
});

test('a small set is not called lopsided, nor is a model of two areas', () => {
  const model = modelAreas(files());
  assert.equal(coverageOf(model, Array.from({ length: 5 }, () => ({ ...question('Sales', 'Total Sales'), kind: 'answerable' }))).concentrated, undefined, 'five questions say nothing');
  const two = modelAreas(files({ without: ['Inventory', 'ProductionLog'], extra: {} }));
  assert.ok(two.areas.length >= 2);
});

test('the results of a run are told by area, and a question that no area owns is not counted in any', () => {
  const summary = summarizeRun([
    { difficulty: 'simple', category: 'total', area: 'Sales', verdict: 'pass', score: 1 }, { difficulty: 'simple', category: 'total', area: 'Sales', verdict: 'fail', score: 0 },
    { difficulty: 'medium', category: 'count', area: 'Inventory', verdict: 'pass', score: 1 }, { difficulty: 'medium', category: 'unanswerable', area: '', verdict: 'pass', score: 1 },
    { difficulty: 'medium', category: 'other', verdict: 'partial', score: 0.5 },
  ]);
  assert.deepEqual(summary.byArea, { Sales: { total: 2, passed: 1 }, Inventory: { total: 1, passed: 1 } });
  assert.deepEqual(summary.byDifficulty, { simple: { total: 2, passed: 1 }, medium: { total: 3, passed: 2 } });
  assert.equal(summary.total, 5);
  assert.deepEqual(summarizeRun([]).byArea, {});
});

test('a folder called __proto__ or constructor is an area like any other, and cannot break the results of any run', () => {
  const run = (area, category = 'other') => ({ difficulty: 'simple', category, area, verdict: 'pass', score: 1 });
  const summary = summarizeRun([run('__proto__'), run('constructor'), run('__proto__'), run('toString')]);
  assert.deepEqual(Object.keys(summary.byArea), ['__proto__', 'constructor', 'toString']);
  assert.deepEqual(Object.getOwnPropertyDescriptor(summary.byArea, '__proto__')?.value, { total: 2, passed: 2 });
  assert.equal(Object.prototype.total, undefined, 'nothing was put on the prototype of every object');
  assert.deepEqual(summarizeRun([run('Sales', 'total')]).byCategory, { total: { total: 1, passed: 1 } }, 'a later run is not affected');
  assert.deepEqual(JSON.parse(JSON.stringify(summary)).byArea.constructor, { total: 1, passed: 1 });
});

// ---- What the review of the change found ----

test('a writer that follows the plan is never refused, also when most measures are hidden from the AI, and its set is not called overused', () => {
  const visible = ['Total Sales', 'Units', 'Scrap', 'Stock Qty', 'PO Count'].map((name) => `Business Measures[${name}]`);
  for (const exposed of [visible, visible.slice(0, 3), [...visible, 'Business Measures[PO Spend]', 'Business Measures[Below Reorder]']]) {
    const model = modelAreas(files(), { exposed });
    const written = follow(model);
    const report = coverageOf(model, written.map((entry) => ({ ...entry, kind: 'answerable' })));
    assert.deepEqual(report.overused, [], `${exposed.length} visible measures`);
  }
});

test('the suggestions leave out a measure that is at its limit, so that following them is never refused for it', () => {
  const sales = area(modelAreas(files(), { exposed: ['Business Measures[Total Sales]'] }), 'Sales');
  const uses = new Map([['total sales', 3]]);
  assert.equal(suggestMeasures(sales, uses)[0], 'Total Sales', 'the only measure that the AI can see comes first, however often it was used');
  assert.ok(!suggestMeasures(sales, uses, new Map(), 3).includes('Total Sales'), 'a measure with as many questions as the limit is left out');
  assert.equal(suggestMeasures(sales, uses, new Map(), 3).length, 3, 'and others are suggested in its place');
  assert.deepEqual(suggestMeasures(sales, new Map(sales.measures.map((entry) => [entry.name.toLowerCase(), 3])), new Map(), 3), [], 'and none is suggested when all of them are at it');
});

test('the coverage judges the measures by the limit that the planner uses, so that a small area with a large share is not called overused', () => {
  const folder = (name, count) => Array.from({ length: count }, (_, index) => measure(`${name} ${index + 1}`, `SUM(${name}[Amount])`, name));
  const model = modelAreas(new Map([
    ['definition/tables/Measures.tmdl', table('Measures', [column('Value', 'int64', 'isHidden')], [...folder('Sales', 6), ...folder('Orders', 6), ...folder('Stock', 1)])],
    ...['Sales', 'Orders', 'Stock'].map((name) => [`definition/tables/${name}.tmdl`, table(name, [column('Amount', 'double')])]),
  ]));
  assert.deepEqual(names(model).sort(), ['Orders', 'Sales', 'Stock']);
  const written = follow(model);
  assert.ok(written.filter((entry) => entry.area === 'Stock').length > measureCap(23, model.measureCount), 'the single measure of a small area carries more than the cap of the whole model');
  assert.deepEqual(coverageOf(model, written.map((entry) => ({ ...entry, kind: 'answerable' }))).overused, []);
});

test('a folder is a helper folder by its words, not by the letters in them: Information is not a format, and Technical Support is a subject', () => {
  const folders = {
    kept: ['Information', 'Transformation', 'Entitlements', 'Technical Support', 'Utilities Billing', 'Sales\\Customer Information'],
    left: ['Formatting', 'Helper Measures', 'Chart Titles', 'Sales\\Colors', 'Technical', 'Utility Measures', 'Debug', 'Tooltips'],
  };
  const text = table('M', [column('Value', 'int64', 'isHidden')], [
    measure('Real Sales', 'SUM(T[X])', 'Sales'), measure('Real Stock', 'SUM(T[X])', 'Stock'),
    ...folders.kept.map((folder, index) => measure(`Kept ${index}`, 'SUM(T[X])', folder)), ...folders.left.map((folder, index) => measure(`Left ${index}`, 'SUM(T[X])', folder)),
  ]);
  const model = modelAreas(new Map([['definition/tables/M.tmdl', text], ['definition/tables/T.tmdl', table('T', [column('X', 'int64')])]]));
  const all = model.areas.flatMap((entry) => entry.measures.map((one) => one.name));
  assert.deepEqual(all.filter((name) => name.startsWith('Kept')).sort(), folders.kept.map((_, index) => `Kept ${index}`).sort());
  assert.deepEqual(all.filter((name) => name.startsWith('Left')), []);
});

test('a dollar sign in the name of a measure is part of the name, in a query that qualifies it with its table', () => {
  const holder = table('Measures', [column('Value', 'int64', 'isHidden')], [
    measure("Revenue ($'000)", 'SUM(Sales[Amount])', 'Sales'), measure('Sales $&', 'SUM(Sales[Amount])', 'Sales'), measure('Stock', 'SUM(Stock[Qty])', 'Inventory'),
  ]);
  const model = modelAreas(new Map([
    ['definition/tables/Measures.tmdl', holder], ['definition/tables/Sales.tmdl', table('Sales', [column('Amount', 'double')])], ['definition/tables/Stock.tmdl', table('Stock', [column('Qty', 'int64')])],
  ]));
  for (const name of ["Revenue ($'000)", 'Sales $&']) {
    const found = classifyDax(model, `EVALUATE ROW("x", Measures[${name}], 'Measures'[${name}])`);
    assert.deepEqual([found.measure, found.area], [name, 'Sales'], name);
  }
});
