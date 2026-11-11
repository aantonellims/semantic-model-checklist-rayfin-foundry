import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../src/function_app.ts', import.meta.url), 'utf8');
const registrations = [...source.matchAll(/udf\.func\('(\w+)', async \(([^)]*)\)/g)].map((match) => ({
  name: match[1],
  parameters: match[2].split(',').map((parameter) => parameter.split(':')[0].trim()),
}));

test('every function of the app is registered here with the Rayfin context as its last parameter', () => {
  assert.ok(registrations.length >= 36, `${registrations.length} registrations found`);
  assert.deepEqual(registrations.filter((entry) => entry.parameters.at(-1) !== 'ctx').map((entry) => entry.name), []);
});

// A parameter called `context` is read by the Rayfin runtime as its Fabric context, and the call fails before the function runs with
// "No connection binding found for fabric parameter 'context'". Nothing else catches it: handlers are tested by calling them directly.
test('no function has a parameter that the Rayfin runtime would take for its Fabric context', () => {
  assert.deepEqual(registrations.filter((entry) => entry.parameters.includes('context')).map((entry) => entry.name), []);
});
