import { parseChecklist } from './checklist.js';

/**
 * The checklist of this app starts from Microsoft's published one (checklist.md). Item ids are positions in that file, and the guidance of
 * every item is keyed by its id, so a row added or removed upstream shifts every id after it. This compares the bundled file with a newer
 * copy and says what moved, so the guidance can be re-keyed before the file is updated.
 */
export const UPSTREAM_URL = 'https://raw.githubusercontent.com/microsoft/fabric-toolbox/main/samples/data_agent_checklist_notebooks/Semantic%20Model%20Data%20Agent%20Checklist.md';

const normal = (text) => text.replace(/\s+/g, ' ').trim();
const rowsOf = (markdown) => parseChecklist(markdown).flatMap((section) => section.items.map((item) => ({ section: section.title, text: normal(item.raw) })));

/** Rows are matched by their text, so an inserted row is told apart from a reworded one. `shifted` counts the rows that keep their text but get another id. */
export function compareChecklists(bundled, upstream) {
  const before = rowsOf(bundled);
  const after = rowsOf(upstream);
  const pool = new Map();
  after.forEach((row, index) => pool.set(row.text, [...(pool.get(row.text) ?? []), index]));
  const kept = [];
  const removed = [];
  before.forEach((row, index) => {
    const matches = pool.get(row.text);
    if (matches?.length) kept.push({ from: index, to: matches.shift() });
    else removed.push({ ...row, position: index + 1 });
  });
  const matched = new Set(kept.map((entry) => entry.to));
  const added = after.flatMap((row, index) => (matched.has(index) ? [] : [{ ...row, position: index + 1 }]));
  const shifted = kept.filter((entry) => entry.from !== entry.to).length;
  return { before: before.length, after: after.length, added, removed, shifted, identical: !added.length && !removed.length && !shifted };
}

const idOf = (position) => `i${String(position).padStart(2, '0')}`;
const brief = (text) => (text.length > 110 ? `${text.slice(0, 107)}...` : text);

export function renderComparison(result) {
  if (result.identical) return `The bundled checklist is identical to the upstream copy (${result.before} rows).`;
  const lines = [`The upstream checklist differs from the bundled one: ${result.before} rows bundled, ${result.after} upstream.`];
  if (result.shifted) lines.push(`${result.shifted} unchanged rows would get a different id: re-key the guidance in packages/functions/src/core/prompts.js and foundryGuidance.ts (and every test that names an id) before updating checklist.md.`);
  if (result.removed.length) lines.push('Rows only in the bundled file (removed or reworded upstream):', ...result.removed.map((row) => `  - ${idOf(row.position)} [${row.section}] ${brief(row.text)}`));
  if (result.added.length) lines.push('Rows only upstream (new or reworded):', ...result.added.map((row) => `  + position ${row.position} [${row.section}] ${brief(row.text)}`));
  return lines.join('\n');
}
