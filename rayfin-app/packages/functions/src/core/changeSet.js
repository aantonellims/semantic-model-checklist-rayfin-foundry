import { diffArrays } from 'diff';

/** @typedef {'none' | 'safe' | 'review' | 'blocked'} Risk */
/** @typedef {{ path: string, oldStr: string, newStr: string, replaceAll?: boolean }} Op */
/** @typedef {{ path: string, kind: string, risk: Risk, object: string, note: string, added: number, removed: number }} ClassifiedChange */

export const RISK_ORDER = Object.freeze(['none', 'safe', 'review', 'blocked']);
const RANK = new Map(RISK_ORDER.map((risk, index) => [risk, index]));
const rankOf = (risk) => RANK.get(risk) ?? RANK.get('blocked');

/** Highest risk of the given names (or arrays of names). An unknown name counts as blocked, so a mistake can only make things stricter. */
export function maxRisk(...risks) {
  let best = 0;
  for (const risk of risks.flat()) best = Math.max(best, rankOf(risk));
  return RISK_ORDER[best];
}

/** Counts items (anything with a `risk`) per risk and gives the highest one. */
export function summarizeRisk(items) {
  const counts = { none: 0, safe: 0, review: 0, blocked: 0 };
  let total = 0;
  for (const item of items ?? []) {
    counts[RISK_ORDER[rankOf(item?.risk)]] += 1;
    total += 1;
  }
  const present = RISK_ORDER.filter((risk) => counts[risk] > 0);
  return { risk: maxRisk(present), counts, total };
}

/** What a kind of change is allowed to do. The risk of a change is a function of its kind alone. */
export const CHANGE_KINDS = Object.freeze({
  none: 'none',
  formatting: 'safe', description: 'safe', hidden: 'safe', formatString: 'safe', displayFolder: 'safe', summarizeBy: 'safe', dataCategory: 'safe', defaultLabel: 'safe', newMeasure: 'safe', syncMarker: 'safe',
  dax: 'review', rename: 'review', relationship: 'review', dataType: 'review', sortByColumn: 'review', key: 'review', annotation: 'review', newColumn: 'review', hierarchy: 'review', other: 'review',
  partition: 'blocked', expression: 'blocked', dataSource: 'blocked', sourceColumn: 'blocked', lineageTag: 'blocked', role: 'blocked', tableChange: 'blocked', delete: 'blocked', protectedPath: 'blocked', fileChange: 'blocked', invalid: 'blocked',
  filterDirection: 'blocked',
});
const riskOfKind = (kind) => CHANGE_KINDS[kind] ?? 'blocked';
const rankOfKind = (kind) => rankOf(riskOfKind(kind));
const winner = (current, candidate) => (rankOfKind(candidate) >= rankOfKind(current) ? candidate : current);

export class ChangeSetError extends Error {
  /** @param {string} message @param {{ opIndex?: number, code?: string }} [details] */
  constructor(message, { opIndex = -1, code = 'invalid' } = {}) {
    super(message);
    this.name = 'ChangeSetError';
    this.opIndex = opIndex;
    this.code = code;
  }
}

const MAX_OPS = 1000;
const MAX_TEXT = 200_000;
const MAX_FILE_CHARS = 5_000_000;
/** The linguistic metadata of a culture file is a JSON document of one line per property: a model of about 30 tables has one of 50,000 lines (1.3 MB), which a rename edits. */
const MAX_FILE_LINES = 150_000;
const MAX_EDIT_LENGTH = 2_000;
const MAX_FOLD_LINES = 200;
const MAX_LABEL = 120;

const printable = (value, limit = 160) => {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ');
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};
const clipLabel = (label) => (label.length > MAX_LABEL ? `${label.slice(0, MAX_LABEL - 1)}…` : label);

// ---------------------------------------------------------------------------------------------------------------------------------
// Replay of recorded edits

function checkOp(op, index, total) {
  const fail = (reason, code = 'invalid') => new ChangeSetError(`Edit ${index + 1} of ${total} could not be applied: ${reason}`, { opIndex: index, code });
  if (!op || typeof op !== 'object') throw fail('it is not a valid edit.');
  const { path, oldStr, newStr, replaceAll } = op;
  if (typeof path !== 'string' || !path || path.length > 400) throw fail('it names no valid file.');
  if (typeof oldStr !== 'string' || !oldStr) throw fail('the text to replace is empty.', 'empty');
  if (typeof newStr !== 'string') throw fail('the new text is missing.');
  if (oldStr.length > MAX_TEXT || newStr.length > MAX_TEXT) throw fail('the text is too long.', 'too_large');
  if (replaceAll !== undefined && typeof replaceAll !== 'boolean') throw fail('replaceAll must be true or false.');
  return { path, oldStr, newStr, replaceAll: replaceAll === true };
}

/** One exact-string replacement, with the semantics of ModelCopy.replace in core/fixes.js. Does not change `files`. */
function applyOne(files, op, index, total) {
  const { path, oldStr, newStr, replaceAll } = checkOp(op, index, total);
  const fail = (reason, code) => new ChangeSetError(`Edit ${index + 1} of ${total} (${printable(path, 100)}) could not be applied: ${reason}`, { opIndex: index, code });
  const text = files.get(path);
  if (typeof text !== 'string') throw fail('this file is not part of the model definition.', 'file_not_found');
  const count = text.split(oldStr).length - 1;
  if (count === 0) throw fail('the text to replace was not found. The model may have changed since the proposal was made.', 'not_found');
  if (count > 1 && !replaceAll) throw fail(`the text to replace matches ${count} times, so it is ambiguous.`, 'ambiguous');
  if (text.length + (replaceAll ? count : 1) * (newStr.length - oldStr.length) > MAX_FILE_CHARS) throw fail('the file would become too large.', 'too_large');
  const after = replaceAll ? text.split(oldStr).join(newStr) : text.replace(oldStr, () => newStr);
  return { path, oldStr, newStr, replaceAll, before: text, after };
}

/** Properties that an object of TMDL states once: a second line of one of them (two proposals that set it through the same text) makes the definition invalid. */
const SINGLE_PROPERTIES = /^(\t+)(isHidden|isKey|isDefaultLabel|isActive|isAvailableInMdx|summarizeBy|formatString|displayFolder|dataCategory|sortByColumn|dataType|crossFilteringBehavior|securityFilteringBehavior|lineageTag|sourceColumn|fromColumn|toColumn)\b/;

/**
 * The single-valued properties stated twice for one object of a TMDL file, as "object line: property" (empty when there are none). The object of a property line is
 * the nearest line above it that is indented one tab less.
 * @param {string} text
 * @returns {string[]}
 */
export function duplicatedProperties(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const seen = new Set();
  const twice = [];
  lines.forEach((line, index) => {
    const match = SINGLE_PROPERTIES.exec(line);
    if (!match) return;
    const depth = match[1].length;
    let owner = index - 1;
    while (owner >= 0 && !(lines[owner].trim() && (/^\t*/.exec(lines[owner])?.[0].length ?? 0) === depth - 1)) owner--;
    const key = `${owner >= 0 ? lines[owner].trim() : '(file)'}: ${match[2]}`;
    if (seen.has(`${owner}:${match[2]}`)) twice.push(key);
    seen.add(`${owner}:${match[2]}`);
  });
  return twice;
}

/**
 * Replays the edits in order on a copy of the files. All or nothing: any failing edit throws a ChangeSetError that names it,
 * and the input and every other file stay untouched. Files that are not in the map are never created.
 * @param {Map<string, string>} files
 * @param {Op[]} ops
 * @returns {{ files: Map<string, string>, applied: number }}
 */
export function replayOps(files, ops) {
  if (!(files instanceof Map)) throw new ChangeSetError('The model definition is not available.', { code: 'no_files' });
  if (!Array.isArray(ops)) throw new ChangeSetError('The list of edits is not valid.', { code: 'invalid' });
  if (ops.length > MAX_OPS) throw new ChangeSetError(`A proposal can contain at most ${MAX_OPS} edits.`, { code: 'too_many' });
  const copy = new Map(files);
  ops.forEach((op, index) => {
    const step = applyOne(copy, op, index, ops.length);
    copy.set(step.path, step.after);
  });
  return { files: copy, applied: ops.length };
}

/** Records the edits an agent makes, so that they can be replayed later on the live definition. */
export class ChangeJournal {
  #ops = [];

  /** @returns {Op} */
  record(path, oldStr, newStr, replaceAll = false) {
    if (typeof path !== 'string' || typeof oldStr !== 'string' || typeof newStr !== 'string') throw new ChangeSetError('An edit needs a file path and text.', { code: 'invalid' });
    if (this.#ops.length >= MAX_OPS) throw new ChangeSetError(`A proposal can contain at most ${MAX_OPS} edits.`, { code: 'too_many' });
    const op = Object.freeze({ path, oldStr, newStr, replaceAll: replaceAll === true });
    this.#ops.push(op);
    return op;
  }

  /** @returns {Op[]} */
  ops() {
    return this.#ops.map((op) => ({ ...op }));
  }

  get length() {
    return this.#ops.length;
  }

  toJSON() {
    return this.ops();
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Line statistics

const sortedUnion = (before, after) => [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

function rawLines(text) {
  const lines = text === '' ? [] : text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function countLineChanges(before, after) {
  const a = rawLines(before);
  const b = rawLines(after);
  const parts = diffArrays(a, b, { maxEditLength: MAX_EDIT_LENGTH });
  if (!parts) return { added: b.length, removed: a.length };
  let added = 0;
  let removed = 0;
  for (const part of parts) {
    if (part.added) added += part.count;
    else if (part.removed) removed += part.count;
  }
  return { added, removed };
}

/** Lines added and removed per changed file, for the file list of a proposal. */
export function diffStats(before, after) {
  checkMaps(before, after);
  const out = [];
  for (const path of sortedUnion(before, after)) {
    const b = before.get(path);
    const a = after.get(path);
    if (b === a) continue;
    out.push({ path, ...countLineChanges(b ?? '', a ?? '') });
  }
  return out;
}

function checkMaps(before, after) {
  if (!(before instanceof Map) || !(after instanceof Map)) throw new ChangeSetError('The model definition is not available.', { code: 'no_files' });
  for (const map of [before, after]) for (const value of map.values()) if (typeof value !== 'string') throw new ChangeSetError('The model definition contains a file that is not text.', { code: 'no_files' });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Paths: only some TMDL files can be edited at all

const PROTECTED_PATH = /^Copilot\/|^\.platform$|^definition\.pbism$|(^|\/)database\.tmdl$/;
const POLICY_KINDS = { role: 'role', expression: 'expression', dataSource: 'dataSource' };

function pathPolicy(path) {
  if (PROTECTED_PATH.test(path)) return { editable: false };
  if (/^definition\/roles\/[^/]+\.tmdl$/.test(path)) return { editable: true, family: 'role' };
  if (path === 'definition/expressions.tmdl') return { editable: true, family: 'expression' };
  if (path === 'definition/dataSources.tmdl') return { editable: true, family: 'dataSource' };
  if (/^definition\/tables\/[^/]+\.tmdl$/.test(path)) return { editable: true, table: true };
  if (/^definition\/(?:[^/]+|cultures\/[^/]+|perspectives\/[^/]+)\.tmdl$/.test(path)) return { editable: true };
  return { editable: false };
}

/** True for the TMDL files that a proposal may change (some of them only as a review or blocked change). */
export const isEditablePath = (path) => typeof path === 'string' && pathPolicy(path).editable;

// ---------------------------------------------------------------------------------------------------------------------------------
// TMDL structure: a tolerant reader that only has to tell which object each line belongs to

const TAB_WIDTH = 4;
const OBJECT_TYPES = new Set([
  'database', 'model', 'table', 'column', 'measure', 'hierarchy', 'level', 'partition', 'relationship', 'role', 'expression', 'function', 'cultureinfo', 'culture',
  'perspective', 'perspectivetable', 'perspectivecolumn', 'perspectivemeasure', 'perspectivehierarchy', 'calculationgroup', 'calculationitem', 'kpi', 'annotation',
  'extendedproperty', 'tablepermission', 'columnpermission', 'member', 'rolemember', 'formatstringdefinition', 'detailrowsdefinition', 'datasource', 'querygroup',
  'refreshpolicy', 'linguisticmetadata', 'variation', 'alternateof', 'ref',
]);
const DAX_TYPES = new Set(['measure', 'column', 'calculationitem', 'calculationgroup', 'function', 'kpi', 'formatstringdefinition', 'detailrowsdefinition']);
const RENAMEABLE = new Set(['table', 'column', 'measure', 'hierarchy', 'level', 'calculationitem', 'function']);
const DELETABLE = new Set(['table', 'column', 'measure', 'hierarchy', 'level', 'calculationitem', 'calculationgroup', 'function', 'kpi']);
const FAMILY_KINDS = new Map([
  ['partition', 'partition'], ['refreshpolicy', 'partition'], ['expression', 'expression'], ['role', 'role'], ['tablepermission', 'role'], ['columnpermission', 'role'],
  ['member', 'role'], ['rolemember', 'role'], ['datasource', 'dataSource'], ['querygroup', 'dataSource'],
]);
const TYPE_WORDS = new Map([
  ['cultureinfo', 'culture'], ['calculationitem', 'calculation item'], ['calculationgroup', 'calculation group'], ['perspectivetable', 'perspective table'],
  ['perspectivecolumn', 'perspective column'], ['perspectivemeasure', 'perspective measure'], ['perspectivehierarchy', 'perspective hierarchy'], ['ref', 'reference'],
]);
const typeWord = (type) => TYPE_WORDS.get(type) ?? type;
const PROP_KINDS = new Map(Object.entries({
  ishidden: 'hidden', formatstring: 'formatString', displayfolder: 'displayFolder', summarizeby: 'summarizeBy', datacategory: 'dataCategory',
  isdefaultlabel: 'defaultLabel', isdefaultimage: 'defaultLabel', description: 'description',
  datatype: 'dataType', sortbycolumn: 'sortByColumn', iskey: 'key',
  sourcecolumn: 'sourceColumn', lineagetag: 'lineageTag', mode: 'partition', source: 'partition', expression: 'expression',
  filterexpression: 'role', modelpermission: 'role', tablepermission: 'role',
  // `changedProperty = Name` tells a schema sync of a composite or Direct Lake model to keep a property the model changed: bookkeeping that goes with the change it names.
  changedproperty: 'syncMarker',
}));

const LEADING_SPACE = /^[ \t]*/;
const indentWidth = (lead) => [...lead].reduce((width, ch) => width + (ch === '\t' ? TAB_WIDTH : 1), 0);

/** Lines as the reader sees them: no BOM, every kind of line break is one, no trailing blanks, and indentation in spaces (a tab counts as four), so that tabs and spaces compare equal. */
function toLines(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|[\r\n\u0085\u2028\u2029\v\f]/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.map((line) => line.replace(/[ \t]+$/, '').replace(LEADING_SPACE, (lead) => ' '.repeat(indentWidth(lead))));
}

function readName(rest) {
  if (rest.startsWith("'")) {
    let name = '';
    let i = 1;
    while (i < rest.length) {
      if (rest[i] === "'") {
        if (rest[i + 1] === "'") { name += "'"; i += 2; continue; }
        return { name, after: rest.slice(i + 1).trimStart() };
      }
      name += rest[i];
      i += 1;
    }
    return { name, after: '' };
  }
  const name = /^[^\s=]+/.exec(rest)?.[0] ?? '';
  return { name, after: rest.slice(name.length).trimStart() };
}

function readQualified(value) {
  const parts = [];
  const text = value.trim();
  let i = 0;
  for (;;) {
    let part = '';
    if (text[i] === "'") {
      i += 1;
      while (i < text.length) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") { part += "'"; i += 2; continue; }
          i += 1;
          break;
        }
        part += text[i];
        i += 1;
      }
    } else {
      while (i < text.length && text[i] !== '.') { part += text[i]; i += 1; }
      part = part.trim();
    }
    parts.push(part);
    if (text[i] !== '.') return parts;
    i += 1;
  }
}

function columnLabel(value) {
  const parts = readQualified(value);
  return parts.length > 1 ? `${parts.slice(0, -1).join('.')}[${parts[parts.length - 1]}]` : `[${parts[0]}]`;
}

function parseContent(content) {
  const word = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(content);
  if (!word) return null;
  const key = word[1];
  const lower = key.toLowerCase();
  const rest = content.slice(key.length);
  const colon = /^\s*:\s*/.exec(rest);
  if (colon) return { role: 'prop', key, lower, value: rest.slice(colon[0].length).trim(), hasExpr: false, expr: '' };
  const equals = /^\s*=\s*/.exec(rest);
  if (OBJECT_TYPES.has(lower) && !equals && (rest === '' || /^\s/.test(rest))) {
    const tail = rest.trim();
    if (lower === 'ref') return { role: 'decl', type: lower, name: tail, hasExpr: false, expr: '' };
    const { name, after } = readName(tail);
    const assign = after.startsWith('=');
    return { role: 'decl', type: lower, name, hasExpr: assign, expr: assign ? after.slice(1).trim() : '' };
  }
  if (equals) return { role: 'prop', key, lower, value: '', hasExpr: true, expr: rest.slice(equals[0].length).trim() };
  if (rest.trim() === '') return { role: 'prop', key, lower, value: 'true', hasExpr: false, expr: '' };
  return null;
}

/** The lines of an expression: indented two levels deeper than the line that starts it, or a block fenced by three backticks. */
function consumeBody(lines, infos, from, start, indent, owner, expr) {
  let i = from;
  const body = (index) => ({ index, text: lines[index], content: lines[index].trim(), indent: indentWidth(LEADING_SPACE.exec(lines[index])[0]), role: 'expr', owner, start });
  const take = (index) => (lines[index] === '' ? { index, text: '', role: 'blank' } : body(index));
  if (expr === '```') {
    let end = i;
    while (end < lines.length && lines[end].trim() !== '```') end += 1;
    if (end < lines.length) {
      for (; i <= end; i += 1) infos[i] = take(i);
      return end + 1;
    }
  }
  const minimum = indent + 2 * TAB_WIDTH;
  while (i < lines.length && (lines[i] === '' || indentWidth(LEADING_SPACE.exec(lines[i])[0]) >= minimum)) {
    infos[i] = take(i);
    i += 1;
  }
  return i;
}

/** @returns {{ lines: string[], infos: any[] }} */
function parseTmdl(text) {
  const lines = toLines(text);
  const infos = new Array(lines.length);
  const stack = [];
  let pendingDocs = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line === '') {
      infos[i] = { index: i, text: '', role: 'blank' };
      pendingDocs = [];
      i += 1;
      continue;
    }
    const lead = LEADING_SPACE.exec(line)[0];
    const indent = indentWidth(lead);
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const info = { index: i, text: line, content: line.slice(lead.length), indent, role: 'other', owner: stack[stack.length - 1] ?? null, frame: null, describes: null, decl: null, prop: null };
    infos[i] = info;
    i += 1;
    if (info.content.startsWith('///')) {
      info.role = 'doc';
      pendingDocs.push(info);
      continue;
    }
    const parsed = parseContent(info.content);
    if (parsed?.role === 'decl') {
      const frame = { type: parsed.type, name: parsed.name, indent, index: info.index, parent: info.owner, props: new Map(), from: '', to: '' };
      Object.assign(info, { role: 'decl', decl: parsed, frame });
      for (const doc of pendingDocs) Object.assign(doc, { describes: frame, owner: frame });
      pendingDocs = [];
      stack.push(frame);
      if (parsed.hasExpr) i = consumeBody(lines, infos, i, info, indent, frame, parsed.expr);
      continue;
    }
    pendingDocs = [];
    if (parsed?.role === 'prop') {
      info.role = 'prop';
      info.prop = parsed;
      if (info.owner) {
        info.owner.props.set(parsed.lower, parsed.value);
        if (info.owner.type === 'relationship' && parsed.lower === 'fromcolumn') info.owner.from = parsed.value;
        if (info.owner.type === 'relationship' && parsed.lower === 'tocolumn') info.owner.to = parsed.value;
      }
      if (parsed.hasExpr) i = consumeBody(lines, infos, i, info, indent, info.owner, parsed.expr);
    }
  }
  return { lines, infos };
}

const parseCache = new Map();
function parseCached(text) {
  let parsed = parseCache.get(text);
  if (!parsed) {
    parsed = parseTmdl(text);
    if (text.length <= 1_000_000) {
      if (parseCache.size >= 24) parseCache.delete(parseCache.keys().next().value);
      parseCache.set(text, parsed);
    }
  }
  return parsed;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Names and notes

function frameChain(frame) {
  const chain = [];
  for (let current = frame; current; current = current.parent) chain.unshift(current);
  return chain;
}

function labelFor(frame, resolve) {
  if (!frame) return '';
  const f = resolve(frame);
  const table = frameChain(f).find((candidate) => candidate.type === 'table');
  const inTable = table && table !== f;
  switch (f.type) {
    case 'table': return f.name;
    case 'column': case 'hierarchy': return inTable ? `${table.name}[${f.name}]` : `[${f.name}]`;
    case 'measure': return `[${f.name}]`;
    case 'level': return `${f.parent ? labelFor(f.parent, resolve) : ''} > ${f.name}`.trim();
    case 'partition': return inTable ? `${table.name} (partition ${f.name})` : `partition ${f.name}`;
    case 'calculationitem': return inTable ? `${table.name} > ${f.name}` : f.name;
    case 'calculationgroup': return inTable ? `${table.name} (calculation group)` : 'calculation group';
    case 'relationship': return f.from && f.to ? `${columnLabel(f.from)} -> ${columnLabel(f.to)}` : `relationship ${f.name}`;
    case 'annotation': return f.parent ? `annotation ${f.name} on ${labelFor(f.parent, resolve)}` : `annotation ${f.name}`;
    case 'ref': return `ref ${f.name}`;
    default: return `${typeWord(f.type)} ${f.name}`.trim();
  }
}

const KIND_NOTES = {
  formatting: () => 'Changes only spacing or line breaks',
  description: (e) => (e.added && !e.removed ? 'Adds a description' : e.removed && !e.added ? 'Removes a description' : 'Changes a description'),
  hidden: () => 'Changes whether it is hidden from report authors',
  formatString: () => 'Changes the display format',
  displayFolder: () => 'Changes the display folder',
  summarizeBy: () => 'Changes how values are summarized by default',
  dataCategory: () => 'Changes the data category',
  defaultLabel: () => 'Changes the default label or default image',
  newMeasure: () => 'Adds a new measure',
  syncMarker: () => 'Marks a property as changed in this model, so that a sync with its source keeps the change',
  dax: (e) => (e.word === 'measure' ? 'Changes the DAX of a measure: reports that use it will show different numbers' : `Changes DAX in a ${e.word || 'object'}: reports that use it can show different numbers`),
  rename: (e) => (e.decl ? `Renames a ${e.word || 'object'}: reports and DAX that use the old name can break` : 'Updates references to a renamed object'),
  relationship: () => 'Changes a relationship: results that depend on it can change',
  dataType: () => 'Changes a data type: values and calculations can change',
  sortByColumn: () => 'Changes which column sorts this one',
  key: () => 'Changes which column is the key of the table',
  annotation: () => 'Changes an annotation (metadata kept by tools)',
  newColumn: () => 'Adds a column',
  hierarchy: () => 'Changes a hierarchy',
  other: (e) => (e.moved ? 'Moves existing lines under a different object: check the diff carefully' : 'Changes something the app does not recognize: check it carefully'),
  partition: () => 'Changes how data is loaded (partition or source): the app never changes this',
  expression: () => 'Changes shared Power Query code or a parameter: the app never changes this',
  dataSource: () => 'Changes a data source: the app never changes this',
  sourceColumn: () => 'Changes which source column feeds a column: the app never changes this',
  lineageTag: () => 'Changes an internal identifier (lineage tag): the app never changes this',
  role: () => 'Changes row-level security: the app never changes this',
  filterDirection: () => 'Makes a relationship filter both ways or many-to-many: results that cross it change and can turn ambiguous, so the app never does this (use CROSSFILTER or TREATAS in a measure)',
  tableChange: (e) => (e.file ? `${e.file === 'created' ? 'Adds' : 'Deletes'} a table: the app never does this` : 'Adds or removes a table: the app never does this'),
  delete: (e) => `Deletes a ${e.word || 'object'}: reports and queries that use it will break, so the app never does this`,
  protectedPath: () => 'Changes a protected file: the app never edits it',
  fileChange: (e) => (e.file ? `${e.file === 'created' ? 'Adds' : 'Deletes'} a model file: the app never does this` : 'This file is too large for the app to check, so the change cannot be applied'),
  invalid: () => 'This change could not be checked, so it cannot be applied',
  none: () => 'This edit changes nothing',
};

function hashText(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9 ^ text.length;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 + c, 2246822519) ^ (h2 >>> 13);
  }
  return `${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`;
}

/** What identifies a classified change when edits are compared (not part of the public result). */
const SIGNATURES = new WeakMap();

function makeChange(path, entry) {
  const change = {
    path, kind: entry.kind, risk: riskOfKind(entry.kind), object: clipLabel(entry.object || path),
    note: (KIND_NOTES[entry.kind] ?? KIND_NOTES.other)(entry), added: entry.added, removed: entry.removed,
  };
  SIGNATURES.set(change, `${change.kind}|${change.object}|${change.added}|${change.removed}|${entry.digest}`);
  return change;
}

class Accumulator {
  constructor(path) {
    this.path = path;
    this.map = new Map();
  }

  get size() {
    return this.map.size;
  }

  add({ kind, object, side, order, text = '', word = '', decl = false, moved = false }) {
    const key = `${kind}\u0000${object}`;
    let entry = this.map.get(key);
    if (!entry) {
      entry = { kind, object, added: 0, removed: 0, order, word, decl: false, moved: false, file: '', lines: [] };
      this.map.set(key, entry);
    }
    if (side === 'removed') entry.removed += 1;
    else entry.added += 1;
    entry.order = Math.min(entry.order, order);
    entry.decl ||= decl;
    entry.moved ||= moved;
    if (!entry.word) entry.word = word;
    entry.lines.push(`${side}:${text}`);
  }

  finish() {
    return [...this.map.values()]
      .sort((a, b) => a.order - b.order || (a.kind < b.kind ? -1 : 1))
      .map((entry) => makeChange(this.path, { ...entry, digest: hashText(entry.lines.join('\n')) }));
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// One file: align the two versions, pair declarations edited in place, classify every changed line

function alignLines(before, after) {
  const mapBA = new Int32Array(before.length).fill(-1);
  const mapAB = new Int32Array(after.length).fill(-1);
  const hunks = [];
  const parts = diffArrays(before, after, { maxEditLength: MAX_EDIT_LENGTH });
  if (!parts) {
    hunks.push({ removed: before.map((_, i) => i), added: after.map((_, i) => i) });
    return { mapBA, mapAB, hunks };
  }
  let b = 0;
  let a = 0;
  let hunk = null;
  for (const part of parts) {
    if (!part.added && !part.removed) {
      for (let k = 0; k < part.count; k += 1) { mapBA[b] = a; mapAB[a] = b; b += 1; a += 1; }
      hunk = null;
      continue;
    }
    if (!hunk) { hunk = { removed: [], added: [] }; hunks.push(hunk); }
    for (let k = 0; k < part.count; k += 1) {
      if (part.removed) { hunk.removed.push(b); b += 1; } else { hunk.added.push(a); a += 1; }
    }
  }
  return { mapBA, mapAB, hunks };
}

const identityOf = (frame) => `${frame.props.get('lineagetag') ?? ''}|${frame.props.get('sourcecolumn') ?? ''}`;

/** A declaration edited in place (same position, same type, same identity) is the same object, not a deletion plus a new object. */
function pairDeclarations(B, A, hunks) {
  const pairBA = new Map();
  const pairAB = new Map();
  for (const hunk of hunks) {
    const removed = hunk.removed.filter((i) => B.infos[i].role === 'decl');
    const added = hunk.added.filter((i) => A.infos[i].role === 'decl');
    if (!removed.length || removed.length !== added.length) continue;
    const compatible = removed.every((bi, k) => {
      const r = B.infos[bi].frame;
      const a = A.infos[added[k]].frame;
      return r.type === a.type && r.indent === a.indent && identityOf(r) === identityOf(a);
    });
    if (!compatible) continue;
    removed.forEach((bi, k) => { pairBA.set(bi, added[k]); pairAB.set(added[k], bi); });
  }
  return { pairBA, pairAB };
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fold = (text) => text.replace(/['[\]]/g, '\u0001').replace(/\s+/g, ' ').trim();
const NAME_TOKEN = /'(?:[^']|'')*'|\[[^\]]*\]|"(?:[^"]|"")*"/g;
/** How a name is written where it stands alone in TMDL and DAX: bare when it is a plain identifier, between single quotes otherwise ('Internet Sales'). */
const standalone = (name) => (/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name) ? name : `'${name.replaceAll("'", "''")}'`);
/** A plain identifier means the same with or without single quotes ('Sales' and Sales), so the quotes never decide whether two lines differ. */
const unquotePlain = (text) => text.replace(/'([\p{L}_][\p{L}\p{N}_]*)'/gu, '$1');

function unquoteToken(token) {
  const body = token.slice(1, -1);
  if (token[0] === "'") return body.replaceAll("''", "'");
  return token[0] === '"' ? body.replaceAll('""', '"') : body;
}

/** Replaces the name where it is a whole name: a whole quoted, bracketed or double-quoted name, or a bare word. Never part of a longer name. */
function renameText(text, rename) {
  if (!text.includes(rename.from)) return text;
  if (rename.bare === undefined) rename.bare = rename.from && !/\s/.test(rename.from) ? new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(rename.from)}(?![\\p{L}\\p{N}_])`, 'gu') : null;
  const swap = (segment) => (rename.bare ? segment.replace(rename.bare, () => standalone(rename.to)) : segment);
  const swapJsonNames = (inner) => inner.replace(/"(?:[^"]|"")*"/g, (token) => (unquoteToken(token) === rename.from ? `"${rename.to}"` : token));
  let out = '';
  let last = 0;
  for (const match of text.matchAll(NAME_TOKEN)) {
    const token = match[0];
    out += swap(text.slice(last, match.index));
    if (unquoteToken(token) === rename.from) out += `${token[0]}${rename.to}${token[token.length - 1]}`;
    else out += token[0] === '[' ? `[${swapJsonNames(token.slice(1, -1))}]` : token;
    last = match.index + token.length;
  }
  return out + swap(text.slice(last));
}

/** How many ways of reading a line through the renames are tried before the line counts as a change of its own: a line names few renamed objects. */
const MAX_EXPLANATIONS = 256;

/** Renames by old name, longest first. Renames that share an old name (a Region column renamed in two tables) are alternatives for a line. */
function groupRenames(renames) {
  const groups = new Map();
  for (const rename of [...renames].sort((x, y) => y.from.length - x.from.length)) groups.set(rename.from, [...(groups.get(rename.from) ?? []), rename]);
  return [...groups.values()];
}

/**
 * The renames that turn `removed` into `added`, or null when the two lines differ in any other way. Of renames that share an old name, a line follows
 * the one that makes it what it became, never just the first one listed; an old name can also stay, when it names another object.
 */
function explainByRenames(removed, added, groups) {
  const target = fold(unquotePlain(added));
  let budget = MAX_EXPLANATIONS;
  const search = (start, current, used) => {
    for (let index = start; index < groups.length; index += 1) {
      for (const rename of groups[index]) {
        const next = renameText(current, rename);
        if (next === current) continue;
        if (budget-- <= 0) return null;
        const found = search(index + 1, next, [...used, rename]);
        if (found) return found;
      }
    }
    return used.length && fold(unquotePlain(current)) === target ? used : null;
  };
  return search(0, removed, []);
}

const renameObject = (used) => used[0].label;

function familyOf(frame) {
  for (const f of frameChain(frame)) if (FAMILY_KINDS.has(f.type)) return FAMILY_KINDS.get(f.type);
  return null;
}
const inRelationship = (frame) => frameChain(frame).some((f) => f.type === 'relationship');

function addedKind(type) {
  if (FAMILY_KINDS.has(type)) return FAMILY_KINDS.get(type);
  if (type === 'measure') return 'newMeasure';
  if (type === 'column') return 'newColumn';
  if (type === 'table') return 'tableChange';
  if (type === 'relationship') return 'relationship';
  if (type === 'hierarchy' || type === 'level') return 'hierarchy';
  if (type === 'annotation') return 'annotation';
  return DAX_TYPES.has(type) ? 'dax' : 'other';
}

function removedKind(type) {
  if (FAMILY_KINDS.has(type)) return FAMILY_KINDS.get(type);
  if (type === 'relationship' || type === 'annotation') return type;
  return DELETABLE.has(type) ? 'delete' : 'other';
}

function modifiedKind(type) {
  if (type === 'relationship' || type === 'annotation') return type;
  return DAX_TYPES.has(type) ? 'dax' : 'other';
}

function ownerOf(info) {
  if (info.role === 'decl') return info.frame;
  if (info.role === 'doc') return info.describes ?? null;
  return info.owner ?? null;
}

/**
 * A relationship line that an edit adds to make the relationship filter in both directions (for queries or for security) or many-to-many. Microsoft's modeling
 * standards forbid that as a workaround (it changes every result that crosses the relationship, and can make paths ambiguous), so it is never applied: a measure
 * that needs the other direction uses CROSSFILTER or TREATAS. Going back to one direction is an ordinary relationship change.
 */
function filterDirectionKind(info, side) {
  if (side !== 'added') return null;
  const { lower, value } = info.prop;
  if ((lower === 'crossfilteringbehavior' || lower === 'securityfilteringbehavior') && /^bothdirections$/i.test(value)) return 'filterDirection';
  if (lower === 'tocardinality' && /^many$/i.test(value)) return 'filterDirection';
  return null;
}

function intrinsicKind(info, side) {
  switch (info.role) {
    case 'doc': return info.describes ? 'description' : 'other';
    case 'decl': return side === 'removed' ? removedKind(info.frame.type) : addedKind(info.frame.type);
    case 'expr': return info.owner?.type === 'annotation' ? 'annotation' : info.owner && DAX_TYPES.has(info.owner.type) ? 'dax' : 'other';
    case 'prop': return filterDirectionKind(info, side) ?? PROP_KINDS.get(info.prop.lower) ?? 'other';
    default: return 'other';
  }
}

function analyze(path, beforeText, afterText) {
  const policy = pathPolicy(path);
  const created = beforeText === undefined;
  const deleted = afterText === undefined;
  const lineCount = (text) => (text === undefined ? 0 : rawLines(text).length);

  const wholeFile = (kind, file = '') => {
    const counts = created ? { added: lineCount(afterText), removed: 0 } : deleted ? { added: 0, removed: lineCount(beforeText) } : countLineChanges(beforeText, afterText);
    const digest = hashText(`${beforeText ?? ''}\u0001${afterText ?? ''}`);
    return { renames: [], entries: () => [makeChange(path, { kind, object: path, file, digest, ...counts })] };
  };
  if (!policy.editable) return wholeFile('protectedPath');
  if (created || deleted) return wholeFile(policy.family ? POLICY_KINDS[policy.family] : policy.table ? 'tableChange' : 'fileChange', created ? 'created' : 'deleted');
  if (beforeText.length > MAX_FILE_CHARS || afterText.length > MAX_FILE_CHARS) return wholeFile('fileChange');
  try {
    const analysis = analyzeTmdl(path, policy, beforeText, afterText);
    if (!analysis) return wholeFile('fileChange');
    return {
      renames: analysis.renames,
      entries(allRenames) {
        try {
          return analysis.entries(allRenames);
        } catch {
          return wholeFile('invalid').entries();
        }
      },
    };
  } catch {
    return wholeFile('invalid');
  }
}

function analyzeTmdl(path, policy, beforeText, afterText) {
  const B = parseCached(beforeText);
  const A = parseCached(afterText);
  if (B.lines.length > MAX_FILE_LINES || A.lines.length > MAX_FILE_LINES) return null;

  const { mapBA, mapAB, hunks } = alignLines(B.lines, A.lines);
  const { pairBA, pairAB } = pairDeclarations(B, A, hunks);
  const afterFrame = (f) => {
    const ai = pairBA.get(f.index) ?? mapBA[f.index];
    return ai === undefined || ai < 0 ? f : A.infos[ai].frame;
  };
  const labelOf = (frame, side) => labelFor(frame, side === 'removed' ? afterFrame : (f) => f);
  const renames = [];
  for (const [bi, ai] of pairBA) {
    const r = B.infos[bi].frame;
    const a = A.infos[ai].frame;
    if (RENAMEABLE.has(a.type) && r.name !== a.name) renames.push({ type: a.type, from: r.name, to: a.name, label: `${labelOf(r, 'added')} -> ${labelOf(a, 'added')}` });
  }

  const isNewOrGone = (frame, side) => (side === 'added' ? mapAB[frame.index] === -1 && !pairAB.has(frame.index) : mapBA[frame.index] === -1 && !pairBA.has(frame.index));
  const blockRoot = (frame, side) => {
    let root = null;
    for (let f = frame; f; f = f.parent) if (isNewOrGone(f, side)) root = f;
    return root;
  };
  const corresponds = (fb, fa) => (!fb && !fa) || (!!fb && !!fa && (mapBA[fb.index] === fa.index || pairBA.get(fb.index) === fa.index));
  // A lineage tag that belongs to the same object before and after is not a change of identity, whatever the line alignment says: an edit that rewrites a
  // measure can write its properties again in another place. A tag that now belongs to another object, or to two, is still a change and stays blocked.
  const tagOwners = (parsed) => {
    const owners = new Map();
    for (const info of parsed.infos) {
      if (info.role !== 'prop' || info.prop.lower !== 'lineagetag' || !info.prop.value) continue;
      owners.set(info.prop.value, [...(owners.get(info.prop.value) ?? []), ownerOf(info)]);
    }
    return owners;
  };
  const ownersBefore = tagOwners(B);
  const keptTags = new Set([...tagOwners(A)].filter(([tag, owners]) => owners.length === 1 && ownersBefore.get(tag)?.length === 1 && !!owners[0] && corresponds(ownersBefore.get(tag)[0], owners[0])).map(([tag]) => tag));
  const keptTag = (info) => info.role === 'prop' && info.prop.lower === 'lineagetag' && keptTags.has(info.prop.value);

  const lineKind = (info, side) => {
    const frame = ownerOf(info);
    const root = blockRoot(frame, side);
    if (keptTag(info)) return { kind: 'formatting', frame, root };
    if (policy.family) return { kind: POLICY_KINDS[policy.family], frame, root };
    const family = familyOf(frame);
    if (family) return { kind: family, frame, root };
    const blockKind = root ? (side === 'removed' ? removedKind(root.type) : addedKind(root.type)) : null;
    let kind = info.role === 'expr' && blockKind ? blockKind : intrinsicKind(info, side);
    if (info.role !== 'doc' && inRelationship(frame)) kind = winner(kind, 'relationship');
    if (blockKind) kind = winner(kind, blockKind);
    return { kind, frame, root };
  };

  return {
    renames,
    entries(allRenames) {
      const renameGroups = groupRenames(allRenames);
      const explain = (removed, added) => (renameGroups.length ? explainByRenames(removed, added, renameGroups) : null);
      const acc = new Accumulator(path);
      const handledB = new Set();
      const handledA = new Set();
      const addLine = (info, side, fields) => acc.add({ side, order: info.index, text: info.text, ...fields });
      const describe = (info, side) => {
        const { kind, frame, root } = lineKind(info, side);
        const subject = root ?? frame;
        return { kind, object: subject ? labelOf(subject, side) : path, word: subject ? typeWord(subject.type) : '' };
      };

      for (const [bi, ai] of pairBA) {
        const r = B.infos[bi];
        const a = A.infos[ai];
        handledB.add(bi);
        handledA.add(ai);
        if (r.text === a.text) continue;
        const rf = r.frame;
        const af = a.frame;
        const word = typeWord(af.type);
        const object = labelOf(af, 'added');
        const both = (fields) => { addLine(r, 'removed', fields); addLine(a, 'added', fields); };
        const family = policy.family ? POLICY_KINDS[policy.family] : familyOf(af);
        if (family) { both({ kind: family, object, word }); continue; }
        const nameChanged = rf.name !== af.name;
        const exprChanged = r.decl.expr !== a.decl.expr;
        if (nameChanged && RENAMEABLE.has(af.type)) {
          both({ kind: 'rename', object: `${labelOf(rf, 'added')} -> ${object}`, word, decl: true });
          if (exprChanged && !explain(r.decl.expr, a.decl.expr)) both({ kind: modifiedKind(af.type), object, word });
        } else if (nameChanged || exprChanged) {
          const used = explain(r.text, a.text);
          both(used ? { kind: 'rename', object: renameObject(used), word: typeWord(used[0].type) } : { kind: nameChanged && af.type !== 'relationship' && af.type !== 'annotation' ? 'other' : modifiedKind(af.type), object, word });
        } else {
          both({ kind: 'formatting', object, word });
        }
      }

      // A line that only differs by a rename is an update of a reference, not a separate change.
      if (renameGroups.length) {
        const mild = (info, side) => rankOfKind(lineKind(info, side).kind) <= rankOf('review');
        for (const hunk of hunks) {
          if (hunk.removed.length > MAX_FOLD_LINES || hunk.added.length > MAX_FOLD_LINES) continue;
          for (const bi of hunk.removed) {
            const r = B.infos[bi];
            if (handledB.has(bi) || r.role === 'blank' || !mild(r, 'removed')) continue;
            for (const ai of hunk.added) {
              const a = A.infos[ai];
              if (handledA.has(ai) || a.role === 'blank') continue;
              const used = explain(r.text, a.text);
              if (!used || !mild(a, 'added')) continue;
              handledB.add(bi);
              handledA.add(ai);
              const fields = { kind: 'rename', object: renameObject(used), word: typeWord(used[0].type) };
              addLine(r, 'removed', fields);
              addLine(a, 'added', fields);
              break;
            }
          }
        }
      }

      for (const hunk of hunks) {
        for (const bi of hunk.removed) {
          const info = B.infos[bi];
          if (!handledB.has(bi) && info.role !== 'blank') addLine(info, 'removed', describe(info, 'removed'));
        }
        for (const ai of hunk.added) {
          const info = A.infos[ai];
          if (!handledA.has(ai) && info.role !== 'blank') addLine(info, 'added', describe(info, 'added'));
        }
      }

      // Unchanged lines that now belong to another object (an edit inserted something in the middle of a block) change the model without changing a line.
      for (let bi = 0; bi < B.infos.length; bi += 1) {
        const ai = mapBA[bi];
        if (ai < 0) continue;
        const r = B.infos[bi];
        const a = A.infos[ai];
        if (r.role === 'blank') continue;
        const sameOwner = r.role === 'decl' && a.role === 'decl' ? corresponds(r.frame.parent, a.frame.parent) : corresponds(ownerOf(r), ownerOf(a));
        if (r.role === a.role && sameOwner) continue;
        const { kind, frame } = lineKind(a, 'added');
        addLine(a, 'added', { kind: rankOfKind(kind) >= rankOf('blocked') ? kind : 'other', object: frame ? labelOf(frame, 'added') : path, word: frame ? typeWord(frame.type) : '', moved: true });
      }

      if (!acc.size && beforeText !== afterText) return [makeChange(path, { kind: 'formatting', object: path, added: 0, removed: 0, digest: hashText(`${beforeText}\u0001${afterText}`) })];
      return acc.finish();
    },
  };
}

/**
 * Classifies what changed between two versions of a definition, line by line, by the object each line belongs to.
 * @param {Map<string, string>} before
 * @param {Map<string, string>} after
 * @returns {ClassifiedChange[]}
 */
export function classifyChange(before, after) {
  checkMaps(before, after);
  const analyses = sortedUnion(before, after).filter((path) => before.get(path) !== after.get(path)).map((path) => analyze(path, before.get(path), after.get(path)));
  const renames = analyses.flatMap((analysis) => analysis.renames);
  return analyses.flatMap((analysis) => analysis.entries(renames));
}

const sigOf = (entry) => SIGNATURES.get(entry) ?? `${entry.kind}|${entry.object}|${entry.added}|${entry.removed}`;
const changeKey = (entry) => `${entry.kind}\u0000${entry.object}`;

function summarizeOp(base, path, entries, previous, lasting) {
  const known = new Set(previous.map(sigOf));
  const fresh = entries.filter((entry) => !known.has(sigOf(entry)));
  const kept = fresh.filter((entry) => lasting.has(changeKey(entry)));
  if (!kept.length) {
    const undone = previous.length > 0 && entries.length < previous.length;
    const note = fresh.length ? 'A later edit undoes this change' : undone ? 'This edit undoes an earlier edit' : 'This edit changes nothing';
    return { ...base, kind: 'none', risk: 'none', object: clipLabel(path), note };
  }
  const top = kept.reduce((best, entry) => (rankOf(entry.risk) > rankOf(best.risk) ? entry : best), kept[0]);
  const objects = [...new Set(kept.map((entry) => entry.object))];
  const object = objects.length > 2 ? `${objects.slice(0, 2).join(', ')} and ${objects.length - 2} more` : objects.join(', ');
  const others = kept.length - 1;
  return { ...base, kind: top.kind, risk: top.risk, object: clipLabel(object), note: others > 0 ? `${top.note} (and ${others} other change${others === 1 ? '' : 's'})` : top.note };
}

/**
 * Classifies the edits of a proposal. An edit is judged by the changes it adds on top of the edits before it, relative to the original
 * files: an edit that touches a measure added by an earlier edit is still part of a new measure. Only the changes that are still there once
 * every edit is made count: a change that a later edit takes back never reaches the model. Never throws for a bad edit: edits that
 * cannot be replayed are reported in `problems` and count as blocked. The edits come back with their own fields plus the classification.
 * @param {Map<string, string>} files the definition the edits were made on
 * @param {Op[]} ops
 * @returns {{ ops: (Op & { kind: string, risk: Risk, object: string, note: string })[], risk: Risk, problems: string[] }}
 */
export function classifyOps(files, ops) {
  if (!(files instanceof Map)) throw new ChangeSetError('The model definition is not available.', { code: 'no_files' });
  const problems = [];
  const list = Array.isArray(ops) ? ops.slice(0, MAX_OPS) : [];
  if (!Array.isArray(ops)) problems.push('The list of edits is not valid.');
  else if (ops.length > MAX_OPS) problems.push(`A proposal can contain at most ${MAX_OPS} edits.`);

  const state = new Map(files);
  const steps = list.map((op, index) => {
    const original = op && typeof op === 'object' ? { ...op } : {};
    try {
      const step = applyOne(state, op, index, list.length);
      state.set(step.path, step.after);
      return { ok: true, original, path: step.path, after: step.after };
    } catch (error) {
      const message = error instanceof ChangeSetError ? error.message : 'An edit could not be checked.';
      problems.push(message);
      return { ok: false, original, message };
    }
  });

  const changedPaths = sortedUnion(files, state).filter((path) => files.get(path) !== state.get(path));
  const finalAnalyses = changedPaths.map((path) => analyze(path, files.get(path), state.get(path)));
  const renames = finalAnalyses.flatMap((analysis) => analysis.renames);
  // What the model gets once every edit is made: a change that a later edit takes back never reaches it, so no edit is judged by it.
  const lasting = new Map(changedPaths.map((path, index) => [path, new Set(finalAnalyses[index].entries(renames).map(changeKey))]));
  const last = new Map();
  const classified = steps.map((step) => {
    if (!step.ok) return { ...step.original, kind: 'invalid', risk: 'blocked', object: clipLabel(printable(step.original.path || 'edit', 100)), note: step.message };
    const entries = analyze(step.path, files.get(step.path), step.after).entries(renames);
    const summary = summarizeOp(step.original, step.path, entries, last.get(step.path) ?? [], lasting.get(step.path) ?? new Set());
    last.set(step.path, entries);
    return summary;
  });
  return { ops: classified, risk: problems.length ? 'blocked' : classified.length ? maxRisk(classified.map((op) => op.risk)) : 'none', problems };
}
