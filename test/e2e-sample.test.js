import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { parseSampleArgs } from '../scripts/e2e-sample.mjs';
import {
  assertAllowedWrite, compareDefinitions, csvDialect, evenlySpaced, extractEmbedded, gzipBase64, listSources, makePart, measureNames, parseSourceM, partText, recordStarts,
  resolveSource, rewriteParts, rewriteSourceM, sampleCsv, tableName, tmdlPartitions,
} from '../scripts/e2e/sample.mjs';

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The queries and the files they read

const OPTIONS = '[Delimiter=",", Columns=3, Encoding=1252, QuoteStyle=QuoteStyle.None]';
const WITH_OPTIONS = `Csv.Document(Web.Contents(DataFolder, [RelativePath="vendor list.csv"]),${OPTIONS})`;
const WITHOUT_OPTIONS = `Csv.Document(Web.Contents("https://example.test/data/Plants%20List.csv"),${OPTIONS})`;
const LATER_STEPS = [
  '    #"Promoted Headers" = Table.PromoteHeaders(Source, [PromoteAllScalars=true]),',
  '    #"Changed Type" = Table.TransformColumnTypes(#"Promoted Headers",{{"id", Int64.Type}, {"name", type text}, {"note", type text}}),',
  '    #"Filtered AsOf" = Table.SelectRows(#"Changed Type", each [id] <= (if AsOfDate = null then 5 else 6))',
  'in',
  '    #"Filtered AsOf"',
].join('\n');
const query = (source) => `let\n    Source = ${source},\n${LATER_STEPS}`;

const csv = (rows, eol = '\n') => `${['id,name,note', ...rows].join(eol)}${eol}`;
// The records of a file as text, each with its own line break.
const records = (bytes, dialect) => {
  const starts = recordStarts(bytes, dialect);
  return starts.map((start, index) => bytes.subarray(start, starts[index + 1] ?? bytes.length).toString('utf8'));
};

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The source of a partition

test('the file a partition reads is found with and without the options of Web.Contents, and the options of Csv.Document are kept as text', () => {
  const withOptions = parseSourceM(query(WITH_OPTIONS));
  assert.deepEqual(withOptions, { parameter: 'DataFolder', relativePath: 'vendor list.csv', options: OPTIONS });
  assert.deepEqual(resolveSource(withOptions, new Map([['DataFolder', 'https://example.test/data/']])), { url: 'https://example.test/data/vendor%20list.csv', file: 'vendor list.csv' });
  const without = parseSourceM(query(WITHOUT_OPTIONS));
  assert.deepEqual(without, { url: 'https://example.test/data/Plants%20List.csv', options: OPTIONS });
  assert.deepEqual(resolveSource(without), { url: 'https://example.test/data/Plants%20List.csv', file: 'Plants List.csv' });
  assert.equal(parseSourceM('let Source = Csv.Document(Web.Contents("https://example.test/a.csv")) in Source').options, undefined, 'Csv.Document without an options record');
});

test('a comma, a bracket or the name of the function inside a text or a comment does not fool the parser', () => {
  const m = [
    'let',
    '    // Source = Csv.Document(Web.Contents("https://wrong.test/x.csv"))',
    '    /* Csv.Document( */',
    '    Source = Csv.Document(Web.Contents(DataFolder, [RelativePath="a,b)].csv"]), [Delimiter=";", Columns=2]),',
    '    Other = "Csv.Document(Web.Contents(""https://wrong.test/y.csv""))"',
    'in',
    '    Source',
  ].join('\n');
  assert.deepEqual(parseSourceM(m), { parameter: 'DataFolder', relativePath: 'a,b)].csv', options: '[Delimiter=";", Columns=2]' });
});

test('a source that is not Csv.Document over Web.Contents is refused instead of guessed', () => {
  assert.throws(() => parseSourceM('let Source = Excel.Workbook(Web.Contents("https://example.test/a.xlsx")) in Source'), /not a Csv\.Document/);
  assert.throws(() => parseSourceM('let Source = Csv.Document(File.Contents("C:\\a.csv"), [Delimiter=","]) in Source'), /does not read Web\.Contents/);
  assert.throws(() => parseSourceM('let Source = Csv.Document(Web.Contents("https://example.test/a.csv", [Query=[a="1"]])) in Source'), /Query/);
  assert.throws(() => parseSourceM('let Source = Csv.Document(Web.Contents(Base & "/a.csv")) in Source'), /neither a text nor a parameter/);
  assert.throws(() => parseSourceM('let Source = Csv.Document(Web.Contents("https://example.test/a.csv"), ",", 3) in Source'), /positional/);
  assert.throws(() => resolveSource({ parameter: 'DataFolder', relativePath: 'a.csv' }, new Map([['AsOfDate', null]])), /not a text parameter/);
  assert.throws(() => resolveSource({ url: 'https://example.test/data', relativePath: '../secret.csv' }), /leaves the folder/);
});

test('the dialect comes from the options of Csv.Document: QuoteStyle.None makes a quote ordinary, and an encoding that is not made of bytes is refused', () => {
  assert.deepEqual(csvDialect(OPTIONS), { delimiter: ',', quoted: false });
  assert.deepEqual(csvDialect('[Delimiter="#(tab)", QuoteStyle=QuoteStyle.Csv]'), { delimiter: '\t', quoted: true });
  assert.deepEqual(csvDialect(undefined), { delimiter: ',', quoted: true });
  assert.throws(() => csvDialect('[Encoding=1200]'), /not made of single bytes/);
  assert.throws(() => csvDialect('[Encoding=TextEncoding.Utf16]'), /not made of single bytes/);
  assert.throws(() => csvDialect('[Delimiter="::"]'), /not supported/);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Sampling a file

test('a file with no more data rows than the maximum is kept as it is, header included', () => {
  const bytes = Buffer.from(csv(['1,a,x', '2,b,y', '3,c,z']));
  for (const maxRows of [3, 4, 3000]) {
    const sample = sampleCsv(bytes, { maxRows });
    assert.equal(sample.bytes, bytes, 'the very same bytes');
    assert.deepEqual([sample.sampled, sample.totalRows, sample.keptRows], [false, 3, 3]);
  }
  assert.equal(sampleCsv(Buffer.from('id,name,note\n'), { maxRows: 1 }).totalRows, 0, 'a header without rows');
  assert.equal(sampleCsv(Buffer.alloc(0)).totalRows, 0, 'an empty file');
  assert.throws(() => sampleCsv(bytes, { maxRows: 0 }), /maxRows/);
});

test('a bigger file is cut to rows that are evenly spaced, the first and the last included, and the header is kept', () => {
  const rows = Array.from({ length: 10 }, (_, index) => `${index},n${index},x`);
  const sample = sampleCsv(Buffer.from(csv(rows)), { maxRows: 4 });
  assert.deepEqual([sample.sampled, sample.totalRows, sample.keptRows], [true, 10, 4]);
  assert.deepEqual(records(sample.bytes), ['id,name,note\n', '0,n0,x\n', '3,n3,x\n', '6,n6,x\n', '9,n9,x\n']);
  assert.deepEqual(evenlySpaced(10, 4), [0, 3, 6, 9]);
  assert.deepEqual(evenlySpaced(3, 3000), [0, 1, 2]);
  assert.deepEqual(evenlySpaced(100, 1), [0]);
  for (const total of [6, 7, 11, 1001, 466_942]) {
    const picks = evenlySpaced(total, 5);
    assert.equal(picks.length, 5);
    assert.equal(picks[0], 0);
    assert.equal(picks.at(-1), total - 1);
    assert.ok(picks.every((pick, index) => index === 0 || pick > picks[index - 1]), `${picks} is strictly increasing`);
  }
});

test('a comma or a line break inside a quoted field never splits a record, and the sample never cuts one in two', () => {
  const rows = Array.from({ length: 12 }, (_, index) => `${index},"Doe, ""J""\n${index}",line${index}`);
  const bytes = Buffer.from(csv(rows));
  assert.equal(recordStarts(bytes).length, 13, 'a header and twelve records, although the file has twenty-five lines');
  const kept = records(sampleCsv(bytes, { maxRows: 5 }).bytes);
  assert.equal(kept.length, 6);
  for (const record of kept.slice(1)) assert.match(record, /^\d+,"Doe, ""J""\n\d+",line\d+\n$/);
  assert.deepEqual(kept.slice(1).map((record) => Number.parseInt(record, 10)), [0, 3, 6, 8, 11]);
});

test('the line endings are kept as they are, CRLF also inside quotes, and a last line without a line break stays without one', () => {
  const rows = Array.from({ length: 9 }, (_, index) => `${index},"a\r\nb",x`);
  const bytes = Buffer.from(csv(rows, '\r\n').slice(0, -2));
  assert.deepEqual(records(sampleCsv(bytes, { maxRows: 3 }).bytes), ['id,name,note\r\n', '0,"a\r\nb",x\r\n', '4,"a\r\nb",x\r\n', '8,"a\r\nb",x']);
  const mixed = Buffer.from('id,name,note\r\n1,a,x\n2,b,y\r\n3,c,z\n');
  assert.deepEqual(records(sampleCsv(mixed, { maxRows: 2 }).bytes), ['id,name,note\r\n', '1,a,x\n', '3,c,z\n']);
});

test('with QuoteStyle.None a quote is an ordinary character, so a stray quote cannot swallow the rest of the file', () => {
  const bytes = Buffer.from(csv(['1,"unclosed,x', '2,b,y', '3,c,z', '4,d,w']));
  assert.equal(recordStarts(bytes, { quoted: true }).length, 2, 'read as RFC 4180, that quote opens a field that runs to the end of the file');
  assert.equal(recordStarts(bytes, { quoted: false }).length, 5);
  assert.deepEqual(records(sampleCsv(bytes, { maxRows: 2, quoted: false }).bytes, { quoted: false }), ['id,name,note\n', '1,"unclosed,x\n', '4,d,w\n']);
  assert.equal(recordStarts(Buffer.from('id,name\n1,5" pipe\n2,b\n')).length, 3, 'a quote in the middle of a field is ordinary text, as in RFC 4180 parsers that are not strict');
});

test('an empty line stays with the row before it, and a byte order mark belongs to the header', () => {
  const bytes = Buffer.from('\uFEFFid,name\n1,a\n\n\n2,b\n3,c\n\n');
  assert.deepEqual(records(bytes), ['\uFEFFid,name\n', '1,a\n\n\n', '2,b\n', '3,c\n\n']);
  assert.deepEqual(records(sampleCsv(bytes, { maxRows: 2 }).bytes), ['\uFEFFid,name\n', '1,a\n\n\n', '3,c\n\n']);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Embedding

test('the sample is embedded as gzip and base64 and comes back as the same bytes, and so the same rows', () => {
  const bytes = Buffer.from(csv(Array.from({ length: 50 }, (_, index) => `${index},"x, y",z`)));
  assert.deepEqual(gunzipSync(Buffer.from(gzipBase64(bytes), 'base64')), bytes);
  const rewritten = rewriteSourceM(query(WITH_OPTIONS), bytes);
  const embedded = extractEmbedded(rewritten);
  assert.deepEqual(embedded, bytes);
  assert.deepEqual(records(embedded), records(bytes));
  assert.equal(extractEmbedded(query(WITH_OPTIONS)), undefined, 'a query that reads from the web has nothing embedded');
});

test('only the first argument of the Source step changes: the options record and every later step stay byte for byte', () => {
  const original = query(WITH_OPTIONS);
  const rewritten = rewriteSourceM(original, Buffer.from(csv(['1,a,x'])));
  const prefix = 'let\n    Source = Csv.Document(';
  const suffix = `,${OPTIONS}),\n${LATER_STEPS}`;
  assert.ok(rewritten.startsWith(prefix));
  assert.ok(rewritten.endsWith(suffix));
  assert.match(rewritten.slice(prefix.length, rewritten.length - suffix.length), /^Binary\.Decompress\(Binary\.FromText\("[A-Za-z0-9+/=]+", BinaryEncoding\.Base64\), Compression\.GZip\)$/);
  assert.ok(!rewritten.includes('Web.Contents'));
  assert.throws(() => rewriteSourceM(`${original.replace('\nin\n', ',\n    Other = Web.Contents("https://example.test/other")\nin\n')}`, Buffer.from(csv([]))), /still calls Web\.Contents/);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// A whole definition

const PLATFORM = '{\n  "$schema": "https://example.test/platform.json",\n  "metadata": {\n    "type": "SemanticModel",\n    "displayName": "Sales"\n  },\n  "config": {\n    "version": "2.0",\n    "logicalId": "00000000-0000-0000-0000-000000000000"\n  }\n}';
const PBISM = '{\n  "version": "6.0"\n}';
const EXPRESSIONS = [
  '/// Base address of the files.',
  'expression DataFolder = "https://example.test/data" meta [IsParameterQuery = true, Type = "Text"]',
  '\tlineageTag: 8d31c2ca-7735-4a73-b0ee-065e825884d7',
  '',
  'expression AsOfDate = null meta [IsParameterQuery=true, Type="Text", IsParameterQueryRequired=false]',
  '',
].join('\n');
const SALES = [
  'table Sales',
  '\tlineageTag: 11111111-1111-4111-8111-111111111111',
  '',
  "\tmeasure 'Total Amount' = SUM(Sales[note])",
  '\t\tformatString: #,0',
  '',
  '\tcolumn id',
  '\t\tdataType: int64',
  '\t\tsourceColumn: id',
  '',
  '\tpartition Sales = m',
  '\t\tmode: import',
  '\t\tsource =',
  ...query(WITH_OPTIONS).split('\n').map((line) => `\t\t\t\t${line}`),
  '',
  '\tannotation PBI_ResultType = Table',
  '',
].join('\n');
const CALENDAR = 'table Date\n\n\tcolumn Date\n\t\tdataType: dateTime\n\n\tpartition Date = calculated\n\t\tmode: import\n\t\tsource = CALENDAR(DATE(2020, 1, 1), DATE(2020, 12, 31))\n\n';
const DEFINITION = [
  makePart('.platform', PLATFORM), makePart('definition.pbism', PBISM), makePart('definition/expressions.tmdl', EXPRESSIONS), makePart('definition/tables/Sales.tmdl', SALES),
  makePart('definition/tables/Date.tmdl', CALENDAR), makePart('Copilot/Instructions/instructions.md', 'Answer in English.\n'),
];
const SAMPLE = Buffer.from(csv(['1,a,5', '2,b,6']));

test('the partitions of a definition are listed with the file each reads, found through the text parameters of the model', () => {
  const [sales, calendar] = listSources(DEFINITION);
  assert.deepEqual(sales, {
    table: 'Sales', partition: 'Sales', path: 'definition/tables/Sales.tmdl', kind: 'm', url: 'https://example.test/data/vendor%20list.csv', file: 'vendor list.csv', options: OPTIONS,
  });
  assert.deepEqual(calendar, { table: 'Date', partition: 'Date', path: 'definition/tables/Date.tmdl', kind: 'calculated' });
  const [partition, ...none] = tmdlPartitions(SALES);
  assert.deepEqual([none.length, partition.name, partition.kind, partition.mode], [0, 'Sales', 'm', 'import']);
  assert.match(SALES.slice(partition.source.start, partition.source.end), /^\t\t\t\tlet\n[^]*#"Filtered AsOf"$/, 'the expression of the source, from its first line to its last');
  assert.throws(() => listSources([DEFINITION[2], makePart('definition/tables/Sales.tmdl', SALES.replace('RelativePath="vendor list.csv"', 'RelativePath=Name'))]), /Table Sales, partition Sales: RelativePath is not a text/);
});

test('a definition is rewritten partition by partition: an M partition gets its sample, a calculated one and every other part are left alone', () => {
  const rewritten = rewriteParts(DEFINITION, { Sales: SAMPLE }, { displayName: 'Sales (E2E sample)' });
  assert.deepEqual(rewritten.map((part) => part.path), DEFINITION.map((part) => part.path));
  assert.deepEqual(rewritten.filter((part, index) => part.payload !== DEFINITION[index].payload).map((part) => part.path), ['.platform', 'definition/tables/Sales.tmdl']);
  assert.equal(JSON.parse(partText(rewritten[0])).metadata.displayName, 'Sales (E2E sample)');
  assert.equal(partText(rewritten[0]), PLATFORM.replace('"Sales"', '"Sales (E2E sample)"'), 'nothing else of .platform changes');
  const sales = partText(rewritten[3]);
  const [partition] = tmdlPartitions(sales);
  assert.deepEqual(extractEmbedded(sales.slice(partition.source.start, partition.source.end)), SAMPLE);
  assert.ok(!sales.includes('Web.Contents'));
  assert.equal(partText(rewriteParts(DEFINITION, { Sales: SAMPLE })[0]), PLATFORM, 'the name is only changed when it is given');
});

test('a definition is not rewritten when a table has no sample, a sample has no table, or a partition reads data that the definition does not hold', () => {
  assert.throws(() => rewriteParts(DEFINITION, {}), /No sample was given for the table Sales/);
  assert.throws(() => rewriteParts(DEFINITION, { Sales: SAMPLE, Ghost: SAMPLE }), /tables without an import partition: Ghost/);
  const directLake = makePart('definition/tables/Facts.tmdl', 'table Facts\n\n\tpartition Facts = entity\n\t\tmode: directLake\n\t\tsource\n\t\t\tentityName: facts\n');
  assert.throws(() => rewriteParts([...DEFINITION, directLake], { Sales: SAMPLE }), /Table Facts, partition Facts: its type \(entity\) reads data that is not in the definition/);
  const twoPartitions = makePart('definition/tables/Sales.tmdl', `${SALES}\tpartition Sales2 = m\n\t\tmode: import\n\t\tsource = ${WITH_OPTIONS}\n`);
  assert.throws(() => rewriteParts([DEFINITION[2], twoPartitions], { Sales: SAMPLE }), /2 import partitions/);
});

test('a copy is compared with its original part by part: the source of the partitions, the .platform name and the pbism version may differ, nothing else may', () => {
  const copy = rewriteParts(DEFINITION, { Sales: SAMPLE }, { displayName: 'Sales (E2E sample)' });
  const same = compareDefinitions(DEFINITION, copy);
  assert.deepEqual(same, {
    ok: true,
    identical: ['definition.pbism', 'definition/expressions.tmdl', 'definition/tables/Date.tmdl', 'Copilot/Instructions/instructions.md'],
    expectedChanges: [{ path: '.platform', change: 'displayName' }, { path: 'definition/tables/Sales.tmdl', change: 'partition source' }],
    changed: [], missing: [], extra: [],
  });
  const version = compareDefinitions(DEFINITION, copy.map((part) => (part.path === 'definition.pbism' ? makePart(part.path, PBISM.replace('6.0', '4.2')) : part)));
  assert.equal(version.ok, true);
  assert.deepEqual(version.expectedChanges.map((change) => change.change), ['displayName', 'version', 'partition source']);

  const edited = compareDefinitions(DEFINITION, copy.map((part) => (part.path === 'definition/tables/Sales.tmdl' ? makePart(part.path, partText(part).replace('SUM(Sales[note])', 'SUM(Sales[name])')) : part)));
  assert.equal(edited.ok, false);
  assert.deepEqual(edited.changed.map(({ path, line, expected, actual }) => [path, line, expected, actual]), [['definition/tables/Sales.tmdl', 4, "\tmeasure 'Total Amount' = SUM(Sales[note])", "\tmeasure 'Total Amount' = SUM(Sales[name])"]]);
  const otherPlatform = compareDefinitions(DEFINITION, copy.map((part) => (part.path === '.platform' ? makePart(part.path, partText(part).replace('"2.0"', '"3.0"')) : part)));
  assert.deepEqual(otherPlatform.changed.map((change) => change.path), ['.platform'], 'only the displayName of .platform may differ');
  const parts = compareDefinitions(DEFINITION, [...copy.filter((part) => part.path !== 'Copilot/Instructions/instructions.md'), makePart('Copilot/schema.json', '{}')]);
  assert.deepEqual([parts.ok, parts.missing, parts.extra], [false, ['Copilot/Instructions/instructions.md'], ['Copilot/schema.json']]);
});

test('the measures and the name of a table are read from its file whatever the quoting and the layout', () => {
  const tmdl = "table 'Business Measures'\n\n\t/// Doc\n\tmeasure 'Total Sales' = SUM(Sales[Amount])\n\t\tformatString: #,0\n\n\tmeasure sls_amt_x =\n\t\t\tVAR x = 1\n\t\t\tRETURN x\n\n\tmeasure 'It''s' = 1\n\n\tcolumn Value\n\t\tdataType: int64\n";
  assert.equal(tableName(tmdl), 'Business Measures');
  assert.deepEqual(measureNames(tmdl), ['Total Sales', 'sls_amt_x', "It's"]);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// What the script may write, and how it is started

test('a write outside the one workspace, or of anything but semantic models in it, is refused before a request is made', () => {
  const workspace = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb';
  const other = 'cccccccc-2222-4333-8444-dddddddddddd';
  const model = 'eeeeeeee-3333-4444-8555-ffffffffffff';
  const fabric = 'https://api.fabric.microsoft.com/v1';
  const powerBi = 'https://api.powerbi.com/v1.0/myorg';
  for (const [method, url] of [
    ['POST', `${fabric}/workspaces/${workspace}/semanticModels`],
    ['POST', `${fabric}/workspaces/${workspace.toUpperCase()}/semanticModels/${model}/updateDefinition?updateMetadata=true`],
    ['POST', `${fabric}/workspaces/${workspace}/semanticModels/${model}/getDefinition?format=TMDL`],
    ['DELETE', `${fabric}/workspaces/${workspace}/semanticModels/${model}`],
    ['POST', `${powerBi}/groups/${workspace}/datasets/${model}/refreshes`],
    ['POST', `${powerBi}/groups/${workspace}/datasets/${model}/executeQueries`],
    ['GET', `${fabric}/workspaces/${other}/items`],
    ['GET', `${powerBi}/groups/${other}/datasets/${model}/datasources`],
  ]) assert.doesNotThrow(() => assertAllowedWrite(method, url, workspace), `${method} ${url}`);
  for (const [method, url] of [
    ['POST', `${fabric}/workspaces/${other}/semanticModels`],
    ['DELETE', `${fabric}/workspaces/${other}/semanticModels/${model}`],
    ['POST', `${powerBi}/groups/${other}/datasets/${model}/refreshes`],
    ['POST', `${powerBi}/groups/${other}/datasets/${model}/executeQueries`],
    ['PATCH', `${powerBi}/gateways/${other}/datasources/${model}`],
    ['PATCH', `${powerBi}/groups/${workspace}/datasets/${model}/datasources`],
    ['POST', `${powerBi}/groups/${workspace}/datasets/${model}/Default.UpdateDatasources`],
    ['POST', `${fabric}/connections`],
    ['POST', `${fabric}/workspaces`],
    ['POST', `${fabric}/workspaces/${workspace}/assignToCapacity`],
    ['DELETE', `${fabric}/workspaces/${workspace}`],
    ['DELETE', `${fabric}/workspaces/${workspace}/items/${model}`],
    ['POST', `${fabric}/workspaces/${workspace}/semanticModels/../../${other}/semanticModels`],
    ['POST', `https://api.fabric.microsoft.com.example.test/v1/workspaces/${workspace}/semanticModels`],
    ['POST', `http://api.fabric.microsoft.com/v1/workspaces/${workspace}/semanticModels`],
  ]) assert.throws(() => assertAllowedWrite(method, url, workspace), /Refused/, `${method} ${url}`);
  assert.throws(() => assertAllowedWrite('POST', `${fabric}/workspaces/${workspace}/semanticModels`, 'not a guid'), /Refused/);
});

test('the command line needs a workspace, a definition folder and a name, and its other options have safe defaults', () => {
  const base = ['--workspace-id', 'AAAAAAAA-1111-4222-8333-BBBBBBBBBBBB', '--definition-dir', 'definitions', '--name', ' My copy '];
  const options = parseSampleArgs(base);
  assert.deepEqual([options.workspaceId, options.definitionDir, options.name], ['aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb', 'definitions', 'My copy']);
  assert.deepEqual([options.maxRows, options.recreate, options.json], [3000, false, false]);
  assert.deepEqual(parseSampleArgs([...base, '--max-rows', '500', '--recreate', '--json', '--cache-dir', 'cache', '--manifest', 'm.json']), { ...options, maxRows: 500, recreate: true, json: true, cacheDir: 'cache', manifest: 'm.json' });
  assert.equal(parseSampleArgs(['--help']).help, true);
  assert.throws(() => parseSampleArgs(['--definition-dir', 'd', '--name', 'n']), /--workspace-id is required/);
  assert.throws(() => parseSampleArgs(['--workspace-id', 'x', '--name', 'n']), /--definition-dir is required/);
  assert.throws(() => parseSampleArgs(['--workspace-id', 'not-a-guid', '--definition-dir', 'd', '--name', 'n']), /must be a GUID/);
  assert.throws(() => parseSampleArgs([...base, '--max-rows', '0']), /--max-rows/);
  assert.throws(() => parseSampleArgs([...base, '--name']), /Missing value for --name/);
  assert.throws(() => parseSampleArgs([...base, '--frobnicate']), /Unknown option: --frobnicate/);
});
