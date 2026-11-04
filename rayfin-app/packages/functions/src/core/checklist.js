import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const DEFAULT_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'checklist.md');
const EXTRA_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'checklist-extra.md');

/**
 * @typedef {{id: string, text: string, raw: string, critical: boolean, links: string[]}} ChecklistItem
 * @typedef {{id: string, title: string, scope: string, notes: string[], items: ChecklistItem[]}} ChecklistSection
 */

// Parses the upstream markdown checklist into sections of items. A section of the published checklist is about a Data Agent when its title says so;
// a section added by this tool says it with a line of its own, `<!-- scope: dataagent -->` (or `<!-- scope: model -->`), anywhere inside the section.
/** @returns {ChecklistSection[]} */
export function parseChecklist(markdown) {
  /** @type {ChecklistSection[]} */
  const sections = [];
  /** @type {ChecklistSection | null} */
  let current = null;
  let n = 0;
  for (const line of markdown.split(/\r?\n/)) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) {
      // Data Agent sections only make sense when a Data Agent already exists.
      const scope = /Data Agent Configuration|Testing and Validation/i.test(h[1]) ? 'dataagent' : 'model';
      current = { id: `s${sections.length + 1}`, title: h[1], scope, notes: [], items: [] };
      sections.push(current);
      continue;
    }
    const marker = /^<!--\s*scope:\s*(dataagent|model)\s*-->\s*$/i.exec(line);
    if (marker && current) {
      current.scope = marker[1].toLowerCase();
      continue;
    }
    const item = /^- \[ \]\s+(.*)$/.exec(line);
    if (item && current) {
      n += 1;
      const raw = item[1];
      current.items.push({
        id: `i${String(n).padStart(2, '0')}`,
        text: raw.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'),
        raw,
        critical: raw.includes('⚠️') || raw.includes('🚫'),
        links: [...raw.matchAll(/\]\((https?:[^)]+)\)/g)].map((m) => m[1]),
      });
      continue;
    }
    const note = /^\*\*(.+)\*\*\s*$/.exec(line);
    if (note && current) current.notes.push(note[1]);
  }
  return sections.filter((s) => s.items.length > 0);
}

/**
 * Critical items start with a warning sign in the checklist source, without a space; reports show exactly one, followed by a space.
 * @param {{text: string, critical?: boolean}} item
 */
export function itemTitle(item) {
  return item.critical ? `⚠️ ${item.text.replace(/^(?:\s|\u26A0\uFE0F?)+/u, '')}` : item.text;
}

// Upstream checklist plus this tool's extra sections, shown right after "Semantic Model Optimization".
const EXTRA_ORDER = [/^DAX Best Practices/i, /^Question-to-DAX/i, /^AI Readiness/i];

/** @returns {ChecklistSection[]} */
export function loadChecklist(file = DEFAULT_FILE, extra = EXTRA_FILE) {
  let text = readFileSync(file, 'utf8');
  if (extra && existsSync(extra)) text += `\n${readFileSync(extra, 'utf8')}`;
  const sections = parseChecklist(text);
  const extras = EXTRA_ORDER.map((re) => sections.findIndex((s) => re.test(s.title))).filter((i) => i > 0).map((i) => sections[i]);
  const rest = sections.filter((s) => !extras.includes(s));
  return [rest[0], ...extras, ...rest.slice(1)];
}
