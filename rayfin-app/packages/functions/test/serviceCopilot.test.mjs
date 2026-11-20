import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockedUntil, daxFieldRefs, decodeServiceCopilot, parseVerifiedAnswersExport, unavailable } from '../dist/serviceCopilot.js';
import { buildAiContext, renderAiContext } from '../dist/aiContext.js';
import { describePrepForAi, readPrepForAi } from '../dist/prepForAi.js';

const AT = '2026-11-20T10:00:00.000Z';
const tmdl = (...lines) => lines.join('\r\n');

// What Power BI's export of the verified answers returns, with invented content: one answer the export could translate, one it could not.
const EXPORT = {
  contractVersion: 1, translatorVersion: '2026.10', generatedAt: AT, workspaceId: 'w', semanticModelId: 'm',
  summary: { total: 2, translated: 1, notRendered: 1, translationFailed: 0 },
  verifiedAnswers: [
    {
      verifiedAnswerId: 'aaaaaaaa-0000-4000-8000-000000000001',
      daxQuery: 'DEFINE VAR __DS0Core = \r\n\tSUMMARIZECOLUMNS(\'Stores\'[Region], "Revenue_", \'Sales Measures\'[Revenue])\r\n\r\nEVALUATE\r\n\t__DS0Core\r\n\r\nORDER BY\r\n\t[Revenue_] DESC, \'Stores\'[Region]',
      questions: ['Which regions sell the most?', 'What is revenue by region?', 'Show revenue per region', 'Which regions sell the most?'],
      status: 'translated', error: null, filters: [],
    },
    {
      verifiedAnswerId: 'aaaaaaaa-0000-4000-8000-000000000002', daxQuery: '', questions: ['How many stores do we have?'],
      status: 'notRendered', error: { message: 'The visual has no data fields.' }, filters: ['Stores[Country]', { displayName: 'Year', field: { column: 'Date[Year]' } }, { other: 1 }],
    },
  ],
};

test('the export that Power BI returns is read into answers with their questions, their DAX query, their filters and how the export went', () => {
  const read = parseVerifiedAnswersExport(JSON.stringify(EXPORT), AT);
  assert.equal(read.state, 'read');
  assert.equal(read.at, AT);
  assert.equal(read.verifiedAnswers.length, 2);
  const [first, second] = read.verifiedAnswers;
  assert.equal(first.id, 'aaaaaaaa-0000-4000-8000-000000000001');
  assert.deepEqual(first.questions, ['Which regions sell the most?', 'What is revenue by region?', 'Show revenue per region'], 'a question that is listed twice is kept once');
  assert.match(first.dax, /SUMMARIZECOLUMNS\('Stores'\[Region\]/);
  assert.match(first.dax, /\n/, 'the query keeps its lines');
  assert.equal(first.status, 'translated');
  assert.equal(first.error, undefined);
  assert.deepEqual(first.filters, []);
  assert.equal(second.status, 'notRendered');
  assert.equal(second.error, 'The visual has no data fields.');
  assert.deepEqual(second.filters.slice(0, 2), ['Stores[Country]', 'Year'], 'a filter is one readable line whatever its shape');
  assert.equal(second.filters.length, 3);
});

test('an export that lists no answer is an answer: Power BI says that there are none', () => {
  const read = parseVerifiedAnswersExport(JSON.stringify({ contractVersion: 1, summary: { total: 0 }, verifiedAnswers: [] }), AT);
  assert.deepEqual([read.state, read.verifiedAnswers.length], ['read', 0]);
});

test('a refusal, something that is not JSON and something that is not the export are errors with words to show, never an empty list', () => {
  assert.throws(() => parseVerifiedAnswersExport('{"message":"The ExportVerifiedAnswers operation requires ExportVerifiedAnswersOptions."}', AT), /Power BI answered: The ExportVerifiedAnswers operation requires/);
  assert.throws(() => parseVerifiedAnswersExport('not json', AT), /not JSON/);
  assert.throws(() => parseVerifiedAnswersExport('{"verifiedAnswers":"x"}', AT), /unexpected form/);
  assert.throws(() => parseVerifiedAnswersExport('[]', AT), /unexpected form/);
});

test('the end of a block that Power BI announces is read from its words, the way a United States locale writes the date', () => {
  // What Power BI really answered when the first request of a review was blocked (kept in the review as the reason).
  const real = 'Streamable HTTP error: Error POSTing to endpoint: {"error":{"code":-32002,"message":"Request is blocked by the upstream service until: 11/20/2026 8:20:58 PM (UTC)","data":{"errorCode":"RequestBlocked"}},"jsonrpc":"2.0","id":0}';
  assert.equal(blockedUntil(real), Date.UTC(2026, 10, 20, 20, 20, 58));
  assert.equal(blockedUntil('blocked by the upstream service until: 11/20/2026 12:05:00 AM (UTC)'), Date.UTC(2026, 10, 20, 0, 5, 0), 'midnight is 12 AM');
  assert.equal(blockedUntil('blocked by the upstream service until: 11/20/2026 12:05:00 PM (UTC)'), Date.UTC(2026, 10, 20, 12, 5, 0), 'noon is 12 PM');
  assert.equal(blockedUntil('blocked by the upstream service until: 20/11/2026 13:05:00 (UTC)'), Date.UTC(2026, 10, 20, 13, 5, 0), 'a day that comes first, and 24 hours');
  for (const other of [undefined, '', 'Power BI did not answer in time.', 'The Power BI MCP server is disabled for your tenant.', 'blocked until tomorrow', 'blocked by the upstream service until: 13/40/2026 1:00:00 AM (UTC)']) {
    assert.equal(blockedUntil(other), undefined, String(other));
  }
});

test('what cannot be read is kept as such, and what was stored by an earlier step is read back', () => {
  const down = unavailable('Power BI did not answer in time.', AT);
  assert.deepEqual([down.state, down.verifiedAnswers.length, down.reason], ['unavailable', 0, 'Power BI did not answer in time.']);
  const read = parseVerifiedAnswersExport(JSON.stringify(EXPORT), AT);
  assert.deepEqual(decodeServiceCopilot(JSON.parse(JSON.stringify(read))), read);
  assert.deepEqual(decodeServiceCopilot(JSON.parse(JSON.stringify(down))), down);
  for (const bad of [undefined, null, 'x', [], {}, { state: 'read' }, { state: 'maybe', verifiedAnswers: [] }, { state: 'read', verifiedAnswers: 'x' }]) assert.equal(decodeServiceCopilot(bad), undefined, JSON.stringify(bad));
  assert.deepEqual(decodeServiceCopilot({ state: 'read', verifiedAnswers: [null, { id: '' }, { id: 'a', questions: ['q', 5], dax: 7 }], at: AT }).verifiedAnswers, [{ id: 'a', questions: ['q'], dax: '', status: 'unknown', filters: [] }]);
});

test('the fields of a DAX query are the tables, columns and measures it names, and never an alias, a string or a variable', () => {
  const dax = `DEFINE VAR __DS0Core = SUMMARIZECOLUMNS('Stores'[Region], 'Date'[Year], "Revenue_[x]", 'Sales Measures'[Revenue], Sales[Net Amount])
    VAR _Top = TOPN(5, __DS0Core, [Revenue_], DESC)
    EVALUATE ADDCOLUMNS(_Top, "Share", DIVIDE(_Top[Revenue_], [Total Revenue]))
    ORDER BY [Revenue_] DESC, 'Stores'[Region] // 'Ignored'[Comment]`;
  assert.deepEqual(daxFieldRefs(dax), [
    { table: 'Stores', name: 'Region' }, { table: 'Date', name: 'Year' }, { table: 'Sales Measures', name: 'Revenue' }, { table: 'Sales', name: 'Net Amount' },
    { name: 'Revenue_' }, { name: 'Total Revenue' },
  ]);
  assert.deepEqual(daxFieldRefs("EVALUATE ROW(\"a\", 'O''Brien'[Name & Co]]x])"), [{ table: "O'Brien", name: 'Name & Co]x' }]);
  assert.deepEqual(daxFieldRefs(''), []);
});

// ---- Merged into the Prep for AI configuration ----

const model = new Map(Object.entries({
  'definition.pbism': '{"version":"6.0"}',
  'definition/tables/Stores.tmdl': tmdl('table Stores', '', '\tcolumn Region', '\t\tdataType: string', '', '\tcolumn Secret', '\t\tisHidden', ''),
  'definition/tables/Sales Measures.tmdl': tmdl("table 'Sales Measures'", '', '\tmeasure Revenue = SUM(Sales[Amount])', '', '\tmeasure Margin = 1', '\t\tisHidden', ''),
  'definition/tables/Date.tmdl': tmdl('table Date', '', '\tcolumn Year', '\t\tdataType: int64', ''),
  'Copilot/Instructions/instructions.md': 'Use Stores[Region] for regions.',
}));

const read = parseVerifiedAnswersExport(JSON.stringify(EXPORT), AT);

test('the answers of Power BI join the ones of the definition, with each field known as a column or as a measure by the model itself', () => {
  const config = readPrepForAi(model, read);
  assert.deepEqual(config.service, { state: 'read' });
  assert.equal(config.verifiedAnswers.length, 2);
  const [answer] = config.verifiedAnswers;
  assert.equal(answer.source, 'service');
  assert.deepEqual(answer.triggerPrompts, ['Which regions sell the most?', 'What is revenue by region?', 'Show revenue per region']);
  assert.deepEqual(answer.fields, [{ table: 'Stores', name: 'Region', kind: 'column' }, { table: 'Sales Measures', name: 'Revenue', kind: 'measure' }]);
  assert.match(answer.dax, /SUMMARIZECOLUMNS/);
  assert.deepEqual(config.verifiedAnswers[1].problems, ['Power BI could not turn the visual of this answer into a query (notRendered: The visual has no data fields.)']);
});

test('an answer that is in both is read from the definition, once', () => {
  const dir = 'Copilot/VerifiedAnswers/definitions/aaaaaaaa-0000-4000-8000-000000000001';
  const files = new Map([...model, [`${dir}/definition.json`, JSON.stringify({ triggerPrompts: [{ prompt: 'From the file' }] })], [`${dir}/visualSource.json`, '{"visualType":"barChart"}']]);
  const config = readPrepForAi(files, read);
  assert.deepEqual(config.verifiedAnswers.map((answer) => [answer.source, answer.triggerPrompts[0]]), [['definition', 'From the file'], ['service', 'How many stores do we have?']]);
});

test('without Power BI\'s answer nothing is added, and the model is not said to have none', () => {
  for (const service of [undefined, unavailable('Power BI did not answer in time.', AT)]) {
    const config = readPrepForAi(model, service);
    assert.deepEqual(config.verifiedAnswers, []);
    assert.equal(config.service?.state, service?.state);
    const digest = describePrepForAi(model, service);
    assert.match(digest, /- Verified answers: COULD NOT BE READ\./);
    assert.match(digest, /never state that none exist/);
    assert.ok(!/- Verified answers: none/.test(digest));
  }
  assert.match(describePrepForAi(model, unavailable('Power BI did not answer in time.', AT)), /could not be read \(Power BI did not answer in time\.\)/);
  assert.match(describePrepForAi(model), /was not read for this review/);
});

test('only an export that Power BI answered says that there are none', () => {
  const digest = describePrepForAi(model, parseVerifiedAnswersExport('{"verifiedAnswers":[]}', AT));
  assert.match(digest, /- Verified answers: none\. Power BI's own export of the verified answers lists none and the definition holds none, so they are NOT configured\./);
});

test('the digest lists every answer of Power BI with its questions, its DAX query and the problems of its fields', () => {
  const files = new Map(model);
  files.set('definition/tables/Sales Measures.tmdl', tmdl("table 'Sales Measures'", '', '\tmeasure Revenue = SUM(Sales[Amount])', '\t\tisHidden', ''));
  const digest = describePrepForAi(files, read);
  const part = digest.slice(digest.indexOf('- Verified answers'), digest.indexOf('- Example prompts'));
  assert.match(part, /- Verified answers: 2 configured \(0 read from the definition, 2 from Power BI's own export, which the definition API does not return\)\./);
  assert.match(part, /1\. "Which regions sell the most\?" \[aaaaaaaa\]/);
  assert.match(part, /Trigger questions \(3\): "Which regions sell the most\?"; "What is revenue by region\?"; "Show revenue per region"/);
  assert.match(part, /DAX query of the visual \(from Power BI's export; the visual type and the sort are not part of it\): `DEFINE VAR __DS0Core = SUMMARIZECOLUMNS\('Stores'\[Region\]/);
  assert.match(part, /Field problems: Sales Measures\[Revenue\] is hidden in the model/);
  assert.match(part, /Filters \(3\): Stores\[Country\], Year,/);
  assert.match(part, /Power BI could not turn the visual of this answer into a query \(notRendered/);
  assert.ok(!/Note: Power BI's own export/.test(part), 'the note about a failed export appears only when it failed');
});

test('answers of the definition are listed with a note when Power BI could not be asked: others may exist', () => {
  const dir = 'Copilot/VerifiedAnswers/definitions/bbbbbbbb-0000-4000-8000-000000000001';
  const files = new Map([...model, [`${dir}/definition.json`, JSON.stringify({ triggerPrompts: [{ prompt: 'From the file' }] })]]);
  const digest = describePrepForAi(files, unavailable('Power BI did not answer in time.', AT));
  assert.match(digest, /- Verified answers: 1 configured\./);
  assert.match(digest, /Note: Power BI's own export could not be read \(Power BI did not answer in time\.\), so verified answers created in Power BI may be missing from this list/);
});

test('the simulated assistant is told the verified answers of Power BI, with the fields that it can use', () => {
  const context = buildAiContext(model, { displayName: 'Retail' }, read);
  assert.deepEqual(context.verifiedAnswers.map((answer) => answer.triggerQuestions[0]), ['Which regions sell the most?', 'How many stores do we have?']);
  assert.deepEqual(context.verifiedAnswers[0].fields, ['Stores[Region]', 'Sales Measures[Revenue]']);
  assert.match(renderAiContext(context), /- "Which regions sell the most\?"; "What is revenue by region\?"; "Show revenue per region" \(uses Stores\[Region\], Sales Measures\[Revenue\]\)/);
  assert.deepEqual(buildAiContext(model, { displayName: 'Retail' }).verifiedAnswers, [], 'without the export there is nothing to tell');
});
