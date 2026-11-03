import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { UPSTREAM_URL, compareChecklists, renderComparison } from '../dist/core/upstream.js';
import { resourceDir } from '../dist/resources.js';

after(() => rmSync(resourceDir(), { recursive: true, force: true }));
const checklist = (...sections) => sections.map(([title, ...rows]) => [`## ${title}`, ...rows.map((row) => `- [ ] ${row}`)].join('\n')).join('\n\n');
const bundled = () => readFileSync(join(resourceDir(), 'checklist.md'), 'utf8');

test('a checklist compared with itself, or with different whitespace, is identical', () => {
  const same = compareChecklists(bundled(), bundled().replace(/\r?\n/g, '\r\n'));
  assert.equal(same.identical, true);
  assert.deepEqual([same.before, same.after, same.shifted], [56, 56, 0]);
  assert.match(renderComparison(same), /^The bundled checklist is identical to the upstream copy \(56 rows\)\./);
  assert.match(UPSTREAM_URL, /^https:\/\/raw\.githubusercontent\.com\/microsoft\/fabric-toolbox\/main\/samples\/data_agent_checklist_notebooks\//);
});

test('a row inserted upstream is reported as new, and every row after it as shifted', () => {
  const before = checklist(['Model', 'One', 'Two', 'Three'], ['Agent', 'Four']);
  const after = checklist(['Model', 'One', 'Inserted', 'Two', 'Three'], ['Agent', 'Four']);
  const result = compareChecklists(before, after);
  assert.equal(result.identical, false);
  assert.deepEqual(result.added.map((row) => [row.position, row.text]), [[2, 'Inserted']]);
  assert.deepEqual(result.removed, []);
  assert.equal(result.shifted, 3, 'Two, Three and Four get another id');
  const text = renderComparison(result);
  assert.match(text, /4 rows bundled, 5 upstream\./);
  assert.match(text, /3 unchanged rows would get a different id: re-key the guidance/);
  assert.match(text, /\+ position 2 \[Model\] Inserted/);
});

test('a reworded row is both removed and added, and the ids stay where they are', () => {
  const result = compareChecklists(checklist(['Model', 'Keep', 'Old wording']), checklist(['Model', 'Keep', 'New wording']));
  assert.deepEqual([result.removed.map((row) => row.text), result.added.map((row) => row.text), result.shifted], [['Old wording'], ['New wording'], 0]);
  assert.match(renderComparison(result), /- i02 \[Model\] Old wording/);
});

test('a removed row and a repeated text are matched one for one', () => {
  const result = compareChecklists(checklist(['A', 'Same', 'Same', 'Gone']), checklist(['A', 'Same', 'Same']));
  assert.deepEqual([result.removed.map((row) => row.text), result.added, result.shifted], [['Gone'], [], 0]);
  const doubled = compareChecklists(checklist(['A', 'Same']), checklist(['A', 'Same', 'Same']));
  assert.deepEqual([doubled.added.length, doubled.removed.length], [1, 0]);
});
