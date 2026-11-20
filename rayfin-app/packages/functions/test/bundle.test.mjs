import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';
import {
  BUNDLE_TOOL, BUNDLE_VERSION, LIMITS, LOCAL_ONLY, buildBundle, checkFingerprintSource, isLocalOnly, mdText, modelFolderName, renderTemplate,
  rewriteCliSource, rewriteCoreSource, sanitizeFolderName, validatePartPath,
} from '../src/core/bundle.js';
import { fingerprintParts } from '../src/core/fingerprint.js';

const here = dirname(fileURLToPath(import.meta.url));
const kit = (name) => readFileSync(join(here, '..', '..', '..', '..', 'infra', 'ci', name), 'utf8');

const WORKSPACE = '11111111-2222-4333-8444-555555555555';
const MODEL = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const NOW = '2026-11-11T10:32:07.000Z';

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const part = (path, text) => ({ path, payload: b64(text), payloadType: 'InlineBase64' });
const bytesPart = (path, bytes) => ({ path, payload: Buffer.from(bytes).toString('base64'), payloadType: 'InlineBase64' });

const SALES = `table Sales
\tlineageTag: 11111111-1111-1111-1111-111111111111

\tcolumn Amount
\t\tdataType: decimal
\t\tsourceColumn: Amount

\tcolumn Region
\t\tdataType: string
\t\tsourceColumn: Region

\tpartition Sales = m
\t\tmode: import
\t\tsource = ...
`;
const SALES_AFTER = SALES.replace('\tcolumn Amount\n', '\t/// The sales amount in euro, after discounts.\n\tcolumn Amount\n');
const MEASURES = `table 'Business Measures'

\tmeasure 'Total Sales' = SUM ( Sales[Amount] )
\t\tformatString: #,0
`;
const MEASURES_AFTER = `${MEASURES}
\t/// Number of regions with sales.
\tmeasure 'Active Regions' = DISTINCTCOUNT ( Sales[Region] )
`;

const baselineParts = () => [
  part('.platform', '{"metadata":{"type":"SemanticModel","displayName":"Sales"}}\n'),
  part('definition.pbism', '{"version":"4.2"}\n'),
  part('definition/database.tmdl', 'database Sales\n\tcompatibilityLevel: 1604\n'),
  part('definition/model.tmdl', 'model Model\n\tculture: en-US\n\nref table Sales\nref table \'Business Measures\'\n'),
  part('definition/tables/Sales.tmdl', SALES),
  part('definition/tables/Business Measures.tmdl', MEASURES),
];
const proposedParts = () => baselineParts().map((p) => (p.path === 'definition/tables/Sales.tmdl' ? part(p.path, SALES_AFTER) : p.path === 'definition/tables/Business Measures.tmdl' ? part(p.path, MEASURES_AFTER) : p));

const CHANGES = () => [
  {
    proposalId: 'p-1', itemId: 'i30', title: 'Describe the Sales columns', route: 'agent-editable', risk: 'safe', summary: 'Adds a description to Sales[Amount]',
    ops: [{ path: 'definition/tables/Sales.tmdl', kind: 'description', risk: 'safe', object: 'Sales[Amount]' }],
  },
  {
    proposalId: 'p-2', itemId: 'i31', title: 'Add a measure for active regions', route: 'agent-editable', risk: 'review', summary: 'Adds [Active Regions] and changes how it is counted',
    ops: [
      { path: 'definition/tables/Business Measures.tmdl', kind: 'newMeasure', risk: 'safe', object: '[Active Regions]' },
      { path: 'definition/tables/Business Measures.tmdl', kind: 'dax', risk: 'review', object: '[Total Sales]' },
    ],
  },
];

const FINGERPRINT_SOURCE = "import { createHash } from 'node:crypto';\nexport const fingerprintParts = (parts) => createHash('sha256').update(String(parts.length)).digest('hex');\n";
const resources = () => ({
  cli: "#!/usr/bin/env node\nimport { advanceOperation } from '../rayfin-app/packages/functions/src/core/definition-apply.js';\nimport fs from 'node:fs';\nconsole.log(typeof advanceOperation, typeof fs);\n",
  core: {
    definitionApply: "import { fingerprintParts } from './fingerprint.js';\nexport { fingerprintParts };\nexport const advanceOperation = () => 1;\n",
    fingerprint: FINGERPRINT_SOURCE,
  },
  githubWorkflow: 'name: Apply semantic model\n',
  azurePipeline: 'trigger: none\n',
  readme: '# The pipeline kit\n',
  applyPs1: '# apply-bundle.ps1\n',
  applySh: '#!/usr/bin/env bash\necho apply\n',
  prBody: kit('pr-body.md.tpl'),
  bundleReadme: kit('bundle-readme.md.tpl'),
});

const input = (overrides = {}) => ({
  model: { workspaceId: WORKSPACE, modelId: MODEL, displayName: 'Sales' },
  baseline: baselineParts(),
  proposed: proposedParts(),
  changes: CHANGES(),
  skipped: [],
  resources: resources(),
  now: NOW,
  ...overrides,
});

const entriesOf = (bundle) => unzipSync(bundle.bytes);
const textOf = (entries, path) => Buffer.from(entries[path]).toString('utf8');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const git = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;

// The same bundle built in a child process with another time zone: ZIP entries carry a local DOS time.
if (process.env.BUNDLE_TZ_PROBE) {
  process.stdout.write(sha(buildBundle(input()).bytes));
  process.exit(0);
}

test('the bundle has the layout the guides describe: the texts, the patch, both model folders, the scripts and the pipeline tool', () => {
  const bundle = buildBundle(input());
  assert.deepEqual(Object.keys(entriesOf(bundle)), [
    'README.md', 'PR-BODY.md', 'COMMIT-MESSAGE.txt', 'change-set.json', 'patch/changes.patch', 'apply-bundle.ps1', 'apply-bundle.sh',
    '.smc/README.md', '.smc/model-ci.mjs', '.smc/definition-apply.mjs', '.smc/fingerprint.mjs', '.smc/github/apply-semantic-model.yml', '.smc/azure-pipelines/apply-semantic-model.yml',
    ...proposedParts().map((p) => `proposed/Sales.SemanticModel/${p.path}`).sort(),
    ...baselineParts().map((p) => `baseline/Sales.SemanticModel/${p.path}`).sort(),
  ]);
  assert.equal(bundle.filename, 'Sales-changes-20261111-1032.zip');
  assert.ok(bundle.bytes instanceof Uint8Array);
});

test('the model folders hold the original part paths and byte-identical content, including binary, CRLF and BOM files', () => {
  const odd = [bytesPart('definition/binary.bin', [0, 255, 254, 1, 2]), bytesPart('definition/bom.tmdl', [0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a]), part('definition/crlf.tmdl', 'a\r\nb\r\n')];
  const bundle = buildBundle(input({ baseline: [...baselineParts(), ...odd], proposed: [...proposedParts(), ...odd] }));
  const entries = entriesOf(bundle);
  for (const side of ['baseline', 'proposed']) {
    assert.deepEqual([...entries[`${side}/Sales.SemanticModel/definition/binary.bin`]], [0, 255, 254, 1, 2]);
    assert.deepEqual([...entries[`${side}/Sales.SemanticModel/definition/bom.tmdl`]], [0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a]);
    assert.equal(textOf(entries, `${side}/Sales.SemanticModel/definition/crlf.tmdl`), 'a\r\nb\r\n');
  }
  assert.equal(textOf(entries, 'baseline/Sales.SemanticModel/definition/tables/Sales.tmdl'), SALES);
  assert.equal(textOf(entries, 'proposed/Sales.SemanticModel/definition/tables/Sales.tmdl'), SALES_AFTER);
});

test('the same input gives the same bytes, whatever form the time is given in, and another time gives another bundle', () => {
  const first = buildBundle(input());
  const second = buildBundle(input());
  assert.equal(sha(first.bytes), sha(second.bytes));
  assert.deepEqual(first.manifest, second.manifest);
  for (const now of [new Date(NOW), Date.parse(NOW), '2026-11-11T10:32:07Z']) assert.equal(sha(buildBundle(input({ now })).bytes), sha(first.bytes));
  const later = buildBundle(input({ now: '2026-11-12T08:00:00.000Z' }));
  assert.notEqual(sha(later.bytes), sha(first.bytes));
  assert.equal(later.manifest.createdAt, '2026-11-12T08:00:00.000Z');
  assert.equal(later.filename, 'Sales-changes-20261112-0800.zip');
});

test('the bundle is the same on a machine in any time zone', () => {
  const expected = sha(buildBundle(input()).bytes);
  for (const zone of ['UTC', 'Pacific/Auckland', 'America/Los_Angeles', 'Asia/Kolkata']) {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, TZ: zone, BUNDLE_TZ_PROBE: '1' }, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, expected, `time zone ${zone}`);
  }
});

test('the ZIP marks the shell script and the tool as executable and writes the names as UTF-8', () => {
  const bundle = buildBundle(input({ model: { workspaceId: WORKSPACE, modelId: MODEL, displayName: 'Ventas año' } }));
  const bytes = Buffer.from(bundle.bytes);
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let offset = bytes.readUInt32LE(end + 16);
  const modes = new Map();
  for (let index = 0; index < bytes.readUInt16LE(end + 10); index++) {
    assert.equal(bytes.readUInt32LE(offset), 0x02014b50);
    const flags = bytes.readUInt16LE(offset + 8);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    modes.set(name, { os: bytes[offset + 5], mode: bytes.readUInt32LE(offset + 38) >>> 16, utf8: (flags & 0x800) !== 0 });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  assert.equal(modes.get('apply-bundle.sh').mode, 0o100755);
  assert.equal(modes.get('.smc/model-ci.mjs').mode, 0o100755);
  assert.equal(modes.get('apply-bundle.ps1').mode, 0o100644);
  assert.equal(modes.get('change-set.json').os, 3);
  const unicode = modes.get('proposed/Ventas año.SemanticModel/definition.pbism');
  assert.ok(unicode, [...modes.keys()].join('\n'));
  assert.equal(unicode.utf8, true);
  assert.ok(entriesOf(bundle)['proposed/Ventas año.SemanticModel/definition.pbism']);
});

test('folder names are safe on every system: letters, digits, space, dash, underscore and dot; never empty, never a device name, never . or ..', () => {
  const cases = [
    ['Sales', 'Sales'], ['Sales 2026', 'Sales 2026'], ['Ventas año', 'Ventas año'], ['売上', '売上'], ['a-b_c.d', 'a-b_c.d'],
    ['a/b', 'a_b'], ['a\\b', 'a_b'], ['..', 'Model'], ['.', 'Model'], ['', 'Model'], [undefined, 'Model'], ['   ', 'Model'], ['...', 'Model'], ['../../etc', '_.._etc'],
    ['Sales: "Q1" <draft>?', 'Sales_ _Q1_ _draft__'], ['tab\there', 'tab_here'], ['line\nbreak', 'line_break'], ['  padded  ', 'padded'], ['dots.. ', 'dots'], ['a   b', 'a b'],
    ['CON', '_CON'], ['nul', '_nul'], ['COM1', '_COM1'], ['lpt9.txt', '_lpt9.txt'], ['con.sales', '_con.sales'], ['Console', 'Console'], ['😀', '_'], ['😀 Sales', '_ Sales'],
    ['A'.repeat(200), 'A'.repeat(80)],
  ];
  for (const [name, expected] of cases) assert.equal(sanitizeFolderName(name), expected, JSON.stringify(name));
  for (const [name] of cases) {
    const result = sanitizeFolderName(name);
    assert.ok(result && result !== '.' && result !== '..' && !/[/\\:*?"<>|\u0000-\u001f]/.test(result) && !/[ .]$/.test(result), JSON.stringify(name));
  }
  assert.equal(modelFolderName('Sales'), 'Sales.SemanticModel');
  assert.equal(modelFolderName('a/b'), 'a_b.SemanticModel');
});

test('the file name of the ZIP is plain ASCII whatever the name of the model is', () => {
  const name = (displayName) => buildBundle(input({ model: { workspaceId: WORKSPACE, modelId: MODEL, displayName } })).filename;
  assert.equal(name('Ventas año'), 'Ventas-ano-changes-20261111-1032.zip');
  assert.equal(name('売上'), 'model-changes-20261111-1032.zip');
  assert.equal(name('../../evil'), 'evil-changes-20261111-1032.zip');
  assert.equal(name('A B/C'), 'A-B-C-changes-20261111-1032.zip');
  for (const displayName of ['x'.repeat(300), '<script>', 'a\u0000b']) assert.match(name(displayName), /^[A-Za-z0-9-]+-changes-\d{8}-\d{4}\.zip$/);
});

test('change-set.json has exactly the documented fields, the fingerprints of both definitions, and nothing a model or an agent could add', () => {
  const bundle = buildBundle(input({
    changes: [{ ...CHANGES()[0], extra: 'x', ops: [{ ...CHANGES()[0].ops[0], oldStr: 'secret old', newStr: 'secret new', note: 'n' }] }, CHANGES()[1]],
    skipped: [{ proposalId: 'p-3', reason: 'Blocked: changes a data source', other: 1 }],
  }));
  const written = JSON.parse(textOf(entriesOf(bundle), 'change-set.json'));
  assert.deepEqual(written, bundle.manifest);
  assert.deepEqual(Object.keys(written), ['version', 'createdAt', 'tool', 'model', 'base', 'proposed', 'changes', 'skipped']);
  assert.equal(written.version, BUNDLE_VERSION);
  assert.equal(written.tool, BUNDLE_TOOL);
  assert.equal(written.tool, 'semantic-model-checklist');
  assert.equal(written.createdAt, NOW);
  assert.deepEqual(written.model, { workspaceId: WORKSPACE, modelId: MODEL, displayName: 'Sales' });
  assert.deepEqual(written.base, { fingerprint: fingerprintParts(baselineParts()), partCount: 6 });
  assert.deepEqual(written.proposed, { fingerprint: fingerprintParts(proposedParts()), partCount: 6 });
  assert.notEqual(written.base.fingerprint, written.proposed.fingerprint);
  assert.match(written.base.fingerprint, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(written.changes[0]), ['proposalId', 'itemId', 'title', 'route', 'risk', 'summary', 'ops']);
  assert.deepEqual(Object.keys(written.changes[0].ops[0]), ['path', 'kind', 'risk', 'object']);
  assert.deepEqual(written.skipped, [{ proposalId: 'p-3', reason: 'Blocked: changes a data source' }]);
  assert.ok(!JSON.stringify(written).includes('secret'));
  assert.ok(textOf(entriesOf(bundle), 'change-set.json').endsWith('}\n'));
});

test('the fingerprints are those of the canonical function, so the pipeline can compare them with the live model', () => {
  const bundle = buildBundle(input());
  const live = baselineParts().map((p) => ({ ...p, payload: Buffer.from(p.payload, 'base64').toString('base64') })).reverse();
  assert.equal(bundle.manifest.base.fingerprint, fingerprintParts(live));
});

test('text from the model, the agent or the user is bounded and stripped of control and invisible characters in the change set', () => {
  const dirty = {
    ...CHANGES()[0],
    title: `  A\u0000B\u202eC\u200bD\n\tE ${'x'.repeat(500)}`,
    summary: 'S'.repeat(2000),
    ops: [{ path: 'definition/tables/Sales.tmdl', kind: 'desc ription!', risk: 'safe', object: `O${'o'.repeat(300)}` }],
  };
  const { manifest } = buildBundle(input({ changes: [dirty, CHANGES()[1]], skipped: [{ proposalId: 'a b', reason: `r\u0007${'z'.repeat(1000)}` }] }));
  const [change] = manifest.changes;
  assert.ok(change.title.length <= 200 && !/[\u0000-\u001f\u200b\u202e]/.test(change.title));
  assert.ok(change.title.startsWith('A B C D E'));
  assert.ok(change.summary.length <= 500);
  assert.equal(change.ops[0].kind, 'desc-ription-');
  assert.ok(change.ops[0].object.length <= 120);
  assert.equal(manifest.skipped[0].proposalId, 'a-b');
  assert.ok(manifest.skipped[0].reason.length <= 300 && !manifest.skipped[0].reason.includes('\u0007'));
});

test('the pull request text says what changes, how risky it is, how it was checked and how to go back', () => {
  const bundle = buildBundle(input({ skipped: [{ proposalId: 'p-9', reason: 'Blocked: it changes a data source.' }] }));
  const body = textOf(entriesOf(bundle), 'PR-BODY.md');
  assert.match(body, /^Improves the semantic model \*\*Sales\*\*: 2 changes \(1 safe, 1 to review\)\./);
  assert.match(body, /does not change the live model/);
  assert.match(body, /\| `i30` \| Describe the Sales columns: Adds a description to Sales\\\[Amount\\\] \| App change \| Safe \| `Sales\[Amount\]` \|/);
  assert.match(body, /\| `i31` \| Add a measure for active regions: .* \| App change \| Needs review \| `\[Active Regions\]`, `\[Total Sales\]` \|/);
  assert.match(body, /## Please look closely at these[^]*Add a measure for active regions[^]*changes the DAX of a measure: reports that use it will show different numbers/);
  assert.match(body, /## Files\n\n- `definition\/tables\/Business Measures\.tmdl` \(modified, \+\d+ -\d+\)\n- `definition\/tables\/Sales\.tmdl` \(modified, \+1 -0\)/);
  assert.match(body, /## Proposals that are not in this pull request\n\n- `p-9`: Blocked: it changes a data source\./);
  assert.ok(body.includes(bundle.manifest.base.fingerprint));
  assert.match(body, /Before you merge/);
  assert.match(body, /\*\*Apply semantic model\*\* workflow with the mode `restore`/);
  assert.match(body, /does not hold the data, the permissions, the members of security roles or the refresh schedule/);
  assert.ok(!body.includes('{{'));
});

test('the pull request text has no review section when every change is safe, and no section for skipped proposals when there are none', () => {
  const safeOnly = [CHANGES()[0]];
  const bundle = buildBundle(input({ changes: safeOnly, proposed: baselineParts().map((p) => (p.path === 'definition/tables/Sales.tmdl' ? part(p.path, SALES_AFTER) : p)) }));
  const body = textOf(entriesOf(bundle), 'PR-BODY.md');
  assert.doesNotMatch(body, /look closely/);
  assert.doesNotMatch(body, /not in this pull request/);
  assert.match(body, /1 change \(1 safe, 0 to review\)/);
});

const REPORTS = (overrides = {}) => ({
  checkedAt: '2026-11-19T08:15:00.000Z', connected: 2, targets: 1, unmapped: 0,
  reports: [{
    name: 'Sales overview',
    uses: [{ field: '[Total Sales]', effect: 'numbers', change: 'its DAX changes', visuals: 3 }, { field: 'Sales[Amount]', effect: 'breaks', change: 'renamed to Sales[Value]', visuals: 0 }],
    more: 2,
  }],
  ...overrides,
});
/** The two changes of the tests, the second of which needs review and carries what was found about the reports. */
const withReports = (reports) => { const [safe, review] = CHANGES(); return [safe, reports === undefined ? review : { ...review, reports }]; };
const bodyOf = (changes) => textOf(entriesOf(buildBundle(input({ changes }))), 'PR-BODY.md');

test('a change that needs review says which reports of the workspace use what it changes, where, and that reports elsewhere are not covered', () => {
  const body = bodyOf(withReports(REPORTS()));
  assert.match(body, /## Please look closely at these[^]*Add a measure for active regions[^]*\n {2}- Reports of the workspace that use what it changes \(read on 2026-11-19; reports elsewhere are not covered\)\. The pipeline cannot repair a report/);
  assert.match(body, /\n {4}- \*\*Sales overview\*\*: `\[Total Sales\]` shows other numbers \(its DAX changes\) in 3 visuals; `Sales\[Amount\]` stops working \(renamed to Sales\\\[Value\\\]\); and 2 more uses/);
  assert.doesNotMatch(body, /not checked|could not tell/);
  assert.match(body, /- \[ \] I know which reports use the names that change\./);
});

test('a measure that is made of the changed one is named through it', () => {
  const via = REPORTS({ reports: [{ name: 'Plants', uses: [{ field: '[Sales per Plant]', effect: 'numbers', change: 'its DAX changes', via: '[Total Sales]', visuals: 1 }], more: 0 }] });
  assert.match(bodyOf(withReports(via)), /\*\*Plants\*\*: `\[Sales per Plant\]` shows other numbers \(it is made of `\[Total Sales\]`\) in 1 visual$/m);
});

test('a change that needs review says that the reports were not checked when they were not read before the export, and the safe change says nothing', () => {
  const body = bodyOf(CHANGES());
  assert.match(body, /\n {2}- Which reports use these names was \*\*not checked\*\*: the reports of the workspace had not been read when this was exported\./);
  assert.equal(body.match(/not checked/g).length, 1, 'only the change that needs review says it');
});

test('it says that none of the connected reports uses what a change touches, and that it cannot tell when part of the change cannot be tied to a report', () => {
  assert.match(bodyOf(withReports(REPORTS({ reports: [] }))), /\n {2}- None of the 2 reports connected to this model in the workspace uses a field that it can break or change \(read on 2026-11-19\)\. Reports elsewhere \(other workspaces, Excel, paginated reports\) are not covered\./);
  assert.match(bodyOf(withReports(REPORTS({ reports: [], connected: 0 }))), /\n {2}- No report in the workspace is connected to this model \(read on 2026-11-19\)\. Reports elsewhere/);
  assert.match(bodyOf(withReports(REPORTS({ reports: [], unmapped: 1 }))), /\n {2}- The app could not tell which reports use all of these changes/);
  assert.match(bodyOf(withReports(REPORTS({ reports: [], targets: 0 }))), /\n {2}- The app could not tell which reports use all of these changes/);
  assert.match(bodyOf(withReports(REPORTS({ unmapped: 2 }))), /Sales overview[^]*\n {2}- Some of its changes could not be tied to a report, so others may be affected too\./);
});

test('reports that could not be read, or were not read in full, keep "none found" from being the whole truth, and a list that was cut says so', () => {
  const none = bodyOf(withReports(REPORTS({ reports: [], unread: 2 })));
  assert.match(none, /\n {2}- None of the 2 reports connected to this model in the workspace uses a field that it can break or change \(read on 2026-11-19\)\. Reports elsewhere[^\n]*\n {2}- 2 other reports of the workspace could not be read in full, or were not read, so they may use what it changes: check them too\./);
  assert.match(bodyOf(withReports(REPORTS({ reports: [], connected: 0, unread: 1 }))), /\n {2}- No report that could be read in the workspace is connected to this model \(read on 2026-11-19\)\.[^\n]*\n {2}- 1 report of the workspace could not be read in full, or was not read, so it may use what it changes: check it too\./);
  assert.match(bodyOf(withReports(REPORTS({ reports: [], unmapped: 1, unread: 1 }))), /could not tell which reports use all of these changes[^\n]*\n {2}- 1 other report of the workspace could not be read/);
  const hit = bodyOf(withReports(REPORTS({ unread: 1, more: 3 })));
  assert.match(hit, /\*\*Sales overview\*\*[^\n]*\n {4}- and 3 more reports that use it, which this list leaves out\n {2}- 1 other report of the workspace could not be read in full, or was not read, so it may use what it changes/);
  assert.doesNotMatch(bodyOf(withReports(REPORTS())), /could not be read in full|leaves out/, 'nothing is said when nothing is missing');
});

test('the change set carries what was found about the reports, only for the change it was found for, bounded and stripped of whatever else it came with', () => {
  const crowd = REPORTS({
    reports: Array.from({ length: 30 }, (_, index) => ({
      name: `R${index}${'x'.repeat(300)}`, token: 'secret-token',
      uses: Array.from({ length: 12 }, () => ({ field: 'F'.repeat(300), effect: 'explodes', change: 'c', visuals: -4, password: 'secret' })), more: 1,
    })),
    connected: 'many', extra: 'x',
  });
  const { manifest } = buildBundle(input({ changes: withReports(crowd) }));
  const [safe, review] = manifest.changes;
  assert.equal(safe.reports, undefined);
  assert.deepEqual(Object.keys(review), ['proposalId', 'itemId', 'title', 'route', 'risk', 'summary', 'ops', 'reports']);
  assert.deepEqual(Object.keys(review.reports), ['checkedAt', 'connected', 'targets', 'unmapped', 'unread', 'more', 'reports']);
  assert.equal(review.reports.connected, 0);
  assert.equal(review.reports.reports.length, 20);
  assert.equal(review.reports.more, 10, 'the reports that did not fit are counted');
  assert.equal(review.reports.reports[0].uses.length, 8);
  assert.equal(review.reports.reports[0].more, 1 + 4, 'the uses that did not fit are counted');
  assert.ok(review.reports.reports[0].name.length <= 120 && review.reports.reports[0].uses[0].field.length <= 120);
  assert.deepEqual([review.reports.reports[0].uses[0].effect, review.reports.reports[0].uses[0].visuals], ['other', 0]);
  assert.ok(!JSON.stringify(manifest).includes('secret'));
  assert.throws(() => buildBundle(input({ changes: withReports('many') })), /reports that a change reaches are not valid/);
});

test('the names of reports and fields cannot format, mention or link anything in the pull request text', () => {
  const hostile = REPORTS({
    reports: [{
      name: '**bold** [link](http://evil.example/x) @octocat #123 <script>x</script>\nnext line',
      uses: [{ field: 'T[`<x>`|x]', effect: 'breaks', change: '[a](http://evil.example) @all', via: '`v`', visuals: 1 }], more: 0,
    }],
  });
  const body = bodyOf(withReports(hostile));
  assert.doesNotMatch(body, /(?<!\\)<\/?(script|b)\b/i, 'no raw HTML tag survives');
  assert.doesNotMatch(body, /@[A-Za-z0-9]/, 'no mention');
  assert.doesNotMatch(body, /#\d/, 'no issue reference');
  assert.doesNotMatch(body, /https?:\/\/evil/i, 'no autolink');
  assert.doesNotMatch(body, /\]\(http/, 'no link');
  assert.ok(!/\n\s*next line/.test(body), 'a line break in a name does not start a new line of Markdown');
});

test('what a model, an agent or a user wrote cannot format, mention, link or inject anything in the pull request text', () => {
  const hostile = {
    ...CHANGES()[0],
    itemId: 'i30`<b>',
    title: 'Title <img src=x onerror=alert(1)> **bold** [link](http://evil.example/x) @octocat and #123 | pipe',
    summary: 'Fix https://evil.example/path and www.evil.example, mail a@b.example `code` <script>alert(1)</script>\nsecond line',
    ops: [{ path: 'definition/tables/Sales.tmdl', kind: 'description', risk: 'safe', object: 'Sales[`<x>`|y]' }],
  };
  const body = textOf(entriesOf(buildBundle(input({
    model: { workspaceId: WORKSPACE, modelId: MODEL, displayName: 'Sales <script>@team #1' },
    changes: [hostile, CHANGES()[1]],
    skipped: [{ proposalId: 'p`9', reason: '<iframe src=x></iframe> @all' }],
  }))), 'PR-BODY.md');
  assert.doesNotMatch(body, /(?<!\\)<\/?(img|script|iframe|b)\b/i, 'no raw HTML tag survives');
  assert.doesNotMatch(body, /@[A-Za-z0-9]/, 'no mention');
  assert.doesNotMatch(body, /#\d/, 'no issue reference');
  assert.doesNotMatch(body, /https?:\/\/evil/i, 'no autolink');
  assert.doesNotMatch(body, /\]\(http/, 'no link');
  assert.doesNotMatch(body, /\bwww\.evil/i);
  assert.ok(!/\n\s*second line/.test(body), 'a line break in a value does not start a new line of Markdown');
  const row = body.split('\n').find((line) => line.includes('i30'));
  assert.equal(row.split(/(?<!\\)\|/).length, 7, `the row keeps its 5 cells: ${row}`);
});

test('mdText turns every character that formats into one that does not, and keeps ordinary words', () => {
  for (const sample of ['*a*', '_a_', '[a](b)', '<a href=x>', '`a`', '#1', '@a', '| a |', '~~a~~', '\\a', '&amp;', '{{X}}', 'http://x.example']) {
    const out = mdText(sample);
    assert.doesNotMatch(out, /(?<![\\\u200b])[*_[\]<>`|~]/, sample);
    assert.doesNotMatch(out, /@[A-Za-z0-9]|#\d|https?:\/\//, sample);
  }
  assert.equal(mdText('Total sales per region, 2026'), 'Total sales per region, 2026');
  assert.equal(mdText('x'.repeat(300), 10), `${'x'.repeat(9)}…`);
  assert.equal(mdText(undefined), '');
  assert.equal(mdText('a\n\n  b'), 'a b');
});

test('the commit message has a short safe subject, one line for each change and the fingerprint of the model it is based on', () => {
  const bundle = buildBundle(input());
  const message = textOf(entriesOf(bundle), 'COMMIT-MESSAGE.txt');
  const lines = message.split('\n');
  assert.equal(lines[0], 'Improve semantic model Sales: 2 changes (1 safe, 1 to review)');
  assert.equal(lines[1], '');
  assert.match(message, /Prepared by the Semantic Model Checklist app on 2026-11-11\./);
  assert.match(message, /- i30: Describe the Sales columns \(safe\)\n- i31: Add a measure for active regions \(review\)/);
  assert.ok(message.endsWith(`fingerprint ${bundle.manifest.base.fingerprint}.\n`));
  const hostile = buildBundle(input({ model: { workspaceId: WORKSPACE, modelId: MODEL, displayName: '"; rm -rf ~ #\' $(x) `y`' }, changes: [{ ...CHANGES()[0], title: 'Tit"le `$(z)` \'q\'' }, CHANGES()[1]] }));
  const first = textOf(entriesOf(hostile), 'COMMIT-MESSAGE.txt').split('\n')[0];
  assert.match(first, /^[\p{L}\p{N} .,:;_()+\-/&#%]+$/u, first);
  assert.doesNotMatch(textOf(entriesOf(hostile), 'COMMIT-MESSAGE.txt'), /["'`$]/);
  const many = buildBundle(input({ changes: Array.from({ length: 40 }, (_, index) => ({ ...CHANGES()[0], proposalId: `p-${index}`, itemId: `i${index}` })) }));
  assert.match(textOf(entriesOf(many), 'COMMIT-MESSAGE.txt'), /- and 10 more\n/);
});

test('the guide of the bundle names the folders and the facts, and every placeholder is filled', () => {
  const bundle = buildBundle(input());
  const readme = textOf(entriesOf(bundle), 'README.md');
  assert.match(readme, /^# Changes for the semantic model "Sales"/);
  assert.match(readme, /2 changes \(1 safe, 1 to review\), in 2 files/);
  assert.match(readme, /`proposed\/Sales\.SemanticModel\/`/);
  assert.match(readme, /`baseline\/Sales\.SemanticModel\/`/);
  assert.match(readme, /apply-bundle\.ps1 -Repo .* -DryRun/);
  assert.match(readme, /apply-bundle\.sh --repo .* --dry-run/);
  assert.match(readme, /Unblock-File/);
  assert.ok(readme.includes(bundle.manifest.base.fingerprint) && readme.includes(bundle.manifest.proposed.fingerprint));
  assert.ok(!readme.includes('{{'));
});

test('the pipeline tool is shipped as .mjs files that import each other by name, and the kit files come along unchanged', () => {
  const entries = entriesOf(buildBundle(input()));
  assert.match(textOf(entries, '.smc/model-ci.mjs'), /from '\.\/definition-apply\.mjs'/);
  assert.doesNotMatch(textOf(entries, '.smc/model-ci.mjs'), /rayfin-app/);
  assert.match(textOf(entries, '.smc/definition-apply.mjs'), /from '\.\/fingerprint\.mjs'/);
  assert.equal(textOf(entries, '.smc/fingerprint.mjs'), FINGERPRINT_SOURCE);
  assert.equal(textOf(entries, '.smc/github/apply-semantic-model.yml'), 'name: Apply semantic model\n');
  assert.equal(textOf(entries, '.smc/azure-pipelines/apply-semantic-model.yml'), 'trigger: none\n');
  assert.equal(textOf(entries, '.smc/README.md'), '# The pipeline kit\n');
  assert.equal(textOf(entries, 'apply-bundle.ps1'), '# apply-bundle.ps1\n');
});

test('the scripts and texts of the kit are written with LF line endings even when they were read with CRLF', () => {
  const crlf = resources();
  for (const key of ['githubWorkflow', 'azurePipeline', 'readme', 'applyPs1', 'applySh', 'prBody', 'bundleReadme']) crlf[key] = crlf[key].replace(/\n/g, '\r\n');
  const entries = entriesOf(buildBundle(input({ resources: crlf })));
  for (const path of ['apply-bundle.sh', 'apply-bundle.ps1', '.smc/README.md', '.smc/github/apply-semantic-model.yml', 'PR-BODY.md', 'README.md']) assert.ok(!textOf(entries, path).includes('\r'), path);
});

test('the tool and the code it needs are written with LF line endings even when they were read with CRLF, and the bundle is the same as from LF files', () => {
  const crlf = resources();
  const windows = (text) => text.replace(/\n/g, '\r\n');
  crlf.cli = windows(crlf.cli);
  crlf.core = { definitionApply: windows(crlf.core.definitionApply), fingerprint: windows(crlf.core.fingerprint) };
  const built = buildBundle(input({ resources: crlf }));
  const entries = entriesOf(built);
  for (const path of ['.smc/model-ci.mjs', '.smc/definition-apply.mjs', '.smc/fingerprint.mjs']) assert.ok(!textOf(entries, path).includes('\r'), path);
  assert.equal(sha(built.bytes), sha(buildBundle(input()).bytes));
});

test('the tool is handed to people who have nothing installed: a package, or a neighbour that is not shipped, stops the build with a plain message', () => {
  const cliWith = (line) => ({ ...resources(), cli: `${resources().cli}${line}\n` });
  const coreWith = (line) => ({ ...resources(), core: { ...resources().core, definitionApply: `${resources().core.definitionApply}${line}\n` } });
  for (const line of ["import x from 'fflate';", "import { y } from './other.js';", "export * from 'diff';", "const z = await import('left-pad');", "const q = require('chalk');", "import 'dotenv/config';"]) {
    assert.throws(() => buildBundle(input({ resources: cliWith(line) })), /The pipeline tool imports .*cannot bring along/, line);
    assert.throws(() => buildBundle(input({ resources: coreWith(line) })), /The apply code imports .*cannot bring along/, line);
  }
  assert.throws(() => buildBundle(input({ resources: { ...resources(), core: { ...resources().core, fingerprint: `${FINGERPRINT_SOURCE}import x from 'fflate';\n` } } })), /The fingerprint code imports/);
  assert.throws(() => rewriteCliSource('console.log(1)'), /does not import the apply code the way the bundle expects/);
  assert.doesNotThrow(() => buildBundle(input({ resources: cliWith("import { join } from 'node:path';\nimport('node:fs');") })));
  assert.equal(rewriteCoreSource('import { a } from "./fingerprint.js";'), 'import { a } from "./fingerprint.mjs";');
  assert.equal(checkFingerprintSource("import { createHash } from 'node:crypto';"), "import { createHash } from 'node:crypto';");
});

test('the apply code and the fingerprint code come from "core" as one object, or as "core" and "fingerprint", and a missing one is named', () => {
  const split = { ...resources(), core: resources().core.definitionApply, fingerprint: FINGERPRINT_SOURCE };
  assert.equal(sha(buildBundle(input({ resources: split })).bytes), sha(buildBundle(input()).bytes));
  assert.throws(() => buildBundle(input({ resources: { ...resources(), core: resources().core.definitionApply } })), /needs the file for the fingerprint code/);
  for (const key of ['cli', 'githubWorkflow', 'azurePipeline', 'readme', 'applyPs1', 'applySh', 'prBody', 'bundleReadme']) {
    assert.throws(() => buildBundle(input({ resources: { ...resources(), [key]: undefined } })), /The bundle needs the file for /, key);
    assert.throws(() => buildBundle(input({ resources: { ...resources(), [key]: '   ' } })), /The bundle needs the file for /, key);
    assert.throws(() => buildBundle(input({ resources: { ...resources(), [key]: 'x'.repeat(LIMITS.resourceChars + 1) } })), /too large/, key);
  }
  assert.throws(() => buildBundle(input({ resources: undefined })), /needs its resources/);
  assert.throws(() => buildBundle(input({ resources: { ...resources(), core: undefined } })), /needs the file for the apply code/);
});

test('templates fill every marker once, and a marker nobody gave a value for is an error', () => {
  assert.equal(renderTemplate('a {{X}} b {{X}} {{Y_2}}', { X: '1', Y_2: '2' }), 'a 1 b 1 2');
  assert.equal(renderTemplate('{{X}}', { X: '{{Y}}', Y: 'no' }), '{{Y}}');
  assert.throws(() => renderTemplate('{{X}} {{Z}}', { X: '1' }, 'guide'), /The guide uses \{\{Z\}\}, which this version does not know/);
  assert.equal(renderTemplate('a\r\nb', {}), 'a\nb');
  assert.equal(renderTemplate('{x} {{x}} {{ X }}', {}), '{x} {{x}} {{ X }}');
});

test('the shipped templates use only markers that bundle.js fills', () => {
  for (const name of ['pr-body.md.tpl', 'bundle-readme.md.tpl']) {
    const markers = new Set([...kit(name).matchAll(/\{\{([A-Z0-9_]+)\}\}/g)].map((match) => match[1]));
    assert.ok(markers.size >= 4, name);
    const probe = { ...resources(), prBody: '{{PROBE}}', bundleReadme: '{{PROBE}}' };
    assert.throws(() => buildBundle(input({ resources: probe })), /uses \{\{PROBE\}\}/);
  }
  assert.doesNotThrow(() => buildBundle(input()));
});

test('the patch is a unified diff in path order that names the files relative to the model folder', () => {
  const patch = textOf(entriesOf(buildBundle(input())), 'patch/changes.patch');
  assert.ok(patch.startsWith('diff --git "a/definition/tables/Business Measures.tmdl"') === false);
  const heads = patch.split('\n').filter((line) => line.startsWith('diff --git '));
  assert.deepEqual(heads, ['diff --git a/definition/tables/Business Measures.tmdl b/definition/tables/Business Measures.tmdl', 'diff --git a/definition/tables/Sales.tmdl b/definition/tables/Sales.tmdl']);
  assert.match(patch, /--- a\/definition\/tables\/Sales\.tmdl\n\+\+\+ b\/definition\/tables\/Sales\.tmdl\n@@ -1,6 \+1,7 @@/);
  assert.match(patch, /--- a\/definition\/tables\/Business Measures\.tmdl\t\n\+\+\+ b\/definition\/tables\/Business Measures\.tmdl\t\n/);
  assert.match(patch, /\+\t\/\/\/ The sales amount in euro, after discounts\.\n/);
  assert.match(patch, /\+\tmeasure 'Active Regions' = DISTINCTCOUNT \( Sales\[Region\] \)\n/);
  assert.doesNotMatch(patch, /\.platform|definition\.pbism/);
});

test('the patch writes added and removed files, files without a final newline, empty files and files that are not text', () => {
  const baseline = [...baselineParts(), part('definition/gone.tmdl', 'one\ntwo\n'), part('definition/same.tmdl', 'same\n'), bytesPart('definition/b.bin', [0xff, 2, 3])];
  const proposed = [...baselineParts(), part('definition/new.tmdl', 'first\nsecond'), part('definition/empty.tmdl', ''), part('definition/same.tmdl', 'same\n'), bytesPart('definition/b.bin', [0xff, 2, 4])];
  const patch = textOf(entriesOf(buildBundle(input({ baseline, proposed }))), 'patch/changes.patch');
  assert.match(patch, /diff --git a\/definition\/b\.bin b\/definition\/b\.bin\nBinary files a\/definition\/b\.bin and b\/definition\/b\.bin differ\n/);
  assert.match(patch, /deleted file mode 100644\n--- a\/definition\/gone\.tmdl\n\+\+\+ \/dev\/null\n@@ -1,2 \+0,0 @@\n-one\n-two\n/);
  assert.match(patch, /new file mode 100644\n--- \/dev\/null\n\+\+\+ b\/definition\/new\.tmdl\n@@ -0,0 \+1,2 @@\n\+first\n\+second\n\\ No newline at end of file\n/);
  assert.match(patch, /diff --git a\/definition\/empty\.tmdl b\/definition\/empty\.tmdl\nnew file mode 100644\ndiff --git/);
  assert.doesNotMatch(patch, /same\.tmdl/);
  const added = buildBundle(input({ baseline: baselineParts(), proposed: [...proposedParts(), bytesPart('definition/b.bin', [0xff])] }));
  assert.match(textOf(entriesOf(added), 'patch/changes.patch'), /diff --git a\/definition\/b\.bin b\/definition\/b\.bin\nnew file mode 100644\nBinary files \/dev\/null and b\/definition\/b\.bin differ\n/);
});

test('the patch names files the way git does: quoted, with C escapes, when a name has anything but printable ASCII', () => {
  const name = 'definition/tables/Año.tmdl';
  const patch = textOf(entriesOf(buildBundle(input({ baseline: [...baselineParts(), part(name, 'a\n')], proposed: [...proposedParts(), part(name, 'b\n')] }))), 'patch/changes.patch');
  assert.match(patch, /diff --git "a\/definition\/tables\/A\\303\\261o\.tmdl" "b\/definition\/tables\/A\\303\\261o\.tmdl"\n--- "a\/definition\/tables\/A\\303\\261o\.tmdl"\n\+\+\+ "b\/definition\/tables\/A\\303\\261o\.tmdl"\n/);
});

test('a patch with very many edits is written as a replacement of the whole file, the same way on every machine', () => {
  const lines = (prefix) => `${Array.from({ length: 30_000 }, (_, index) => `${prefix}${index}`).join('\n')}\n`;
  const baseline = [...baselineParts(), part('definition/big.tmdl', lines('old '))];
  const proposed = [...proposedParts(), part('definition/big.tmdl', lines('new '))];
  const first = buildBundle(input({ baseline, proposed }));
  const patch = textOf(entriesOf(first), 'patch/changes.patch');
  assert.match(patch, /diff --git a\/definition\/big\.tmdl b\/definition\/big\.tmdl\n--- a\/definition\/big\.tmdl\n\+\+\+ b\/definition\/big\.tmdl\n@@ -1,30000 \+1,30000 @@\n-old 0\n/);
  assert.equal(sha(buildBundle(input({ baseline, proposed })).bytes), sha(first.bytes));
});

test('git applies the patch to the baseline and the result is the proposed model, byte for byte', { skip: !git }, () => {
  const baseline = [...baselineParts(), part('definition/gone.tmdl', 'one\ntwo\n'), part('definition/crlf.tmdl', 'a\r\nb\r\nc\r\n'), part('definition/noeol.tmdl', 'x\ny'), part('definition/tables/Año q.tmdl', 'a\nb\n'), part('definition/lots.tmdl', `${Array.from({ length: 50 }, (_, index) => `l${index}`).join('\n')}\n`)];
  const proposed = [
    ...proposedParts(), part('definition/new.tmdl', 'first\nsecond'), part('definition/empty.tmdl', ''),
    part('definition/crlf.tmdl', 'a\r\nB\r\nc\r\nd\r\n'), part('definition/noeol.tmdl', 'x\ny\nz'), part('definition/tables/Año q.tmdl', 'a\nc\n'),
    part('definition/lots.tmdl', `${Array.from({ length: 50 }, (_, index) => (index === 3 ? 'changed' : index === 40 ? 'also changed' : `l${index}`)).join('\n')}\n`),
  ];
  const patch = Buffer.from(entriesOf(buildBundle(input({ baseline, proposed })))['patch/changes.patch']);
  const work = mkdtempSync(join(tmpdir(), 'smc-bundle-'));
  try {
    for (const file of baseline) {
      mkdirSync(dirname(join(work, 'model', file.path)), { recursive: true });
      writeFileSync(join(work, 'model', file.path), Buffer.from(file.payload, 'base64'));
    }
    writeFileSync(join(work, 'changes.patch'), patch);
    const run = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.quotepath=false', 'apply', '--whitespace=nowarn', join(work, 'changes.patch')], { cwd: join(work, 'model'), encoding: 'utf8' });
    assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
    const found = new Map();
    const walk = (dir, prefix) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full, `${prefix}${name}/`);
        else found.set(`${prefix}${name}`, readFileSync(full));
      }
    };
    walk(join(work, 'model'), '');
    assert.deepEqual([...found.keys()].sort(), proposed.map((file) => file.path).sort());
    for (const file of proposed) assert.deepEqual(found.get(file.path), Buffer.from(file.payload, 'base64'), file.path);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('git also applies the whole-file replacement written for very large edits', { skip: !git }, () => {
  const lines = (prefix) => `${Array.from({ length: 30_000 }, (_, index) => `${prefix}${index}`).join('\n')}`;
  const baseline = [...baselineParts(), part('definition/big.tmdl', lines('old '))];
  const proposed = [...proposedParts(), part('definition/big.tmdl', lines('new '))];
  const patch = Buffer.from(entriesOf(buildBundle(input({ baseline, proposed })))['patch/changes.patch']);
  const work = mkdtempSync(join(tmpdir(), 'smc-bundle-'));
  try {
    for (const file of baseline) {
      mkdirSync(dirname(join(work, 'model', file.path)), { recursive: true });
      writeFileSync(join(work, 'model', file.path), Buffer.from(file.payload, 'base64'));
    }
    writeFileSync(join(work, 'changes.patch'), patch);
    const run = spawnSync('git', ['-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', join(work, 'changes.patch')], { cwd: join(work, 'model'), encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(join(work, 'model', 'definition/big.tmdl'), 'utf8'), lines('new '));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('part paths that could write outside a folder, or that no file system can hold, stop the build', () => {
  for (const path of ['../evil.tmdl', 'a/../b.tmdl', '/abs.tmdl', 'a\\b.tmdl', 'C:/x.tmdl', 'a//b.tmdl', './a.tmdl', 'a/./b.tmdl', 'dir/', 'a:b.tmdl', 'q?.tmdl', 'a|b', 'a<b', 'a*b', 'a"b', 'end. ', 'dir./x', 'x\u0000y', '', 'a'.repeat(LIMITS.pathChars + 1), '.gitignore', '.pbi/localSettings.json', 'definition/.DS_Store', 'definition/Thumbs.db']) {
    assert.throws(() => validatePartPath(path), /file name|file without a name|belongs to a person's machine/, JSON.stringify(path));
    assert.throws(() => buildBundle(input({ proposed: [...proposedParts(), part(path, 'x')] })), Error, JSON.stringify(path));
  }
  for (const path of ['.platform', 'definition/tables/Sales.tmdl', 'definition/tables/Business Measures.tmdl', '.pbi/editorSettings.json', 'definition/tables/Año.tmdl', 'Copilot/Instructions/instructions.md']) assert.equal(validatePartPath(path), path);
  assert.throws(() => validatePartPath(5), /without a name/);
});

test('a definition with a bad entry is refused with a message that names the problem and shows no payload', () => {
  const bad = (entry) => ({ proposed: [...proposedParts(), entry] });
  assert.throws(() => buildBundle(input(bad({ path: 'definition/x.tmdl', payload: 'not base64!', payloadType: 'InlineBase64' }))), /content is not valid: definition\/x\.tmdl/);
  assert.throws(() => buildBundle(input(bad({ path: 'definition/x.tmdl', payload: 'abc', payloadType: 'InlineBase64' }))), /content is not valid/);
  assert.throws(() => buildBundle(input(bad({ path: 'definition/x.tmdl', payload: 5, payloadType: 'InlineBase64' }))), /content is not valid/);
  assert.throws(() => buildBundle(input(bad({ path: 'definition/x.tmdl', payload: 'eA==', payloadType: 'Link' }))), /type that a bundle cannot carry/);
  assert.throws(() => buildBundle(input(bad(null))), /not a file/);
  assert.throws(() => buildBundle(input(bad(part('definition/tables/sales.tmdl', 'x')))), /twice/);
  assert.throws(() => buildBundle(input({ proposed: [] })), /proposed model definition has no files/);
  assert.throws(() => buildBundle(input({ baseline: 'x' })), /current model definition has no files/);
  assert.throws(() => buildBundle(input({ baseline: Array.from({ length: LIMITS.parts + 1 }, (_, index) => part(`definition/t${index}.tmdl`, 'x')) })), /more than 5000 files/);
  try {
    buildBundle(input(bad({ path: 'definition/x.tmdl', payload: 'c2VjcmV0IQ==*', payloadType: 'InlineBase64' })));
  } catch (error) {
    assert.ok(!error.message.includes('c2VjcmV0'));
  }
  const accepted = { path: 'definition/y.tmdl', payload: b64('y') };
  assert.doesNotThrow(() => buildBundle(input({ proposed: [...proposedParts(), accepted] })), 'a missing payloadType means inline');
});

test('a definition that is too large for a bundle is refused', () => {
  const big = bytesPart('definition/huge.bin', Buffer.alloc(LIMITS.totalBytes / 2 + 1, 7));
  assert.throws(() => buildBundle(input({ baseline: [...baselineParts(), big, bytesPart('definition/huge2.bin', Buffer.alloc(LIMITS.totalBytes / 2 + 1, 8))] })), /larger than the 48 MB/);
});

test('only safe and reviewed changes with edits can be exported: nothing blocked, nothing empty, nothing unknown', () => {
  const change = (overrides) => ({ ...CHANGES()[0], ...overrides });
  const op = (overrides) => ({ ...CHANGES()[0].ops[0], ...overrides });
  assert.throws(() => buildBundle(input({ changes: [] })), /nothing to export: choose at least one change/);
  assert.throws(() => buildBundle(input({ changes: undefined })), /nothing to export/);
  assert.throws(() => buildBundle(input({ changes: [change({ risk: 'blocked' })] })), /has risk "blocked"/);
  assert.throws(() => buildBundle(input({ changes: [change({ risk: 'none' })] })), /has risk "none"/);
  assert.throws(() => buildBundle(input({ changes: [change({ ops: [op({ risk: 'blocked' })] })] })), /blocked edits are never exported/);
  assert.throws(() => buildBundle(input({ changes: [change({ ops: [op({ risk: undefined })] })] })), /blocked or has no risk/);
  assert.throws(() => buildBundle(input({ changes: [change({ route: 'user-config-x' })] })), /route this version does not know/);
  assert.throws(() => buildBundle(input({ changes: [change({ ops: [] })] })), /has no edits to export/);
  assert.throws(() => buildBundle(input({ changes: [change({ ops: undefined })] })), /has no edits to export/);
  assert.throws(() => buildBundle(input({ changes: [null] })), /change in the bundle is not valid/);
  assert.throws(() => buildBundle(input({ changes: Array.from({ length: LIMITS.changes + 1 }, () => CHANGES()[0]) })), /at most 200 changes/);
  assert.throws(() => buildBundle(input({ changes: [change({ ops: Array.from({ length: LIMITS.opsPerChange + 1 }, () => op({})) })] })), /more than 500 edits/);
  assert.throws(() => buildBundle(input({ skipped: 'nope' })), /list of skipped changes is not valid/);
  assert.doesNotThrow(() => buildBundle(input({ changes: [change({ route: 'user-config', risk: 'review' })] })));
});

test('the model and the time are checked: ids are GUIDs, the name is required, nothing is exported when nothing changed', () => {
  const model = (overrides) => ({ model: { workspaceId: WORKSPACE, modelId: MODEL, displayName: 'Sales', ...overrides } });
  assert.throws(() => buildBundle(input(model({ workspaceId: 'x' }))), /workspace id of the model is not valid/);
  assert.throws(() => buildBundle(input(model({ modelId: '../etc' }))), /id of the model is not valid/);
  assert.throws(() => buildBundle(input(model({ displayName: '  ' }))), /needs the name of the model/);
  assert.throws(() => buildBundle(input({ model: null })), /needs the model it is for/);
  assert.throws(() => buildBundle(input({ now: 'yesterday' })), /time given to the bundle is not valid/);
  assert.throws(() => buildBundle(input({ proposed: baselineParts() })), /nothing to export: the proposed model is identical to the current one/);
  assert.equal(buildBundle(input(model({ workspaceId: WORKSPACE.toUpperCase() }))).manifest.model.workspaceId, WORKSPACE);
});

test('files that belong to a person\'s machine are recognised the same way by the bundle, the scripts and the tool', () => {
  for (const path of ['.gitignore', '.pbi/localSettings.json', '.pbi/cache.abf', 'definition/.gitattributes', 'a/b/.DS_Store', 'THUMBS.DB', '.PBI/LocalSettings.json', 'x/desktop.ini']) assert.equal(isLocalOnly(path), true, path);
  for (const path of ['.platform', '.pbi/editorSettings.json', 'definition/tables/gitignore.tmdl', 'definition/.gitignored/x', 'definition/model.tmdl']) assert.equal(isLocalOnly(path), false, path);
  assert.deepEqual([...LOCAL_ONLY.names].sort(), ['.ds_store', '.gitattributes', '.gitignore', 'desktop.ini', 'thumbs.db']);
  assert.deepEqual([...LOCAL_ONLY.paths], ['.pbi/localsettings.json', '.pbi/cache.abf']);
});

test('the sources of the kit that the bundle ships do not depend on the bundle itself', () => {
  assert.equal(typeof buildBundle, 'function');
  const sourceOfBundle = readFileSync(join(here, '..', 'src', 'core', 'bundle.js'), 'utf8');
  assert.doesNotMatch(sourceOfBundle, /from '(?!node:|\.\/|diff'|fflate')/, 'bundle.js imports only Node.js, diff, fflate and its neighbours');
});
