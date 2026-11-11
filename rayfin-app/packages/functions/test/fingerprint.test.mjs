import test from 'node:test';
import assert from 'node:assert/strict';
import { fingerprintEntries, fingerprintFiles, fingerprintParts } from '../src/core/fingerprint.js';

const parts = [
  { path: 'definition/tables/Sales.tmdl', payload: Buffer.from('table Sales\n', 'utf8').toString('base64'), payloadType: 'InlineBase64' },
  { path: 'definition.pbism', payload: Buffer.from('{"version":"4.0"}', 'utf8').toString('base64'), payloadType: 'InlineBase64' },
];
const files = new Map([['definition/tables/Sales.tmdl', 'table Sales\n'], ['definition.pbism', '{"version":"4.0"}']]);

test('text files and base64 parts with the same bytes have the same fingerprint, whatever their order', () => {
  assert.match(fingerprintFiles(files), /^[a-f0-9]{64}$/);
  assert.equal(fingerprintParts(parts), fingerprintFiles(files));
  assert.equal(fingerprintParts([...parts].reverse()), fingerprintFiles(files));
});

test('a change of content, of path, or a missing or extra file changes the fingerprint', () => {
  const base = fingerprintFiles(files);
  assert.notEqual(fingerprintFiles(new Map([...files, ['definition/tables/Sales.tmdl', 'table Sales\n\n']])), base);
  assert.notEqual(fingerprintFiles(new Map([['definition/tables/Other.tmdl', 'table Sales\n'], ['definition.pbism', '{"version":"4.0"}']])), base);
  assert.notEqual(fingerprintFiles(new Map([['definition.pbism', '{"version":"4.0"}']])), base);
  assert.notEqual(fingerprintFiles(new Map([...files, ['extra', '']])), base);
});

test('the path and the content cannot be confused with each other', () => {
  assert.notEqual(fingerprintEntries([['a', 'b\n']]), fingerprintEntries([['a\nb', '']]));
});

test('parts that are not inline text are ignored and binary content is hashed as bytes', () => {
  const binary = Buffer.from([0xff, 0xfe, 0x00, 0x41]);
  assert.equal(fingerprintParts([{ path: 'x.bin', payload: binary.toString('base64'), payloadType: 'InlineBase64' }]), fingerprintEntries([['x.bin', binary]]));
  assert.equal(fingerprintParts([...parts, { path: 'link', payload: 'zzz', payloadType: 'Reference' }]), fingerprintFiles(files));
});
