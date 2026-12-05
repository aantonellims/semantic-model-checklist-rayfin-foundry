import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MEASURE_STATES_QUERY, changedMeasures, checkMeasuresAfterApply, engineText, invalidMeasures, measureRef } from '../dist/measureStates.js';

const table = (measures) => new Map([['definition/tables/Sales.tmdl', ['table Sales', '', ...measures.flatMap((line) => [`\t${line}`, '']), '\tcolumn Amount', '\t\tdataType: decimal', ''].join('\n')]]);
const BEFORE = table(["measure 'Total Sales' = SUM(Sales[Amount])", '/// Margin', 'measure Margin = [Total Sales] * 0.1']);
const AFTER = table(["measure 'Total Sales' = SUMX(Sales, Sales[Amount])", '/// Margin of the sale', 'measure Margin = [Total Sales] * 0.1', 'measure Units = COUNTROWS(Sales)']);
const row = (name, state = 'InvalidExpression', tableName = 'Sales') => ({ '[Table]': tableName, '[Name]': name, '[State]': state });

/** A query API that answers the states with `rows` and refuses every measure with the engine's words, and records what it was asked. */
function engine(rows, refusal = "MdxScript(Model) (1, 5) Column '<oii>Profit</oii>' in table '<oii>Sales</oii>' cannot be found or may not be used in this expression.") {
  const asked = [];
  const run = async (dax, signal) => {
    asked.push(dax);
    assert.ok(signal instanceof AbortSignal, 'every query has a time limit');
    if (dax === MEASURE_STATES_QUERY) return { rows };
    throw new Error(`Power BI MCP: DAX query execution failed: ${refusal}`);
  };
  return { run, asked };
}

test('the measures a change makes or changes are the new ones and those whose DAX changed, not those with a new description only', () => {
  assert.deepEqual(changedMeasures(BEFORE, AFTER), ["'Sales'[Total Sales]", "'Sales'[Units]"]);
  assert.deepEqual(changedMeasures(BEFORE, BEFORE), []);
  assert.equal(measureRef("Bob's", 'a]b'), "'Bob''s'[a]]b]");
});

test('the states are read in one query of INFO.VIEW.MEASURES that keeps only the measures that are not valid', async () => {
  assert.match(MEASURE_STATES_QUERY, /^EVALUATE FILTER\(SELECTCOLUMNS\(INFO\.VIEW\.MEASURES\(\), .*\[State\] <> "Valid"\)$/);
  const { run } = engine([row('Margin'), row('Odd', '')]);
  assert.deepEqual(await invalidMeasures(run), [{ ref: "'Sales'[Margin]", state: 'InvalidExpression' }, { ref: "'Sales'[Odd]", state: 'unknown' }]);
  await assert.rejects(invalidMeasures(engine([{ Name: 'Margin' }]).run), /a form this app does not read/);
});

test('a measure that the change left invalid fails the check, with what the engine says, and only the first two are asked about', async () => {
  const { run, asked } = engine([row('Total Sales'), row('Units'), row('Margin', 'InvalidExpression')]);
  const verdict = await checkMeasuresAfterApply({ run, before: BEFORE, after: AFTER, invalidBefore: [] });
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.problems, [
    "'Sales'[Total Sales] is not valid in Fabric after the change (InvalidExpression): Column 'Profit' in table 'Sales' cannot be found or may not be used in this expression",
    "'Sales'[Units] is not valid in Fabric after the change (InvalidExpression): Column 'Profit' in table 'Sales' cannot be found or may not be used in this expression",
    "1 other measure is not valid either: 'Sales'[Margin]",
  ]);
  assert.deepEqual(asked.slice(1), ["EVALUATE ROW(\"value\", 'Sales'[Total Sales])", "EVALUATE ROW(\"value\", 'Sales'[Units])"]);
});

test('a measure that the change did not touch but broke (a renamed column) fails it too, and one that was broken before does not', async () => {
  const renamed = await checkMeasuresAfterApply({ run: engine([row('Margin')]).run, before: BEFORE, after: AFTER, invalidBefore: [] });
  assert.equal(renamed.ok, false);
  assert.match(renamed.problems[0], /^'Sales'\[Margin\] is not valid/);
  const old = await checkMeasuresAfterApply({ run: engine([row('margin')]).run, before: BEFORE, after: AFTER, invalidBefore: ["'Sales'[Margin]"] });
  assert.deepEqual(old, { ok: true, notes: [
    'The 2 measures that the change made or changed are valid in Fabric, and no other measure became invalid.',
    "1 measure was already not valid before the change: 'Sales'[margin].",
  ] });
});

test('without the states from before, only the measures the change made or changed decide, and the others are reported as not known', async () => {
  const touched = await checkMeasuresAfterApply({ run: engine([row('Units')]).run, before: BEFORE, after: AFTER });
  assert.equal(touched.ok, false);
  const other = await checkMeasuresAfterApply({ run: engine([row('Margin')]).run, before: BEFORE, after: AFTER });
  assert.deepEqual(other, { ok: true, notes: [
    'The 2 measures that the change made or changed are valid in Fabric.',
    "1 other measure is not valid in Fabric: 'Sales'[Margin]. Whether the change caused it is not known: the states from before it could not be read.",
  ] });
  assert.deepEqual(await checkMeasuresAfterApply({ run: engine([]).run, before: BEFORE, after: BEFORE, invalidBefore: [] }), { ok: true, notes: ['The change made or changed no measure, and no other measure became invalid.'] });
});

test('a check that cannot read the states says that it did not run, and never that the measures are valid', async () => {
  const run = async () => { throw new Error('Power BI service error (HTTP 503).'); };
  const verdict = await checkMeasuresAfterApply({ run, before: BEFORE, after: AFTER, invalidBefore: [] });
  assert.deepEqual(verdict, { ok: true, notes: ['The measures were not checked after the change: their states could not be read (Power BI service error (HTTP 503)). Open the model to see that its measures still work.'] });
});

test('the words of the engine lose the way the app reports a failed query, the position marker and the tags around names', () => {
  assert.equal(engineText("Power BI MCP: DAX query execution failed: MdxScript(Model) (12, 40) Column '<oii>X</oii>' in table '<oii>T</oii>' cannot be found."), "Column 'X' in table 'T' cannot be found.");
  assert.equal(engineText('x'.repeat(500)).length, 240);
});
