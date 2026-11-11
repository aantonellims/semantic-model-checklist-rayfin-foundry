import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { Buffer } from 'node:buffer';
import { strToU8, unzipSync, zipSync } from 'fflate';
import * as apply from '../src/core/definition-apply.js';
import { backupToZip, readBackupZip, zipToParts } from '../src/core/backup-zip.js';
import { checkFingerprintSource, rewriteCoreSource } from '../src/core/bundle.js';
import { fingerprintParts } from '../src/core/fingerprint.js';
import { MODEL_ID, WORKSPACE_ID, cloneParts, makePart, makeParts, partText } from './helpers/fakeFabric.mjs';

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

// END OF TESTS
