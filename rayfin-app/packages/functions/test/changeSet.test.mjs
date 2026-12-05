import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { ModelCopy } from '../src/core/fixes.js';
import {
  CHANGE_KINDS, ChangeJournal, ChangeSetError, RISK_ORDER, classifyChange, classifyOps, diffStats, isEditablePath, maxRisk, replayOps, summarizeRisk,
} from '../src/core/changeSet.js';
import { judgeChanges } from '../src/core/fixContracts.js';

const tmdl = (...lines) => `${lines.join('\n')}\n`;
const guid = (n) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

const SALES_PATH = 'definition/tables/Sales.tmdl';
const SALES = tmdl(
  '/// Order lines sold to customers.',
  'table Sales',
  `\tlineageTag: ${guid(1)}`,
  '',
  '\t/// Net amount of the line.',
  '\tcolumn Amount',
  '\t\tdataType: double',
  '\t\tformatString: 0.00',
  `\t\tlineageTag: ${guid(2)}`,
  '\t\tsummarizeBy: sum',
  '\t\tsourceColumn: Amount',
  '',
  '\t\tannotation SummarizationSetBy = Automatic',
  '',
  '\tcolumn Region',
  '\t\tdataType: string',
  `\t\tlineageTag: ${guid(3)}`,
  '\t\tsummarizeBy: none',
  '\t\tsourceColumn: Region',
  '',
  "\tmeasure 'Total Sales' = SUM(Sales[Amount])",
  '\t\tformatString: #,0',
  `\t\tlineageTag: ${guid(4)}`,
  '',
  '\tmeasure Margin =',
  '\t\t\tVAR s = [Total Sales]',
  '\t\t\tRETURN s * 0.2',
  '\t\tformatString: 0.00',
  `\t\tlineageTag: ${guid(5)}`,
  '',
  '\tpartition Sales = m',
  '\t\tmode: import',
  '\t\tsource =',
  '\t\t\t\tlet',
  '\t\t\t\t    Source = Csv.Document(Web.Contents("https://example.test/sales.csv"))',
  '\t\t\t\tin',
  '\t\t\t\t    Source',
  '',
  '\tannotation PBI_ResultType = Table',
);

const DATE_PATH = 'definition/tables/Date.tmdl';
const DATE = tmdl(
  'table Date',
  `\tlineageTag: ${guid(10)}`,
  '',
  '\tcolumn Date',
  '\t\tdataType: dateTime',
  '\t\tisKey',
  `\t\tlineageTag: ${guid(11)}`,
  '\t\tsummarizeBy: none',
  '\t\tsourceColumn: [Date]',
  '',
  '\tcolumn Year',
  '\t\tdataType: int64',
  `\t\tlineageTag: ${guid(12)}`,
  '\t\tsummarizeBy: none',
  '\t\tsourceColumn: [Year]',
  '',
  '\thierarchy Calendar',
  `\t\tlineageTag: ${guid(13)}`,
  '',
  '\t\tlevel Year',
  `\t\t\tlineageTag: ${guid(14)}`,
  '\t\t\tcolumn: Year',
  '',
  '\tpartition Date = calculated',
  '\t\tmode: import',
  '\t\tsource = CALENDARAUTO()',
);

const MEASURES_PATH = 'definition/tables/Business Measures.tmdl';
const MEASURES = tmdl(
  '/// Holder of the business measures.',
  "table 'Business Measures'",
  `\tlineageTag: ${guid(20)}`,
  '',
  '\t/// Gross margin as a share of sales.',
  "\tmeasure 'Margin %' =",
  '\t\t\tDIVIDE(',
  '\t\t\t    SUM(Sales[Profit]),',
  '\t\t\t    SUM(Sales[Amount])',
  '\t\t\t)',
  '\t\tformatString: 0.00%',
  '\t\tdisplayFolder: Sales',
  `\t\tlineageTag: ${guid(21)}`,
  '',
  '\tmeasure Ratio = [Total Sales] / [Margin %]',
  '\t\tformatString: 0.00',
  '',
  '\tcolumn Value',
  '\t\tdataType: int64',
  '\t\tisHidden',
  `\t\tlineageTag: ${guid(22)}`,
  '\t\tsummarizeBy: none',
  '\t\tsourceColumn: [Value]',
  '',
  "\tpartition 'Business Measures' = calculated",
  '\t\tmode: import',
  '\t\tsource = ROW("Value", 0)',
);

const REL_PATH = 'definition/relationships.tmdl';
const REL = tmdl(
  'relationship Sales_Date_Date_Date',
  '\tfromColumn: Sales.Date',
  '\ttoColumn: Date.Date',
  '',
  'relationship 5c1a8e0e-1111-4222-8333-444455556666',
  '\tisActive: false',
  "\tfromColumn: Sales.'Customer Name'",
  "\ttoColumn: Customers.'Customer Name'",
);
const ROLE_PATH = 'definition/roles/Readers.tmdl';
const ROLE = tmdl('role Readers', '\tmodelPermission: read', '', '\ttablePermission Sales = [Region] = "EU"');
const EXPR_PATH = 'definition/expressions.tmdl';
const EXPR = tmdl('/// Where the files are.', 'expression DataFolder = "https://example.test/data" meta [IsParameterQuery = true, Type = "Text"]', `\tlineageTag: ${guid(30)}`, '', '\tannotation PBI_ResultType = Text');
const MODEL_PATH = 'definition/model.tmdl';
const MODEL = tmdl('model Model', '\tculture: en-US', '\tdiscourageImplicitMeasures', '', 'annotation PBI_QueryOrder = ["Sales","Date"]', '', 'ref table Sales', 'ref table Date');
const CULTURE_PATH = 'definition/cultures/en-US.tmdl';

const MODEL_FILES = new Map([
  [SALES_PATH, SALES], [DATE_PATH, DATE], [MEASURES_PATH, MEASURES], [REL_PATH, REL], [ROLE_PATH, ROLE], [EXPR_PATH, EXPR], [MODEL_PATH, MODEL],
  [CULTURE_PATH, 'cultureInfo en-US\n'], ['definition/database.tmdl', 'database\n\tcompatibilityLevel: 1606\n'],
  ['definition.pbism', '{\n  "version": "6.0"\n}'], ['.platform', '{ "metadata": { "type": "SemanticModel" } }'],
  ['Copilot/Instructions/instructions.md', 'Prefer [Total Sales].\n'], ['Copilot/schema.json', '{}'],
]);

const edit = (oldStr, newStr, path = SALES_PATH, replaceAll = false) => ({ path, oldStr, newStr, replaceAll });
const classify = (...ops) => classifyOps(MODEL_FILES, ops);
const single = (result) => {
  assert.equal(result.ops.length, 1);
  return result.ops[0];
};
const withFile = (path, text) => new Map([...MODEL_FILES, [path, text]]);
const crlf = (text) => text.replace(/\n/g, '\r\n');
const spaces = (text) => text.replace(/\t/g, '    ');

// ---------------------------------------------------------------------------------------------------------------------------------
// replayOps

test('replaying edits returns a changed copy and leaves the input alone', () => {
  const before = new Map([['a.tmdl', 'one two'], ['b.tmdl', 'keep']]);
  const { files, applied } = replayOps(before, [{ path: 'a.tmdl', oldStr: 'one', newStr: '1' }]);
  assert.equal(applied, 1);
  assert.equal(files.get('a.tmdl'), '1 two');
  assert.equal(files.get('b.tmdl'), 'keep');
  assert.equal(before.get('a.tmdl'), 'one two');
  assert.notEqual(files, before);
});

test('edits are applied in order, so a later edit sees an earlier one', () => {
  const { files } = replayOps(new Map([['a', 'x']]), [{ path: 'a', oldStr: 'x', newStr: 'y' }, { path: 'a', oldStr: 'y', newStr: 'z' }]);
  assert.equal(files.get('a'), 'z');
});

const REPLACE_CASES = [
  ['a single exact match', 'alpha beta', 'beta', 'gamma', false],
  ['a match that is repeated without replaceAll', 'a a a', 'a', 'b', false],
  ['a match that is repeated with replaceAll', 'a a a', 'a', 'b', true],
  ['a text that is not found', 'alpha', 'omega', 'x', false],
  ['a replacement that contains a dollar pattern', 'price: X', 'X', '$&$1$$', false],
  ['a replacement that deletes the text', 'keep drop keep2', ' drop', '', false],
  ['overlapping candidates', 'aaaa', 'aa', 'b', true],
  ['overlapping candidates without replaceAll', 'aaa', 'aa', 'b', false],
  ['a multi-line match', 'line1\n\tline2\nline3', 'line1\n\tline2', 'x', false],
  ['a whole-file replacement', 'all', 'all', 'none', false],
];
for (const [name, text, oldStr, newStr, replaceAll] of REPLACE_CASES) {
  test(`replay behaves exactly like ModelCopy.replace for ${name}`, () => {
    let expected;
    let expectedError;
    try {
      const copy = new ModelCopy(new Map([['f.tmdl', text]]));
      copy.replace('f.tmdl', oldStr, newStr, replaceAll);
      expected = copy.files.get('f.tmdl');
    } catch (error) {
      expectedError = error;
    }
    if (expectedError) {
      assert.throws(() => replayOps(new Map([['f.tmdl', text]]), [{ path: 'f.tmdl', oldStr, newStr, replaceAll }]), ChangeSetError);
    } else {
      assert.equal(replayOps(new Map([['f.tmdl', text]]), [{ path: 'f.tmdl', oldStr, newStr, replaceAll }]).files.get('f.tmdl'), expected);
    }
  });
}

test('a failing edit names its number and a plain reason, and nothing is applied', () => {
  const before = new Map([['a', 'one'], ['b', 'two']]);
  const ops = [{ path: 'a', oldStr: 'one', newStr: '1' }, { path: 'b', oldStr: 'missing', newStr: 'x' }, { path: 'a', oldStr: '1', newStr: 'uno' }];
  let caught;
  try { replayOps(before, ops); } catch (error) { caught = error; }
  assert.ok(caught instanceof ChangeSetError);
  assert.equal(caught.opIndex, 1);
  assert.equal(caught.code, 'not_found');
  assert.match(caught.message, /^Edit 2 of 3 \(b\) could not be applied: the text to replace was not found/);
  assert.doesNotMatch(caught.message, /missing/);
  assert.deepEqual([...before], [['a', 'one'], ['b', 'two']]);
});

test('a repeated match without replaceAll is refused with its count', () => {
  assert.throws(() => replayOps(new Map([['a', 'x x x']]), [{ path: 'a', oldStr: 'x', newStr: 'y' }]), (error) => error.code === 'ambiguous' && /matches 3 times/.test(error.message));
});

test('an edit never touches or creates a path that is not in the map', () => {
  const files = new Map([['a', 'x']]);
  assert.throws(() => replayOps(files, [{ path: 'b', oldStr: 'x', newStr: 'y' }]), (error) => error.code === 'file_not_found' && /Edit 1 of 1 \(b\)/.test(error.message));
  assert.throws(() => replayOps(files, [{ path: '../a', oldStr: 'x', newStr: 'y' }]), ChangeSetError);
  assert.deepEqual([...files.keys()], ['a']);
});

for (const [name, op] of [
  ['an empty text to replace', { path: 'a', oldStr: '', newStr: 'y' }],
  ['a missing new text', { path: 'a', oldStr: 'x' }],
  ['a path that is not text', { path: 5, oldStr: 'x', newStr: 'y' }],
  ['an empty path', { path: '', oldStr: 'x', newStr: 'y' }],
  ['a replaceAll that is not a boolean', { path: 'a', oldStr: 'x', newStr: 'y', replaceAll: 'yes' }],
  ['an edit that is not an object', null],
  ['a text that is far too long', { path: 'a', oldStr: 'x'.repeat(200_001), newStr: 'y' }],
]) {
  test(`replay refuses ${name}`, () => {
    assert.throws(() => replayOps(new Map([['a', 'x']]), [op]), ChangeSetError);
  });
}

test('replay refuses bad input as a whole', () => {
  assert.throws(() => replayOps({}, []), ChangeSetError);
  assert.throws(() => replayOps(new Map(), 'no'), ChangeSetError);
  assert.throws(() => replayOps(new Map([['a', 'x']]), Array.from({ length: 1001 }, () => ({ path: 'a', oldStr: 'x', newStr: 'x' }))), (error) => error.code === 'too_many');
  assert.deepEqual(replayOps(new Map([['a', 'x']]), []).files, new Map([['a', 'x']]));
});

test('a file that would become huge is refused before anything is built', () => {
  const files = new Map([['a', 'x'.repeat(30)]]);
  assert.throws(() => replayOps(files, [{ path: 'a', oldStr: 'x', newStr: 'y'.repeat(200_000), replaceAll: true }]), (error) => error.code === 'too_large' && /too large/.test(error.message));
  assert.equal(replayOps(files, [{ path: 'a', oldStr: 'x', newStr: 'y'.repeat(100_000), replaceAll: true }]).files.get('a').length, 3_000_000);
});

test('control characters in a path cannot forge lines in an error message', () => {
  assert.throws(() => replayOps(new Map([['a', 'x']]), [{ path: 'evil\nEdit 9 of 9: all fine', oldStr: 'x', newStr: 'y' }]), (error) => !/\n/.test(error.message));
});

// ---------------------------------------------------------------------------------------------------------------------------------
// ChangeJournal

test('the journal records edits that replay to the same result as the edits themselves', () => {
  const journal = new ChangeJournal();
  const copy = new ModelCopy(new Map([['f', 'alpha beta']]));
  copy.replace('f', 'alpha', 'ALPHA');
  const op = journal.record('f', 'alpha', 'ALPHA');
  assert.deepEqual(op, { path: 'f', oldStr: 'alpha', newStr: 'ALPHA', replaceAll: false });
  assert.equal(replayOps(new Map([['f', 'alpha beta']]), journal.ops()).files.get('f'), copy.files.get('f'));
  assert.equal(journal.length, 1);
});

test('journal operations are frozen when recorded, copies when listed, and survive JSON', () => {
  const journal = new ChangeJournal();
  const op = journal.record('f', 'a', 'b', true);
  assert.ok(Object.isFrozen(op));
  assert.equal(op.replaceAll, true);
  const listed = journal.ops();
  listed[0].newStr = 'tampered';
  assert.equal(journal.ops()[0].newStr, 'b');
  assert.deepEqual(JSON.parse(JSON.stringify(journal)), journal.ops());
});

test('the journal refuses edits without text and too many edits', () => {
  const journal = new ChangeJournal();
  assert.throws(() => journal.record('f', undefined, 'x'), ChangeSetError);
  assert.throws(() => journal.record(1, 'a', 'b'), ChangeSetError);
  for (let i = 0; i < 1000; i += 1) journal.record('f', 'a', 'b');
  assert.throws(() => journal.record('f', 'a', 'b'), (error) => error.code === 'too_many');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Risk helpers

test('risks are ordered from none to blocked and an unknown risk counts as blocked', () => {
  assert.deepEqual([...RISK_ORDER], ['none', 'safe', 'review', 'blocked']);
  assert.equal(maxRisk(), 'none');
  assert.equal(maxRisk('safe', 'none'), 'safe');
  assert.equal(maxRisk('safe', ['review', 'safe']), 'review');
  assert.equal(maxRisk('safe', 'whatever'), 'blocked');
  assert.equal(maxRisk(undefined), 'blocked');
});

test('summarizing risk counts the items and keeps the highest', () => {
  assert.deepEqual(summarizeRisk([{ risk: 'safe' }, { risk: 'safe' }, { risk: 'review' }, { risk: 'none' }]), { risk: 'review', counts: { none: 1, safe: 2, review: 1, blocked: 0 }, total: 4 });
  assert.deepEqual(summarizeRisk([]), { risk: 'none', counts: { none: 0, safe: 0, review: 0, blocked: 0 }, total: 0 });
  assert.equal(summarizeRisk([{ risk: 'safe' }, {}]).risk, 'blocked');
  assert.equal(summarizeRisk(undefined).total, 0);
});

test('every kind of change has a known risk and the safe kinds are exactly the allowed ones', () => {
  for (const [kind, risk] of Object.entries(CHANGE_KINDS)) assert.ok(RISK_ORDER.includes(risk), kind);
  const safe = Object.entries(CHANGE_KINDS).filter(([, risk]) => risk === 'safe').map(([kind]) => kind).sort();
  assert.deepEqual(safe, ['dataCategory', 'defaultLabel', 'description', 'displayFolder', 'formatString', 'formatting', 'hidden', 'newMeasure', 'summarizeBy', 'syncMarker']);
  for (const kind of ['partition', 'expression', 'sourceColumn', 'lineageTag', 'role', 'tableChange', 'protectedPath']) assert.equal(CHANGE_KINDS[kind], 'blocked');
  for (const kind of ['dax', 'rename', 'relationship', 'dataType', 'sortByColumn', 'key', 'annotation', 'other']) assert.equal(CHANGE_KINDS[kind], 'review');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The classifier, one edit at a time

const CASES = [
  // safe
  ['a description added to a column', edit('\tcolumn Region\n', '\t/// Region of the order, for example EU or US.\n\tcolumn Region\n'), 'description', 'safe', 'Sales[Region]', /Adds a description/],
  ['a description changed on a column', edit('Net amount of the line.', 'Net sales amount.'), 'description', 'safe', 'Sales[Amount]', /Changes a description/],
  ['a description removed from a column', edit('\t/// Net amount of the line.\n', ''), 'description', 'safe', 'Sales[Amount]', /Removes a description/],
  ['a description changed on a table', edit('Order lines sold to customers.', 'Order lines.'), 'description', 'safe', 'Sales', /description/],
  ['a description added to a measure', edit("\tmeasure 'Total Sales'", "\t/// Sum of the net amount.\n\tmeasure 'Total Sales'"), 'description', 'safe', '[Total Sales]', /Adds a description/],
  ['a multi-line description on a measure', edit('\tmeasure Margin =', '\t/// Margin of the sales.\n\t/// One more line.\n\tmeasure Margin ='), 'description', 'safe', '[Margin]', /Adds a description/],
  ['a column hidden', edit('\t\tsummarizeBy: none\n', '\t\tisHidden\n\t\tsummarizeBy: none\n'), 'hidden', 'safe', 'Sales[Region]', /hidden/],
  ['a column hidden with an explicit value', edit('\t\tsummarizeBy: none\n', '\t\tisHidden: true\n\t\tsummarizeBy: none\n'), 'hidden', 'safe', 'Sales[Region]'],
  ['a column shown again', edit('\t\tisHidden\n', '', MEASURES_PATH), 'hidden', 'safe', 'Business Measures[Value]'],
  ['a hidden flag written as false', edit('\t\tisHidden\n', '\t\tisHidden: false\n', MEASURES_PATH), 'hidden', 'safe', 'Business Measures[Value]'],
  ['a format string changed on a measure', edit('\t\tformatString: #,0\n', '\t\tformatString: #,0.00\n'), 'formatString', 'safe', '[Total Sales]', /display format/],
  ['a display folder added to a measure', edit('\t\tformatString: #,0\n', '\t\tformatString: #,0\n\t\tdisplayFolder: KPIs\n'), 'displayFolder', 'safe', '[Total Sales]'],
  ['a display folder changed on a measure', edit('displayFolder: Sales', 'displayFolder: Sales\\Margins', MEASURES_PATH), 'displayFolder', 'safe', '[Margin %]'],
  ['the summarization of a column changed', edit('summarizeBy: sum', 'summarizeBy: none'), 'summarizeBy', 'safe', 'Sales[Amount]'],
  ['a data category added to a column', edit('\t\tdataType: string\n', '\t\tdataType: string\n\t\tdataCategory: Country\n'), 'dataCategory', 'safe', 'Sales[Region]'],
  ['a default label set on a column', edit('\t\tsummarizeBy: none\n', '\t\tisDefaultLabel\n\t\tsummarizeBy: none\n'), 'defaultLabel', 'safe', 'Sales[Region]'],
  ['a new single-line measure', edit('\tpartition Sales = m', "\t/// Average sale.\n\tmeasure 'Average Sale' = AVERAGE(Sales[Amount])\n\t\tformatString: 0.00\n\t\tdisplayFolder: KPIs\n\n\tpartition Sales = m"), 'newMeasure', 'safe', '[Average Sale]', /Adds a new measure/],
  ['a new multi-line measure', edit('\tpartition Sales = m', '\tmeasure Big =\n\t\t\tVAR x = 1\n\t\t\tRETURN\n\t\t\t    x\n\t\tformatString: 0\n\n\tpartition Sales = m'), 'newMeasure', 'safe', '[Big]'],
  ['a new measure in a table that only holds measures', edit('\tcolumn Value\n', '\t/// Number of regions.\n\tmeasure Regions = DISTINCTCOUNT(Sales[Region])\n\t\tformatString: 0\n\n\tcolumn Value\n', MEASURES_PATH), 'newMeasure', 'safe', '[Regions]'],
  ['two new measures in one edit', edit('\tpartition Sales = m', '\tmeasure A = 1\n\n\tmeasure B = 2\n\n\tpartition Sales = m'), 'newMeasure', 'safe', '[A], [B]'],
  // review
  ['the DAX of a measure changed on its line', edit('SUM(Sales[Amount])', 'SUMX(Sales, Sales[Amount])'), 'dax', 'review', '[Total Sales]', /Changes the DAX of a measure: reports that use it will show different numbers/],
  ['the DAX of a measure changed in its body', edit('RETURN s * 0.2', 'RETURN s * 0.3'), 'dax', 'review', '[Margin]'],
  ['a line added inside a multi-line DAX body', edit('\t\t\tRETURN s * 0.2', '\t\t\t/// comment\n\t\t\tRETURN s * 0.2'), 'dax', 'review', '[Margin]'],
  ['a measure changed from one line to several', edit("\tmeasure 'Total Sales' = SUM(Sales[Amount])\n", "\tmeasure 'Total Sales' =\n\t\t\tSUM(Sales[Amount])\n"), 'dax', 'review', '[Total Sales]'],
  ['a measure renamed together with its references', edit('Total Sales', 'Revenue', SALES_PATH, true), 'rename', 'review', '[Total Sales] -> [Revenue]', /Renames a measure/],
  ['a column renamed', edit('\tcolumn Region\n', '\tcolumn Area\n'), 'rename', 'review', 'Sales[Region] -> Sales[Area]', /Renames a column/],
  ['a table renamed', edit('table Sales\n', 'table Orders\n'), 'rename', 'review', 'Sales -> Orders', /Renames a table/],
  ['a data type changed', edit('dataType: string', 'dataType: int64'), 'dataType', 'review', 'Sales[Region]'],
  ['a sort-by column set', edit('\t\tsummarizeBy: none\n', '\t\tsortByColumn: Amount\n\t\tsummarizeBy: none\n'), 'sortByColumn', 'review', 'Sales[Region]'],
  ['a key column set', edit('\t\tdataType: string\n', '\t\tdataType: string\n\t\tisKey\n'), 'key', 'review', 'Sales[Region]'],
  ['an annotation changed', edit('annotation PBI_ResultType = Table', 'annotation PBI_ResultType = Other'), 'annotation', 'review', 'annotation PBI_ResultType on Sales'],
  ['an annotation added', edit('\t\tsummarizeBy: none\n', '\t\tsummarizeBy: none\n\t\tannotation Note = hello\n'), 'annotation', 'review', 'annotation Note on Sales[Region]'],
  ['a property the app does not know', edit('\t\tsummarizeBy: none\n', '\t\tisAvailableInMdx: false\n\t\tsummarizeBy: none\n'), 'other', 'review', 'Sales[Region]', /does not recognize/],
  ['a calculated column added', edit('\tpartition Sales = m', '\tcolumn Area = [Region] & "!"\n\t\tdataType: string\n\n\tpartition Sales = m'), 'newColumn', 'review', 'Sales[Area]'],
  ['a hierarchy added', edit('\tpartition Date = calculated', '\thierarchy Short\n\t\tlevel Year\n\t\t\tcolumn: Year\n\n\tpartition Date = calculated', DATE_PATH), 'hierarchy', 'review', 'Date[Short]'],
  ['a relationship switched on', edit('\tisActive: false\n', '\tisActive: true\n', REL_PATH), 'relationship', 'review', 'Sales[Customer Name] -> Customers[Customer Name]'],
  ['a relationship pointed at another column', edit('toColumn: Date.Date', 'toColumn: Date.Year', REL_PATH), 'relationship', 'review', 'Sales[Date] -> Date[Year]'],
  ['a relationship added', edit('toColumn: Date.Date\n', 'toColumn: Date.Date\n\nrelationship Extra\n\tfromColumn: A.x\n\ttoColumn: B.y\n', REL_PATH), 'relationship', 'review', 'A[x] -> B[y]'],
  ['a relationship removed', edit('\nrelationship 5c1a8e0e-1111-4222-8333-444455556666\n\tisActive: false\n\tfromColumn: Sales.\'Customer Name\'\n\ttoColumn: Customers.\'Customer Name\'\n', '', REL_PATH), 'relationship', 'review', 'Sales[Customer Name] -> Customers[Customer Name]'],
  ['a relationship that goes back to filtering one way', edit('\tisActive: false\n', '\tisActive: false\n\tcrossFilteringBehavior: oneDirection\n', REL_PATH), 'relationship', 'review', 'Sales[Customer Name] -> Customers[Customer Name]'],
  ['a model setting changed', edit('en-US', 'fr-FR', MODEL_PATH), 'other', 'review', 'model Model'],
  ['a perspective added to the model', edit('ref table Date', 'ref table Date\nref perspective Short', MODEL_PATH), 'other', 'review', 'ref perspective Short'],
  // blocked
  ['the source of a partition changed', edit('Source = Csv.Document(Web.Contents("https://example.test/sales.csv"))', 'Source = Csv.Document(Web.Contents("https://example.test/other.csv"))'), 'partition', 'blocked', 'Sales (partition Sales)', /the app never changes this/],
  ['the mode of a partition changed', edit('mode: import', 'mode: directQuery'), 'partition', 'blocked', 'Sales (partition Sales)'],
  ['a calculated partition changed', edit('source = CALENDARAUTO()', 'source = CALENDAR(1, 2)', DATE_PATH), 'partition', 'blocked', 'Date (partition Date)'],
  ['the source column of a column changed', edit('sourceColumn: Region', 'sourceColumn: Reg'), 'sourceColumn', 'blocked', 'Sales[Region]'],
  [`the lineage tag of a column changed`, edit(guid(3), guid(99)), 'lineageTag', 'blocked', 'Sales[Region]'],
  ['the lineage tag of a column removed', edit(`\t\tlineageTag: ${guid(3)}\n`, ''), 'lineageTag', 'blocked', 'Sales[Region]'],
  ['the lineage tag of the table changed', edit(`\tlineageTag: ${guid(1)}\n`, `\tlineageTag: ${guid(98)}\n`), 'lineageTag', 'blocked', 'Sales'],
  ['a shared Power Query expression changed', edit('"https://example.test/data"', '"https://example.test/evil"', EXPR_PATH), 'expression', 'blocked', 'expression DataFolder'],
  ['a description on a shared expression', edit('Where the files are.', 'Data location.', EXPR_PATH), 'expression', 'blocked', 'expression DataFolder'],
  ['a row-level security filter changed', edit('"EU"', '"US"', ROLE_PATH), 'role', 'blocked', /Readers|Sales/],
  ['row-level security switched off for a role', edit('modelPermission: read', 'modelPermission: none', ROLE_PATH), 'role', 'blocked', 'role Readers'],
  ['a relationship made to filter both ways', edit('toColumn: Date.Date\n', 'toColumn: Date.Date\n\tcrossFilteringBehavior: bothDirections\n', REL_PATH), 'filterDirection', 'blocked', 'Sales[Date] -> Date[Date]', /never does this \(use CROSSFILTER or TREATAS in a measure\)/],
  ['a relationship made to apply security both ways', edit('\tisActive: false\n', '\tisActive: false\n\tsecurityFilteringBehavior: bothDirections\n', REL_PATH), 'filterDirection', 'blocked', 'Sales[Customer Name] -> Customers[Customer Name]'],
  ['a relationship made many-to-many', edit('toColumn: Date.Date\n', 'toColumn: Date.Date\n\ttoCardinality: many\n', REL_PATH), 'filterDirection', 'blocked', 'Sales[Date] -> Date[Date]'],
  ['a relationship added that filters both ways', edit('toColumn: Date.Date\n', 'toColumn: Date.Date\n\nrelationship Extra\n\tcrossFilteringBehavior: bothDirections\n\tfromColumn: A.x\n\ttoColumn: B.y\n', REL_PATH), 'filterDirection', 'blocked', 'A[x] -> B[y]'],
  ['a column with a source added', edit('\tpartition Sales = m', '\tcolumn Extra\n\t\tdataType: string\n\t\tsourceColumn: Extra\n\n\tpartition Sales = m'), 'sourceColumn', 'blocked', 'Sales[Extra]'],
  ['a measure deleted with all its lines', edit(`\tmeasure 'Total Sales' = SUM(Sales[Amount])\n\t\tformatString: #,0\n\t\tlineageTag: ${guid(4)}\n\n`, ''), 'delete', 'blocked', '[Total Sales]', /Deletes a measure/],
  ['a column deleted with all its lines', edit(`\tcolumn Region\n\t\tdataType: string\n\t\tlineageTag: ${guid(3)}\n\t\tsummarizeBy: none\n\t\tsourceColumn: Region\n\n`, ''), 'delete', 'blocked', 'Sales[Region]'],
  ['only the declaration line of a measure deleted', edit("\tmeasure 'Total Sales' = SUM(Sales[Amount])\n", ''), 'delete', 'blocked', /\[Total Sales\]/],
  ['a second table added to a table file', edit('\tannotation PBI_ResultType = Table\n', '\tannotation PBI_ResultType = Table\n\ntable Extra\n\tcolumn X\n\t\tdataType: int64\n', SALES_PATH), 'tableChange', 'blocked', /^Extra/],
  ['the Copilot instructions changed', edit('Prefer', 'Always prefer', 'Copilot/Instructions/instructions.md'), 'protectedPath', 'blocked', 'Copilot/Instructions/instructions.md', /protected file/],
  ['the Copilot schema changed', edit('{}', '{ "a": 1 }', 'Copilot/schema.json'), 'protectedPath', 'blocked', 'Copilot/schema.json'],
  ['the platform file changed', edit('SemanticModel', 'Report', '.platform'), 'protectedPath', 'blocked', '.platform'],
  ['the model settings file changed', edit('6.0', '4.2', 'definition.pbism'), 'protectedPath', 'blocked', 'definition.pbism'],
  ['the database file changed', edit('1606', '1700', 'definition/database.tmdl'), 'protectedPath', 'blocked', 'definition/database.tmdl'],
];
for (const [name, operation, kind, risk, object, note] of CASES) {
  test(`classifier: ${name} is ${kind} (${risk})`, () => {
    const result = classify(operation);
    assert.deepEqual(result.problems, []);
    const op = single(result);
    assert.equal(op.kind, kind);
    assert.equal(op.risk, risk);
    assert.equal(result.risk, risk);
    if (object instanceof RegExp) assert.match(op.object, object);
    else assert.equal(op.object, object);
    if (note) assert.match(op.note, note);
    assert.ok(op.object.length > 0 && op.object.length <= 120);
    assert.ok(op.note.length > 0 && op.note.length <= 200);
    assert.equal(op.path, operation.path);
    assert.equal(op.oldStr, operation.oldStr);
  });
}

test('a blocked edit that is mixed with a safe one makes the whole proposal blocked, edit by edit', () => {
  const result = classify(
    edit('\tcolumn Region\n', '\t/// Region.\n\tcolumn Region\n'),
    edit('mode: import', 'mode: directQuery'),
    edit('\t\tformatString: #,0\n', '\t\tformatString: 0\n'),
  );
  assert.deepEqual(result.ops.map((op) => [op.kind, op.risk]), [['description', 'safe'], ['partition', 'blocked'], ['formatString', 'safe']]);
  assert.equal(result.risk, 'blocked');
});

test('the risk of a proposal is the highest risk of its edits', () => {
  assert.equal(classify(edit('\tcolumn Region\n', '\t/// Region.\n\tcolumn Region\n')).risk, 'safe');
  assert.equal(classify(edit('\tcolumn Region\n', '\t/// Region.\n\tcolumn Region\n'), edit('RETURN s * 0.2', 'RETURN s * 0.3')).risk, 'review');
  assert.equal(classifyOps(MODEL_FILES, []).risk, 'none');
  assert.deepEqual(classifyOps(MODEL_FILES, []), { ops: [], risk: 'none', problems: [] });
});

test('one edit that changes several kinds reports the riskiest and says how many more there are', () => {
  const op = single(classify(edit(`SUM(Sales[Amount])\n\t\tformatString: #,0`, `SUMX(Sales, Sales[Amount])\n\t\tformatString: 0.0`)));
  assert.equal(op.kind, 'dax');
  assert.equal(op.risk, 'review');
  assert.match(op.note, /\(and 1 other change\)$/);
  assert.equal(op.object, '[Total Sales]');
});

test('an edit that changes nothing is reported as such', () => {
  const op = single(classify(edit('mode: import', 'mode: import')));
  assert.deepEqual([op.kind, op.risk], ['none', 'none']);
  assert.match(op.note, /changes nothing/);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Structure, indentation and line endings

test('a new measure is safe in a file with CRLF line endings, and only the added lines count', () => {
  const files = new Map([[SALES_PATH, crlf(SALES)]]);
  const operation = edit('\tpartition Sales = m', '\tmeasure Fresh = 1\n\n\tpartition Sales = m'.replace(/\n/g, '\r\n'));
  const result = classifyOps(files, [operation]);
  assert.deepEqual([result.ops[0].kind, result.risk], ['newMeasure', 'safe']);
  const entries = classifyChange(files, replayOps(files, [operation]).files);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].added, 1);
  assert.equal(entries[0].removed, 0);
});

test('converting a whole file between CRLF and LF is only a formatting change', () => {
  for (const [from, to] of [[SALES, crlf(SALES)], [crlf(SALES), SALES]]) {
    const entries = classifyChange(new Map([[SALES_PATH, from]]), new Map([[SALES_PATH, to]]));
    assert.deepEqual(entries.map((entry) => [entry.kind, entry.risk, entry.added, entry.removed]), [['formatting', 'safe', 0, 0]]);
  }
});

test('a real change in a file whose line endings also change is classified by the real change only', () => {
  const after = crlf(SALES).replace('\tcolumn Region\r\n', '\t/// Region.\r\n\tcolumn Region\r\n');
  const entries = classifyChange(new Map([[SALES_PATH, SALES]]), new Map([[SALES_PATH, after]]));
  assert.deepEqual(entries.map((entry) => [entry.kind, entry.object]), [['description', 'Sales[Region]']]);
});

test('a byte order mark and a missing final newline do not hide or invent changes', () => {
  const marked = `\uFEFF${SALES}`;
  assert.deepEqual(classifyChange(new Map([[SALES_PATH, SALES]]), new Map([[SALES_PATH, marked]])).map((entry) => entry.kind), ['formatting']);
  assert.deepEqual(classifyChange(new Map([[SALES_PATH, SALES]]), new Map([[SALES_PATH, SALES.trimEnd()]])).map((entry) => entry.kind), ['formatting']);
});

test('tabs and four spaces mean the same indentation, so re-indenting a file is only formatting', () => {
  const entries = classifyChange(new Map([[SALES_PATH, SALES]]), new Map([[SALES_PATH, spaces(SALES)]]));
  assert.deepEqual(entries.map((entry) => [entry.kind, entry.risk]), [['formatting', 'safe']]);
});

test('the same edit is classified the same way in a file indented with spaces', () => {
  const files = new Map([[SALES_PATH, spaces(SALES)]]);
  const run = (oldStr, newStr) => classifyOps(files, [edit(spaces(oldStr), spaces(newStr))]).ops[0];
  assert.deepEqual([run('\tcolumn Region\n', '\t/// Region.\n\tcolumn Region\n').kind, run('SUM(Sales[Amount])', 'AVERAGE(Sales[Amount])').kind, run('mode: import', 'mode: directQuery').kind], ['description', 'dax', 'partition']);
  assert.equal(run('\tpartition Sales = m', '\tmeasure Fresh = 1\n\n\tpartition Sales = m').kind, 'newMeasure');
});

test('trailing spaces are not a change', () => {
  const after = SALES.replace('column Region\n', 'column Region   \n');
  assert.deepEqual(classifyChange(new Map([[SALES_PATH, SALES]]), new Map([[SALES_PATH, after]])).map((entry) => entry.kind), ['formatting']);
});

test('quoting a name differently is only formatting', () => {
  const op = single(classify(edit('\tmeasure Margin =', "\tmeasure 'Margin' =")));
  assert.deepEqual([op.kind, op.risk, op.object], ['formatting', 'safe', '[Margin]']);
});

test('blank lines are not changes, even inside an expression', () => {
  const op = single(classify(edit('\t\t\tVAR s = [Total Sales]\n', '\t\t\tVAR s = [Total Sales]\n\n')));
  assert.deepEqual([op.kind, op.risk], ['formatting', 'safe']);
});

test('triple slashes inside an expression are part of it and not a description', () => {
  const op = single(classify(edit('\t\t\tVAR s = [Total Sales]\n', '\t\t\tVAR s = [Total Sales]\n\t\t\t/// not a description\n')));
  assert.deepEqual([op.kind, op.risk, op.object], ['dax', 'review', '[Margin]']);
});

test('a description that is not directly above an object is not trusted', () => {
  const op = single(classify(edit('\tcolumn Region\n', '\t/// Floating text.\n\n\tcolumn Region\n')));
  assert.deepEqual([op.kind, op.risk], ['other', 'review']);
});

const FENCED_PATH = 'definition/tables/Fenced.tmdl';
const FENCED = tmdl('table Fenced', '\tmeasure M = ```', '\t\t\t\tVAR x = 1', '\tlineageTag: looks like a property but is DAX', '\t\t\t\tRETURN x', '\t\t\t```', '\t\tformatString: 0', `\t\tlineageTag: ${guid(40)}`);

test('lines inside a fenced expression belong to the expression, whatever they look like', () => {
  const files = new Map([[FENCED_PATH, FENCED]]);
  const run = (oldStr, newStr) => classifyOps(files, [edit(oldStr, newStr, FENCED_PATH)]).ops[0];
  assert.deepEqual([run('RETURN x', 'RETURN x + 1').kind, run('looks like a property but is DAX', 'changed').kind], ['dax', 'dax']);
  assert.equal(run(guid(40), guid(41)).kind, 'lineageTag');
});

test('a fence that is never closed does not hide the lines after it', () => {
  const broken = tmdl('table T', '\tmeasure M = ```', '\t\t\tVAR x = 1', `\t\tlineageTag: ${guid(50)}`);
  const op = classifyOps(new Map([[FENCED_PATH, broken]]), [edit(guid(50), guid(51), FENCED_PATH)]).ops[0];
  assert.deepEqual([op.kind, op.risk], ['lineageTag', 'blocked']);
});

test('a description on a level of a hierarchy is safe and a new level is a review change', () => {
  const op = single(classify(edit('\t\tlevel Year\n', '\t\t/// Calendar year.\n\t\tlevel Year\n', DATE_PATH)));
  assert.deepEqual([op.kind, op.risk, op.object], ['description', 'safe', 'Date[Calendar] > Year']);
  const added = single(classify(edit('\tpartition Date = calculated', '\thierarchy Plain\n\t\tlevel Year\n\t\t\tcolumn: Year\n\t\tlevel Date\n\t\t\tcolumn: Date\n\n\tpartition Date = calculated', DATE_PATH)));
  assert.equal(added.kind, 'hierarchy');
});

const GROUP_PATH = 'definition/tables/Time.tmdl';
const GROUP = tmdl('table Time', '\tcalculationGroup', '\t\tprecedence: 1', '', '\t\tcalculationItem Current = SELECTEDMEASURE()', '', "\t\tcalculationItem YTD = CALCULATE(SELECTEDMEASURE(), DATESYTD('Date'[Date]))");

test('the DAX of a calculation item is a review change and its description is safe', () => {
  const files = new Map([[GROUP_PATH, GROUP]]);
  const dax = classifyOps(files, [edit('DATESYTD', 'DATESQTD', GROUP_PATH)]).ops[0];
  assert.deepEqual([dax.kind, dax.risk, dax.object], ['dax', 'review', 'Time > YTD']);
  const doc = classifyOps(files, [edit('\t\tcalculationItem Current', '\t\t/// Current period.\n\t\tcalculationItem Current', GROUP_PATH)]).ops[0];
  assert.deepEqual([doc.kind, doc.risk], ['description', 'safe']);
});

test('perspectives and cultures are review changes at most, never silently safe', () => {
  const files = withFile('definition/perspectives/Short.tmdl', tmdl('perspective Short', '\tperspectiveTable Sales', '\t\tperspectiveMeasure Margin'));
  const op = classifyOps(files, [edit('\t\tperspectiveMeasure Margin', '\t\tperspectiveMeasure Margin\n\t\tperspectiveMeasure Extra', 'definition/perspectives/Short.tmdl')]).ops[0];
  assert.deepEqual([op.kind, op.risk], ['other', 'review']);
  const culture = classifyOps(MODEL_FILES, [edit('cultureInfo en-US', 'cultureInfo en-US\n\tlinguisticMetadata = {}', CULTURE_PATH)]).ops[0];
  assert.equal(culture.risk, 'review');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Edits that change what lines belong to

test('an object inserted in the middle of another one takes its properties, and that is flagged', () => {
  const op = single(classify(edit("\tmeasure 'Total Sales' = SUM(Sales[Amount])\n", "\tmeasure 'Total Sales' = SUM(Sales[Amount])\n\tmeasure Stolen = 2\n")));
  assert.equal(op.risk, 'blocked');
  assert.equal(op.kind, 'lineageTag');
  assert.match(op.object, /Stolen/);
});

test('moved lines that are harmless are still flagged for review', () => {
  const op = single(classify(edit('\tmeasure Ratio = [Total Sales] / [Margin %]\n', '\tmeasure Ratio = [Total Sales] / [Margin %]\n\tmeasure Inserted = 1\n', MEASURES_PATH)));
  assert.deepEqual([op.kind, op.risk], ['other', 'review']);
  assert.match(op.note, /Moves existing lines under a different object/);
  assert.match(op.object, /\[Inserted\]/);
});

test('lines moved under another object are blocked when they are a lineage tag or a source column', () => {
  const op = single(classify(edit('\tcolumn Region\n\t\tdataType: string\n', '\tcolumn Region\n\tcolumn Inserted = 1\n\t\tdataType: string\n')));
  assert.deepEqual([op.risk, op.kind], ['blocked', 'lineageTag']);
});

test('a description that ends up above a different object is flagged', () => {
  const op = single(classify(edit('\tcolumn Amount\n', '\tmeasure Inserted = 1\n\tcolumn Amount\n')));
  assert.notEqual(op.risk, 'safe');
});

test('an object that is replaced by another one of the same kind with another identity is a deletion and a new object', () => {
  const op = single(classify(edit(`\tmeasure 'Total Sales' = SUM(Sales[Amount])\n\t\tformatString: #,0\n\t\tlineageTag: ${guid(4)}\n`, `\tmeasure Fresh = 1\n\t\tformatString: 0\n\t\tlineageTag: ${guid(77)}\n`)));
  assert.equal(op.risk, 'blocked');
});

test('a measure rewritten with its lineage tag written again in its own block keeps its identity: the change is not blocked', () => {
  // As an agent did on a review: the new expression and the properties of the measure written after its declaration, then a new measure that takes the old
  // expression lines, and the old properties of the measure replaced by those of the new one.
  const result = classify(
    edit("\t/// Gross margin as a share of sales.\n\tmeasure 'Margin %' =\n",
      `\t/// Gross margin at the latest date.\n\tmeasure 'Margin %' =\n\t\t\tCALCULATE([Margin All Dates], LASTDATE('Date'[Date]))\n\t\tformatString: 0.00%\n\t\tdisplayFolder: Sales\n\t\tlineageTag: ${guid(21)}\n\n\t/// Gross margin over every date.\n\tmeasure 'Margin All Dates' =\n`, MEASURES_PATH),
    edit(`\t\tformatString: 0.00%\n\t\tdisplayFolder: Sales\n\t\tlineageTag: ${guid(21)}\n\n\tmeasure Ratio`, `\t\tformatString: 0.00%\n\t\tisHidden\n\t\tdisplayFolder: Sales\n\n\tmeasure Ratio`, MEASURES_PATH),
  );
  assert.notEqual(result.risk, 'blocked', JSON.stringify(result.ops.map((op) => [op.kind, op.risk, op.object])));
  assert.ok(result.ops.every((op) => op.kind !== 'lineageTag'));
  // The same rewrite that copies the tag to the new measure as well gives one tag to two objects: that stays blocked.
  const copied = classify(
    edit("\t/// Gross margin as a share of sales.\n\tmeasure 'Margin %' =\n",
      `\tmeasure 'Margin %' = 1\n\t\tlineageTag: ${guid(21)}\n\n\tmeasure 'Margin All Dates' =\n`, MEASURES_PATH),
  );
  assert.equal(copied.risk, 'blocked');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Several edits, and renames across files

test('an edit that touches a measure added by an earlier edit is still part of a new measure', () => {
  const result = classify(
    edit('\tpartition Sales = m', '\tmeasure Fresh = 1\n\t\tformatString: 0\n\n\tpartition Sales = m'),
    edit('\t\tformatString: 0\n\n\tpartition', '\t\tformatString: 0.0\n\n\tpartition'),
    edit('measure Fresh = 1', 'measure Fresh = 2'),
  );
  assert.deepEqual(result.ops.map((op) => [op.kind, op.risk]), [['newMeasure', 'safe'], ['newMeasure', 'safe'], ['newMeasure', 'safe']]);
  assert.equal(result.risk, 'safe');
});

test('an edit that undoes an earlier edit is reported as undoing it, and the change it takes back counts for neither', () => {
  const result = classify(edit('mode: import', 'mode: directQuery'), edit('mode: directQuery', 'mode: import'));
  assert.deepEqual(result.ops.map((op) => [op.kind, op.risk]), [['none', 'none'], ['none', 'none']]);
  assert.match(result.ops[0].note, /later edit undoes this change/);
  assert.match(result.ops[1].note, /undoes an earlier edit/);
  assert.equal(result.risk, 'none');
});

test('an edit is judged only by the changes that are still there once every edit is made', () => {
  const before = `\tmeasure 'Total Sales' = SUM(Sales[Amount])\n\t\tformatString: #,0\n\t\tlineageTag: ${guid(4)}\n\n\tmeasure Margin =\n\t\t\tVAR s = [Total Sales]\n\t\t\tRETURN s * 0.2\n`;
  const after = `\t/// Net sales of the lines.\n${before.replace('RETURN s * 0.2', 'RETURN s * 0.3')}`;
  const result = classify(edit(before, after), edit('RETURN s * 0.3', 'RETURN s * 0.2'));
  assert.deepEqual(result.ops.map((op) => [op.kind, op.risk]), [['description', 'safe'], ['none', 'none']]);
  assert.equal(result.ops[0].object, '[Total Sales]');
  assert.match(result.ops[1].note, /undoes an earlier edit/);
  assert.equal(result.risk, 'safe');
});

test('the same object is described the same way by every edit that touches it', () => {
  const result = classify(edit('\t\tsummarizeBy: none\n', '\t\tisHidden\n\t\tsummarizeBy: none\n'), edit('\t\tisHidden\n', '\t\tisHidden\n\t\tdisplayFolder: Hidden\n'));
  assert.deepEqual(result.ops.map((op) => op.object), ['Sales[Region]', 'Sales[Region]']);
});

test('a table renamed in several files is one rename, with the references folded into it', () => {
  const after = new Map(MODEL_FILES);
  after.set(SALES_PATH, SALES.replace('table Sales\n', 'table Orders\n').replace('Sales[Amount]', 'Orders[Amount]'));
  after.set(MEASURES_PATH, MEASURES.replaceAll('Sales[', 'Orders['));
  after.set(REL_PATH, REL.replaceAll('Sales.', 'Orders.'));
  after.set(MODEL_PATH, MODEL.replace('"Sales"', '"Orders"').replace('ref table Sales', 'ref table Orders'));
  const entries = classifyChange(MODEL_FILES, after);
  assert.deepEqual(entries.map((entry) => [entry.path, entry.kind, entry.object]), [
    [MODEL_PATH, 'rename', 'Sales -> Orders'], [REL_PATH, 'rename', 'Sales -> Orders'], [MEASURES_PATH, 'rename', 'Sales -> Orders'], [SALES_PATH, 'rename', 'Sales -> Orders'],
  ]);
  assert.ok(entries.every((entry) => entry.risk === 'review'));
  assert.equal(entries.find((entry) => entry.path === SALES_PATH).added, 2);
  assert.match(entries.find((entry) => entry.path === SALES_PATH).note, /Renames a table/);
  assert.match(entries.find((entry) => entry.path === MODEL_PATH).note, /Updates references/);
});

test('a table renamed to a name that needs quotes keeps its references in the rename, and so does the way back', () => {
  const quoted = new Map(MODEL_FILES);
  quoted.set(SALES_PATH, SALES.replace('table Sales\n', "table 'Sales Orders'\n").replace('SUM(Sales[Amount])', "SUM('Sales Orders'[Amount])"));
  quoted.set(MEASURES_PATH, MEASURES.replaceAll('Sales[', "'Sales Orders'["));
  quoted.set(REL_PATH, REL.replaceAll('Sales.', "'Sales Orders'."));
  quoted.set(MODEL_PATH, MODEL.replace('"Sales"', '"Sales Orders"').replace('ref table Sales', "ref table 'Sales Orders'"));
  const there = classifyChange(MODEL_FILES, quoted);
  assert.deepEqual(there.map((entry) => [entry.path, entry.kind, entry.object]), [
    [MODEL_PATH, 'rename', 'Sales -> Sales Orders'], [REL_PATH, 'rename', 'Sales -> Sales Orders'], [MEASURES_PATH, 'rename', 'Sales -> Sales Orders'], [SALES_PATH, 'rename', 'Sales -> Sales Orders'],
  ]);
  assert.equal(judgeChanges('i08', there).ok, true, 'a rename to a business name with a space is a fix of the names check');
  const back = classifyChange(quoted, MODEL_FILES);
  assert.ok(back.every((entry) => entry.kind === 'rename'), JSON.stringify(back.map((entry) => [entry.path, entry.kind])));
});

test('a measure renamed in one file and used in another is one rename in each', () => {
  const after = new Map(MODEL_FILES);
  after.set(SALES_PATH, SALES.replaceAll('Total Sales', 'Revenue'));
  after.set(MEASURES_PATH, MEASURES.replace('[Total Sales]', '[Revenue]'));
  const entries = classifyChange(MODEL_FILES, after);
  assert.deepEqual(entries.map((entry) => [entry.path, entry.kind, entry.object]), [[MEASURES_PATH, 'rename', '[Total Sales] -> [Revenue]'], [SALES_PATH, 'rename', '[Total Sales] -> [Revenue]']]);
});

test('a reference line that changes in another way than the rename is its own change', () => {
  const after = new Map(MODEL_FILES);
  after.set(SALES_PATH, SALES.replaceAll('Total Sales', 'Revenue'));
  after.set(MEASURES_PATH, MEASURES.replace('[Total Sales] / [Margin %]', '[Revenue] / 3'));
  const entries = classifyChange(MODEL_FILES, after);
  assert.deepEqual(entries.map((entry) => [entry.path, entry.kind, entry.object]), [[MEASURES_PATH, 'dax', '[Ratio]'], [SALES_PATH, 'rename', '[Total Sales] -> [Revenue]']]);
});

const RENAMED_PATH = 'definition/tables/Orders.tmdl';
const RENAMED = tmdl(
  'table Orders',
  '\tcolumn Region',
  '\t\tdataType: string',
  `\t\tlineageTag: ${guid(60)}`,
  '\t\tsourceColumn: Region',
  '',
  '\tpartition Orders = m',
  '\t\tmode: import',
  '\t\tsource =',
  '\t\t\t\tlet',
  '\t\t\t\t    Source = Table.SelectColumns(Raw, {"Region"})',
  '\t\t\t\tin',
  '\t\t\t\t    Source',
);

test('a rename never hides a blocked change on a line that mentions the old name', () => {
  const after = RENAMED.replace('\tcolumn Region\n', '\tcolumn Area\n').replace('{"Region"}', '{"Area"}');
  const entries = classifyChange(new Map([[RENAMED_PATH, RENAMED]]), new Map([[RENAMED_PATH, after]]));
  assert.deepEqual(entries.map((entry) => [entry.kind, entry.risk]).sort(), [['partition', 'blocked'], ['rename', 'review']]);
});

test('a column whose name and source column both change is a replaced column, not a rename', () => {
  const after = RENAMED.replace('\tcolumn Region\n', '\tcolumn Area\n').replace('sourceColumn: Region', 'sourceColumn: Area');
  const entries = classifyChange(new Map([[RENAMED_PATH, RENAMED]]), new Map([[RENAMED_PATH, after]]));
  assert.ok(entries.some((entry) => entry.kind === 'delete' && entry.risk === 'blocked'));
  assert.ok(!entries.some((entry) => entry.kind === 'rename'));
});

test('the name of an object inside a longer name is not a reference to it', () => {
  const after = new Map(MODEL_FILES);
  after.set(SALES_PATH, SALES.replace('table Sales\n', 'table Orders\n').replace('SUM(Sales[Amount])', 'SUM(Orders[Amount])'));
  const entries = classifyChange(MODEL_FILES, after);
  assert.deepEqual(entries.map((entry) => [entry.kind, entry.object]), [['rename', 'Sales -> Orders']]);
});

test('renaming a column and changing nothing else leaves one rename entry per file', () => {
  const after = new Map(MODEL_FILES);
  after.set(DATE_PATH, DATE.replace('\tcolumn Year\n', '\tcolumn Yr\n').replace('column: Year', 'column: Yr'));
  const entries = classifyChange(MODEL_FILES, after);
  assert.deepEqual(entries.map((entry) => [entry.kind, entry.object]), [['rename', 'Date[Year] -> Date[Yr]']]);
});

test('two columns of the same name renamed in two tables: each reference follows the rename of its own table and stays part of it', () => {
  const STORE_PATH = 'definition/tables/Store.tmdl';
  const SELLER_PATH = 'definition/tables/Salesperson.tmdl';
  const store = tmdl(
    'table Store', `\tlineageTag: ${guid(70)}`, '',
    '\tmeasure \'West Stores\' = CALCULATE(COUNTROWS(Store), Store[Region] = "West")', `\t\tlineageTag: ${guid(71)}`, '',
    '\tcolumn Store', '\t\tdataType: string', `\t\tlineageTag: ${guid(72)}`, '\t\tsourceColumn: Store', '',
    '\tcolumn Region', '\t\tdataType: string', `\t\tlineageTag: ${guid(73)}`, '\t\tsourceColumn: Region', '',
    '\thierarchy Geography', `\t\tlineageTag: ${guid(74)}`, '',
    '\t\tlevel Region', `\t\t\tlineageTag: ${guid(75)}`, '\t\t\tcolumn: Region', '',
    '\t\tlevel Store', `\t\t\tlineageTag: ${guid(76)}`, '\t\t\tcolumn: Store',
  );
  const seller = tmdl(
    'table Salesperson', `\tlineageTag: ${guid(80)}`, '',
    '\tmeasure \'West Sellers\' = CALCULATE(COUNTROWS(Salesperson), Salesperson[Region] = "West")', `\t\tlineageTag: ${guid(81)}`, '',
    '\tcolumn Region', '\t\tdataType: string', `\t\tlineageTag: ${guid(82)}`, '\t\tsourceColumn: Region',
  );
  const files = new Map([[SELLER_PATH, seller], [STORE_PATH, store]]);
  const ops = [
    { path: SELLER_PATH, oldStr: '\tcolumn Region\n', newStr: "\tcolumn 'Salesperson Home Region'\n" },
    { path: SELLER_PATH, oldStr: 'Salesperson[Region]', newStr: 'Salesperson[Salesperson Home Region]' },
    { path: STORE_PATH, oldStr: '\tcolumn Region\n', newStr: "\tcolumn 'Store Region'\n" },
    { path: STORE_PATH, oldStr: '\t\t\tcolumn: Region\n', newStr: "\t\t\tcolumn: 'Store Region'\n" },
    { path: STORE_PATH, oldStr: 'Store[Region]', newStr: 'Store[Store Region]' },
  ];
  const classified = classifyOps(files, ops).ops;
  assert.deepEqual(classified.map((op) => [op.kind, op.object]), [
    ['rename', 'Salesperson[Region] -> Salesperson[Salesperson Home Region]'], ['rename', 'Salesperson[Region] -> Salesperson[Salesperson Home Region]'],
    ['rename', 'Store[Region] -> Store[Store Region]'], ['rename', 'Store[Region] -> Store[Store Region]'], ['rename', 'Store[Region] -> Store[Store Region]'],
  ], 'the level of the hierarchy and the DAX of each table follow the rename of their own table');
  const entries = classifyChange(files, replayOps(files, ops).files);
  assert.deepEqual([...new Set(entries.map((entry) => entry.kind))], ['rename']);
  assert.equal(judgeChanges('i75', entries).ok, true, 'nothing in the renames is left for another check, so none of it would be left out');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Whole definitions

test('a whole table file added or deleted is blocked, whatever it contains', () => {
  const added = classifyChange(MODEL_FILES, withFile('definition/tables/New.tmdl', 'table New\n\tmeasure M = 1\n'));
  assert.deepEqual(added.map((entry) => [entry.kind, entry.risk, entry.added, entry.removed]), [['tableChange', 'blocked', 2, 0]]);
  assert.match(added[0].note, /Adds a table/);
  const deleted = new Map(MODEL_FILES);
  deleted.delete(MEASURES_PATH);
  const removed = classifyChange(MODEL_FILES, deleted);
  assert.deepEqual(removed.map((entry) => [entry.kind, entry.risk]), [['tableChange', 'blocked']]);
  assert.match(removed[0].note, /Deletes a table/);
});

test('files other than tables that are added or deleted are blocked with the kind of file they are', () => {
  const kind = (path, text) => classifyChange(MODEL_FILES, withFile(path, text))[0];
  assert.equal(kind('definition/roles/Admin.tmdl', 'role Admin\n').kind, 'role');
  assert.equal(kind('definition/perspectives/New.tmdl', 'perspective New\n').kind, 'fileChange');
  assert.equal(kind('Copilot/Instructions/extra.md', 'x').kind, 'protectedPath');
  assert.equal(kind('diagramLayout.json', '{}').kind, 'protectedPath');
  const withoutRole = new Map(MODEL_FILES);
  withoutRole.delete(ROLE_PATH);
  assert.equal(classifyChange(MODEL_FILES, withoutRole)[0].kind, 'role');
  const withoutPlatform = new Map(MODEL_FILES);
  withoutPlatform.delete('.platform');
  assert.equal(classifyChange(MODEL_FILES, withoutPlatform)[0].kind, 'protectedPath');
});

test('paths outside the allowed list are protected, even if they look like TMDL', () => {
  for (const path of ['definition/tables/sub/X.tmdl', 'Definition/tables/X.tmdl', 'tables/X.tmdl', 'definition/other/X.tmdl', '.pbi/editorSettings.json', 'model.bim', 'definition/tables/X.json']) {
    const entry = classifyChange(new Map([[path, 'a']]), new Map([[path, 'b']]))[0];
    assert.deepEqual([entry.kind, entry.risk], ['protectedPath', 'blocked'], path);
    assert.equal(isEditablePath(path), false, path);
  }
  for (const path of [SALES_PATH, REL_PATH, MODEL_PATH, ROLE_PATH, EXPR_PATH, CULTURE_PATH, 'definition/perspectives/P.tmdl', 'definition/functions.tmdl']) assert.equal(isEditablePath(path), true, path);
  for (const path of ['definition/database.tmdl', '.platform', 'definition.pbism', 'Copilot/schema.json', '', null, 3]) assert.equal(isEditablePath(path), false, String(path));
});

test('comparing two definitions lists only what changed, by path', () => {
  assert.deepEqual(classifyChange(MODEL_FILES, new Map(MODEL_FILES)), []);
  const after = new Map(MODEL_FILES);
  after.set(SALES_PATH, SALES.replace('\tcolumn Region\n', '\t/// Region.\n\tcolumn Region\n'));
  after.set(DATE_PATH, DATE.replace('source = CALENDARAUTO()', 'source = CALENDAR(1, 2)'));
  assert.deepEqual(classifyChange(MODEL_FILES, after).map((entry) => [entry.path, entry.kind]), [[DATE_PATH, 'partition'], [SALES_PATH, 'description']]);
});

test('every classified change has a risk that follows from its kind and a bounded readable object', () => {
  const after = new Map(MODEL_FILES);
  after.set(SALES_PATH, SALES.replace('Region', 'A'.repeat(300)));
  after.set(ROLE_PATH, ROLE.replace('EU', 'US'));
  after.set('Copilot/schema.json', '{"a":1}');
  for (const change of classifyChange(MODEL_FILES, after)) {
    assert.equal(change.risk, CHANGE_KINDS[change.kind]);
    assert.ok(change.object.length <= 120);
    assert.ok(change.added >= 0 && change.removed >= 0);
    assert.equal(typeof change.note, 'string');
  }
});

test('a very long name is cut to a readable length', () => {
  const op = single(classify(edit('column Region', `column ${'R'.repeat(300)}`)));
  assert.equal(op.kind, 'rename');
  assert.ok(op.object.length <= 120 && op.object.endsWith('…'));
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Problems

test('an edit that cannot be replayed is reported, blocked, and the other edits are still checked', () => {
  const result = classify(edit('no such text', 'x'), edit('mode: import', 'mode: directQuery'), edit('x', 'y', 'nowhere.tmdl'), edit('zzz', 'y', SALES_PATH));
  assert.equal(result.risk, 'blocked');
  assert.equal(result.problems.length, 3);
  assert.match(result.problems[0], /Edit 1 of 4/);
  assert.match(result.problems[1], /Edit 3 of 4 \(nowhere\.tmdl\)/);
  assert.deepEqual(result.ops.map((op) => op.kind), ['invalid', 'partition', 'invalid', 'invalid']);
  assert.equal(result.ops[0].risk, 'blocked');
  assert.match(result.ops[0].note, /not found/);
});

test('an ambiguous edit is a problem, and so is one that is not a valid edit at all', () => {
  const result = classify(edit('formatString', 'x'), null, { path: SALES_PATH });
  assert.equal(result.problems.length, 3);
  assert.match(result.problems[0], /matches \d+ times/);
  assert.deepEqual(result.ops.map((op) => op.kind), ['invalid', 'invalid', 'invalid']);
});

test('bad input to the classifier is a problem or an error, never a crash in the middle', () => {
  assert.throws(() => classifyOps({}, []), ChangeSetError);
  assert.throws(() => classifyChange({}, new Map()), ChangeSetError);
  assert.throws(() => classifyChange(new Map([['a', 1]]), new Map()), ChangeSetError);
  const result = classifyOps(MODEL_FILES, 'nope');
  assert.equal(result.risk, 'blocked');
  assert.equal(result.problems.length, 1);
  const many = classifyOps(MODEL_FILES, Array.from({ length: 1001 }, () => edit('mode: import', 'mode: import')));
  assert.equal(many.risk, 'blocked');
  assert.match(many.problems[0], /at most 1000/);
});

test('classifying never changes its input', () => {
  const files = new Map(MODEL_FILES);
  const ops = [edit('\tcolumn Region\n', '\t/// Region.\n\tcolumn Region\n'), edit('mode: import', 'mode: directQuery')];
  const snapshot = JSON.stringify([[...files], ops]);
  classifyOps(files, ops);
  classifyChange(files, replayOps(files, ops).files);
  assert.equal(JSON.stringify([[...files], ops]), snapshot);
});

test('the classified edits keep their own fields and add the classification', () => {
  const operation = { ...edit('\tcolumn Region\n', '\t/// Region.\n\tcolumn Region\n'), id: 'op-1' };
  const [classified] = classify(operation).ops;
  assert.deepEqual(Object.keys(classified).sort(), ['id', 'kind', 'newStr', 'note', 'object', 'oldStr', 'path', 'replaceAll', 'risk']);
  assert.equal(classified.id, 'op-1');
  assert.equal(operation.kind, undefined);
});

test('every kind of line break is a line break, so a line cannot be hidden behind one', () => {
  for (const separator of ['\r', '\u2028', '\u2029', '\u0085', '\v', '\f']) {
    const after = SALES.replace('\t\tformatString: #,0\n', `\t\tformatString: #,0${separator}\t\tlineageTag: smuggled\n`);
    const entries = classifyChange(new Map([[SALES_PATH, SALES]]), new Map([[SALES_PATH, after]]));
    assert.ok(entries.some((entry) => entry.kind === 'lineageTag' && entry.risk === 'blocked'), JSON.stringify(separator));
  }
});

test('a fence with text after the opening is not trusted as a fence', () => {
  const text = tmdl('table T', '\tmeasure M = ```x', '\t\t\tVAR a = 1', `\t\tlineageTag: ${guid(1)}`, '\t\t```');
  const op = classifyOps(new Map([[FENCED_PATH, text]]), [edit(guid(1), guid(2), FENCED_PATH)]).ops[0];
  assert.deepEqual([op.kind, op.risk], ['lineageTag', 'blocked']);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Line statistics

test('line statistics count added and removed lines per changed file', () => {
  const after = new Map(MODEL_FILES);
  after.set(SALES_PATH, SALES.replace('\tcolumn Region\n', '\t/// Region.\n\t/// More.\n\tcolumn Region\n').replace('mode: import', 'mode: directQuery'));
  after.set('definition/tables/New.tmdl', 'table New\nline\n');
  after.delete(ROLE_PATH);
  assert.deepEqual(diffStats(MODEL_FILES, after), [
    { path: ROLE_PATH, added: 0, removed: 4 },
    { path: SALES_PATH, added: 3, removed: 1 },
    { path: 'definition/tables/New.tmdl', added: 2, removed: 0 },
  ].sort((a, b) => (a.path < b.path ? -1 : 1)));
  assert.deepEqual(diffStats(MODEL_FILES, new Map(MODEL_FILES)), []);
});

test('line statistics see a change of line endings as a change of every line', () => {
  assert.deepEqual(diffStats(new Map([['a', 'x\ny\n']]), new Map([['a', 'x\r\ny\r\n']])), [{ path: 'a', added: 2, removed: 2 }]);
  assert.deepEqual(diffStats(new Map([['a', 'x\ny']]), new Map([['a', 'x\ny\n']])), [{ path: 'a', added: 0, removed: 0 }]);
});

test('the changed lines of a simple edit match the statistics', () => {
  for (const operation of [edit('\tcolumn Region\n', '\t/// Region.\n\tcolumn Region\n'), edit('mode: import', 'mode: directQuery'), edit('SUM(Sales[Amount])', 'AVERAGE(Sales[Amount])')]) {
    const after = replayOps(MODEL_FILES, [operation]).files;
    const [stats] = diffStats(MODEL_FILES, after);
    const entries = classifyChange(MODEL_FILES, after);
    assert.equal(entries.reduce((sum, entry) => sum + entry.added, 0), stats.added);
    assert.equal(entries.reduce((sum, entry) => sum + entry.removed, 0), stats.removed);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Size

function bigTable(measures) {
  const lines = ['/// Big table.', 'table Big', `\tlineageTag: ${guid(1)}`, ''];
  for (let i = 0; i < measures; i += 1) {
    lines.push(`\t/// Measure number ${i}.`, `\tmeasure 'Measure ${i}' =`, '\t\t\tVAR x = SUM(Big[Value])', `\t\t\tRETURN x * ${i}`, '\t\tformatString: #,0', `\t\tdisplayFolder: Folder ${i % 7}`, `\t\tlineageTag: ${guid(1000 + i)}`, '');
  }
  lines.push('\tcolumn Value', '\t\tdataType: int64', `\t\tlineageTag: ${guid(2)}`, '\t\tsummarizeBy: sum', '\t\tsourceColumn: Value', '', '\tpartition Big = m', '\t\tmode: import', '\t\tsource =', '\t\t\t\tlet', '\t\t\t\t    Source = 1', '\t\t\t\tin', '\t\t\t\t    Source');
  return tmdl(...lines);
}

test('a file of 2,000 lines with a proposal of a dozen edits is classified in well under 200 ms', () => {
  const text = bigTable(250);
  assert.ok(text.split('\n').length > 1990);
  const files = new Map([['definition/tables/Big.tmdl', text]]);
  const ops = [];
  for (let i = 0; i < 10; i += 1) ops.push({ path: 'definition/tables/Big.tmdl', oldStr: `\tmeasure 'Measure ${i * 20}' =`, newStr: `\t/// Extra note ${i}.\n\tmeasure 'Measure ${i * 20}' =`, replaceAll: false });
  ops.push({ path: 'definition/tables/Big.tmdl', oldStr: '\tcolumn Value\n', newStr: "\tmeasure 'Brand new' = 1\n\n\tcolumn Value\n", replaceAll: false });
  ops.push({ path: 'definition/tables/Big.tmdl', oldStr: 'RETURN x * 7\n', newStr: 'RETURN x * 8\n', replaceAll: false });
  classifyOps(files, ops);
  const started = performance.now();
  const result = classifyOps(files, ops);
  const elapsed = performance.now() - started;
  assert.equal(result.risk, 'review');
  assert.equal(result.ops.filter((op) => op.kind === 'description').length, 10);
  assert.ok(elapsed < 200, `took ${elapsed.toFixed(1)} ms`);
});

test('a file that is too large to check is blocked, not guessed at', () => {
  const path = 'definition/tables/Big.tmdl';
  const entries = classifyChange(new Map([[path, 'x'.repeat(5_000_001)]]), new Map([[path, 'y'.repeat(5_000_001)]]));
  assert.deepEqual(entries.map((entry) => [entry.kind, entry.risk]), [['fileChange', 'blocked']]);
  assert.match(entries[0].note, /too large/);
  const many = 'a\n'.repeat(150_001);
  assert.equal(classifyChange(new Map([[path, many]]), new Map([[path, `${many}b\n`]]))[0].kind, 'fileChange');
});

test('the large linguistic metadata of a culture file is checked: a rename binding in it is part of the rename, not a blocked file', () => {
  const entity = (name, index) => ['  {', `    "ConceptualEntity": "${name}",`, `    "ConceptualProperty": "Column${index}"`, '  },'];
  const json = ['{', '"Entities": [', ...Array.from({ length: 12_000 }, (_, index) => entity(index % 600 ? `Table${index % 40}` : 'Sales', index)).flat(), '  {}', ']', '}'];
  const culture = ['cultureInfo en-US', '', '\tlinguisticMetadata =', ...json.map((line) => `\t\t\t${line}`), '\t\tcontentType: json', ''].join('\n');
  assert.ok(culture.split('\n').length > 48_000);
  const files = withFile(CULTURE_PATH, culture);
  const renamed = new Map(files);
  renamed.set(SALES_PATH, SALES.replace('table Sales', "table 'Internet Sales'"));
  renamed.set(MODEL_PATH, MODEL.replace('ref table Sales', "ref table 'Internet Sales'"));
  renamed.set(CULTURE_PATH, culture.replaceAll('"ConceptualEntity": "Sales"', '"ConceptualEntity": "Internet Sales"'));
  const kinds = new Set(classifyChange(files, renamed).filter((entry) => entry.path === CULTURE_PATH).map((entry) => `${entry.kind}:${entry.risk}`));
  assert.deepEqual([...kinds], ['rename:review']);
});

test('classifying the same thing twice gives the same answer', () => {
  const ops = [edit('\tcolumn Region\n', '\t/// Region.\n\tcolumn Region\n'), edit('Total Sales', 'Revenue', SALES_PATH, true)];
  assert.deepEqual(classify(...ops), classify(...ops));
  const after = replayOps(MODEL_FILES, ops).files;
  assert.deepEqual(classifyChange(MODEL_FILES, after), classifyChange(MODEL_FILES, after));
});

test('a file that is rewritten completely is still classified, line by line', () => {
  const before = bigTable(200);
  const after = before.split('\n').map((line, index) => (line.includes('lineageTag') ? line : `${line}${index % 2 ? '' : ' '}`)).join('\n').replaceAll('Measure', 'Metric');
  const started = performance.now();
  const entries = classifyChange(new Map([['definition/tables/Big.tmdl', before]]), new Map([['definition/tables/Big.tmdl', after]]));
  assert.ok(performance.now() - started < 2000);
  assert.ok(entries.length > 0);
  assert.ok(entries.every((entry) => entry.risk !== 'safe' || entry.kind === 'formatting' || entry.kind === 'description'));
});

test('a rewrite too big to compare precisely is classified line by line and never as safe', () => {
  const path = 'definition/tables/Huge.tmdl';
  const lines = (prefix, value) => tmdl('table Huge', ...Array.from({ length: 2200 }, (_, i) => `\tmeasure ${prefix}${i} = ${value}`));
  const started = performance.now();
  const entries = classifyChange(new Map([[path, lines('A', 1)]]), new Map([[path, lines('B', 2)]]));
  assert.ok(performance.now() - started < 3000);
  assert.ok(entries.length > 0 && entries.every((entry) => entry.risk !== 'safe'));
});

test('a changedProperty line, which keeps a change of a composite or Direct Lake model across a schema sync, is safe bookkeeping that goes with the change', () => {
  const before = new Map([['definition/tables/Sales.tmdl', 'table Sales\n\tlineageTag: t1\n\n\tcolumn Amount\n\t\tdataType: double\n\t\tlineageTag: c1\n\t\tsourceColumn: Amount\n\n\tpartition Sales = entity\n\t\tmode: directLake\n']]);
  const after = new Map([['definition/tables/Sales.tmdl', 'table Sales\n\tlineageTag: t1\n\n\t/// Net amount of the sale line.\n\tcolumn Amount\n\t\tdataType: double\n\t\tlineageTag: c1\n\t\tsourceColumn: Amount\n\n\t\tchangedProperty = Description\n\n\tpartition Sales = entity\n\t\tmode: directLake\n']]);
  const changes = classifyChange(before, after);
  assert.deepEqual([...new Set(changes.map((change) => change.kind))].sort(), ['description', 'syncMarker']);
  assert.ok(changes.every((change) => change.risk === 'safe'), JSON.stringify(changes));
  assert.equal(judgeChanges('i09', changes).ok, true, 'the marker never makes a description fix off topic');
});
