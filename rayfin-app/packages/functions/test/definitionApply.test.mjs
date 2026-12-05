import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import { gzipSync } from 'node:zlib';
import { Buffer } from 'node:buffer';
import { strToU8, unzipSync, zipSync } from 'fflate';
import * as apply from '../src/core/definition-apply.js';
import { backupToZip, readBackupZip, zipToParts } from '../src/core/backup-zip.js';
import { checkFingerprintSource, rewriteCoreSource } from '../src/core/bundle.js';
import { fingerprintParts } from '../src/core/fingerprint.js';
import { API_HOST, MODEL_ID, OPERATION_HOST, TOKEN, WORKSPACE_ID, cloneParts, createClock, createFakeFabric, fabricStyle, json, makePart, makeParts, partText, startFakeFabricServer, storeAsFabricDoes } from './helpers/fakeFabric.mjs';

const { ApplyError, makeBackup, verifyBackup, packBackup, unpackBackup, backupToParts, backupManifest, verifyPartsAgainstManifest, sanitizeFolderName } = apply;

const SALES = [
  '/// Order lines sold to customers.',
  'table Sales',
  '\tlineageTag: 00000001-0000-4000-8000-000000000000',
  '',
  '\tcolumn Region',
  '\t\tdataType: string',
  '\t\tsummarizeBy: none',
  '\t\tsourceColumn: Region',
  '',
  "\tmeasure 'Total Sales' = SUM(Sales[Amount])",
  '\t\tformatString: #,0',
  '',
].join('\n');
const FILES = {
  '.platform': '{ "metadata": { "type": "SemanticModel", "displayName": "Sales model" } }',
  'definition.pbism': '{ "version": "6.0" }',
  'definition/database.tmdl': 'database\n\tcompatibilityLevel: 1606\n',
  'definition/model.tmdl': 'model Model\n\tculture: en-US\n\nref table Sales\n',
  'definition/tables/Sales.tmdl': SALES,
  'Copilot/Instructions/instructions.md': 'Prefer [Total Sales].\r\n',
};
const BINARY = { path: '.pbi/blob.bin', payload: Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x80, 0xc3, 0x28]).toString('base64'), payloadType: 'InlineBase64' };
const PARTS = [...makeParts(FILES), BINARY];
const INFO = { workspaceId: WORKSPACE_ID, modelId: MODEL_ID, displayName: 'Sales model', reason: 'manual', createdAt: '2026-11-11T10:00:00.000Z' };
const sha = (text) => createHash('sha256').update(text).digest('hex');
const copy = (value) => JSON.parse(JSON.stringify(value));

// ---------------------------------------------------------------------------------------------------------------------------------
// The apply code has to travel: the bundle copies it next to the pipeline tool, with nothing installed

const readSource = (name) => readFileSync(new URL(`../src/core/${name}`, import.meta.url), 'utf8');
const IMPORT_FORMS = [
  /\b(?:import|export)\b[^'"`;]*?\bfrom\s*(['"])([^'"\n]+)\1/g,
  /\bimport\s*(['"])([^'"\n]+)\1/g,
  /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
  /\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
];
const specifiersOf = (source) => IMPORT_FORMS.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[2]));

test('the apply code imports only Node.js itself and its fingerprint neighbour', () => {
  const source = readSource('definition-apply.js');
  const specifiers = specifiersOf(source);
  assert.ok(specifiers.length >= 3);
  assert.ok(specifiers.includes('./fingerprint.js') && specifiers.includes('node:crypto') && specifiers.includes('node:zlib'));
  for (const specifier of specifiers) assert.ok(specifier.startsWith('node:') || specifier === './fingerprint.js', `unexpected import: ${specifier}`);
  assert.doesNotMatch(source, /\bimport\s*\(/);
  assert.doesNotMatch(source, /\brequire\s*\(/);
  assert.doesNotMatch(source, /fflate/i);
});

test('the fingerprint code imports only Node.js itself', () => {
  const source = readSource('fingerprint.js');
  const specifiers = specifiersOf(source);
  assert.ok(specifiers.length >= 1);
  for (const specifier of specifiers) assert.ok(specifier.startsWith('node:'), `unexpected import: ${specifier}`);
  assert.doesNotMatch(source, /\bimport\s*\(/);
});

test('the bundle accepts the real sources of the apply code and the fingerprint code', () => {
  const rewritten = rewriteCoreSource(readSource('definition-apply.js'));
  assert.ok(rewritten.includes("'./fingerprint.mjs'") && !rewritten.includes("'./fingerprint.js'"));
  assert.equal(checkFingerprintSource(readSource('fingerprint.js')), readSource('fingerprint.js'));
});

test('the rewritten apply code runs with nothing but Node.js, which is how a pipeline runs it', async () => {
  const asModule = (source) => `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
  const fingerprint = asModule(readSource('fingerprint.js'));
  const standalone = asModule(rewriteCoreSource(readSource('definition-apply.js')).split("'./fingerprint.mjs'").join(`'${fingerprint}'`));
  const module = await import(standalone);
  const pkg = module.makeBackup(PARTS, INFO);
  assert.equal(pkg.fingerprint, fingerprintParts(PARTS));
  assert.deepEqual(module.backupToParts(module.unpackBackup(module.packBackup(pkg))), backupToParts(makeBackup(PARTS, INFO)));
  assert.equal(typeof module.advanceOperation, 'function');
  assert.equal(module.backupToZip, undefined);
});

test('the ZIP code sits in its own file and is the only part that needs a package', () => {
  const source = readSource('backup-zip.js');
  assert.deepEqual([...new Set(specifiersOf(source))].sort(), ['./definition-apply.js', 'fflate']);
  assert.equal(apply.backupToZip, undefined);
  assert.equal(apply.zipToParts, undefined);
  assert.equal(apply.readBackupZip, undefined);
  assert.deepEqual(apply.LIMITS, { maxParts: 5000, maxTotalBytes: 128 * 1024 * 1024, maxZipBytes: 200_000_000 });
  assert.ok(Object.isFrozen(apply.LIMITS));
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Backup packages

test('a backup holds the parts as they are, sorted, with a checksum for each and a fingerprint of the whole', () => {
  const pkg = makeBackup(PARTS, INFO);
  assert.equal(pkg.version, 1);
  assert.equal(pkg.kind, 'semantic-model-definition-backup');
  assert.equal(pkg.tool, 'semantic-model-checklist');
  assert.deepEqual(pkg.model, { workspaceId: WORKSPACE_ID, modelId: MODEL_ID, displayName: 'Sales model' });
  assert.equal(pkg.createdAt, '2026-11-11T10:00:00.000Z');
  assert.equal(pkg.reason, 'manual');
  assert.equal(pkg.partCount, PARTS.length);
  assert.equal(pkg.fingerprint, fingerprintParts(PARTS));
  assert.deepEqual(pkg.parts.map((part) => part.path), PARTS.map((part) => part.path).sort());
  for (const part of pkg.parts) {
    const original = PARTS.find((candidate) => candidate.path === part.path);
    assert.equal(part.payload, original.payload);
    assert.equal(part.payloadType, 'InlineBase64');
    assert.equal(part.sha256, sha(Buffer.from(original.payload, 'base64')));
    assert.equal(part.bytes, Buffer.from(original.payload, 'base64').length);
  }
  assert.equal(pkg.bytes, pkg.parts.reduce((sum, part) => sum + part.bytes, 0));
});

test('the same definition in any order and any time gives the same backup', () => {
  const a = makeBackup(PARTS, INFO);
  const b = makeBackup([...PARTS].reverse(), INFO);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(packBackup(a), packBackup(b));
  assert.equal(makeBackup(PARTS, { ...INFO, workspaceId: WORKSPACE_ID.toUpperCase() }).model.workspaceId, WORKSPACE_ID);
});

for (const [name, mutate, pattern] of [
  ['an identifier that is not a GUID', (info) => ({ ...info, workspaceId: 'workspace' }), /not a valid identifier/],
  ['a model identifier that is not a GUID', (info) => ({ ...info, modelId: '../x' }), /not a valid identifier/],
  ['a reason with capitals', (info) => ({ ...info, reason: 'Manual' }), /reason/],
  ['an empty reason', (info) => ({ ...info, reason: '' }), /reason/],
  ['a reason that is too long', (info) => ({ ...info, reason: 'a'.repeat(40) }), /reason/],
  ['a time that is not a date', (info) => ({ ...info, createdAt: 'yesterday' }), /time/],
  ['no time', (info) => ({ ...info, createdAt: undefined }), /time/],
]) {
  test(`a backup is refused for ${name}`, () => {
    assert.throws(() => makeBackup(PARTS, mutate(INFO)), (error) => error instanceof ApplyError && error.code === 'invalid_input' && pattern.test(error.message));
  });
}

for (const [name, parts, code] of [
  ['no parts', [], 'invalid_input'],
  ['parts that are not a list', 'nope', 'invalid_input'],
  ['a part that is not an object', [null], 'invalid_input'],
  ['an unsafe path', [makePart('../x.tmdl', 'x')], 'unsafe_path'],
  ['a path with a backslash', [{ ...makePart('a', 'x'), path: 'definition\\a.tmdl' }], 'unsafe_path'],
  ['an absolute path', [{ ...makePart('a', 'x'), path: '/etc/passwd' }], 'unsafe_path'],
  ['a drive letter', [{ ...makePart('a', 'x'), path: 'C:/x' }], 'unsafe_path'],
  ['an empty segment', [{ ...makePart('a', 'x'), path: 'definition//a.tmdl' }], 'unsafe_path'],
  ['a dot segment', [{ ...makePart('a', 'x'), path: 'definition/./a.tmdl' }], 'unsafe_path'],
  ['a control character', [{ ...makePart('a', 'x'), path: 'a\u0000b' }], 'unsafe_path'],
  ['a very long path', [{ ...makePart('a', 'x'), path: `a/${'b'.repeat(400)}` }], 'unsafe_path'],
  ['the same path twice', [makePart('a.tmdl', 'x'), makePart('A.TMDL', 'y')], 'invalid_input'],
  ['a part of another kind', [{ ...makePart('a', 'x'), payloadType: 'Reference' }], 'unsupported'],
  ['content that is not base64', [{ ...makePart('a', 'x'), payload: 'not base64!' }], 'invalid_input'],
  ['content in another base64 form', [{ ...makePart('a', 'x'), payload: Buffer.from('xy').toString('base64').replace(/=+$/, '') }], 'invalid_input'],
]) {
  test(`a backup is refused for ${name}`, () => {
    assert.throws(() => makeBackup(parts, INFO), (error) => error instanceof ApplyError && error.code === code);
  });
}

test('a definition with too many parts is refused', () => {
  const many = Array.from({ length: 5001 }, (_, index) => makePart(`definition/tables/T${index}.tmdl`, 'x'));
  assert.throws(() => makeBackup(many, INFO), (error) => error.code === 'too_large');
});

test('the display name of a backup is cleaned of control characters and cut', () => {
  assert.equal(makeBackup(PARTS, { ...INFO, displayName: 'Sales\nmodel\u0000' }).model.displayName, 'Sales model');
  assert.equal(makeBackup(PARTS, { ...INFO, displayName: 'x'.repeat(500) }).model.displayName.length, 256);
});

test('a backup that was not touched verifies', () => {
  const pkg = makeBackup(PARTS, INFO);
  assert.deepEqual(verifyBackup(pkg), { ok: true, problems: [], fingerprint: pkg.fingerprint });
});

const TAMPERINGS = [
  ['changed content', (pkg) => { pkg.parts[0].payload = Buffer.from('tampered').toString('base64'); }, /checksum|size/],
  ['a changed checksum', (pkg) => { pkg.parts[0].sha256 = sha('x'); }, /checksum/],
  ['a malformed checksum', (pkg) => { pkg.parts[0].sha256 = 'abc'; }, /checksum/],
  ['a changed size', (pkg) => { pkg.parts[0].bytes += 1; }, /size/],
  ['a changed part count', (pkg) => { pkg.partCount += 1; }, /number of parts/],
  ['a changed total size', (pkg) => { pkg.bytes += 1; }, /total size/],
  ['a changed fingerprint', (pkg) => { pkg.fingerprint = sha('other'); }, /fingerprint/],
  ['another version', (pkg) => { pkg.version = 2; }, /version/],
  ['another kind of file', (pkg) => { pkg.kind = 'report'; }, /not a backup made by this tool/],
  ['another tool', (pkg) => { pkg.tool = 'other'; }, /not a backup made by this tool/],
  ['an invalid reason', (pkg) => { pkg.reason = 'Because'; }, /why it was made/],
  ['an invalid time', (pkg) => { pkg.createdAt = 'soon'; }, /when it was made/],
  ['a model that is not identified', (pkg) => { pkg.model = { workspaceId: 'x' }; }, /which model/],
  ['no model', (pkg) => { delete pkg.model; }, /which model/],
  ['no parts', (pkg) => { pkg.parts = []; }, /no parts/],
  ['parts that are not a list', (pkg) => { pkg.parts = {}; }, /no parts/],
  ['a part that is not an object', (pkg) => { pkg.parts.push(null); }, /unsafe file path/],
  ['a path that climbs out of the folder', (pkg) => { pkg.parts[0].path = '../evil'; }, /unsafe file path/],
  ['a path with a backslash', (pkg) => { pkg.parts[0].path = 'a\\b'; }, /unsafe file path/],
  ['a path that appears twice', (pkg) => { pkg.parts[1].path = pkg.parts[0].path; }, /twice/],
  ['another kind of content', (pkg) => { pkg.parts[0].payloadType = 'Reference'; }, /unreadable/],
  ['content that is not base64', (pkg) => { pkg.parts[0].payload = '***'; }, /unreadable/],
];
for (const [name, tamper, expected] of TAMPERINGS) {
  test(`a backup with ${name} does not verify, cannot be packed and cannot be used`, () => {
    const pkg = copy(makeBackup(PARTS, INFO));
    tamper(pkg);
    const result = verifyBackup(pkg);
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), expected);
    assert.throws(() => packBackup(pkg), (error) => error instanceof ApplyError && error.code === 'tampered' && /^The backup cannot be used: /.test(error.message));
    assert.throws(() => backupToParts(pkg), (error) => error.code === 'tampered');
    assert.throws(() => backupManifest(pkg), (error) => error.code === 'tampered');
    assert.throws(() => backupToZip(pkg), (error) => error.code === 'tampered');
  });
}

test('a value that is not a backup package does not verify', () => {
  for (const value of [null, undefined, 'text', 5, [], {}]) assert.equal(verifyBackup(value).ok, false);
});

test('the problems of a bad backup are bounded', () => {
  const pkg = copy(makeBackup(PARTS, INFO));
  for (const part of pkg.parts) part.sha256 = sha('x');
  pkg.parts.push(...Array.from({ length: 60 }, (_, index) => ({ path: `../${index}`, payload: '', payloadType: 'InlineBase64', sha256: sha(''), bytes: 0 })));
  const result = verifyBackup(pkg);
  assert.equal(result.ok, false);
  assert.ok(result.problems.length <= 20);
});

test('a packed backup unpacks to exactly the same package and the same bytes', () => {
  const pkg = makeBackup(PARTS, INFO);
  const text = packBackup(pkg);
  assert.equal(typeof text, 'string');
  assert.match(text, /^[A-Za-z0-9+/]+=*$/);
  const back = unpackBackup(text);
  assert.deepEqual(back, pkg);
  const parts = backupToParts(back);
  assert.deepEqual(parts, [...PARTS].sort((a, b) => (a.path < b.path ? -1 : 1)));
  assert.equal(partText(parts, 'definition/tables/Sales.tmdl'), SALES);
  assert.equal(partText(parts, 'Copilot/Instructions/instructions.md'), 'Prefer [Total Sales].\r\n');
  assert.deepEqual(Buffer.from(parts.find((part) => part.path === BINARY.path).payload, 'base64'), Buffer.from(BINARY.payload, 'base64'));
  assert.equal(fingerprintParts(parts), fingerprintParts(PARTS));
});

const packedWith = (value) => gzipSync(Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8')).toString('base64');

for (const [name, text] of [
  ['nothing', ''],
  ['a value that is not text', 5],
  ['text that is not a gzip', Buffer.from('plain text, not compressed').toString('base64')],
  ['random characters', '!!! not base64 !!!'],
  ['a gzip of something that is not JSON', packedWith('not json at all')],
  ['a gzip of JSON of the wrong shape', packedWith({ version: 1, parts: 'x' })],
  ['a gzip of an array', packedWith([1, 2, 3])],
  ['a truncated backup', packBackup(makeBackup(PARTS, INFO)).slice(0, 60)],
]) {
  test(`unpacking ${name} is refused with a plain message`, () => {
    assert.throws(() => unpackBackup(text), (error) => error instanceof ApplyError && error.code === 'tampered' && /^The backup cannot be used: /.test(error.message) && !/at |Error:|SyntaxError/.test(error.message));
  });
}

test('unpacking refuses a backup that was changed after it was packed', () => {
  const pkg = copy(makeBackup(PARTS, INFO));
  pkg.parts[0].payload = Buffer.from('changed').toString('base64');
  assert.throws(() => unpackBackup(packedWith(pkg)), (error) => error.code === 'tampered' && /checksum|size/.test(error.message));
  const other = copy(makeBackup(PARTS, INFO));
  other.fingerprint = sha('x');
  assert.throws(() => unpackBackup(packedWith(other)), (error) => /fingerprint/.test(error.message));
});

test('unpacking refuses a package that expands to far more than a backup can hold', () => {
  const bomb = gzipSync(Buffer.alloc(201_000_000), { level: 1 }).toString('base64');
  assert.ok(bomb.length < 2_000_000);
  assert.throws(() => unpackBackup(bomb), (error) => error.code === 'tampered' && /damaged/.test(error.message));
});

test('the manifest of a backup lists the files and their checksums but not their content', () => {
  const pkg = makeBackup(PARTS, INFO);
  const manifest = backupManifest(pkg);
  assert.equal(manifest.kind, 'semantic-model-backup-manifest');
  assert.equal(manifest.folder, 'Sales model.SemanticModel');
  assert.equal(manifest.fingerprint, pkg.fingerprint);
  assert.equal(manifest.partCount, PARTS.length);
  assert.deepEqual(manifest.parts, pkg.parts.map((part) => ({ path: part.path, sha256: part.sha256, bytes: part.bytes })));
  assert.doesNotMatch(JSON.stringify(manifest), /payload/);
  assert.deepEqual(verifyPartsAgainstManifest(PARTS, manifest), { ok: true, problems: [] });
});

for (const [name, mutateParts, mutateManifest, expected] of [
  ['a changed file', (parts) => parts.map((part) => (part.path === '.platform' ? makePart('.platform', '{}') : part)), (m) => m, /\.platform does not match/],
  ['an extra file', (parts) => [...parts, makePart('definition/extra.tmdl', 'x')], (m) => m, /extra\.tmdl is not in the manifest/],
  ['a missing file', (parts) => parts.filter((part) => part.path !== '.platform'), (m) => m, /\.platform is missing/],
  ['another fingerprint', (parts) => parts, (m) => ({ ...m, fingerprint: sha('x') }), /fingerprint/],
  ['a manifest of another kind', (parts) => parts, (m) => ({ ...m, kind: 'x' }), /manifest is not valid/],
  ['no manifest', (parts) => parts, () => null, /manifest is not valid/],
  ['an unsafe file', (parts) => [...parts, { ...makePart('a', 'x'), path: '../x' }], (m) => m, /unsafe/],
]) {
  test(`checking files against a manifest finds ${name}`, () => {
    const result = verifyPartsAgainstManifest(mutateParts(cloneParts(PARTS)), mutateManifest(backupManifest(makeBackup(PARTS, INFO))));
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), expected);
  });
}

for (const [name, expected] of [
  ['Sales model', 'Sales model'], ['Sales/2024: "final"?', 'Sales_2024_ _final__'], ['..', 'SemanticModel'], ['.', 'SemanticModel'], ['', 'SemanticModel'],
  [undefined, 'SemanticModel'], ['   ', 'SemanticModel'], ['Ventes été', 'Ventes été'], ['model.', 'model'], ['a  b', 'a b'], ['x'.repeat(300), 'x'.repeat(100)], ['…', '_'], ['CON', 'CON'],
]) {
  test(`the folder name of ${JSON.stringify(name)} is ${JSON.stringify(expected)}`, () => {
    assert.equal(sanitizeFolderName(name), expected);
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// ZIP files (backup-zip.js)

test('a backup in a ZIP has the layout of a Power BI project and comes back byte for byte', () => {
  const pkg = makeBackup(PARTS, INFO);
  const bytes = backupToZip(pkg);
  assert.ok(bytes instanceof Uint8Array);
  const entries = Object.keys(unzipSync(bytes)).sort();
  assert.deepEqual(entries, ['manifest.json', ...pkg.parts.map((part) => `Sales model.SemanticModel/${part.path}`)].sort());
  const { parts, manifest, displayName } = readBackupZip(bytes);
  assert.deepEqual(parts, backupToParts(pkg));
  assert.equal(displayName, 'Sales model');
  assert.deepEqual(manifest, backupManifest(pkg));
  assert.deepEqual(zipToParts(bytes), backupToParts(pkg));
  assert.deepEqual(Buffer.from(parts.find((part) => part.path === BINARY.path).payload, 'base64'), Buffer.from(BINARY.payload, 'base64'));
  assert.equal(fingerprintParts(parts), pkg.fingerprint);
});

test('the same backup always gives the same ZIP', () => {
  assert.deepEqual(backupToZip(makeBackup(PARTS, INFO)), backupToZip(makeBackup([...PARTS].reverse(), INFO)));
});

test('the folder of a ZIP is named after the model in a way that is safe on every system', () => {
  for (const [displayName, folder] of [['../evil', '.._evil.SemanticModel'], ['A/B\\C', 'A_B_C.SemanticModel'], ['', 'SemanticModel.SemanticModel']]) {
    const names = Object.keys(unzipSync(backupToZip(makeBackup(PARTS, { ...INFO, displayName })))).filter((name) => name !== 'manifest.json');
    assert.ok(names.every((name) => name.startsWith(`${folder}/`)), `${displayName}: ${names[0]}`);
  }
});

const GOOD_ZIP = () => {
  const pkg = makeBackup(PARTS, INFO);
  return { pkg, entries: unzipSync(backupToZip(pkg)) };
};
const zipOf = (entries) => zipSync(entries, { level: 1 });
const manifestOf = (entries) => JSON.parse(Buffer.from(entries['manifest.json']).toString('utf8'));

for (const [name, build, expected] of [
  ['content that was changed', () => { const { entries } = GOOD_ZIP(); entries['Sales model.SemanticModel/definition.pbism'] = strToU8('{ "version": "4.2" }'); return entries; }, /does not match the manifest/],
  ['a file that was added', () => { const { entries } = GOOD_ZIP(); entries['Sales model.SemanticModel/definition/extra.tmdl'] = strToU8('x'); return entries; }, /not in the manifest/],
  ['a file that was removed', () => { const { entries } = GOOD_ZIP(); delete entries['Sales model.SemanticModel/definition.pbism']; return entries; }, /missing/],
  ['a file outside the model folder', () => { const { entries } = GOOD_ZIP(); entries['evil.txt'] = strToU8('x'); return entries; }, /outside the model folder/],
  ['a file in another folder', () => { const { entries } = GOOD_ZIP(); entries['Other.SemanticModel/x'] = strToU8('x'); return entries; }, /outside the model folder/],
  ['a path that climbs out of the folder', () => { const { entries } = GOOD_ZIP(); entries['Sales model.SemanticModel/../evil.txt'] = strToU8('x'); return entries; }, /unsafe file path/],
  ['a backslash in a path', () => { const { entries } = GOOD_ZIP(); entries['Sales model.SemanticModel/a\\b'] = strToU8('x'); return entries; }, /unsafe file path/],
  ['no manifest', () => { const { entries } = GOOD_ZIP(); delete entries['manifest.json']; return entries; }, /no manifest\.json/],
  ['a manifest that is not JSON', () => { const { entries } = GOOD_ZIP(); entries['manifest.json'] = strToU8('{{{'); return entries; }, /manifest is damaged/],
  ['a manifest without a folder', () => { const { entries } = GOOD_ZIP(); entries['manifest.json'] = strToU8(JSON.stringify({ ...manifestOf(entries), folder: undefined })); return entries; }, /names no model folder/],
  ['a manifest with a folder that climbs', () => { const { entries } = GOOD_ZIP(); entries['manifest.json'] = strToU8(JSON.stringify({ ...manifestOf(entries), folder: '../x.SemanticModel' })); return entries; }, /names no model folder/],
  ['a manifest with another fingerprint', () => { const { entries } = GOOD_ZIP(); entries['manifest.json'] = strToU8(JSON.stringify({ ...manifestOf(entries), fingerprint: sha('x') })); return entries; }, /fingerprint/],
]) {
  test(`a ZIP with ${name} is refused`, () => {
    assert.throws(() => readBackupZip(zipOf(build())), (error) => error instanceof ApplyError && error.code === 'tampered' && expected.test(error.message) && !/at |Error:/.test(error.message));
  });
}

test('bytes that are not a ZIP, an empty ZIP and a damaged ZIP are refused with a plain message', () => {
  const good = backupToZip(makeBackup(PARTS, INFO));
  for (const bytes of [new Uint8Array(0), strToU8('not a zip at all'), good.slice(0, 40), good.slice(0, good.length - 30), null, 'text']) {
    assert.throws(() => readBackupZip(bytes), (error) => error instanceof ApplyError && error.code === 'tampered' && /^The ZIP cannot be used: /.test(error.message));
  }
});

test('a ZIP that expands to far more than a backup can hold is refused before it is expanded', () => {
  const bomb = zipSync({ 'manifest.json': strToU8('{}'), 'Sales model.SemanticModel/big.bin': new Uint8Array(129 * 1024 * 1024) }, { level: 1 });
  assert.ok(bomb.length < 2_000_000);
  assert.throws(() => readBackupZip(bomb), (error) => error.code === 'tampered' && /too large/.test(error.message));
});

test('a ZIP with far too many files is refused', () => {
  const entries = { 'manifest.json': strToU8('{}') };
  for (let index = 0; index < 5003; index += 1) entries[`Sales model.SemanticModel/f${index}`] = new Uint8Array(0);
  assert.throws(() => readBackupZip(zipOf(entries)), (error) => error.code === 'tampered' && /too large/.test(error.message));
});

test('a ZIP made by another tool in the same layout is read when its manifest is right', () => {
  const pkg = makeBackup(PARTS, INFO);
  const entries = {};
  for (const part of pkg.parts) entries[`Sales model.SemanticModel/${part.path}`] = [new Uint8Array(Buffer.from(part.payload, 'base64')), { level: 9, mtime: new Date('2001-01-01T00:00:00Z') }];
  entries['manifest.json'] = strToU8(JSON.stringify(backupManifest(pkg)));
  entries['Sales model.SemanticModel/'] = new Uint8Array(0);
  assert.deepEqual(readBackupZip(zipSync(entries)).parts, backupToParts(pkg));
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Parts and files

test('text becomes a part and comes back unchanged: a BOM, line endings and non-ASCII text are kept', () => {
  for (const text of ['', 'plain', '\uFEFFwith a byte order mark', 'a\r\nb\r\n', 'é€😀\ttab', 'trailing   \n\n']) {
    const part = apply.partFromText('definition/x.tmdl', text);
    assert.deepEqual(Object.keys(part).sort(), ['path', 'payload', 'payloadType']);
    assert.equal(part.payloadType, 'InlineBase64');
    assert.deepEqual(Buffer.from(part.payload, 'base64'), Buffer.from(text, 'utf8'));
  }
});

test('a part is refused for an unsafe path', () => {
  for (const path of ['../x', '/x', 'a\\b', 'a//b', '', 'C:/x', 'a/./b', 'a/../b', undefined, 5]) {
    assert.throws(() => apply.partFromText(path, 'x'), (error) => error instanceof ApplyError && error.code === 'unsafe_path', String(path));
  }
});

test('the paths of a model definition are safe and nothing that can leave a folder is', () => {
  for (const path of ['.platform', 'definition.pbism', 'definition/tables/Sales.tmdl', 'definition/tables/Ventes été.tmdl', 'Copilot/Instructions/instructions.md', '.pbi/editorSettings.json', 'definition/tables/A B (1).tmdl', 'x'.repeat(400)]) {
    assert.equal(apply.isSafePartPath(path), true, path);
  }
  for (const path of ['', '.', '..', '../a', 'a/..', 'a/../b', '/a', 'a//b', 'a/', 'a\\b', 'C:\\x', 'a:b', 'a\nb', 'a\u007fb', 'x'.repeat(401), null, undefined, 7, {}]) {
    assert.equal(apply.isSafePartPath(path), false, String(path));
  }
});

test('normalizing parts returns clean copies and leaves the input alone', () => {
  const input = [{ ...makePart('a.tmdl', 'x'), sha256: 'extra', note: 'dropped' }];
  const before = JSON.stringify(input);
  const clean = apply.normalizeParts(input);
  assert.deepEqual(clean, [makePart('a.tmdl', 'x')]);
  assert.notEqual(clean[0], input[0]);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(apply.normalizeParts([], { allowEmpty: true }), []);
  assert.throws(() => apply.normalizeParts([]), (error) => error.code === 'invalid_input');
});

test('files and parts convert both ways and every file that did not change keeps its exact bytes, binary ones included', () => {
  const files = apply.partsToFiles(PARTS);
  assert.ok(files instanceof Map);
  assert.equal(files.size, PARTS.length);
  assert.equal(files.get('definition/tables/Sales.tmdl'), SALES);
  assert.deepEqual(apply.filesToParts(files, PARTS), PARTS);
  const edited = new Map(files).set('definition/tables/Sales.tmdl', `${SALES}\n// edit\n`);
  const next = apply.filesToParts(edited, PARTS);
  assert.deepEqual(next.map((part) => part.path), PARTS.map((part) => part.path));
  assert.deepEqual(apply.changedPartPaths(PARTS, next), ['definition/tables/Sales.tmdl']);
  assert.deepEqual(next.find((part) => part.path === BINARY.path), BINARY);
  assert.equal(partText(next, 'definition/tables/Sales.tmdl'), `${SALES}\n// edit\n`);
});

test('files that are not in the map are left out and new files are added at the end in order', () => {
  const files = new Map([['definition/tables/Zed.tmdl', 'table Zed\n'], ['definition/tables/Alpha.tmdl', 'table Alpha\n'], ['definition.pbism', FILES['definition.pbism']]]);
  assert.deepEqual(apply.filesToParts(files, PARTS).map((part) => part.path), ['definition.pbism', 'definition/tables/Alpha.tmdl', 'definition/tables/Zed.tmdl']);
});

for (const [name, call, code] of [
  ['files that are not a map', () => apply.filesToParts({}, PARTS), 'invalid_input'],
  ['a file that is not text', () => apply.filesToParts(new Map([['.platform', 5]]), PARTS), 'invalid_input'],
  ['a new file that is not text', () => apply.filesToParts(new Map([['new.tmdl', null]]), PARTS), 'invalid_input'],
  ['a new file with an unsafe path', () => apply.filesToParts(new Map([['../x', 'x']]), PARTS), 'unsafe_path'],
  ['an original that is not valid', () => apply.filesToParts(new Map(), [{ path: 'a', payload: '!!', payloadType: 'InlineBase64' }]), 'invalid_input'],
]) {
  test(`turning files into parts is refused for ${name}`, () => {
    assert.throws(call, (error) => error instanceof ApplyError && error.code === code);
  });
}

test('the changed paths are the files that differ, appeared or disappeared, sorted', () => {
  const after = [...cloneParts(PARTS).filter((part) => part.path !== '.platform').map((part) => (part.path === 'definition.pbism' ? makePart(part.path, '{ "version": "4.2" }') : part)), makePart('definition/new.tmdl', 'x')];
  assert.deepEqual(apply.changedPartPaths(PARTS, after), ['.platform', 'definition.pbism', 'definition/new.tmdl']);
  assert.deepEqual(apply.changedPartPaths(PARTS, [...PARTS].reverse()), []);
  assert.deepEqual(apply.changedPartPaths([], PARTS), PARTS.map((part) => part.path).sort());
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Talking to Fabric

const harness = (options = {}) => {
  const clock = createClock();
  const events = [];
  const fake = createFakeFabric({ parts: PARTS, events, ...options });
  return { clock, events, fake, ctx: { token: TOKEN, fetch: fake.fetch, sleep: clock.sleep, now: clock.now } };
};
const TRUSTED_TEST_HOSTS = [API_HOST, OPERATION_HOST];
const assertOnlyFabricHeardFromUs = (fake) => {
  for (const call of fake.calls) {
    assert.ok(TRUSTED_TEST_HOSTS.includes(call.host), `a request went to ${call.host}`);
    assert.equal(call.authorization, `Bearer ${TOKEN}`);
    assert.equal(call.redirect, 'manual');
  }
};
const isPlain = (message) => !/https?:\/\/|\bat \S+:\d+|Bearer|eyJ|ApplyError|TypeError|undefined|\[object/.test(message) && !message.includes(TOKEN) && !/[\u0000-\u001f]/.test(message);
const failsWith = (promise, code, pattern) => assert.rejects(promise, (error) => {
  assert.ok(error instanceof ApplyError, `not an ApplyError: ${error}`);
  assert.equal(error.code, code, error.message);
  if (pattern) assert.match(error.message, pattern);
  assert.ok(isPlain(error.message), `not plain: ${error.message}`);
  return true;
});
const intercept = (inner, hook) => async (url, init = {}) => {
  const outcome = await hook(String(url), init, inner);
  return outcome === undefined ? inner(url, init) : outcome;
};
const isUpdate = (url, init) => (init.method ?? 'GET') === 'POST' && new URL(url).pathname.endsWith('/updateDefinition');
const isRead = (url, init) => (init.method ?? 'GET') === 'POST' && new URL(url).pathname.endsWith('/getDefinition');
const withHeader = (response, name, value) => {
  const headers = new Headers(response.headers);
  if (value === null) headers.delete(name);
  else headers.set(name, value);
  return new Response(null, { status: response.status, headers });
};
const readsWith = (fake, rewrite) => intercept(fake.fetch, async (url, init, inner) => (isRead(url, init) ? rewrite(await inner(url, init)) : undefined));
const GOOD_OPERATION_ID = '00000000-0000-4000-8000-000000000001';

test('the definition is read through the long-running operation and its result, polling every second, not every twenty', async () => {
  const { fake, ctx, clock } = harness();
  const started = clock.time;
  assert.deepEqual(await apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID), PARTS);
  const [first, ...rest] = fake.calls;
  assert.equal(first.method, 'POST');
  assert.equal(first.url, `https://${API_HOST}/v1/workspaces/${WORKSPACE_ID}/semanticModels/${MODEL_ID}/getDefinition?format=TMDL`);
  assert.equal(first.body, undefined);
  assert.deepEqual(rest.map((call) => `${call.method} ${call.host}${call.pathname.replace(/[0-9a-f-]{36}/, '<id>')}`), [
    `GET ${OPERATION_HOST}/v1/operations/<id>`, `GET ${OPERATION_HOST}/v1/operations/<id>`, `GET ${OPERATION_HOST}/v1/operations/<id>/result`,
  ]);
  assert.equal(clock.time - started, 2000);
  assertOnlyFabricHeardFromUs(fake);
});

test('a definition that Fabric returns at once, or inside the finished operation, needs no further request', async () => {
  const immediate = harness({ readMode: 'immediate' });
  assert.deepEqual(await apply.getDefinition(immediate.ctx, WORKSPACE_ID, MODEL_ID), PARTS);
  assert.equal(immediate.fake.calls.length, 1);
  const inline = harness({ readMode: 'lro-inline' });
  assert.deepEqual(await apply.getDefinition(inline.ctx, WORKSPACE_ID, MODEL_ID), PARTS);
  assert.equal(inline.fake.counts.result, 0);
  assertOnlyFabricHeardFromUs(inline.fake);
});

test('identifiers are cleaned before they go into an address', async () => {
  const { fake, ctx } = harness({ readMode: 'immediate' });
  await apply.getDefinition(ctx, ` ${WORKSPACE_ID.toUpperCase()} `, MODEL_ID.toUpperCase());
  assert.equal(fake.calls[0].pathname, `/v1/workspaces/${WORKSPACE_ID}/semanticModels/${MODEL_ID}/getDefinition`);
});

for (const [name, workspaceId, modelId] of [
  ['an empty workspace', '', MODEL_ID],
  ['a workspace that is not a GUID', 'workspace', MODEL_ID],
  ['a workspace with a path in it', `${WORKSPACE_ID}/../x`, MODEL_ID],
  ['a workspace with a query in it', `${WORKSPACE_ID}?x=1`, MODEL_ID],
  ['a workspace that is too short', WORKSPACE_ID.slice(1), MODEL_ID],
  ['no workspace', undefined, MODEL_ID],
  ['a number as workspace', 5, MODEL_ID],
  ['a model that is not a GUID', WORKSPACE_ID, '../../admin'],
  ['no model', WORKSPACE_ID, null],
  ['an object as model', WORKSPACE_ID, {}],
]) {
  test(`reading, updating and following are refused before any request for ${name}`, async () => {
    const { fake, ctx } = harness();
    await failsWith(apply.getDefinition(ctx, workspaceId, modelId), 'invalid_input', /not a valid identifier/);
    await failsWith(apply.updateDefinition(ctx, workspaceId, modelId, PARTS), 'invalid_input', /not a valid identifier/);
    assert.equal(fake.calls.length, 0);
  });
}

for (const [name, token] of [
  ['no token', undefined], ['an empty token', ''], ['a token that is too short', 'short'], ['a token with a space', 'token with a space 1234'],
  ['a token with a line break', 'token\nwith-a-break-123'], ['a token with a non-ASCII character', 'token-é-0123456789'], ['a token that is far too long', 'x'.repeat(9000)], ['a number as token', 123456789],
]) {
  test(`no request is made with ${name}`, async () => {
    const { fake, ctx } = harness();
    await failsWith(apply.getDefinition({ ...ctx, token }, WORKSPACE_ID, MODEL_ID), 'unauthorized', /Sign in again/);
    await failsWith(apply.updateDefinition({ ...ctx, token }, WORKSPACE_ID, MODEL_ID, PARTS), 'unauthorized', /Sign in again/);
    await failsWith(apply.pollOperation({ ...ctx, token }, `https://${OPERATION_HOST}/v1/operations/${GOOD_OPERATION_ID}`), 'unauthorized', /Sign in again/);
    assert.equal(fake.calls.length, 0);
  });
}

for (const [status, headers, body, code, message, transient] of [
  [401, {}, { errorCode: 'Unauthorized', message: 'The token is not valid.' }, 'unauthorized', /Sign in again/, false],
  [403, {}, { errorCode: 'Forbidden', message: 'No.' }, 'forbidden', /Read and Write permission are needed/, false],
  [404, {}, { errorCode: 'ItemNotFound', message: 'Gone.' }, 'not_found', /not found, or it is not visible/, false],
  [409, {}, { errorCode: 'Conflict', message: 'Busy.' }, 'conflict', /busy with another change/, true],
  [429, { 'retry-after': '120' }, { errorCode: 'TooManyRequests', message: 'Slow down.' }, 'throttled', /Try again in 120 seconds/, true],
  [500, {}, { errorCode: 'Internal', message: 'Oops.' }, 'server', /HTTP 500/, true],
  [503, {}, undefined, 'server', /HTTP 503/, true],
  [400, {}, { errorCode: 'InvalidRequest', message: 'The request is bad.' }, 'rejected', /request to read the definition \(HTTP 400\): InvalidRequest: The request is bad\.$/, false],
  [418, {}, 'not json', 'rejected', /request to read the definition \(HTTP 418\)\.$/, false],
  [302, { location: 'https://evil.example.com/' }, undefined, 'protocol', /somewhere unexpected/, false],
]) {
  test(`reading a definition: HTTP ${status} is explained in plain words`, async () => {
    const { fake, ctx } = harness();
    fake.inject('getDefinition', () => (typeof body === 'string' ? new Response(body, { status, headers }) : json(status, body, headers)));
    await assert.rejects(apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID), (error) => {
      assert.ok(error instanceof ApplyError);
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.equal(error.transient, transient);
      assert.match(error.message, message);
      assert.ok(isPlain(error.message), error.message);
      return true;
    });
    assert.equal(fake.counts.getDefinition, 1);
    assertOnlyFabricHeardFromUs(fake);
  });
}

test('a 429 with a short Retry-After is waited out and tried again, at most three times', async () => {
  const { fake, ctx, clock } = harness({ readMode: 'immediate' });
  fake.inject('getDefinition', () => json(429, { errorCode: 'TooManyRequests', message: 'Slow down' }, { 'retry-after': '7' }), { times: 2 });
  const started = clock.time;
  assert.deepEqual(await apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID), PARTS);
  assert.equal(fake.counts.getDefinition, 3);
  assert.equal(clock.time - started, 14_000);
  const stubborn = harness({ readMode: 'immediate' });
  stubborn.fake.inject('getDefinition', () => json(429, { errorCode: 'TooManyRequests', message: 'Slow down' }, { 'retry-after': '1' }), { times: 50 });
  await failsWith(apply.getDefinition(stubborn.ctx, WORKSPACE_ID, MODEL_ID), 'throttled', /Try again in 1 seconds/);
  assert.equal(stubborn.fake.counts.getDefinition, 4);
});

test('a 429 that asks for more time than the call can give is not retried', async () => {
  const long = harness({ readMode: 'immediate' });
  long.fake.inject('getDefinition', () => json(429, {}, { 'retry-after': '31' }), { times: 5 });
  await failsWith(apply.getDefinition(long.ctx, WORKSPACE_ID, MODEL_ID), 'throttled');
  assert.equal(long.fake.counts.getDefinition, 1);
  const tight = harness({ readMode: 'immediate' });
  tight.fake.inject('getDefinition', () => json(429, {}, { 'retry-after': '10' }), { times: 5 });
  await failsWith(apply.getDefinition({ ...tight.ctx, deadline: tight.clock.now() + 5000 }, WORKSPACE_ID, MODEL_ID), 'throttled');
  assert.equal(tight.fake.counts.getDefinition, 1);
  const date = harness({ readMode: 'immediate' });
  date.fake.inject('getDefinition', () => json(429, {}, { 'retry-after': new Date(Date.now() + 10 * 3600 * 1000).toUTCString() }), { times: 5 });
  await assert.rejects(apply.getDefinition(date.ctx, WORKSPACE_ID, MODEL_ID), (error) => error.code === 'throttled' && error.retryAfter === 3600);
  assert.equal(date.fake.counts.getDefinition, 1);
});

test('a Retry-After that cannot be read means one second', async () => {
  const { fake, ctx, clock } = harness({ readMode: 'immediate' });
  fake.inject('getDefinition', () => json(429, {}, { 'retry-after': 'soon' }), { times: 1 });
  const started = clock.time;
  assert.deepEqual(await apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID), PARTS);
  assert.equal(clock.time - started, 1000);
});

for (const [name, response] of [
  ['an empty answer', () => json(200, undefined)],
  ['an answer that is not JSON', () => new Response('<html>oops</html>', { status: 200 })],
  ['null', () => json(200, null)],
  ['JSON without a definition', () => json(200, {})],
  ['a definition without parts', () => json(200, { definition: { format: 'TMDL' } })],
  ['parts that are not a list', () => json(200, { definition: { parts: {} } })],
  ['an empty list of parts', () => json(200, { definition: { parts: [] } })],
  ['a part with an unsafe path', () => json(200, { definition: { parts: [{ path: '../x', payload: '', payloadType: 'InlineBase64' }] } })],
  ['the same file twice', () => json(200, { definition: { parts: [makePart('a.tmdl', 'x'), makePart('a.tmdl', 'y')] } })],
  ['content that is not base64', () => json(200, { definition: { parts: [{ path: 'a', payload: '***', payloadType: 'InlineBase64' }] } })],
  ['a part of an unknown kind', () => json(200, { definition: { parts: [{ path: 'a', payload: '', payloadType: 'Reference' }] } })],
  ['an answer that claims to be far too large', () => new Response('{}', { status: 200, headers: { 'content-length': '300000000' } })],
]) {
  test(`reading a definition fails in plain words for ${name}`, async () => {
    const { fake, ctx } = harness();
    fake.inject('getDefinition', response);
    await failsWith(apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID), 'protocol');
  });
}

test('the answer of a long-running read that is not a definition is refused as well', async () => {
  for (const result of [() => json(200, {}), () => json(200, { definition: { parts: [] } }), () => new Response('nope', { status: 200 })]) {
    const { fake, ctx } = harness();
    fake.inject('result', result);
    await failsWith(apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID), 'protocol');
  }
});

test('an operation that failed, or whose answer is an error, ends the read with a plain message', async () => {
  const failed = harness();
  failed.fake.inject('poll', () => json(200, { status: 'Failed', error: { errorCode: 'Workload_Broken', message: 'The model could not be read.' } }));
  await failsWith(apply.getDefinition(failed.ctx, WORKSPACE_ID, MODEL_ID), 'rejected', /Fabric could not produce the definition: Workload_Broken: The model could not be read\./);
  for (const [status, code] of [[401, 'unauthorized'], [403, 'forbidden'], [404, 'not_found'], [500, 'server'], [302, 'protocol']]) {
    const polled = harness();
    polled.fake.inject('poll', () => json(status, { errorCode: 'X', message: 'Y' }, status === 302 ? { location: 'https://evil.example.com/x' } : {}));
    await failsWith(apply.getDefinition(polled.ctx, WORKSPACE_ID, MODEL_ID), code);
    assertOnlyFabricHeardFromUs(polled.fake);
    const resulted = harness();
    resulted.fake.inject('result', () => json(status, { errorCode: 'X', message: 'Y' }, status === 302 ? { location: 'https://evil.example.com/x' } : {}));
    await failsWith(apply.getDefinition(resulted.ctx, WORKSPACE_ID, MODEL_ID), code);
    assertOnlyFabricHeardFromUs(resulted.fake);
  }
});

test('text that comes from outside never reaches a message with a token, a JWT, a Bearer value, control characters or a great length', async () => {
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl';
  const hostile = `Boom ${TOKEN} ${jwt} Bearer abc.def-ghi\r\nSet-Cookie: x\u0000y ${'z'.repeat(2000)}`;
  const failed = harness();
  failed.fake.inject('poll', () => json(200, { status: 'Failed', error: { errorCode: `Code<script>${TOKEN}`, message: hostile } }));
  const rejected = harness({ readMode: 'immediate' });
  rejected.fake.inject('getDefinition', () => json(400, { errorCode: 'Bad<code>', message: hostile }));
  for (const { ctx } of [failed, rejected]) {
    await assert.rejects(apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID), (error) => {
      assert.equal(error.code, 'rejected');
      assert.ok(isPlain(error.message), error.message);
      assert.doesNotMatch(error.message, /<|>|Set-Cookie: x\u0000/);
      assert.ok(error.message.length < 450, `${error.message.length} characters`);
      assert.match(error.message, /Boom/);
      return true;
    });
  }
});

test('a read that stays unfinished is given up on after the time it was given', async () => {
  const { fake, ctx, clock } = harness({ polls: 1_000_000 });
  const started = clock.time;
  await assert.rejects(apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID, { timeoutMs: 8000 }), (error) => error instanceof ApplyError && error.code === 'timeout' && error.transient === true && /took too long/.test(error.message));
  assert.ok(clock.time - started >= 8000 && clock.time - started <= 12_000);
  assert.ok(fake.counts.poll <= 8);
});

test('polling slows down from one second to two after five polls', async () => {
  const { fake, ctx, clock } = harness({ polls: 7 });
  const started = clock.time;
  assert.deepEqual(await apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID), PARTS);
  assert.equal(fake.counts.poll, 8);
  assert.equal(clock.time - started, 5 * 1000 + 3 * 2000);
});

test('a relative Location is resolved against the address that was asked, and the operation id is used when there is no Location', async () => {
  const relative = harness();
  relative.ctx.fetch = readsWith(relative.fake, (response) => withHeader(response, 'location', new URL(response.headers.get('location')).pathname));
  assert.deepEqual(await apply.getDefinition(relative.ctx, WORKSPACE_ID, MODEL_ID), PARTS);
  assert.equal(relative.fake.calls[1].host, API_HOST);
  const byId = harness();
  byId.ctx.fetch = readsWith(byId.fake, (response) => withHeader(response, 'location', null));
  assert.deepEqual(await apply.getDefinition(byId.ctx, WORKSPACE_ID, MODEL_ID), PARTS);
  assert.match(byId.fake.calls[1].pathname, /^\/v1\/operations\/[0-9a-f-]{36}$/);
  assert.equal(byId.fake.calls[1].host, API_HOST);
  assertOnlyFabricHeardFromUs(byId.fake);
});

test('a 202 that does not say where to follow the operation is refused', async () => {
  for (const headers of [{}, { 'x-ms-operation-id': '../../etc/passwd' }, { 'x-ms-operation-id': 'not-a-guid' }]) {
    const { fake, ctx } = harness();
    fake.inject('getDefinition', () => new Response(null, { status: 202, headers }));
    await failsWith(apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID), 'protocol', /did not say where to follow it/);
    assert.equal(fake.calls.length, 1);
  }
});

const UNTRUSTED_LOCATIONS = [
  ['another host', `https://evil.example.com/v1/operations/${GOOD_OPERATION_ID}`],
  ['a plain http address on a Fabric host', `http://${OPERATION_HOST}/v1/operations/${GOOD_OPERATION_ID}`],
  ['a host that only ends the same way', `https://evilanalysis.windows.net/v1/operations/${GOOD_OPERATION_ID}`],
  ['a look-alike that ends the same way after a dash', `https://my-fabric.microsoft.com.evil.example/v1/operations/${GOOD_OPERATION_ID}`],
  ['a Fabric name used as the sub-domain of another host', `https://analysis.windows.net.evil.example/v1/operations/${GOOD_OPERATION_ID}`],
  ['a Fabric name before the @ of the address', `https://api.fabric.microsoft.com@evil.example/v1/operations/${GOOD_OPERATION_ID}`],
  ['an address with a user name and password', `https://user:secret@${OPERATION_HOST}/v1/operations/${GOOD_OPERATION_ID}`],
  ['a file address', 'file:///etc/passwd'],
  ['a data address', 'data:text/plain,hello'],
  ['another scheme', 'ftp://analysis.windows.net/x'],
  ['a protocol-relative address to another host', `//evil.example.com/v1/operations/${GOOD_OPERATION_ID}`],
  ['an address that cannot be read', 'http://'],
  ['a loopback address', `http://127.0.0.1:8080/v1/operations/${GOOD_OPERATION_ID}`],
  ['a host that only contains a Fabric name', `https://notanalysis.windows.net/v1/operations/${GOOD_OPERATION_ID}`],
];
for (const [name, location] of UNTRUSTED_LOCATIONS) {
  test(`a Location with ${name} is never followed and the token never goes there`, async () => {
    const { fake, ctx } = harness();
    fake.inject('getDefinition', () => json(202, undefined, { location, 'retry-after': '20' }));
    await failsWith(apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID), 'untrusted_host', /address it does not trust/);
    assert.equal(fake.calls.length, 1);
    assertOnlyFabricHeardFromUs(fake);
    const update = harness();
    update.fake.inject('updateDefinition', () => json(202, undefined, { location }));
    await failsWith(apply.updateDefinition(update.ctx, WORKSPACE_ID, MODEL_ID, PARTS), 'untrusted_host', /address it does not trust/);
    assert.equal(update.fake.calls.length, 1);
    await failsWith(apply.pollOperation(update.ctx, location), 'untrusted_host');
    assert.equal(update.fake.calls.length, 1);
  });
}

test('every Fabric host family is accepted for the operation', async () => {
  for (const host of ['wabi-west-us3-a-primary-redirect.analysis.windows.net', 'api.powerbi.com', 'x.pbidedicated.analysis.windows.net', 'api.fabric.microsoft.com', 'msit.fabric.microsoft.com']) {
    const { fake, ctx } = harness();
    fake.config.locationHost = host;
    assert.deepEqual(await apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID), PARTS, host);
    assert.ok(fake.calls.slice(1).every((call) => call.host === host));
  }
});

test('network trouble becomes a plain message, whatever the error said, and a stopped call is told apart', async () => {
  const hostileError = new TypeError(`fetch failed: connect ECONNREFUSED 10.0.0.1:443 with ${TOKEN}`);
  await failsWith(apply.getDefinition({ token: TOKEN, fetch: async () => { throw hostileError; } }, WORKSPACE_ID, MODEL_ID), 'network', /Could not reach Fabric/);
  for (const name of ['AbortError', 'TimeoutError']) {
    await assert.rejects(apply.getDefinition({ token: TOKEN, fetch: async () => { throw Object.assign(new Error('timed out'), { name }); } }, WORKSPACE_ID, MODEL_ID), (error) => error.code === 'timeout' && error.transient === true && /did not answer in time/.test(error.message));
  }
  const controller = new AbortController();
  controller.abort();
  const { fake, ctx } = harness();
  await assert.rejects(apply.getDefinition({ ...ctx, signal: controller.signal }, WORKSPACE_ID, MODEL_ID), (error) => error.code === 'aborted' && error.transient === false && /stopped/.test(error.message));
  assert.equal(fake.calls.length, 1);
});

test('every request carries a time limit and does not follow redirects', async () => {
  const { fake, ctx } = harness();
  await apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID);
  for (const call of fake.calls) {
    assert.ok(call.signal instanceof AbortSignal);
    assert.equal(call.signal.aborted, false);
    assert.equal(call.redirect, 'manual');
  }
});

for (const [name, baseUrl] of [
  ['a plain http address on another host', 'http://example.com/v1'],
  ['a look-alike of the loopback name', 'http://localhost.evil.example/v1'],
  ['an https address on another host', 'https://evil.example.com/v1'],
  ['an official host over plain http', `http://${API_HOST}/v1`],
  ['an address with a password', 'https://user:pw@api.fabric.microsoft.com/v1'],
  ['something that is not an address', 'not a url'],
]) {
  test(`a base address that is ${name} is refused before any request`, async () => {
    const calls = [];
    const ctx = { token: TOKEN, baseUrl, fetch: async (...args) => { calls.push(args); throw new Error('should not be called'); } };
    await failsWith(apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID), 'untrusted_host');
    await failsWith(apply.updateDefinition(ctx, WORKSPACE_ID, MODEL_ID, PARTS), 'untrusted_host');
    await failsWith(apply.pollOperation(ctx, `${baseUrl}/operations/${GOOD_OPERATION_ID}`), 'untrusted_host');
    assert.equal(calls.length, 0);
  });
}

test('on the loopback address, requests go over real HTTP, and only to that address', async () => {
  const fake = createFakeFabric({ parts: PARTS });
  const server = await startFakeFabricServer(fake);
  try {
    const ctx = { token: TOKEN, baseUrl: server.baseUrl, sleep: async () => {} };
    const parts = await apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID);
    assert.deepEqual(parts, PARTS);
    const edited = parts.map((part) => (part.path === 'definition.pbism' ? makePart(part.path, '{ "version": "6.0", "x": 1 }') : part));
    const update = await apply.updateDefinition(ctx, WORKSPACE_ID, MODEL_ID, edited);
    assert.equal(update.done, false);
    assert.ok(update.operationUrl.startsWith(`${server.origin}/v1/operations/`));
    assert.deepEqual(await apply.pollOperation(ctx, update.operationUrl), { state: 'running' });
    assert.deepEqual(await apply.pollOperation(ctx, update.operationUrl), { state: 'succeeded' });
    assert.deepEqual(await apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID), edited);
    assert.ok(fake.calls.every((call) => call.host === `127.0.0.1:${new URL(server.origin).port}` && call.authorization === `Bearer ${TOKEN}`));
    fake.config.locationOrigin = 'http://127.0.0.1:9';
    await failsWith(apply.getDefinition(ctx, WORKSPACE_ID, MODEL_ID), 'untrusted_host');
    await failsWith(apply.pollOperation(ctx, 'http://127.0.0.1:9/v1/operations/x'), 'untrusted_host');
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Sending a definition and following the operation

test('an update sends every part and nothing else: no metadata flag, no purge option, no query, no format', async () => {
  const { fake, ctx } = harness();
  const result = await apply.updateDefinition(ctx, WORKSPACE_ID, MODEL_ID, PARTS);
  assert.equal(result.done, false);
  assert.match(result.operationUrl, new RegExp(`^https://${OPERATION_HOST.replaceAll('.', '\\.')}/v1/operations/[0-9a-f-]{36}$`));
  const [call] = fake.calls;
  assert.equal(call.method, 'POST');
  assert.equal(call.url, `https://${API_HOST}/v1/workspaces/${WORKSPACE_ID}/semanticModels/${MODEL_ID}/updateDefinition`);
  assert.equal(call.search, '');
  assert.equal(call.contentType, 'application/json');
  const sent = JSON.parse(call.body);
  assert.deepEqual(Object.keys(sent), ['definition']);
  assert.deepEqual(Object.keys(sent.definition), ['parts']);
  assert.deepEqual(sent.definition.parts, PARTS);
  assert.ok(sent.definition.parts.every((part) => Object.keys(part).sort().join() === 'path,payload,payloadType'));
  for (const word of ['updateMetadata', 'allowPurgeData', 'options', TOKEN]) assert.ok(!call.body.includes(word), word);
  assertOnlyFabricHeardFromUs(fake);
});

test('an update that Fabric answers at once is done, and 200, 201 and 204 all count', async () => {
  for (const status of [200, 201, 204]) {
    const { fake, ctx } = harness();
    fake.inject('updateDefinition', () => json(status, undefined));
    assert.deepEqual(await apply.updateDefinition(ctx, WORKSPACE_ID, MODEL_ID, PARTS), { done: true });
  }
  const immediate = harness({ writeMode: 'immediate' });
  assert.deepEqual(await apply.updateDefinition(immediate.ctx, WORKSPACE_ID, MODEL_ID, PARTS), { done: true });
  assert.deepEqual(immediate.fake.parts, PARTS);
});

for (const [status, headers, body, code, message, transient] of [
  [400, {}, { errorCode: 'Workload_FailedToParseFile', message: "Parsing error. Line - 'x'" }, 'rejected', /request to update the definition \(HTTP 400\): Workload_FailedToParseFile: Parsing error\. Line - 'x'\.$/, false],
  [401, {}, { errorCode: 'Unauthorized' }, 'unauthorized', /Sign in again/, false],
  [403, {}, { errorCode: 'Forbidden' }, 'forbidden', /Read and Write permission/, false],
  [404, {}, { errorCode: 'ItemNotFound' }, 'not_found', /not found/, false],
  [409, {}, { errorCode: 'Conflict' }, 'conflict', /busy/, true],
  [429, { 'retry-after': '90' }, {}, 'throttled', /90 seconds/, true],
  [500, {}, {}, 'server', /HTTP 500/, true],
  [307, { location: 'https://evil.example.com/updateDefinition' }, undefined, 'protocol', /somewhere unexpected/, false],
]) {
  test(`updating a definition: HTTP ${status} is explained in plain words and nothing is sent anywhere else`, async () => {
    const { fake, ctx } = harness();
    fake.inject('updateDefinition', () => json(status, body, headers));
    await assert.rejects(apply.updateDefinition(ctx, WORKSPACE_ID, MODEL_ID, PARTS), (error) => {
      assert.ok(error instanceof ApplyError);
      assert.equal(error.code, code);
      assert.equal(error.transient, transient);
      assert.match(error.message, message);
      assert.ok(isPlain(error.message), error.message);
      return true;
    });
    assert.equal(fake.counts.updateDefinition, 1);
    assertOnlyFabricHeardFromUs(fake);
  });
}

test('an update is never sent for a definition that is not valid', async () => {
  const tooMany = Array.from({ length: 5001 }, (_, index) => makePart(`definition/tables/T${index}.tmdl`, 'x'));
  for (const [parts, code] of [
    [[], 'invalid_input'], ['parts', 'invalid_input'], [null, 'invalid_input'], [[null], 'invalid_input'],
    [[makePart('../x', 'x')], 'unsafe_path'], [[makePart('a.tmdl', 'x'), makePart('A.tmdl', 'y')], 'invalid_input'],
    [[{ ...makePart('a', 'x'), payloadType: 'Reference' }], 'unsupported'], [[{ ...makePart('a', 'x'), payload: '***' }], 'invalid_input'], [tooMany, 'too_large'],
  ]) {
    const { fake, ctx } = harness();
    await failsWith(apply.updateDefinition(ctx, WORKSPACE_ID, MODEL_ID, parts), code);
    assert.equal(fake.calls.length, 0);
  }
});

test('following an operation tells running, succeeded and failed apart, and the result of an update is never asked for', async () => {
  const { fake, ctx } = harness({ polls: 2 });
  const { operationUrl } = await apply.updateDefinition(ctx, WORKSPACE_ID, MODEL_ID, PARTS);
  assert.deepEqual(await apply.pollOperation(ctx, operationUrl), { state: 'running' });
  assert.deepEqual(await apply.pollOperation(ctx, operationUrl), { state: 'running' });
  assert.deepEqual(await apply.pollOperation(ctx, operationUrl), { state: 'succeeded' });
  assert.equal(fake.counts.result, 0);
  const failing = harness({ polls: 0 });
  failing.fake.config.updateOutcome = 'fail';
  const second = await apply.updateDefinition(failing.ctx, WORKSPACE_ID, MODEL_ID, PARTS);
  const outcome = await apply.pollOperation(failing.ctx, second.operationUrl);
  assert.equal(outcome.state, 'failed');
  assert.match(outcome.error, /^Workload_FailedToParseFile: Dataset Workload failed to import the dataset\. Line - ' bogusProperty: 42' \(token \[token removed\]\)$/);
  assert.ok(!outcome.error.includes(TOKEN));
});

test('an operation that was cancelled, forgotten or is in an unknown state is reported plainly', async () => {
  const url = `https://${OPERATION_HOST}/v1/operations/${GOOD_OPERATION_ID}`;
  for (const [answer, expected] of [
    [() => json(200, { status: 'Cancelled' }), { state: 'failed', error: 'The operation was cancelled.' }],
    [() => json(200, { status: 'Canceled' }), { state: 'failed', error: 'The operation was cancelled.' }],
    [() => json(200, { status: 'Failed' }), { state: 'failed', error: '' }],
    [() => json(404, { errorCode: 'OperationNotFound' }), { state: 'failed', error: 'Fabric no longer has a record of this operation.' }],
    [() => json(200, { status: 'NotStarted' }), { state: 'running' }],
    [() => json(200, { status: 'Whatever' }), { state: 'running' }],
    [() => json(200, {}), { state: 'running' }],
    [() => json(200, undefined), { state: 'running' }],
    [() => json(200, { status: 5 }), { state: 'running' }],
  ]) {
    const { fake, ctx } = harness();
    fake.inject('poll', answer);
    assert.deepEqual(await apply.pollOperation(ctx, url), expected);
  }
  for (const [answer, code] of [[() => json(401, {}), 'unauthorized'], [() => json(403, {}), 'forbidden'], [() => json(500, {}), 'server'], [() => json(429, {}, { 'retry-after': '100' }), 'throttled'], [() => new Response('{{{', { status: 200 }), 'protocol'], [() => json(302, undefined, { location: 'https://evil.example.com/' }), 'protocol']]) {
    const { fake, ctx } = harness();
    fake.inject('poll', answer);
    await failsWith(apply.pollOperation(ctx, url), code);
    assertOnlyFabricHeardFromUs(fake);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Verification: what Fabric does to the TMDL it stores (live experiments), and what is still a difference

const SALES_PATH = 'definition/tables/Sales.tmdl';
const rows = (...list) => `${list.join('\n').replace(/\n+$/, '')}\n\n`;
const TAG = (n) => `\t\tlineageTag: ${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const HEAD = ['/// Order lines sold to customers.', 'table Sales', '\tlineageTag: 00000001-0000-4000-8000-000000000000', ''];
const TOTAL = ['\t/// The total of all sales.', "\tmeasure 'Total Sales' = SUM(Sales[Amount])", '\t\tformatString: #,0', TAG(2), ''];
const MARGIN = ['\tmeasure Margin = DIVIDE([Profit], [Revenue])', '\t\tformatString: 0.0%', '\t\tdisplayFolder: KPIs', TAG(9), ''];
const REGION = ['\tcolumn Region', '\t\tdataType: string', TAG(3), '\t\tsummarizeBy: none', '\t\tsourceColumn: Region', ''];
const AMOUNT = ['\tcolumn Amount', '\t\tdataType: double', '\t\tformatString: #,0.00', TAG(4), '\t\tsummarizeBy: sum', '\t\tsourceColumn: Amount', ''];
const PARTITION = ['\tpartition Sales = m', '\t\tmode: import', '\t\tsource =', '\t\t\t\tlet', '\t\t\t\t    Source = #table({"Region", "Amount"}, {})', '\t\t\t\tin', '\t\t\t\t    Source', ''];
const YEAR_OVER_YEAR = (indent) => ["\tmeasure 'Sales YoY' =", `${indent}VAR Previous = CALCULATE([Total Sales], SAMEPERIODLASTYEAR('Date'[Date]))`, `${indent}RETURN`, `${indent}    DIVIDE([Total Sales] - Previous, Previous)`, '\t\tformatString: 0.0%', TAG(10), ''];
const BEFORE_TEXT = rows(...HEAD, ...TOTAL, ...REGION, ...AMOUNT, ...PARTITION);
const STORED = rows(...HEAD, ...TOTAL, ...MARGIN, ...REGION, ...AMOUNT, ...PARTITION);
const spaced = (list) => list.map((row) => row.replace(/^\t+/, (tabs) => '    '.repeat(tabs.length)));
const withSales = (text) => PARTS.map((part) => (part.path === SALES_PATH ? makePart(SALES_PATH, text) : part));
const verifySales = (sent, stored, extra = {}) => apply.verifyApplied({ before: withSales(BEFORE_TEXT), target: withSales(sent), after: withSales(stored), changedPaths: [SALES_PATH], ...extra });
const HIDDEN_REGION = (flag) => ['\tcolumn Region', '\t\tdataType: string', flag, TAG(3), '\t\tsummarizeBy: none', '\t\tsourceColumn: Region', ''];
const LONG_DOC = `\t/// ${'A very long description of the total that goes on and on. '.repeat(5)}`;

// Every case of the live experiment on two real models: the text that was sent and the text that Fabric stored.
const FABRIC_CASES = [
  ['Z: a measure in canonical form', STORED, STORED],
  ['a: properties in another order', rows(...HEAD, ...TOTAL, '\tmeasure Margin = DIVIDE([Profit], [Revenue])', '\t\tdisplayFolder: KPIs', '\t\tformatString: 0.0%', TAG(9), '', ...REGION, ...AMOUNT, ...PARTITION), STORED],
  ['b1: a measure indented with spaces in a file indented with tabs', rows(...HEAD, ...TOTAL, ...spaced(MARGIN), ...REGION, ...AMOUNT, ...PARTITION), STORED],
  ['b2: a whole file indented with spaces', STORED.replace(/^\t+/gm, (tabs) => '    '.repeat(tabs.length)), STORED],
  ['c: isHidden: true', rows(...HEAD, ...TOTAL, ...MARGIN, ...HIDDEN_REGION('\t\tisHidden: true'), ...AMOUNT, ...PARTITION), rows(...HEAD, ...TOTAL, ...MARGIN, ...HIDDEN_REGION('\t\tisHidden'), ...AMOUNT, ...PARTITION)],
  ['d: isHidden: false', rows(...HEAD, ...TOTAL, ...MARGIN, ...HIDDEN_REGION('\t\tisHidden: false'), ...AMOUNT, ...PARTITION), STORED],
  ['e: a name in quotes that does not need them', rows(...HEAD, ...TOTAL, "\tmeasure 'Margin' = DIVIDE([Profit], [Revenue])", ...MARGIN.slice(1), ...REGION, ...AMOUNT, ...PARTITION), STORED],
  ['f1: CRLF line endings', STORED.replace(/\n/g, '\r\n'), STORED],
  ['f2: trailing spaces and tabs, also on blank lines and expression lines', STORED.replace(/^(\t\tformatString: .*)$/gm, '$1   ').replace(/^(\tmeasure .*)$/gm, '$1\t').replace(/\n\n(?=\t)/g, '\n  \n'), STORED],
  ['f3: CRLF and trailing spaces together', STORED.replace(/\n/g, ' \r\n'), STORED],
  ['g: isHidden after the lineage tag', rows(...HEAD, ...TOTAL, ...MARGIN, '\tcolumn Region', '\t\tdataType: string', TAG(3), '\t\tisHidden', '\t\tsummarizeBy: none', '\t\tsourceColumn: Region', '', ...AMOUNT, ...PARTITION), rows(...HEAD, ...TOTAL, ...MARGIN, ...HIDDEN_REGION('\t\tisHidden'), ...AMOUNT, ...PARTITION)],
  ['h1: summarizeBy: None', STORED.replace('summarizeBy: none', 'summarizeBy: None'), STORED],
  ['h2: dataType: String', STORED.replace('dataType: string', 'dataType: String'), STORED],
  ['i1: a description of 260 characters on one line', rows(...HEAD, LONG_DOC, ...TOTAL.slice(1), ...MARGIN, ...REGION, ...AMOUNT, ...PARTITION), rows(...HEAD, LONG_DOC, ...TOTAL.slice(1), ...MARGIN, ...REGION, ...AMOUNT, ...PARTITION)],
  ['i2: a description of two lines', rows(...HEAD, '\t/// First line.', '\t/// Second line.', ...TOTAL.slice(1), ...MARGIN, ...REGION, ...AMOUNT, ...PARTITION), rows(...HEAD, '\t/// First line.', '\t/// Second line.', ...TOTAL.slice(1), ...MARGIN, ...REGION, ...AMOUNT, ...PARTITION)],
  ['j: a new measure with no lineage tag and no properties', rows(...HEAD, ...TOTAL, '\tmeasure Plain = 1', '', ...REGION, ...AMOUNT, ...PARTITION), rows(...HEAD, ...TOTAL, '\tmeasure Plain = 1', '', ...REGION, ...AMOUNT, ...PARTITION)],
  ['k1: a new measure after the columns', rows(...HEAD, ...TOTAL, ...REGION, ...AMOUNT, ...MARGIN, ...PARTITION), STORED],
  ['k2: a new measure at the end of the file', rows(...HEAD, ...TOTAL, ...REGION, ...AMOUNT, ...PARTITION, ...MARGIN), STORED],
  ['l1: no blank lines between the objects', `${STORED.split('\n').filter(Boolean).join('\n')}\n`, STORED],
  ['l2: two blank lines between the objects and no final newline', STORED.replace(/\n\n/g, '\n\n\n').trimEnd(), STORED],
  ['q0: a measure of several lines in canonical form', rows(...HEAD, ...TOTAL, ...YEAR_OVER_YEAR('\t\t\t'), ...REGION, ...AMOUNT, ...PARTITION), rows(...HEAD, ...TOTAL, ...YEAR_OVER_YEAR('\t\t\t'), ...REGION, ...AMOUNT, ...PARTITION)],
  ['q1: a measure of several lines indented with five tabs', rows(...HEAD, ...TOTAL, ...YEAR_OVER_YEAR('\t\t\t\t\t'), ...REGION, ...AMOUNT, ...PARTITION), rows(...HEAD, ...TOTAL, ...YEAR_OVER_YEAR('\t\t\t'), ...REGION, ...AMOUNT, ...PARTITION)],
  ['q2: a measure of several lines with tabs and spaces and trailing spaces', rows(...HEAD, ...TOTAL, ...YEAR_OVER_YEAR('\t\t    ').map((row, index) => (index >= 1 && index <= 3 ? `${row}  ` : row)), ...REGION, ...AMOUNT, ...PARTITION), rows(...HEAD, ...TOTAL, ...YEAR_OVER_YEAR('\t\t\t'), ...REGION, ...AMOUNT, ...PARTITION)],
];

test('the live experiment is covered: 23 kinds of difference between what was sent and what Fabric stored', () => {
  assert.equal(fabricStyle(STORED), STORED, 'the fixture is in the form in which Fabric writes a table');
  assert.equal(fabricStyle(BEFORE_TEXT), BEFORE_TEXT);
  assert.ok(STORED.endsWith('Source\n\n') && !STORED.endsWith('\n\n\n'));
  assert.equal(FABRIC_CASES.length, 23);
  assert.equal(FABRIC_CASES.filter(([, sent, stored]) => sent === stored).length, 5);
  assert.equal(FABRIC_CASES.filter(([, sent, stored]) => sent !== stored).length, 18);
});

for (const [name, sent, stored] of FABRIC_CASES) {
  test(`Fabric stores the text differently and the check still passes: ${name}`, () => {
    assert.equal(apply.tmdlEquivalent(sent, stored), true);
    assert.equal(apply.tmdlEquivalent(stored, sent), true);
    assert.equal(apply.canonicalizeTmdl(sent), apply.canonicalizeTmdl(stored));
    const result = verifySales(sent, stored);
    assert.deepEqual(result, { ok: true, problems: [], changedPaths: [SALES_PATH], unchangedChecked: PARTS.length - 1 });
    assert.equal(verifySales(sent, stored, { strict: true }).ok, sent === stored);
    const independent = fabricStyle(sent);
    assert.equal(verifySales(sent, independent).ok, true);
  });
}

const NOT_EQUIVALENT = [
  ['a changed DAX expression', (text) => text.replace('DIVIDE([Profit], [Revenue])', 'DIVIDE([Profit], [Cost])')],
  ['a changed measure name', (text) => text.replace('measure Margin', 'measure Margins')],
  ['a name that only differs in case', (text) => text.replace('measure Margin', 'measure margin')],
  ['a property that went missing', (text) => text.replace('\t\tformatString: 0.0%\n', '')],
  ['a property that appeared', (text) => text.replace('\t\tdisplayFolder: KPIs', '\t\tdisplayFolder: KPIs\n\t\tdescription: added')],
  ['a flag that appeared', (text) => text.replace('\t\tdataType: string\n', '\t\tdataType: string\n\t\tisHidden\n')],
  ['a hidden flag that was turned on', (text) => text.replace('\t\tdataType: string\n', '\t\tdataType: string\n\t\tisHidden: true\n')],
  ['another format string', (text) => text.replace('formatString: 0.0%', 'formatString: 0.00%')],
  ['another enumeration value', (text) => text.replace('summarizeBy: sum', 'summarizeBy: average')],
  ['another data type', (text) => text.replace('dataType: double', 'dataType: int64')],
  ['another lineage tag', (text) => text.replace('00000009-0000-4000-8000-000000000000', '0000000a-0000-4000-8000-000000000000')],
  ['a description that changed', (text) => text.replace('The total of all sales.', 'The total of sales.')],
  ['a description that was wrapped into two lines', (text) => text.replace('\t/// The total of all sales.', '\t/// The total of\n\t/// all sales.')],
  ['a description that went missing', (text) => text.replace('\t/// The total of all sales.\n', '')],
  ['a table description that went missing', (text) => text.replace('/// Order lines sold to customers.\n', '')],
  ['a column that disappeared', (text) => text.replace(`${AMOUNT.join('\n')}\n`, '')],
  ['a column that appeared', (text) => text.replace(PARTITION[0], ['\tcolumn Extra', '\t\tdataType: string', '', PARTITION[0]].join('\n'))],
  ['columns in another order', () => rows(...HEAD, ...TOTAL, ...MARGIN, ...AMOUNT, ...REGION, ...PARTITION)],
  // (The order of the measures is not a difference any more: see the tests of the place of a new measure, below. Columns, partitions and everything else keep their place.)
  ['a measure that moved into another kind of place', () => rows(...HEAD, ...TOTAL, ...REGION, ...AMOUNT, ...PARTITION)],
  ['a space inside an expression', (text) => text.replace('DIVIDE([Profit], [Revenue])', 'DIVIDE([Profit],[Revenue])')],
  ['another Power Query step', (text) => text.replace('#table({"Region", "Amount"}, {})', '#table({"Region"}, {})')],
  ['another indentation inside an expression', (text) => text.replace('\t\t\t\t    Source = #table', '\t\t\t\t        Source = #table')],
  ['a source column that changed', (text) => text.replace('sourceColumn: Region', 'sourceColumn: Area')],
  ['a table that was renamed', (text) => text.replace('table Sales', 'table Revenue')],
  ['a partition that went missing', (text) => text.replace(`${PARTITION.join('\n')}\n`, '')],
  ['quotes taken from a name that needs them', (text) => text.replace("measure 'Total Sales'", 'measure Total Sales')],
  ['an extra object at the end', (text) => `${text}table Extra\n\n`],
  ['a file that is not TMDL', () => 'nothing like it\n'],
  ['an empty file', () => ''],
];
for (const [name, mutate] of NOT_EQUIVALENT) {
  test(`a difference that matters is still found: ${name}`, () => {
    const stored = mutate(STORED);
    assert.notEqual(stored, STORED);
    assert.equal(apply.tmdlEquivalent(STORED, stored), false);
    assert.equal(apply.tmdlEquivalent(stored, STORED), false);
    const result = verifySales(STORED, stored);
    assert.equal(result.ok, false);
    assert.deepEqual(result.problems, [`${SALES_PATH} is not what was sent.`]);
  });
}

// Found on the live Generic demo model (2026-11-21): the improver put a new measure next to the one it relates to, Fabric stored it after all the others, and the check
// "is not what was sent" rolled the whole change back. The place of a new measure among the measures is Fabric's, the order of the measures that were there is not.
const ORDERS = ['\tmeasure Orders = COUNTROWS(Sales)', '\t\tformatString: #,0', TAG(5), ''];
const SHIPPED = ['\tmeasure Shipped = SUM(Sales[Amount])', '\t\tformatString: #,0', TAG(11), ''];
const BEFORE_TWO = rows(...HEAD, ...TOTAL, ...ORDERS, ...REGION, ...AMOUNT, ...PARTITION);
const STORED_THREE = rows(...HEAD, ...TOTAL, ...ORDERS, ...MARGIN, ...REGION, ...AMOUNT, ...PARTITION);
const verifyTwo = (sent, stored, extra = {}) => apply.verifyApplied({ before: withSales(BEFORE_TWO), target: withSales(sent), after: withSales(stored), changedPaths: [SALES_PATH], ...extra });

test('Fabric stores a new measure after the ones the table had: where the text put it does not matter, and nothing else is let through', () => {
  const accepted = { ok: true, problems: [], changedPaths: [SALES_PATH], unchangedChecked: PARTS.length - 1 };
  for (const [where, sent] of [
    ['between two measures', rows(...HEAD, ...TOTAL, ...MARGIN, ...ORDERS, ...REGION, ...AMOUNT, ...PARTITION)],
    ['in front of the measures', rows(...HEAD, ...MARGIN, ...TOTAL, ...ORDERS, ...REGION, ...AMOUNT, ...PARTITION)],
    ['after the columns', rows(...HEAD, ...TOTAL, ...ORDERS, ...REGION, ...AMOUNT, ...MARGIN, ...PARTITION)],
    ['after the last measure, where Fabric stores it', STORED_THREE],
    ['with the measures that were there in another order', rows(...HEAD, ...ORDERS, ...MARGIN, ...TOTAL, ...REGION, ...AMOUNT, ...PARTITION)],
  ]) assert.deepEqual(verifyTwo(sent, STORED_THREE), accepted, where);
  // Two new measures have no place among themselves either.
  assert.deepEqual(verifyTwo(rows(...HEAD, ...TOTAL, ...SHIPPED, ...ORDERS, ...MARGIN, ...REGION, ...AMOUNT, ...PARTITION), rows(...HEAD, ...TOTAL, ...ORDERS, ...MARGIN, ...SHIPPED, ...REGION, ...AMOUNT, ...PARTITION)), accepted);

  const wrong = (sent, stored, extra) => {
    const result = verifyTwo(sent, stored, extra);
    assert.equal(result.ok, false);
    assert.deepEqual(result.problems, [`${SALES_PATH} is not what was sent.`]);
  };
  const between = rows(...HEAD, ...TOTAL, ...MARGIN, ...ORDERS, ...REGION, ...AMOUNT, ...PARTITION);
  // What a measure is still matters: its name, its expression and its properties, and no measure may be added or lost. The columns and the partitions keep their order.
  wrong(between, STORED_THREE.replace('DIVIDE([Profit], [Revenue])', 'DIVIDE([Profit], [Cost])'));
  wrong(between, STORED_THREE.replace('COUNTROWS(Sales)', 'COUNTROWS(Region)'));
  wrong(between, STORED_THREE.replace('measure Margin', 'measure Margins'));
  wrong(between, STORED_THREE.replace(MARGIN.join('\n'), '').replace(/\n{3,}/g, '\n\n'));
  wrong(rows(...HEAD, ...TOTAL, ...ORDERS, ...REGION, ...AMOUNT, ...PARTITION), STORED_THREE);
  wrong(between, rows(...HEAD, ...TOTAL, ...ORDERS, ...MARGIN, ...SHIPPED, ...REGION, ...AMOUNT, ...PARTITION));
  wrong(between, rows(...HEAD, ...TOTAL, ...ORDERS, ...MARGIN, ...AMOUNT, ...REGION, ...PARTITION));
  // A restore is exact, and so is a comparison that is not told that the order of the measures is free.
  wrong(between, STORED_THREE, { strict: true });
  assert.equal(apply.tmdlEquivalent(between, STORED_THREE), false);
  assert.equal(apply.tmdlEquivalent(between, STORED_THREE, true), true);
});

test('the order of the measures can be left out of a comparison, and a difference in a measure is still a difference', () => {
  const swapped = rows(...HEAD, ...ORDERS, ...TOTAL, ...REGION, ...AMOUNT, ...PARTITION);
  assert.equal(apply.tmdlEquivalent(BEFORE_TWO, swapped), false);
  assert.equal(apply.tmdlEquivalent(BEFORE_TWO, swapped, true), true);
  assert.equal(apply.tmdlEquivalent(BEFORE_TWO, swapped.replace('COUNTROWS(Sales)', 'COUNTROWS(Region)'), true), false);
  assert.equal(apply.tmdlEquivalent(BEFORE_TWO, rows(...HEAD, ...TOTAL, ...REGION, ...AMOUNT, ...PARTITION), true), false, 'a measure that went missing');
  assert.equal(apply.tmdlEquivalent(BEFORE_TWO, rows(...HEAD, ...TOTAL, ...ORDERS, ...REGION, ...PARTITION), true), false, 'a column that went missing');
  assert.equal(apply.tmdlEquivalent(BEFORE_TWO, rows(...HEAD, ...TOTAL, ...ORDERS, ...AMOUNT, ...REGION, ...PARTITION), true), false, 'columns in another order');
  assert.equal(apply.canonicalizeTmdl(BEFORE_TWO), apply.canonicalizeTmdl(BEFORE_TWO.replace(/\n/g, '\r\n')), 'the form that a comparison always had is the one without the flag');
});

test('the TMDL comparison copes with any text and stays fast on a big file', () => {
  for (const text of ['', '\n\n', 'garbage', '   indented first line', '\t\t\tdeep', 'table', 'table ', "measure 'unterminated", '///only docs', '```', 'a = ```\nunterminated', '\uFEFFtable A\n', 'table A\r\n\tcolumn B\rx\u2028y\u0085z', 'x'.repeat(100_000), `${'\t'.repeat(5000)}x`]) {
    assert.equal(typeof apply.canonicalizeTmdl(text), 'string');
    assert.equal(apply.tmdlEquivalent(text, text), true);
  }
  const measures = Array.from({ length: 4000 }, (_, index) => ['\tmeasure M' + index + ' = ' + index, '\t\tformatString: 0', TAG(index + 100), '']).flat();
  const big = rows('table Big', ...measures);
  const started = Date.now();
  assert.equal(apply.tmdlEquivalent(big, big.replace(/\n/g, '\r\n')), true);
  assert.equal(apply.tmdlEquivalent(big, big.replace('measure M2000 = 2000', 'measure M2000 = 2001')), false);
  assert.ok(Date.now() - started < 5000);
  const body = Array.from({ length: 300_000 }, (_, index) => `\t\t\tx${index}`);
  assert.equal(typeof apply.canonicalizeTmdl(['table Huge', '\tmeasure Long =', ...body, ''].join('\n')), 'string');
});

test('a BOM at the start of a TMDL text does not matter and a fenced expression is read like any other', () => {
  assert.equal(apply.tmdlEquivalent(`\uFEFF${STORED}`, STORED), true);
  const fenced = (middle) => ['table T', '\tpartition P = m', '\t\tmode: import', '\t\tsource = ```', '\t\t\t\tlet', `\t\t\t\t    Source = ${middle}`, '\t\t\t\tin', '\t\t\t\t    Source', '\t\t\t\t```', ''].join('\n');
  assert.equal(apply.tmdlEquivalent(fenced('1'), fenced('1').replace(/\n/g, '\r\n')), true);
  assert.equal(apply.tmdlEquivalent(fenced('1'), fenced('2')), false);
});

test('the list of what Fabric rewrites is short, fixed and written for people', () => {
  assert.ok(Object.isFrozen(apply.TOLERATED_NORMALISATIONS));
  assert.equal(apply.TOLERATED_NORMALISATIONS.length, 10);
  assert.ok(apply.TOLERATED_NORMALISATIONS.every((text) => typeof text === 'string' && text.length > 20));
  assert.match(apply.TOLERATED_NORMALISATIONS.join(' '), /CRLF.*indentation.*order of the properties.*order of the measures.*flag.*case of enumeration.*quotes.*DAX or Power Query expression.*Copilot JSON/s);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Verification: every file is accounted for

const MODEL = withSales(BEFORE_TEXT);
const swapIn = (parts, path, text) => (parts.some((part) => part.path === path) ? parts.map((part) => (part.path === path ? makePart(path, text) : part)) : [...parts, makePart(path, text)]);
const without = (parts, path) => parts.filter((part) => part.path !== path);
const check = ({ before = MODEL, after = MODEL, target = MODEL, changedPaths = [], ...rest } = {}) => apply.verifyApplied({ before, after, target, changedPaths, ...rest });

test('a definition that is unchanged passes and every file is counted as checked', () => {
  assert.deepEqual(check(), { ok: true, problems: [], changedPaths: [], unchangedChecked: MODEL.length });
});

test('a change that came back exactly as it was sent passes, and the files that did not change are checked', () => {
  const target = swapIn(MODEL, 'definition/model.tmdl', 'model Model\n\tculture: de-DE\n\n');
  assert.deepEqual(check({ target, after: target, changedPaths: ['definition/model.tmdl'] }), { ok: true, problems: [], changedPaths: ['definition/model.tmdl'], unchangedChecked: MODEL.length - 1 });
});

for (const [name, build, expected] of [
  ['a changed file that is not what was sent', (target) => ({ after: swapIn(target, 'definition/model.tmdl', 'model Model\n\tculture: fr-FR\n\n') }), /^definition\/model\.tmdl is not what was sent\.$/],
  ['a file that changed although it was not meant to', (target) => ({ after: swapIn(target, '.platform', '{}') }), /^\.platform changed although it was not meant to change\.$/],
  ['a file that disappeared although it was not meant to change', (target) => ({ after: without(target, 'Copilot/Instructions/instructions.md') }), /^Copilot\/Instructions\/instructions\.md disappeared/],
  ['a file that appeared although nothing was sent for it', (target) => ({ after: [...target, makePart('definition/extra.tmdl', 'x')] }), /^definition\/extra\.tmdl appeared in the model although nothing was sent for it\.$/],
  ['a changed file that is missing after the update', (target) => ({ after: without(target, 'definition/model.tmdl') }), /^definition\/model\.tmdl is missing from the model after the update\.$/],
  ['a file that was meant to be removed and is still there', (target) => ({ target: without(target, 'definition/model.tmdl'), after: target }), /^definition\/model\.tmdl should have been removed but is still in the model\.$/],
  ['the version of the definition that changed back', (target) => ({ after: swapIn(target, 'definition.pbism', '{ "version": "4.2" }') }), /^definition\.pbism changed although it was not meant to change\.$/],
  ['a binary file that changed by a byte', (target) => ({ after: target.map((part) => (part.path === BINARY.path ? { ...part, payload: Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x80, 0xc3, 0x29]).toString('base64') } : part)) }), /^\.pbi\/blob\.bin changed although/],
  ['the same file listed twice after the update', (target) => ({ after: [...target, target[0]] }), /is listed twice in the updated definition\.$/],
  ['a file that cannot be read after the update', (target) => ({ after: [...target, { path: 'a', payload: '***', payloadType: 'InlineBase64' }] }), /^\(updated definition\) contains a file the app cannot read\.$/],
  ['a file with an unsafe path after the update', (target) => ({ after: [...target, makePart('x', 'x')].map((part) => (part.path === 'x' ? { ...part, path: '../x' } : part)) }), /contains a file the app cannot read\.$/],
]) {
  test(`verification finds ${name}`, () => {
    const target = cloneParts(MODEL);
    const input = { before: MODEL, target, after: target, changedPaths: ['definition/model.tmdl'], ...build(target) };
    if (name.startsWith('a file that was meant to be removed')) input.changedPaths = ['definition/model.tmdl'];
    if (name.startsWith('a changed file that is not') || name.startsWith('a changed file that is missing')) input.target = swapIn(MODEL, 'definition/model.tmdl', 'model Model\n\tculture: de-DE\n\n');
    const result = apply.verifyApplied(input);
    assert.equal(result.ok, false, JSON.stringify(result.problems));
    assert.match(result.problems[0], expected);
    assert.ok(result.problems.every((problem) => isPlain(problem)), JSON.stringify(result.problems));
  });
}

test('a file that differs between the original and the intended definition but is not listed as changed is refused', () => {
  const target = swapIn(MODEL, 'definition/model.tmdl', 'model Model\n\tculture: de-DE\n\n');
  const result = check({ target, after: target, changedPaths: [] });
  assert.equal(result.ok, false);
  assert.match(result.problems.join(' '), /definition\/model\.tmdl differs between the original and the intended definition but was not listed as changed/);
});

test('the problems are bounded and the rest is only counted', () => {
  const many = Array.from({ length: 40 }, (_, index) => makePart(`definition/tables/T${index}.tmdl`, `table T${index}\n`));
  const changed = many.map((part) => makePart(part.path, `${Buffer.from(part.payload, 'base64').toString('utf8')}\t// changed\n`));
  const result = check({ before: many, target: many, after: changed });
  assert.equal(result.ok, false);
  assert.equal(result.problems.length, 21);
  assert.equal(result.problems[20], 'More differences were found but are not listed.');
  assert.equal(result.problems.slice(0, 20).every((problem) => /changed although it was not meant to change\.$/.test(problem)), true);
});

test('a change that is only in how a file that was not meant to change is written is still a change', () => {
  const crlf = swapIn(MODEL, 'definition/model.tmdl', 'model Model\r\n\tculture: en-US\r\n\r\nref table Sales\r\n\r\n');
  const before = MODEL.map((part) => (part.path === 'definition/model.tmdl' ? makePart(part.path, FILES['definition/model.tmdl']) : part));
  const result = check({ before, target: before, after: crlf });
  assert.equal(result.ok, false);
  assert.match(result.problems[0], /^definition\/model\.tmdl changed although it was not meant to change\.$/);
});

test('the Copilot JSON files are the same file when they hold the same data, whatever the layout', () => {
  const data = { prompts: ['What are total sales?', 'Show sales by region'], settings: { a: 1, b: [1, 2, { c: 3 }] } };
  const path = 'Copilot/examplePrompts.json';
  const accepted = [JSON.stringify(data, null, 2), JSON.stringify(data, null, 2).replace(/\n/g, '\r\n'), JSON.stringify(data), JSON.stringify(data, null, '\t'), JSON.stringify({ settings: data.settings, prompts: data.prompts }, null, 2)];
  for (const stored of accepted) {
    const target = swapIn(MODEL, path, JSON.stringify(data, null, 2));
    assert.equal(check({ before: MODEL, target, after: swapIn(MODEL, path, stored), changedPaths: [path] }).ok, true, stored.slice(0, 40));
  }
  const rejected = [
    JSON.stringify({ ...data, prompts: [...data.prompts].reverse() }, null, 2),
    JSON.stringify({ ...data, extra: 1 }, null, 2),
    JSON.stringify({ ...data, prompts: ['What are total sales?'] }, null, 2),
    JSON.stringify({ ...data, settings: { a: 2, b: [1, 2, { c: 3 }] } }, null, 2),
    JSON.stringify({ ...data, settings: { a: 1, b: [1, 2, { c: 4 }] } }, null, 2),
    JSON.stringify([data], null, 2),
    '{ "prompts": ',
    '',
  ];
  for (const stored of rejected) {
    const target = swapIn(MODEL, path, JSON.stringify(data, null, 2));
    const result = check({ before: MODEL, target, after: swapIn(MODEL, path, stored), changedPaths: [path] });
    assert.equal(result.ok, false, stored.slice(0, 40));
    assert.deepEqual(result.problems, [`${path} is not what was sent.`]);
  }
  const unchanged = check({ before: swapIn(MODEL, path, JSON.stringify(data)), target: swapIn(MODEL, path, JSON.stringify(data)), after: swapIn(MODEL, path, JSON.stringify(data, null, 2)), changedPaths: [] });
  assert.equal(unchanged.ok, false);
});

test('the instructions of Copilot are stored as written, so any difference counts, and so does every other kind of file', () => {
  const path = 'Copilot/Instructions/instructions.md';
  const target = swapIn(MODEL, path, 'Use [Total Sales].\r\nBe brief.');
  assert.equal(check({ target, after: target, changedPaths: [path] }).ok, true);
  for (const stored of ['Use [Total Sales].\nBe brief.', 'Use [Total Sales].\r\nBe brief.\r\n', 'Use [Total Sales].\r\nBe brief. ', '\uFEFFUse [Total Sales].\r\nBe brief.']) {
    assert.equal(check({ target, after: swapIn(MODEL, path, stored), changedPaths: [path] }).ok, false, JSON.stringify(stored));
  }
  const platform = swapIn(MODEL, '.platform', '{ "metadata": {\n "type": "SemanticModel" } }');
  assert.equal(check({ target: platform, after: swapIn(MODEL, '.platform', '{"metadata":{"type":"SemanticModel"}}'), changedPaths: ['.platform'] }).ok, false);
  const pbism = swapIn(MODEL, 'definition.pbism', '{ "version": "6.0", "settings": {} }');
  assert.equal(check({ target: pbism, after: swapIn(MODEL, 'definition.pbism', '{"version":"6.0","settings":{}}'), changedPaths: ['definition.pbism'] }).ok, false);
});

test('the tolerance for how Fabric writes TMDL applies to the TMDL files under definition/ only', () => {
  for (const path of ['definition/model.tmdl', 'definition/tables/Sales.tmdl', 'definition/relationships.tmdl', 'definition/cultures/en-US.tmdl']) {
    const target = swapIn(MODEL, path, 'model M\n\tculture: en-US\n');
    const stored = swapIn(MODEL, path, 'model M\r\n\tculture: en-US\r\n\r\n');
    assert.equal(check({ before: swapIn(MODEL, path, 'x'), target, after: stored, changedPaths: [path] }).ok, true, path);
  }
  for (const path of ['other/notes.tmdl', 'Copilot/notes.tmdl', 'definition.tmdl', 'definition/tables/notes.txt']) {
    const target = [...MODEL, makePart(path, 'model M\n\tculture: en-US\n')];
    const stored = [...MODEL, makePart(path, 'model M\r\n\tculture: en-US\r\n\r\n')];
    assert.equal(check({ before: MODEL, target, after: stored, changedPaths: [path] }).ok, false, path);
  }
});

test('a check that is strict accepts nothing but the very bytes', () => {
  const target = swapIn(MODEL, SALES_PATH, STORED);
  const stored = swapIn(MODEL, SALES_PATH, STORED.replace(/\n/g, '\r\n'));
  assert.equal(check({ target, after: stored, changedPaths: [SALES_PATH] }).ok, true);
  assert.equal(check({ target, after: stored, changedPaths: [SALES_PATH], strict: true }).ok, false);
  assert.equal(check({ target, after: target, changedPaths: [SALES_PATH], strict: true }).ok, true);
});

test('a caller may accept more, but only for a changed file that the built-in comparison did not accept', () => {
  const target = swapIn(MODEL, SALES_PATH, STORED);
  const stored = swapIn(MODEL, SALES_PATH, STORED.replace('DIVIDE([Profit], [Revenue])', 'DIVIDE([Profit], [Cost])'));
  const seen = [];
  const accept = (file) => { seen.push(file); return true; };
  assert.equal(check({ target, after: stored, changedPaths: [SALES_PATH] }).ok, false);
  assert.equal(check({ target, after: stored, changedPaths: [SALES_PATH], equivalent: accept }).ok, true);
  assert.deepEqual(seen, [{ path: SALES_PATH, expected: STORED, actual: STORED.replace('DIVIDE([Profit], [Revenue])', 'DIVIDE([Profit], [Cost])') }]);
  assert.equal(check({ target, after: stored, changedPaths: [SALES_PATH], equivalent: () => false }).ok, false);
  assert.equal(check({ target, after: stored, changedPaths: [SALES_PATH], equivalent: () => 'yes' }).ok, false);
  assert.equal(check({ target, after: stored, changedPaths: [SALES_PATH], equivalent: accept, strict: true }).ok, false);
  seen.length = 0;
  const unchanged = swapIn(MODEL, '.platform', '{}');
  assert.equal(check({ after: unchanged, equivalent: accept }).ok, false);
  assert.equal(check({ target, after: swapIn(MODEL, SALES_PATH, STORED), changedPaths: [SALES_PATH], equivalent: accept }).ok, true);
  assert.deepEqual(seen, []);
});

test('a renamed table that Fabric stores under its new name is the file that was sent, not a missing one and a new one', () => {
  const renamed = BEFORE_TEXT.replace(/^table Sales$/m, "table 'Sales Orders'");
  const target = swapIn(MODEL, SALES_PATH, renamed);
  const moved = swapIn(without(MODEL, SALES_PATH), "definition/tables/Sales Orders.tmdl", renamed);
  assert.deepEqual(check({ target, after: moved, changedPaths: [SALES_PATH] }), { ok: true, problems: [], changedPaths: [SALES_PATH], unchangedChecked: MODEL.length - 1 });
  const other = swapIn(without(MODEL, SALES_PATH), "definition/tables/Sales Orders.tmdl", renamed.replace(/Sales\[Amount\]/g, 'Sales[Cost]'));
  assert.deepEqual(check({ target, after: other, changedPaths: [SALES_PATH] }).problems, [`${SALES_PATH} is missing from the model after the update.`, 'definition/tables/Sales Orders.tmdl appeared in the model although nothing was sent for it.'], 'another content under the new name is not the file that was sent');
  assert.equal(check({ target, after: moved, changedPaths: [SALES_PATH], strict: true }).ok, false, 'a strict check accepts no move');
});

test('verification copes with what it is given', () => {
  for (const input of [
    { before: null, after: null, target: null, changedPaths: null },
    { before: MODEL, after: 'x', target: MODEL, changedPaths: [] },
    { before: MODEL, after: MODEL, target: MODEL, changedPaths: [5, null, '.platform'] },
  ]) {
    const result = apply.verifyApplied(input);
    assert.equal(typeof result.ok, 'boolean');
    assert.ok(Array.isArray(result.problems));
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The operation: apply and restore in steps that can be repeated, with a verified backup first and a way back

const prettyCrlf = (value) => JSON.stringify(value, null, 2).replace(/\n/g, '\r\n');
const MODEL_FILES = {
  '.platform': FILES['.platform'],
  'definition.pbism': '{\n  "version": "6.0"\n}',
  'definition/database.tmdl': 'database\n\tcompatibilityLevel: 1606\n\n',
  'definition/model.tmdl': 'model Model\n\tculture: en-US\n\nref table Sales\n\n',
  [SALES_PATH]: BEFORE_TEXT,
  'Copilot/Instructions/instructions.md': 'Prefer [Total Sales].\r\n',
  'Copilot/examplePrompts.json': prettyCrlf({ prompts: ['What are the total sales?'] }),
};
const MODEL_PARTS = [...makeParts(MODEL_FILES), BINARY];
const TARGET_PARTS = swapIn(MODEL_PARTS, SALES_PATH, STORED);
const MODEL_CHANGED = swapIn(MODEL_PARTS, 'definition/model.tmdl', 'model Model\n\tculture: de-DE\n\nref table Sales\n\n');
const sortedByPath = (parts) => [...parts].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

function scenario({ fake: fakeOptions = {}, parts = MODEL_PARTS, target = TARGET_PARTS, kind = 'apply', expected = true, changedPaths } = {}) {
  const clock = createClock();
  const events = [];
  const fake = createFakeFabric({ parts, events, ...fakeOptions });
  const store = new Map();
  const reasons = [];
  const snapshots = [];
  const deps = {
    saveBackup: async (list, reason) => {
      events.push('saveBackup');
      reasons.push(reason);
      const pkg = makeBackup(list, { ...INFO, reason });
      const id = `backup-${store.size + 1}`;
      store.set(id, packBackup(pkg));
      return { id, fingerprint: pkg.fingerprint };
    },
    loadBackup: async (id) => {
      events.push('loadBackup');
      return backupToParts(unpackBackup(store.get(id)));
    },
    onProgress: (operation) => { snapshots.push(JSON.parse(JSON.stringify(operation))); },
  };
  const ctx = { token: TOKEN, fetch: fake.fetch, sleep: clock.sleep, now: clock.now };
  const op = apply.newOperation({
    kind, workspaceId: WORKSPACE_ID, modelId: MODEL_ID, expectedFingerprint: expected ? fingerprintParts(parts) : '', targetParts: target, changedPaths: changedPaths ?? apply.changedPartPaths(parts, target),
  });
  return { clock, events, fake, store, reasons, snapshots, deps, ctx, op, parts, target, calls: 0 };
}

function assertPlainOperation(op) {
  assert.ok(!JSON.stringify(op).includes(TOKEN), 'the token is in the operation');
  const shown = JSON.stringify([op.message, op.log, op.verification ?? null, apply.publicOperation(op)]);
  assert.ok(!shown.includes(TOKEN));
  assert.doesNotMatch(shown, /https?:\/\/|\bat \S+:\d+|Bearer|eyJ|ApplyError|TypeError|undefined|\[object/);
  for (const line of [op.message, ...op.log]) assert.ok(line.length <= 800 && !/[\u0000-\u001f]/.test(line), line);
}

/** Calls advanceOperation again and again, handing the operation over as JSON each time, until it is done. */
async function complete(s, { op = s.op, ctx = s.ctx, perCall = 60_000, maxCalls = 100 } = {}) {
  let current = op;
  s.calls = 0;
  while (!current.done && s.calls < maxCalls) {
    current = await apply.advanceOperation(ctx, JSON.parse(JSON.stringify(current)), s.deps, { deadline: s.clock.now() + perCall });
    s.calls += 1;
  }
  assert.equal(current.done, true, `not done after ${s.calls} calls: ${current.state} / ${current.message}`);
  assertPlainOperation(current);
  return current;
}

const nothingWritten = (s, op) => {
  assert.equal(op.ok, false);
  assert.equal(op.state, 'failed');
  assert.equal(s.fake.counts.updateDefinition, 0);
  assert.deepEqual(s.fake.parts, MODEL_PARTS);
  assert.equal(op.rolledBack, false);
  assert.equal(op.needsAttention, false);
};

test('an apply saves and checks a backup first, then sends every part, then checks the result', async () => {
  const s = scenario();
  const op = await complete(s);
  assert.equal(op.ok, true);
  assert.equal(op.state, 'done');
  assert.equal(op.rolledBack, false);
  assert.equal(op.needsAttention, false);
  assert.match(op.message, /^The model was updated and checked: 1 file changed as intended and 7 other files are identical to the backup \(backup-1\)\.$/);
  assert.deepEqual(s.events.filter((event) => ['saveBackup', 'loadBackup', 'updateDefinition'].includes(event)), ['saveBackup', 'loadBackup', 'updateDefinition']);
  assert.ok(s.events.slice(s.events.indexOf('loadBackup'), s.events.indexOf('updateDefinition')).includes('getDefinition'), 'the model is read again right before the write');
  assert.equal(s.fake.counts.updateDefinition, 1);
  assert.deepEqual(s.fake.updates[0].parts, TARGET_PARTS);
  assert.deepEqual(s.fake.updates[0].parts.map((part) => part.path).sort(), MODEL_PARTS.map((part) => part.path).sort());
  assert.deepEqual(s.fake.parts, TARGET_PARTS);
  assert.equal(op.backupId, 'backup-1');
  assert.deepEqual(backupToParts(unpackBackup(s.store.get('backup-1'))), sortedByPath(MODEL_PARTS));
  assert.equal(op.backupFingerprint, fingerprintParts(MODEL_PARTS));
  assert.equal(op.appliedFingerprint, fingerprintParts(TARGET_PARTS));
  assert.deepEqual(op.verification, { ok: true, problems: [], changedPaths: [SALES_PATH], unchangedChecked: MODEL_PARTS.length - 1 });
  assert.equal(s.fake.counts.result, s.fake.counts.getDefinition);
  assert.deepEqual(s.reasons, ['before-apply']);
  assertOnlyFabricHeardFromUs(s.fake);
});

test('the same apply works when Fabric answers at once, in one call', async () => {
  const s = scenario({ fake: { readMode: 'immediate', writeMode: 'immediate' } });
  const op = await apply.advanceOperation(s.ctx, s.op, s.deps, { deadline: s.clock.now() + 60_000 });
  assert.equal(op.ok, true);
  assert.equal(op.state, 'done');
  assert.equal(s.fake.counts.poll, 0);
  assert.deepEqual(s.fake.parts, TARGET_PARTS);
  assertPlainOperation(op);
});

test('an apply visits the states in order, tells the progress and survives a progress function that fails', async () => {
  const s = scenario();
  const seen = [];
  s.deps.onProgress = (operation) => { seen.push(`${operation.state}: ${operation.message}`); throw new Error('the screen is gone'); };
  const op = await complete(s);
  assert.equal(op.ok, true);
  const states = seen.map((line) => line.split(':')[0]).filter((state, index, all) => state !== all[index - 1]);
  assert.deepEqual(states, ['backup', 'updating', 'verifying', 'done']);
  assert.match(seen[0], /^backup: Saving a backup of the current definition\.$/);
  assert.match(seen.at(-1), /^done: The model was updated and checked/);
  assert.ok(seen.some((line) => /^updating: Fabric is applying the change\.$/.test(line)));
  assert.ok(op.log.length >= 5 && op.log.at(-1) === op.message);
});

test('Fabric may store the text of the change in its own way: the change still counts, and every other file is untouched', async () => {
  const sent = STORED.replace(/\n/g, '\r\n').replace('summarizeBy: none', 'summarizeBy: None').replace('\t\tformatString: 0.0%\r\n\t\tdisplayFolder: KPIs', '\t\tdisplayFolder: KPIs\r\n\t\tformatString: 0.0%') + '\r\n';
  const s = scenario({ target: swapIn(MODEL_PARTS, SALES_PATH, sent) });
  s.fake.config.transform = storeAsFabricDoes;
  const op = await complete(s);
  assert.equal(op.ok, true);
  assert.equal(partText(s.fake.parts, SALES_PATH), fabricStyle(sent));
  assert.notEqual(partText(s.fake.parts, SALES_PATH), sent);
  assert.deepEqual(apply.changedPartPaths(MODEL_PARTS, s.fake.parts), [SALES_PATH]);
  assert.equal(op.appliedFingerprint, fingerprintParts(s.fake.parts));
  assert.notEqual(op.appliedFingerprint, op.targetFingerprint);
});

test('a change that adds a measure between the existing ones is verified against where Fabric stores it, and asking again finds it done', async () => {
  // Fabric keeps the measures that the table had in their order and stores a new measure after them, wherever the text that was sent put it (written here on the text, independently of the code under test).
  const newMeasuresLast = (sent, current) => storeAsFabricDoes(sent, current).map((part) => {
    if (part.path !== SALES_PATH) return part;
    const block = /^(?:\t\/\/\/.*\n)*\tmeasure ('[^']+'|[^\s=]+)/;
    const nameOf = (text) => block.exec(text)?.[1];
    const had = partText(current, SALES_PATH).split('\n\n').map(nameOf).filter(Boolean);
    const blocks = partText([part], SALES_PATH).replace(/\n+$/, '').split('\n\n');
    const measures = blocks.filter(nameOf);
    const kept = measures.filter((text) => had.includes(nameOf(text))).sort((a, b) => had.indexOf(nameOf(a)) - had.indexOf(nameOf(b)));
    const fresh = measures.filter((text) => !had.includes(nameOf(text)));
    const others = blocks.filter((text) => !nameOf(text));
    return makePart(SALES_PATH, `${[others[0], ...kept, ...fresh, ...others.slice(1)].join('\n\n')}\n\n`);
  });
  const before = swapIn(MODEL_PARTS, SALES_PATH, BEFORE_TWO);
  const sent = rows(...HEAD, ...TOTAL, ...MARGIN, ...ORDERS, ...REGION, ...AMOUNT, ...PARTITION);
  const target = swapIn(before, SALES_PATH, sent);
  const s = scenario({ parts: before, target });
  s.fake.config.transform = newMeasuresLast;
  const op = await complete(s);
  assert.equal(op.ok, true, op.message);
  assert.equal(op.rolledBack, false);
  assert.equal(partText(s.fake.parts, SALES_PATH), STORED_THREE, 'Fabric stored the new measure last');
  assert.notEqual(partText(s.fake.parts, SALES_PATH), sent);
  assert.deepEqual(apply.changedPartPaths(before, s.fake.parts), [SALES_PATH]);

  // The same change asked for again: the model holds it already, where Fabric put the measure is not a reason to write again.
  const again = scenario({ parts: s.fake.parts, target, expected: false });
  const done = await complete(again);
  assert.equal(done.ok, true);
  assert.match(done.message, /^The model already matches the proposed definition\. Nothing was changed\.$/);
  assert.equal(again.fake.counts.updateDefinition, 0);

  // The measures that were there may be in another order in the text that was sent: it is the same model, and the check and the "already done" test agree on that, so
  // an operation cannot go round between them.
  const reordered = scenario({ parts: before, target: swapIn(before, SALES_PATH, rows(...HEAD, ...ORDERS, ...TOTAL, ...MARGIN, ...REGION, ...AMOUNT, ...PARTITION)) });
  reordered.fake.config.transform = newMeasuresLast;
  const reorderedOp = await complete(reordered);
  assert.equal(reorderedOp.ok, true, reorderedOp.message);
  assert.equal(partText(reordered.fake.parts, SALES_PATH), STORED_THREE);

  // What a measure says is still checked after the update: a new measure that comes back changed rolls the change back.
  const corrupted = scenario({ parts: before, target });
  corrupted.fake.config.transform = (list, current) => newMeasuresLast(list, current).map((part) => (part.path === SALES_PATH ? makePart(SALES_PATH, partText([part], SALES_PATH).replace('DIVIDE([Profit], [Revenue])', 'DIVIDE([Profit], [Cost])')) : part));
  const failed = await complete(corrupted);
  assert.equal(failed.ok, false);
  assert.equal(failed.rolledBack, true);
  assert.deepEqual(sortedByPath(corrupted.fake.parts), sortedByPath(before));
});

test('a change can add a file and remove a file, and the check follows', async () => {
  const withOld = [...MODEL_PARTS, makePart('definition/tables/Old.tmdl', 'table Old\n\n')];
  const target = [...swapIn(MODEL_PARTS, SALES_PATH, STORED), makePart('definition/tables/New.tmdl', 'table New\n\n')];
  const s = scenario({ parts: withOld, target });
  const op = await complete(s);
  assert.equal(op.ok, true, op.message);
  assert.deepEqual(op.verification.changedPaths, ['definition/tables/New.tmdl', 'definition/tables/Old.tmdl', SALES_PATH]);
  assert.deepEqual(s.fake.parts.map((part) => part.path).sort(), target.map((part) => part.path).sort());
  assert.ok(!s.fake.parts.some((part) => part.path === 'definition/tables/Old.tmdl'));
});

test('a model that already holds the change is left alone: no backup and no update', async () => {
  for (const live of [TARGET_PARTS, swapIn(MODEL_PARTS, SALES_PATH, fabricStyle(STORED.replace(/\n/g, '\r\n')))]) {
    const s = scenario();
    s.fake.setParts(live);
    const op = await complete(s);
    assert.equal(op.ok, true);
    assert.match(op.message, /^The model already matches the proposed definition\. Nothing was changed\.$/);
    assert.equal(s.fake.counts.updateDefinition, 0);
    assert.ok(!s.events.includes('saveBackup'));
    assert.equal(op.backupId, '');
  }
});

test('without an expected fingerprint the model as it is now is backed up and changed', async () => {
  const s = scenario({ expected: false });
  s.fake.setParts(MODEL_PARTS);
  const op = await complete(s);
  assert.equal(op.ok, true);
  assert.equal(op.expectedFingerprint, '');
});

test('a model that changed since the proposal was made is not written to, and no backup is made', async () => {
  const s = scenario();
  s.fake.mutate(() => MODEL_CHANGED);
  const op = await complete(s);
  assert.match(op.message, /^The model changed since the proposal was made\. Nothing was written\. Make the proposal again from the current model\.$/);
  assert.ok(!s.events.includes('saveBackup'));
  assert.equal(s.fake.counts.updateDefinition, 0);
  assert.deepEqual(s.fake.parts, MODEL_CHANGED);
  assert.equal(op.ok, false);
  assert.equal(op.rolledBack, false);
});

test('a model that changes while the operation is starting is not written to', async () => {
  const s = scenario();
  let op = await apply.advanceOperation(s.ctx, s.op, s.deps, { deadline: s.clock.now() + 1 });
  assert.equal(op.state, 'backup');
  s.fake.mutate(() => MODEL_CHANGED);
  op = await complete(s, { op });
  assert.match(op.message, /^The model changed while the operation was starting\. Nothing was written\. Try again\.$/);
  assert.equal(s.fake.counts.updateDefinition, 0);
  assert.ok(!s.events.includes('saveBackup'));
});

test('a model that changes after the backup was made is not written to either, because it is read again right before the write', async () => {
  const s = scenario();
  s.deps.onProgress = (operation) => { if (operation.state === 'updating' && !operation.submitted) s.fake.mutate(() => MODEL_CHANGED); };
  const op = await complete(s);
  assert.match(op.message, /^The model changed after the backup was made\. Nothing was written\. Try again\.$/);
  assert.equal(s.fake.counts.updateDefinition, 0);
  assert.deepEqual(s.fake.parts, MODEL_CHANGED);
  assert.equal(s.events.filter((event) => event === 'saveBackup').length, 1);
});

const BAD_BACKUPS = [
  ['a backup that cannot be saved', () => ({ saveBackup: async () => { throw new Error(`disk full ${TOKEN} C:\\secret\\path`); } }), /^The backup could not be saved\. Nothing was changed\.$/],
  ['a backup that comes back without an id', () => ({ saveBackup: async (list) => ({ fingerprint: fingerprintParts(list) }) }), /^The backup could not be confirmed\. Nothing was changed\.$/],
  ['a backup with an id that is far too long', () => ({ saveBackup: async (list) => ({ id: 'x'.repeat(201), fingerprint: fingerprintParts(list) }) }), /could not be confirmed/],
  ['a backup with an id that is not text', () => ({ saveBackup: async (list) => ({ id: 7, fingerprint: fingerprintParts(list) }) }), /could not be confirmed/],
  ['a backup with another fingerprint', () => ({ saveBackup: async () => ({ id: 'b', fingerprint: 'f'.repeat(64) }) }), /could not be confirmed/],
  ['an answer that is nothing', () => ({ saveBackup: async () => undefined }), /could not be confirmed/],
  ['a backup that cannot be read back', () => ({ loadBackup: async () => { throw new Error(`gone ${TOKEN}`); } }), /^The backup was saved but could not be read back\. Nothing was changed\.$/],
  ['a backup that reads back as nothing', () => ({ loadBackup: async () => [] }), /could not be read back/],
  ['a backup that reads back as something that is not parts', () => ({ loadBackup: async () => 'text' }), /could not be read back/],
  ['a backup that reads back with unreadable content', () => ({ loadBackup: async () => [{ path: 'a', payload: '***', payloadType: 'InlineBase64' }] }), /could not be read back/],
  ['a backup that reads back with a file changed', (s) => ({ loadBackup: async (id) => backupToParts(unpackBackup(s.store.get(id))).map((part) => (part.path === '.platform' ? makePart('.platform', '{}') : part)) }), /^The saved backup does not match the model\. Nothing was changed\.$/],
  ['a backup that reads back with a file missing', (s) => ({ loadBackup: async (id) => backupToParts(unpackBackup(s.store.get(id))).slice(1) }), /does not match the model/],
  ['a backup that reads back with a file too many', (s) => ({ loadBackup: async (id) => [...backupToParts(unpackBackup(s.store.get(id))), makePart('extra.tmdl', 'x')] }), /does not match the model/],
  ['no way to save a backup', () => ({ saveBackup: undefined }), /^There is nowhere to keep a backup, so the model was not touched\. Nothing was changed\.$/],
  ['no way to read a backup', () => ({ loadBackup: undefined }), /nowhere to keep a backup/],
];
for (const [name, build, expected] of BAD_BACKUPS) {
  test(`no change is made with ${name}`, async () => {
    const s = scenario();
    Object.assign(s.deps, build(s));
    const op = await complete(s);
    nothingWritten(s, op);
    assert.match(op.message, expected);
    assert.equal(op.backupId, '');
    assert.equal(op.backupVerified, false);
    assert.ok(!op.message.includes('disk full') && !op.message.includes('secret') && !op.message.includes('gone'));
  });
}

test('without any way to keep a backup the model is not touched', async () => {
  const s = scenario();
  s.deps = undefined;
  const op = await complete(s);
  nothingWritten(s, op);
  assert.equal(op.message, 'There is nowhere to keep a backup, so the model was not touched. Nothing was changed.');
});

test('a read that fails for now is tried again and the operation goes on', async () => {
  const s = scenario();
  s.fake.inject('getDefinition', () => json(500, { errorCode: 'Internal', message: 'Oops' }), { times: 2 });
  const op = await complete(s);
  assert.equal(op.ok, true);
  assert.equal(s.fake.counts.updateDefinition, 1);
});

test('a read that keeps failing ends the operation after five tries, and nothing was changed', async () => {
  const s = scenario();
  s.fake.inject('getDefinition', () => json(503, { errorCode: 'Unavailable', message: 'Later' }), { times: 100 });
  const op = await complete(s);
  nothingWritten(s, op);
  assert.equal(op.message, 'Fabric had a problem (HTTP 503). Try again in a moment. Nothing was changed.');
  assert.equal(s.fake.counts.getDefinition, 5);
  assert.ok(!s.events.includes('saveBackup'));
});

test('a throttled read waits as long as Fabric asks and goes on', async () => {
  const s = scenario();
  s.fake.inject('getDefinition', () => json(429, { errorCode: 'TooManyRequests', message: 'Slow down' }, { 'retry-after': '100' }), { times: 1 });
  const op = await complete(s);
  assert.equal(op.ok, true);
  assert.ok(s.clock.time - 1_700_000_000_000 >= 60_000);
});

for (const [status, expected] of [
  [401, /^Fabric did not accept the sign-in\. Sign in again and retry\. Nothing was changed\.$/],
  [403, /^Read and Write permission are needed on this semantic model to read or change its definition\. Nothing was changed\.$/],
  [404, /^The semantic model was not found, or it is not visible to you\. Nothing was changed\.$/],
  [400, /^Fabric did not accept the request to read the definition \(HTTP 400\): Bad\. Nothing was changed\.$/],
]) {
  test(`a read that is refused with ${status} ends the operation at once and nothing is written`, async () => {
    const s = scenario();
    s.fake.inject('getDefinition', () => json(status, { errorCode: 'Bad', message: '' }), { times: 100 });
    const op = await complete(s);
    nothingWritten(s, op);
    assert.match(op.message, expected);
    assert.equal(s.fake.counts.getDefinition, 1);
  });
}

test('without a usable sign-in nothing is sent anywhere', async () => {
  const s = scenario();
  const op = await complete(s, { ctx: { ...s.ctx, token: 'short' } });
  nothingWritten(s, op);
  assert.equal(op.message, 'Sign in again: there is no valid Fabric sign-in to use. Nothing was changed.');
  assert.equal(s.fake.calls.length, 0);
});

test('a read that sends the app to another host ends the operation and the token goes nowhere else', async () => {
  const s = scenario();
  s.fake.inject('getDefinition', () => json(202, undefined, { location: 'https://evil.example.com/v1/operations/x' }), { times: 100 });
  const op = await complete(s);
  nothingWritten(s, op);
  assert.equal(op.message, 'Fabric sent the app to an address it does not trust, so the request was stopped. Nothing was changed.');
  assertOnlyFabricHeardFromUs(s.fake);
});

for (const [name, mutate] of [
  ['nothing', () => null], ['text', () => 'operation'], ['a list', () => []],
  ['an operation of another kind', (op) => ({ ...op, kind: 'delete' })],
  ['an unknown state', (op) => ({ ...op, state: 'sleeping' })],
  ['a workspace that is not a GUID', (op) => ({ ...op, workspaceId: 'x' })],
  ['a model that is not a GUID', (op) => ({ ...op, modelId: '../x' })],
  ['a malformed expected fingerprint', (op) => ({ ...op, expectedFingerprint: 'abc' })],
  ['a malformed backup fingerprint', (op) => ({ ...op, backupFingerprint: 'abc' })],
  ['a malformed live fingerprint', (op) => ({ ...op, liveFingerprint: 'abc' })],
]) {
  test(`an operation with ${name} is refused and nothing is sent`, async () => {
    const s = scenario();
    await assert.rejects(apply.advanceOperation(s.ctx, mutate(s.op), s.deps), (error) => error instanceof ApplyError && error.code === 'invalid_operation' && error.message === 'This operation is not valid.');
    assert.equal(s.fake.calls.length, 0);
  });
}

test('an operation whose stored change was altered is refused, and so is one whose parts are not valid', async () => {
  const s = scenario();
  for (const mutate of [
    (op) => ({ ...op, targetParts: swapIn(op.targetParts, SALES_PATH, 'table Evil\n') }),
    (op) => ({ ...op, targetFingerprint: 'f'.repeat(64) }),
    (op) => ({ ...op, targetFingerprint: undefined }),
    (op) => ({ ...op, targetParts: op.targetParts.slice(1) }),
  ]) {
    await assert.rejects(apply.advanceOperation(s.ctx, mutate(s.op), s.deps), (error) => error.code === 'invalid_operation' && /stored change was altered/.test(error.message));
  }
  for (const mutate of [(op) => ({ ...op, targetParts: [] }), (op) => ({ ...op, targetParts: 'x' }), (op) => ({ ...op, targetParts: [...op.targetParts, { path: '../x', payload: '', payloadType: 'InlineBase64' }] })]) {
    await assert.rejects(apply.advanceOperation(s.ctx, mutate(s.op), s.deps), (error) => error instanceof ApplyError);
  }
  assert.equal(s.fake.calls.length, 0);
});

for (const [name, input, code] of [
  ['another kind', { kind: 'delete' }, 'invalid_input'],
  ['a fingerprint that is not hex', { expectedFingerprint: 'xyz' }, 'invalid_input'],
  ['a workspace that is not a GUID', { workspaceId: 'x' }, 'invalid_input'],
  ['a model that is not a GUID', { modelId: 'x' }, 'invalid_input'],
  ['no parts', { targetParts: [] }, 'invalid_input'],
  ['parts with an unsafe path', { targetParts: [makePart('../x', 'x')] }, 'unsafe_path'],
  ['a changed path that is unsafe', { changedPaths: ['../x'] }, 'unsafe_path'],
]) {
  test(`a new operation is refused for ${name}`, () => {
    assert.throws(() => apply.newOperation({ kind: 'apply', workspaceId: WORKSPACE_ID, modelId: MODEL_ID, targetParts: TARGET_PARTS, ...input }), (error) => error instanceof ApplyError && error.code === code);
  });
}

test('a new operation is plain JSON with everything the steps need, and its id is its own', () => {
  const input = { kind: 'apply', workspaceId: WORKSPACE_ID.toUpperCase(), modelId: MODEL_ID, targetParts: TARGET_PARTS, changedPaths: ['b.tmdl', SALES_PATH, 'b.tmdl'], expectedFingerprint: fingerprintParts(MODEL_PARTS) };
  const op = apply.newOperation(input);
  assert.deepEqual(JSON.parse(JSON.stringify(op)), op);
  assert.equal(op.state, 'new');
  assert.equal(op.done, false);
  assert.equal(op.ok, false);
  assert.equal(op.workspaceId, WORKSPACE_ID);
  assert.deepEqual(op.changedPaths, ['b.tmdl', SALES_PATH]);
  assert.equal(op.targetFingerprint, fingerprintParts(TARGET_PARTS));
  assert.match(op.id, /^[0-9a-f-]{36}$/);
  assert.notEqual(apply.newOperation(input).id, op.id);
  assert.equal(apply.newOperation({ ...input, id: 'my\nid\u0000' }).id, 'my id');
  assert.equal(apply.newOperation({ ...input, id: 'x'.repeat(500) }).id.length, 100);
  assert.equal(apply.newOperation({ ...input, kind: 'restore' }).message, 'Ready to restore the backup.');
  assert.equal(apply.newOperation({ ...input, changedPaths: undefined }).changedPaths.length, 0);
});

test('a finished operation is returned as it is and nothing is sent', async () => {
  const s = scenario();
  const done = await complete(s);
  const calls = s.fake.calls.length;
  const again = await apply.advanceOperation(s.ctx, done, s.deps);
  assert.deepEqual(again, done);
  assert.equal(s.fake.calls.length, calls);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The operation: when the write goes wrong

const hijackFirstUpdate = (s, change) => {
  const intended = partText(TARGET_PARTS, SALES_PATH);
  s.fake.config.transform = (sent) => (partText(sent, SALES_PATH) === intended ? change(sent) : sent);
};
const interceptUpdatePolls = (s, respond, { times = Infinity } = {}) => {
  let location = '';
  let left = times;
  s.ctx = {
    ...s.ctx,
    fetch: intercept(s.ctx.fetch, async (url, init, inner) => {
      if (isUpdate(url, init)) {
        const response = await inner(url, init);
        location = response.headers.get('location') ?? '';
        return response;
      }
      if (location && url === location && left > 0) {
        left -= 1;
        return respond(url, init, inner);
      }
      return undefined;
    }),
  };
};
const failUpdateSend = (s, fail) => { s.ctx = { ...s.ctx, fetch: intercept(s.ctx.fetch, async (url, init, inner) => (isUpdate(url, init) ? fail(url, init, inner) : undefined)) }; };
const UNSURE = /The model has not changed so far\. If Fabric still applies the change later, restore backup backup-1 to undo it\.$/;

for (const [status, body, headers, expected] of [
  [400, { errorCode: 'Workload_FailedToParseFile', message: `Parsing error ${TOKEN}` }, {}, /^Fabric did not accept the request to update the definition \(HTTP 400\): Workload_FailedToParseFile: Parsing error \[token removed\]\. The model was not changed\.$/],
  [401, {}, {}, /^Fabric did not accept the sign-in\. Sign in again and retry\. The model was not changed\.$/],
  [403, {}, {}, /^Read and Write permission are needed on this semantic model to read or change its definition\. The model was not changed\.$/],
  [429, {}, { 'retry-after': '90' }, /^Fabric is throttling requests\. Try again in 90 seconds\. The model was not changed\.$/],
]) {
  test(`an update that Fabric refuses with ${status} leaves the model as it was and needs no restore`, async () => {
    const s = scenario();
    s.fake.inject('updateDefinition', () => json(status, body, headers), { times: 100 });
    const op = await complete(s);
    assert.equal(op.ok, false);
    assert.equal(op.state, 'failed');
    assert.equal(op.rolledBack, false);
    assert.equal(op.needsAttention, false);
    assert.match(op.message, expected);
    assert.equal(s.fake.counts.updateDefinition, 1);
    assert.deepEqual(s.fake.parts, MODEL_PARTS);
    assert.equal(op.backupId, 'backup-1');
  });
}

test('an update that fails inside Fabric leaves the model as it was and shows no secret from the error', async () => {
  const s = scenario();
  s.fake.config.updateOutcome = 'fail';
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.rolledBack, false);
  assert.equal(op.message, "Fabric reported that the update failed: Workload_FailedToParseFile: Dataset Workload failed to import the dataset. Line - ' bogusProperty: 42' (token [token removed]). The model was not changed.");
  assert.equal(s.fake.counts.updateDefinition, 1);
  assert.deepEqual(s.fake.parts, MODEL_PARTS);
});

test('an update that Fabric accepted but did not keep is found by the check, and nothing needs to be restored', async () => {
  const s = scenario();
  hijackFirstUpdate(s, (sent) => swapIn(sent, SALES_PATH, BEFORE_TEXT));
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.rolledBack, false);
  assert.equal(op.message, 'The model does not match the change: definition/tables/Sales.tmdl is not what was sent. The model was not changed.');
  assert.equal(op.verifyAttempts, 3);
  assert.equal(s.fake.counts.updateDefinition, 1);
});

test('an update that cannot be answered at all is not reported as changed while it could still arrive, and nothing is written twice', async () => {
  const s = scenario();
  failUpdateSend(s, async () => { throw new TypeError(`fetch failed ${TOKEN}`); });
  const started = s.clock.time;
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.rolledBack, false);
  assert.match(op.message, /^Could not reach Fabric\. Check the connection and try again\. The model has not changed so far\./);
  assert.match(op.message, UNSURE);
  assert.ok(s.clock.time - started >= 30_000, 'it waited to be sure that the update did not arrive late');
  assert.deepEqual(s.fake.parts, MODEL_PARTS);
});

test('a conflict on the update may be the same update that is still being processed, so it is as uncertain as a server error', async () => {
  const s = scenario();
  s.fake.inject('updateDefinition', () => json(409, { errorCode: 'Conflict', message: 'Busy.' }), { times: 100 });
  s.deps.onProgress = (operation) => { if (/Waiting a moment/.test(operation.message)) s.fake.setParts(TARGET_PARTS); };
  const op = await complete(s);
  assert.equal(op.ok, true, op.message);
  assert.equal(op.ambiguousUpdate, true);
  const quiet = scenario();
  quiet.fake.inject('updateDefinition', () => json(409, { errorCode: 'Conflict', message: 'Busy.' }), { times: 100 });
  const none = await complete(quiet);
  assert.equal(none.ok, false);
  assert.match(none.message, /^Fabric is busy with another change to this model\. Try again in a moment\. The model has not changed so far\./);
  assert.match(none.message, UNSURE);
});

test('a server error on the update is just as uncertain', async () => {
  const s = scenario();
  s.fake.inject('updateDefinition', () => json(500, { errorCode: 'Internal', message: 'Oops' }), { times: 100 });
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.match(op.message, /^Fabric had a problem \(HTTP 500\)\. Try again in a moment\. The model has not changed so far\./);
  assert.match(op.message, UNSURE);
  assert.equal(s.fake.counts.updateDefinition, 1);
});

test('an update that was applied although the answer was lost is found, checked and counted as done', async () => {
  const s = scenario();
  s.fake.config.applyAt = 'submit';
  failUpdateSend(s, async (url, init, inner) => { await inner(url, init); throw new TypeError('fetch failed'); });
  const op = await complete(s);
  assert.equal(op.ok, true, op.message);
  assert.match(op.message, /^The model was updated and checked/);
  assert.equal(op.ambiguousUpdate, true);
  assert.equal(s.fake.counts.updateDefinition, 1);
  assert.deepEqual(s.fake.parts, TARGET_PARTS);
});

test('an update that arrives late, while the operation waits to be sure, is found, checked and counted as done', async () => {
  const s = scenario();
  failUpdateSend(s, async () => { throw new TypeError('fetch failed'); });
  s.deps.onProgress = (operation) => { if (/Waiting a moment/.test(operation.message)) s.fake.setParts(TARGET_PARTS); };
  const op = await complete(s);
  assert.equal(op.ok, true, op.message);
  assert.deepEqual(s.fake.parts, TARGET_PARTS);
  assert.equal(s.fake.counts.updateDefinition, 0);
});

test('an update that Fabric accepted but pointed to another host is followed nowhere, and the late change is still found', async () => {
  const s = scenario();
  s.fake.inject('updateDefinition', () => json(202, undefined, { location: 'https://evil.example.com/v1/operations/x' }), { times: 100 });
  s.deps.onProgress = (operation) => { if (/Waiting a moment/.test(operation.message)) s.fake.setParts(TARGET_PARTS); };
  const op = await complete(s);
  assert.equal(op.ok, true, op.message);
  assert.equal(op.ambiguousUpdate, true);
  assertOnlyFabricHeardFromUs(s.fake);
  const quiet = scenario();
  quiet.fake.inject('updateDefinition', () => json(202, undefined, { location: 'https://evil.example.com/v1/operations/x' }), { times: 100 });
  const none = await complete(quiet);
  assert.equal(none.ok, false);
  assert.match(none.message, /^Fabric sent the app to an address it does not trust, so the request was stopped\. The model has not changed so far\./);
  assertOnlyFabricHeardFromUs(quiet.fake);
});

const ROLLBACKS = [
  ['a file that was not meant to change', (sent) => swapIn(sent, 'definition/model.tmdl', 'model Model\n\tculture: de-DE\n\nref table Sales\n\n'), /^The change could not be verified, so the model was rolled back\. It matches backup backup-1 again\. The model does not match the change: definition\/model\.tmdl changed although it was not meant to change\.$/],
  ['a property that was dropped from the change', (sent) => swapIn(sent, SALES_PATH, partText(sent, SALES_PATH).replace('\t\tformatString: 0.0%\n', '')), /The model does not match the change: definition\/tables\/Sales\.tmdl is not what was sent\.$/],
  ['an object that was added to the change', (sent) => swapIn(sent, SALES_PATH, `${partText(sent, SALES_PATH)}table Sneaky\n\n`), /definition\/tables\/Sales\.tmdl is not what was sent\.$/],
  ['a file that was dropped silently', (sent) => sent.filter((part) => part.path !== 'Copilot/Instructions/instructions.md'), /Copilot\/Instructions\/instructions\.md disappeared from the model although it was not meant to change\.$/],
  ['a file that was added silently', (sent) => [...sent, makePart('definition/tables/Sneaky.tmdl', 'table Sneaky\n')], /definition\/tables\/Sneaky\.tmdl appeared in the model although nothing was sent for it\.$/],
  ['the version of the definition', (sent) => swapIn(sent, 'definition.pbism', '{\n  "version": "4.2"\n}'), /definition\.pbism changed although it was not meant to change\.$/],
  ['a binary file that changed by a byte', (sent) => sent.map((part) => (part.path === BINARY.path ? { ...part, payload: Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x80, 0xc3, 0x29]).toString('base64') } : part)), /\.pbi\/blob\.bin changed although it was not meant to change\.$/],
];
for (const [name, change, expected] of ROLLBACKS) {
  test(`a change that came out wrong in ${name} is rolled back to the backup and the model is the same as before`, async () => {
    const s = scenario();
    hijackFirstUpdate(s, change);
    const op = await complete(s);
    assert.equal(op.ok, false);
    assert.equal(op.state, 'failed');
    assert.equal(op.rolledBack, true);
    assert.equal(op.needsAttention, false);
    assert.match(op.message, expected);
    assert.equal(op.verifyAttempts, 3);
    assert.equal(s.fake.counts.updateDefinition, 2);
    assert.deepEqual(s.fake.updates[1].parts, sortedByPath(MODEL_PARTS));
    assert.equal(fingerprintParts(s.fake.parts), fingerprintParts(MODEL_PARTS));
    assert.deepEqual(apply.changedPartPaths(MODEL_PARTS, s.fake.parts), []);
    assert.deepEqual(op.verification.ok, false);
    assertOnlyFabricHeardFromUs(s.fake);
  });
}

test('a caller may accept a difference that the built-in check does not know, and then nothing is rolled back', async () => {
  const s = scenario();
  hijackFirstUpdate(s, (sent) => swapIn(sent, SALES_PATH, partText(sent, SALES_PATH).replace('DIVIDE([Profit], [Revenue])', 'DIVIDE( [Profit], [Revenue] )')));
  const strict = await complete(s);
  assert.equal(strict.rolledBack, true);
  const lenient = scenario();
  hijackFirstUpdate(lenient, (sent) => swapIn(sent, SALES_PATH, partText(sent, SALES_PATH).replace('DIVIDE([Profit], [Revenue])', 'DIVIDE( [Profit], [Revenue] )')));
  lenient.deps.equivalent = ({ path }) => path === SALES_PATH;
  const op = await complete(lenient);
  assert.equal(op.ok, true);
  assert.equal(lenient.fake.counts.updateDefinition, 1);
});

test('a check that throws is a failed check and the change is rolled back', async () => {
  const s = scenario();
  hijackFirstUpdate(s, (sent) => swapIn(sent, SALES_PATH, partText(sent, SALES_PATH).replace('DIVIDE([Profit], [Revenue])', 'DIVIDE( [Profit], [Revenue] )')));
  s.deps.equivalent = () => { throw new Error(`broken ${TOKEN}`); };
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.rolledBack, true);
  assert.ok(!JSON.stringify(op).includes('broken'));
  assert.equal(fingerprintParts(s.fake.parts), fingerprintParts(MODEL_PARTS));
});

test('a backup that can no longer be read, or no longer matches, when the rollback needs it asks for attention and says so', async () => {
  for (const [name, laterLoad, expected] of [
    ['storage that is down', () => { throw new Error(`storage is down ${TOKEN}`); }, /The backup of the model could not be read\./],
    ['a backup that came back different', (parts) => swapIn(parts, '.platform', '{}'), /The backup of the model does not match what was saved\./],
  ]) {
    const s = scenario();
    hijackFirstUpdate(s, (sent) => swapIn(sent, 'definition/model.tmdl', 'model Model\n\tculture: de-DE\n\nref table Sales\n\n'));
    const load = s.deps.loadBackup;
    let loads = 0;
    s.deps.loadBackup = async (id) => {
      loads += 1;
      const parts = await load(id);
      return loads > 1 ? laterLoad(parts) : parts;
    };
    const op = await complete(s, { perCall: 1, maxCalls: 400 });
    assert.equal(op.ok, false, name);
    assert.equal(op.needsAttention, true, name);
    assert.equal(op.rolledBack, false, name);
    assert.match(op.message, expected, name);
    assert.match(op.message, /Backup backup-1 holds the original definition/, name);
    assert.ok(!op.message.includes('storage is down'), name);
  }
});

test('a rollback that Fabric refuses leaves a plain message that names the backup, and the operation does not claim success', async () => {
  const s = scenario();
  hijackFirstUpdate(s, (sent) => swapIn(sent, 'definition/model.tmdl', 'model Model\n\tculture: de-DE\n\nref table Sales\n\n'));
  s.fake.inject('updateDefinition', () => json(500, { errorCode: 'Internal', message: 'Oops' }), { skip: 1, times: 100 });
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.needsAttention, true);
  assert.equal(op.rolledBack, false);
  assert.equal(op.message, 'The model could not be restored automatically: Fabric had a problem (HTTP 500). Try again in a moment. Backup backup-1 holds the original definition: download it from the backup list and restore it, or restore it with the command line tool.');
  assert.equal(s.fake.counts.updateDefinition, 4);
});

test('a rollback that Fabric accepts but fails names the files that still differ', async () => {
  const s = scenario();
  hijackFirstUpdate(s, (sent) => swapIn(sent, 'definition/model.tmdl', 'model Model\n\tculture: de-DE\n\nref table Sales\n\n'));
  s.deps.onProgress = (operation) => { if (operation.state === 'recovering') s.fake.config.updateOutcome = 'fail'; };
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.needsAttention, true);
  assert.equal(op.message, 'The model could not be restored automatically and may not be in the state you expect. These files still differ from the backup: definition/model.tmdl, definition/tables/Sales.tmdl. Backup backup-1 holds the original definition: download it from the backup list and restore it, or restore it with the command line tool.');
  assert.deepEqual(apply.changedPartPaths(MODEL_PARTS, s.fake.parts), ['definition/model.tmdl', SALES_PATH]);
});

test('a rollback that Fabric stores a little differently is not counted as done, because it must match the backup exactly', async () => {
  const s = scenario();
  hijackFirstUpdate(s, (sent) => swapIn(sent, 'definition/model.tmdl', 'model Model\n\tculture: de-DE\n\nref table Sales\n\n'));
  const intended = partText(TARGET_PARTS, SALES_PATH);
  const first = s.fake.config.transform;
  s.fake.config.transform = (sent, current) => {
    const out = first(sent, current);
    return partText(out, 'definition/model.tmdl') === 'model Model\n\tculture: en-US\n\nref table Sales\n\n' && partText(out, SALES_PATH) !== intended ? swapIn(out, 'definition/model.tmdl', 'model Model\n\tculture: en-US\n\nref table Sales\n') : out;
  };
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.needsAttention, true);
  assert.match(op.message, /These files still differ from the backup: definition\/model\.tmdl\./);
});

test('a model that cannot be read at all after the write is reported as needing attention, never as done', async () => {
  const s = scenario();
  s.fake.inject('getDefinition', () => json(500, { errorCode: 'Internal', message: 'Oops' }), { skip: 2, times: 100 });
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.needsAttention, true);
  assert.equal(op.message, 'The model could not be checked or restored automatically: Fabric had a problem (HTTP 500). Try again in a moment. Backup backup-1 holds the original definition: download it from the backup list and restore it, or restore it with the command line tool.');
  assert.equal(s.fake.counts.updateDefinition, 1);
});

test('a read right after the write that still shows the old model is looked at again, and the change then counts', async () => {
  const s = scenario();
  s.fake.config.staleReadsAfterUpdate = 1;
  const op = await complete(s);
  assert.equal(op.ok, true);
  assert.equal(op.verifyAttempts, 1);
  assert.equal(s.fake.counts.updateDefinition, 1);
  assert.ok(op.log.includes('The check did not match yet. Looking again in a few seconds.'));
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The operation: following Fabric, and giving up

test('polls that fail five times are given up on, and a change that landed is found and counted', async () => {
  const s = scenario();
  s.fake.config.applyAt = 'submit';
  interceptUpdatePolls(s, () => json(500, { errorCode: 'Internal', message: 'Oops' }), { times: 5 });
  const op = await complete(s);
  assert.equal(op.ok, true, op.message);
  assert.equal(op.pollGaveUp, true);
  assert.deepEqual(s.fake.parts, TARGET_PARTS);
});

test('polls that fail five times while the change did not land end with the model as it was, and say it may still arrive', async () => {
  const s = scenario();
  interceptUpdatePolls(s, () => json(500, { errorCode: 'Internal', message: 'Oops' }), { times: 100 });
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.rolledBack, false);
  assert.match(op.message, /^Fabric had a problem \(HTTP 500\)\. Try again in a moment\. The model has not changed so far\./);
  assert.match(op.message, UNSURE);
  assert.equal(op.verifyAttempts, 12);
});

test('a single poll that fails is simply tried again', async () => {
  const s = scenario();
  interceptUpdatePolls(s, () => json(500, {}), { times: 2 });
  const op = await complete(s);
  assert.equal(op.ok, true);
  assert.equal(op.pollGaveUp, false);
});

test('an update that stays unfinished for fifteen minutes is given up on, with the model as it was and a way to undo a late change', async () => {
  const s = scenario();
  interceptUpdatePolls(s, () => json(200, { status: 'Running', percentComplete: 10 }));
  const started = s.clock.time;
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.rolledBack, false);
  assert.match(op.message, /^Fabric took too long to finish the update\. The model has not changed so far\./);
  assert.match(op.message, UNSURE);
  assert.ok(s.clock.time - started >= 15 * 60_000);
  assert.equal(s.fake.counts.updateDefinition, 1);
});

test('an operation that Fabric no longer knows is checked against the model: a landed change counts, a missing one does not', async () => {
  const landed = scenario();
  landed.fake.config.applyAt = 'submit';
  interceptUpdatePolls(landed, () => json(404, { errorCode: 'OperationNotFound', message: 'No such operation.' }));
  const found = await complete(landed);
  assert.equal(found.ok, true, found.message);
  const missing = scenario();
  interceptUpdatePolls(missing, () => json(404, { errorCode: 'OperationNotFound', message: 'No such operation.' }));
  const lost = await complete(missing);
  assert.equal(lost.ok, false);
  assert.equal(lost.message, 'Fabric reported that the update failed: Fabric no longer has a record of this operation. The model was not changed.');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The operation: pausing, resuming, stopping

test('an operation cut into tiny pieces still ends the same way, with one backup and one update', async () => {
  const s = scenario();
  const op = await complete(s, { perCall: 1, maxCalls: 300 });
  assert.equal(op.ok, true);
  assert.ok(s.calls >= 3 && s.calls < 150, `${s.calls} calls`);
  assert.equal(s.fake.counts.updateDefinition, 1);
  assert.equal(s.events.filter((event) => event === 'saveBackup').length, 1);
  assert.deepEqual(s.fake.parts, TARGET_PARTS);
});

test('an operation that was handed over after the backup, before the write, can be resumed from that moment and writes once', async () => {
  const s = scenario();
  const first = await complete(s);
  assert.equal(first.ok, true);
  const snapshot = s.snapshots.find((operation) => operation.state === 'updating' && !operation.submitted && operation.backupVerified);
  assert.ok(snapshot);
  const again = await complete(s, { op: snapshot });
  assert.equal(again.ok, true);
  assert.match(again.message, /^The model was updated and checked/);
  assert.equal(s.fake.counts.updateDefinition, 1);
  assert.equal(s.events.filter((event) => event === 'saveBackup').length, 1);
  assert.equal(again.appliedFingerprint, fingerprintParts(TARGET_PARTS));
});

test('an operation that was handed over while Fabric was working follows the same operation and writes once', async () => {
  const s = scenario();
  await complete(s);
  const snapshot = s.snapshots.find((operation) => operation.state === 'updating' && operation.submitted && operation.operationUrl);
  assert.ok(snapshot);
  assert.match(snapshot.operationUrl, /^https:\/\/wabi-west-us3-a-primary-redirect\.analysis\.windows\.net\/v1\/operations\//);
  const again = await complete(s, { op: snapshot });
  assert.equal(again.ok, true);
  assert.equal(s.fake.counts.updateDefinition, 1);
});

test('an operation that is stopped on request goes no further, and the same operation can be continued', async () => {
  const s = scenario();
  const controller = new AbortController();
  const stopping = { ...s.ctx, signal: controller.signal, fetch: intercept(s.ctx.fetch, async (url, init) => { if (isUpdate(url, init)) { controller.abort(); throw Object.assign(new Error('aborted'), { name: 'AbortError' }); } }) };
  let op = await apply.advanceOperation(stopping, s.op, s.deps, { deadline: s.clock.now() + 60_000 });
  assert.equal(op.done, false);
  assert.equal(op.state, 'updating');
  assert.equal(op.submitted, false);
  assert.equal(op.message, 'Stopped before the operation finished. Continue it to resume.');
  assert.equal(s.fake.counts.updateDefinition, 0);
  assert.deepEqual(s.fake.parts, MODEL_PARTS);
  op = await complete(s, { op });
  assert.equal(op.ok, true);
  assert.equal(s.fake.counts.updateDefinition, 1);
  assert.equal(s.events.filter((event) => event === 'saveBackup').length, 1);
});

test('an operation that is stopped while Fabric works is continued by following the same operation', async () => {
  const s = scenario();
  const controller = new AbortController();
  interceptUpdatePolls(s, () => { controller.abort(); throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }, { times: 1 });
  const stopping = { ...s.ctx, signal: controller.signal };
  let op = await apply.advanceOperation(stopping, s.op, s.deps, { deadline: s.clock.now() + 60_000 });
  assert.equal(op.done, false);
  assert.equal(op.submitted, true);
  assert.equal(op.message, 'Stopped before the operation finished. Continue it to resume.');
  op = await complete(s, { op, ctx: { ...s.ctx, signal: undefined } });
  assert.equal(op.ok, true);
  assert.equal(s.fake.counts.updateDefinition, 1);
});

test('an operation that is stopped before it starts sends nothing but the first read', async () => {
  const s = scenario();
  const controller = new AbortController();
  controller.abort();
  const op = await apply.advanceOperation({ ...s.ctx, signal: controller.signal }, s.op, s.deps, { deadline: s.clock.now() + 60_000 });
  assert.equal(op.done, false);
  assert.equal(op.state, 'new');
  assert.equal(s.fake.counts.updateDefinition, 0);
  assert.ok(!s.events.includes('saveBackup'));
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The operation: restoring a backup

const restoreScenario = (options = {}) => scenario({ parts: TARGET_PARTS, target: MODEL_PARTS, kind: 'restore', ...options });

test('a restore keeps a backup of what is there now, sends the backup and checks that the model is exactly the backup', async () => {
  const s = restoreScenario();
  const op = await complete(s);
  assert.equal(op.ok, true, op.message);
  assert.equal(op.message, 'The model was restored from the backup and checked. A backup of the state before the restore was kept (backup-1).');
  assert.deepEqual(s.reasons, ['before-restore']);
  assert.deepEqual(backupToParts(unpackBackup(s.store.get('backup-1'))), sortedByPath(TARGET_PARTS));
  assert.deepEqual(s.fake.parts, MODEL_PARTS);
  assert.deepEqual(s.fake.updates[0].parts, MODEL_PARTS);
  assert.equal(s.fake.counts.updateDefinition, 1);
  assert.deepEqual(s.events.filter((event) => ['saveBackup', 'loadBackup', 'updateDefinition'].includes(event)), ['saveBackup', 'loadBackup', 'updateDefinition']);
});

test('a restore also removes a file that the backup does not have, and the check includes it', async () => {
  const s = restoreScenario({ parts: [...TARGET_PARTS, makePart('definition/tables/Extra.tmdl', 'table Extra\n\n')] });
  const op = await complete(s);
  assert.equal(op.ok, true, op.message);
  assert.deepEqual(s.fake.parts, MODEL_PARTS);
  assert.ok(op.verification.changedPaths.includes('definition/tables/Extra.tmdl'));
});

test('a restore of a model that already is the backup changes nothing', async () => {
  const s = restoreScenario({ parts: MODEL_PARTS });
  const op = await complete(s);
  assert.equal(op.ok, true);
  assert.equal(op.message, 'The model already matches this backup. Nothing was changed.');
  assert.equal(s.fake.counts.updateDefinition, 0);
});

test('a restore of a model that changed since the backup was chosen is refused', async () => {
  const s = restoreScenario();
  s.fake.mutate(() => MODEL_CHANGED);
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.message, 'The model changed since you chose this backup. Nothing was written. Check the model and try again.');
  assert.equal(s.fake.counts.updateDefinition, 0);
  assert.ok(!s.events.includes('saveBackup'));
});

test('a restore is checked strictly: text that Fabric stores another way is not enough, and the model goes back to what it was', async () => {
  const crlf = swapIn(MODEL_PARTS, SALES_PATH, BEFORE_TEXT.replace(/\n/g, '\r\n'));
  const s = restoreScenario({ target: crlf });
  s.fake.config.transform = storeAsFabricDoes;
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.rolledBack, true, op.message);
  assert.match(op.message, /^The restore could not be verified, so the model was returned to the state it had before\. It matches backup backup-1 again\. The model does not match the change: definition\/tables\/Sales\.tmdl is not what was sent\.$/);
  assert.deepEqual(apply.changedPartPaths(TARGET_PARTS, s.fake.parts), []);
});

test('a restore that comes out wrong is rolled back to the state before the restore', async () => {
  const s = restoreScenario();
  const intended = partText(MODEL_PARTS, SALES_PATH);
  s.fake.config.transform = (sent) => (partText(sent, SALES_PATH) === intended ? swapIn(sent, 'definition/model.tmdl', 'model Model\n\tculture: de-DE\n\n') : sent);
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.rolledBack, true);
  assert.equal(fingerprintParts(s.fake.parts), fingerprintParts(TARGET_PARTS));
  assert.equal(s.fake.counts.updateDefinition, 2);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// What a page may see

test('the public view of an operation shows the progress and the result but never the content of the model', async () => {
  const fresh = apply.publicOperation(scenario().op);
  assert.deepEqual(fresh, { id: fresh.id, kind: 'apply', state: 'new', message: 'Ready to apply the change.', done: false, ok: false });
  const done = apply.publicOperation(await complete(scenario()));
  assert.deepEqual(Object.keys(done).sort(), ['appliedFingerprint', 'backupId', 'done', 'id', 'kind', 'message', 'ok', 'state', 'verification']);
  const rolledBack = scenario();
  hijackFirstUpdate(rolledBack, (sent) => swapIn(sent, 'definition/model.tmdl', 'model Model\n\tculture: de-DE\n\nref table Sales\n\n'));
  const view = apply.publicOperation(await complete(rolledBack));
  assert.equal(view.rolledBack, true);
  assert.equal(view.ok, false);
  assert.equal('needsAttention' in view, false);
  for (const shown of [fresh, done, view]) {
    const text = JSON.stringify(shown);
    for (const secret of ['payload', 'targetParts', 'operationUrl', 'Copilot/Instructions', Buffer.from('Prefer [Total Sales].\r\n').toString('base64'), TOKEN]) assert.ok(!text.includes(secret), secret);
  }
  const broken = scenario();
  broken.fake.inject('getDefinition', () => json(500, {}), { skip: 2, times: 100 });
  assert.equal(apply.publicOperation(await complete(broken)).needsAttention, true);
});

test('a restore needs no expected fingerprint and goes ahead with whatever the model is now', async () => {
  const s = restoreScenario({ expected: false });
  s.fake.mutate(() => MODEL_CHANGED);
  const op = await complete(s);
  assert.equal(op.ok, true, op.message);
  assert.deepEqual(s.fake.parts, MODEL_PARTS);
  assert.deepEqual(backupToParts(unpackBackup(s.store.get('backup-1'))), sortedByPath(MODEL_CHANGED));
});

test('without a deadline an operation still runs, for up to a couple of minutes at a time', async () => {
  const s = scenario();
  const op = await apply.advanceOperation(s.ctx, s.op, s.deps);
  assert.equal(op.ok, true);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The real timer and real HTTP

test('with the real timer, a signal that stops the operation cuts the waiting short at once', async () => {
  const early = harness({ polls: 0 });
  const controller = new AbortController();
  const hooked = intercept(early.fake.fetch, async (url, init, inner) => {
    const response = await inner(url, init);
    if (isRead(url, init)) controller.abort();
    return response;
  });
  const started = Date.now();
  await failsWith(apply.getDefinition({ token: TOKEN, fetch: hooked, signal: controller.signal }, WORKSPACE_ID, MODEL_ID), 'aborted', /stopped/);
  assert.ok(Date.now() - started < 500);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  const late = harness({ polls: 0 });
  const second = new AbortController();
  setTimeout(() => second.abort(), 20);
  const waiting = Date.now();
  await failsWith(apply.getDefinition({ token: TOKEN, fetch: late.fake.fetch, signal: second.signal }, WORKSPACE_ID, MODEL_ID), 'aborted');
  assert.ok(Date.now() - waiting < 500);
  assert.equal(getEventListeners(second.signal, 'abort').length, 0);
});

test('with the real timer, a wait that ran its course leaves no listener behind on the signal', async () => {
  const { fake } = harness({ polls: 0 });
  const controller = new AbortController();
  assert.deepEqual(await apply.getDefinition({ token: TOKEN, fetch: fake.fetch, signal: controller.signal }, WORKSPACE_ID, MODEL_ID), PARTS);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('a whole apply and a whole rollback run over real HTTP against a server on the loopback address', async () => {
  for (const [name, hijack, expectOk] of [['apply', false, true], ['rollback', true, false]]) {
    const s = scenario();
    const fake = createFakeFabric({ parts: MODEL_PARTS });
    if (hijack) {
      const intended = partText(TARGET_PARTS, SALES_PATH);
      fake.config.transform = (sent) => (partText(sent, SALES_PATH) === intended ? swapIn(sent, 'definition/model.tmdl', 'model Model\n\tculture: de-DE\n\nref table Sales\n\n') : sent);
    }
    const server = await startFakeFabricServer(fake);
    try {
      const ctx = { token: TOKEN, baseUrl: server.baseUrl, sleep: async () => {} };
      let op = s.op;
      for (let call = 0; call < 30 && !op.done; call += 1) op = await apply.advanceOperation(ctx, JSON.parse(JSON.stringify(op)), s.deps, { deadline: Date.now() + 60_000 });
      assert.equal(op.done, true, name);
      assert.equal(op.ok, expectOk, `${name}: ${op.message}`);
      assert.equal(op.rolledBack, !expectOk, name);
      assert.deepEqual(sortedByPath(fake.parts), sortedByPath(expectOk ? TARGET_PARTS : MODEL_PARTS), name);
      assert.ok(fake.calls.length > 5 && fake.calls.every((call) => call.authorization === `Bearer ${TOKEN}`), name);
      assertPlainOperation(op);
    } finally {
      await server.close();
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Models that an update of the definition can harm

const POLICY_TABLE = rows('table Orders', '\tlineageTag: 00000001-0000-4000-8000-000000000000', '', '\tcolumn Id', '\t\tdataType: int64', '', '\tpartition Orders = m', '\t\tmode: import', '\t\tsource =', '\t\t\t\tlet', '\t\t\t\t    Source = 1', '\t\t\t\tin', '\t\t\t\t    Source', '', '\trefreshPolicy', '\t\tpolicyType: basic', '\t\trollingWindowGranularity: year', '\t\trollingWindowPeriods: 5', '\t\tincrementalGranularity: day', '\t\tincrementalPeriods: 10', '\t\tsourceExpression =', '\t\t\t\tlet', '\t\t\t\t    Source = 2', '\t\t\t\tin', '\t\t\t\t    Source', '');
const ROLE_FILE = rows('role Reader', '\tmodelPermission: read', '', '\ttablePermission Sales = [Region] = "North"', '');
const POLICY_MESSAGE = 'This model has an incremental refresh policy (Orders). An update of its definition could remove the partitions that refresh created, so it is not changed from here.';
const ROLE_MESSAGE = 'This model has security roles (Reader). Their members are not part of the definition and cannot be checked from here: check them in Fabric after the change.';
const withFile = (parts, path, text) => swapIn(parts, path, text);

test('a model without a refresh policy and without security roles has no risk', () => {
  assert.deepEqual(apply.modelRisks(MODEL_PARTS), { blocked: [], warnings: [] });
  assert.deepEqual(apply.modelRisks([]), { blocked: [], warnings: [] });
});

test('a table with a refresh policy blocks the model, however the file is written', () => {
  for (const text of [POLICY_TABLE, POLICY_TABLE.replace(/\n/g, '\r\n'), POLICY_TABLE.replace(/^\t+/gm, (tabs) => '    '.repeat(tabs.length)), POLICY_TABLE.replace('\trefreshPolicy', '\trefreshpolicy  ')]) {
    assert.deepEqual(apply.modelRisks(withFile(MODEL_PARTS, 'definition/tables/Orders.tmdl', text)), { blocked: [POLICY_MESSAGE], warnings: [] });
  }
});

test('a security role is a warning and not a block', () => {
  assert.deepEqual(apply.modelRisks(withFile(MODEL_PARTS, 'definition/roles/Reader.tmdl', ROLE_FILE)), { blocked: [], warnings: [ROLE_MESSAGE] });
  const both = withFile(withFile(MODEL_PARTS, 'definition/roles/Reader.tmdl', ROLE_FILE), 'definition/tables/Orders.tmdl', POLICY_TABLE);
  assert.deepEqual(apply.modelRisks(both), { blocked: [POLICY_MESSAGE], warnings: [ROLE_MESSAGE] });
  assert.deepEqual(apply.modelRisks(withFile(MODEL_PARTS, 'definition/model.tmdl', 'model Model\n\tref role Reader\n\n')), { blocked: [], warnings: [] });
});

test('only a real refresh policy counts: a name, a description, an expression or another kind of file that mentions it does not', () => {
  const lookalike = rows(
    '/// The refreshPolicy of this table is described elsewhere.', 'table Orders', '\tcolumn refreshPolicy', '\t\tdataType: string', '', "\tmeasure 'Policy' = \"refreshPolicy\"", '\t\tformatString: 0', '',
    '\tmeasure Policy2 =', '\t\t\tVAR refreshPolicy = 1', '\t\t\tRETURN refreshPolicy', '', '\tannotation refreshPolicy = true', '',
  );
  assert.deepEqual(apply.modelRisks([...withFile(MODEL_PARTS, 'definition/tables/Orders.tmdl', lookalike), makePart('.pbi/other.json', '{ "refreshPolicy": { "x": 1 } }'), makePart('Copilot/Instructions/notes.md', 'refreshPolicy\n')]), { blocked: [], warnings: [] });
});

test('the names in a risk are listed briefly and cleaned', () => {
  let parts = MODEL_PARTS;
  for (let index = 1; index <= 7; index += 1) parts = withFile(parts, `definition/tables/T${index}.tmdl`, POLICY_TABLE.replace('table Orders', `table T${index}`));
  parts = withFile(parts, 'definition/tables/Long.tmdl', POLICY_TABLE.replace('table Orders', `table ${'L'.repeat(100)}`));
  const [message] = apply.modelRisks(parts).blocked;
  assert.match(message, /^This model has an incremental refresh policy \(L{59}…, T1, T2, T3, T4 and 3 more\)\./);
  let roles = MODEL_PARTS;
  for (let index = 1; index <= 6; index += 1) roles = withFile(roles, `definition/roles/R${index}.tmdl`, ROLE_FILE.replace('role Reader', `role R${index}`));
  assert.match(apply.modelRisks(roles).warnings[0], /^This model has security roles \(R1, R2, R3, R4, R5 and 1 more\)\./);
});

test('a model with a refresh policy is not changed from here, whatever else is wrong, and nothing is saved or sent', async () => {
  const parts = withFile(MODEL_PARTS, 'definition/tables/Orders.tmdl', POLICY_TABLE);
  const s = scenario({ parts, target: swapIn(parts, SALES_PATH, STORED) });
  s.fake.mutate((list) => swapIn(list, 'definition/model.tmdl', 'model Model\n\tculture: de-DE\n\nref table Sales\n\n'));
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.state, 'failed');
  assert.equal(op.message, `${POLICY_MESSAGE} Nothing was changed.`);
  assert.equal(s.fake.counts.updateDefinition, 0);
  assert.ok(!s.events.includes('saveBackup'));
  assert.equal(op.backupId, '');
  assert.equal(op.rolledBack, false);
  assert.equal(op.needsAttention, false);
});

test('a change that would bring a refresh policy into a model is refused as well, and so is a restore of such a model', async () => {
  const bringing = scenario({ target: withFile(TARGET_PARTS, 'definition/tables/Orders.tmdl', POLICY_TABLE) });
  const added = await complete(bringing);
  assert.equal(added.message, `${POLICY_MESSAGE} Nothing was changed.`);
  assert.equal(bringing.fake.counts.updateDefinition, 0);
  const live = withFile(TARGET_PARTS, 'definition/tables/Orders.tmdl', POLICY_TABLE);
  const restoring = scenario({ parts: live, target: MODEL_PARTS, kind: 'restore' });
  const restored = await complete(restoring);
  assert.equal(restored.ok, false);
  assert.equal(restored.message, `${POLICY_MESSAGE} Nothing was changed.`);
  assert.equal(restoring.fake.counts.updateDefinition, 0);
  assert.ok(!restoring.events.includes('saveBackup'));
});

test('a model with a refresh policy that already holds the change needs no update and is not refused', async () => {
  const parts = withFile(TARGET_PARTS, 'definition/tables/Orders.tmdl', POLICY_TABLE);
  const s = scenario({ parts: withFile(MODEL_PARTS, 'definition/tables/Orders.tmdl', POLICY_TABLE), target: parts });
  s.fake.setParts(parts);
  const op = await complete(s);
  assert.equal(op.ok, true);
  assert.equal(op.message, 'The model already matches the proposed definition. Nothing was changed.');
});

test('a model with security roles is changed, and the warning goes with the result for whoever shows it', async () => {
  const parts = withFile(MODEL_PARTS, 'definition/roles/Reader.tmdl', ROLE_FILE);
  const s = scenario({ parts, target: swapIn(parts, SALES_PATH, STORED) });
  const op = await complete(s);
  assert.equal(op.ok, true, op.message);
  assert.deepEqual(op.warnings, [ROLE_MESSAGE]);
  assert.match(op.message, /^The model was updated and checked: 1 file changed as intended and 8 other files are identical to the backup \(backup-1\)\. This model has security roles \(Reader\)\./);
  assert.ok(op.message.endsWith(ROLE_MESSAGE));
  assert.deepEqual(apply.publicOperation(op).warnings, [ROLE_MESSAGE]);
  assert.equal('warnings' in apply.publicOperation(scenario().op), false);
});

test('the warnings of an operation are plain, few and short even if the stored operation was altered', async () => {
  const s = scenario();
  const done = await complete(s);
  const altered = await apply.advanceOperation(s.ctx, { ...done, warnings: [5, null, 'a'.repeat(1000), ...Array.from({ length: 10 }, (_, index) => `w${index}`)] }, s.deps);
  assert.ok(altered.warnings.length <= 5);
  assert.ok(altered.warnings.every((text) => typeof text === 'string' && text.length <= 400));
  assert.deepEqual((await apply.advanceOperation(s.ctx, { ...done, warnings: 'x' }, s.deps)).warnings, []);
});

test('a refresh policy that appears while the change is made does not stop the way back', async () => {
  const s = scenario();
  hijackFirstUpdate(s, (sent) => withFile(sent, 'definition/tables/Orders.tmdl', POLICY_TABLE));
  const op = await complete(s);
  assert.equal(op.ok, false);
  assert.equal(op.rolledBack, true);
  assert.equal(fingerprintParts(s.fake.parts), fingerprintParts(MODEL_PARTS));
  assert.equal(s.fake.counts.updateDefinition, 2);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Fabric accepts DAX that cannot run: the caller's check of the changed measures

test('a check of the changed measures runs once on the model as Fabric holds it, and an apply that passes it is done', async () => {
  const s = scenario();
  const calls = [];
  s.deps.validate = async (input) => { calls.push(input); return { ok: true }; };
  const op = await complete(s);
  assert.equal(op.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].parts, s.fake.parts);
  assert.deepEqual(calls[0].changedPaths, [SALES_PATH]);
  assert.equal(s.fake.counts.updateDefinition, 1);
  assert.equal(op.validationFailed, false);
});

test('the check is given the model before the change too, and what it says about itself ends the message, cleaned and few', async () => {
  const s = scenario();
  let given;
  s.deps.validate = async (input) => { given = input; return { ok: true, notes: [`The measure is valid in Fabric. ${TOKEN}`, 7, 'b'.repeat(400), 'third', 'fourth'] }; };
  const op = await complete(s);
  assert.equal(op.ok, true);
  assert.equal(fingerprintParts(given.before), fingerprintParts(MODEL_PARTS), 'the backup: the model as it was');
  assert.match(op.message, /identical to the backup \(backup-1\)\. The measure is valid in Fabric\. \[token removed\] b{299}… third$/);
});

const BAD_CHECKS = [
  ['says no and says why', async () => ({ ok: false, problems: ['[Margin] cannot be evaluated: column Profit was not found.', 5, null] }), /did not pass the check that runs them: \[Margin\] cannot be evaluated: column Profit was not found\.$/],
  ['says no without a reason', async () => ({ ok: false }), /did not pass the check that runs them: The changed measures did not pass the check that runs them\.$/],
  ['answers nothing', async () => undefined, /did not pass the check that runs them: The changed measures did not pass the check that runs them\.$/],
  ['answers something that is not a yes', async () => ({ ok: 'yes' }), /did not pass the check that runs them: The changed measures did not pass the check that runs them\.$/],
  ['throws', async () => { throw new Error(`boom ${TOKEN} http://evil.example`); }, /did not pass the check that runs them: The changed measures could not be run to check them\.$/],
  ['rejects', () => Promise.reject(new Error('later')), /did not pass the check that runs them: The changed measures could not be run to check them\.$/],
];
for (const [name, validate, expected] of BAD_CHECKS) {
  test(`an apply whose check of the changed measures ${name} is rolled back, and the check is not repeated`, async () => {
    const s = scenario();
    let runs = 0;
    s.deps.validate = async (input) => { runs += 1; return validate(input); };
    const op = await complete(s, { perCall: 1, maxCalls: 400 });
    assert.equal(op.ok, false);
    assert.equal(op.rolledBack, true);
    assert.equal(op.needsAttention, false);
    assert.match(op.message, /^The change could not be verified, so the model was rolled back\. It matches backup backup-1 again\. /);
    assert.match(op.message, expected);
    assert.equal(runs, 1);
    assert.equal(s.fake.counts.updateDefinition, 2);
    assert.equal(fingerprintParts(s.fake.parts), fingerprintParts(MODEL_PARTS));
    assert.equal(op.verification.ok, false);
    assert.equal(op.validationFailed, true);
    assert.ok(!JSON.stringify(op).includes('boom') && !JSON.stringify(op).includes('evil.example'));
  });
}

test('the check of the changed measures is not run for a restore, nor when the text of the change is already wrong', async () => {
  let runs = 0;
  const check = async () => { runs += 1; return { ok: false, problems: ['no'] }; };
  const restoring = restoreScenario();
  restoring.deps.validate = check;
  assert.equal((await complete(restoring)).ok, true);
  const silent = scenario();
  silent.deps.validate = check;
  hijackFirstUpdate(silent, (sent) => swapIn(sent, 'definition/model.tmdl', 'model Model\n\tculture: de-DE\n\nref table Sales\n\n'));
  const op = await complete(silent);
  assert.equal(op.rolledBack, true);
  assert.match(op.message, /changed although it was not meant to change\.$/);
  assert.equal(runs, 0);
});

test('what the check says is cleaned, few and short', async () => {
  const s = scenario();
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl';
  s.deps.validate = async () => ({ ok: false, problems: [`first ${TOKEN} ${jwt} Bearer abc.def\r\nSet-Cookie: x`, 'b'.repeat(1000), 'c', 'd', 'e', 'f', 'g'] });
  const op = await complete(s);
  assert.equal(op.rolledBack, true);
  assert.equal(op.verification.problems.length, 5);
  assert.ok(op.verification.problems.every((text) => text.length <= 300 && !text.includes(TOKEN) && !text.includes('eyJ') && !/[\u0000-\u001f]/.test(text)));
  assert.match(op.message, /did not pass the check that runs them: first \[token removed\] \[token removed\] \[token removed\] Set-Cookie: x\./);
});

// END OF TESTS
