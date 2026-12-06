import { structuredPatch } from 'diff';
import { strToU8, zipSync } from 'fflate';
import { fingerprintParts } from './fingerprint.js';

// The "export for CI/CD" bundle: one ZIP with the model folder as it should be, the folder as it was, a patch, the change set, the pull request text,
// the scripts that put all of it on a branch, and the tool a pipeline runs. Pure (no network, no file system): the same input gives the same bytes.

/**
 * @typedef {{ path: string, payload: string, payloadType?: string }} Part a definition part exactly as Fabric returns it (payload is base64)
 * @typedef {{ path: string, kind: string, risk: 'safe' | 'review', object: string }} BundleOp
 * @typedef {{ field: string, effect: 'breaks' | 'numbers' | 'order' | 'other', change: string, via?: string, visuals: number }} BundleReportUse
 * @typedef {{ name: string, uses: BundleReportUse[], more: number }} BundleReport
 * @typedef {{ checkedAt: string, connected: number, targets: number, unmapped: number, unread: number, more: number, reports: BundleReport[] }} BundleReports which of the reports of the workspace use what a change touches, once they were read (`unread`: reports that could not be read, or not in full, or were not read; `more`: reports that use it and are not listed)
 * @typedef {{ proposalId: string, itemId: string, title: string, route: string, risk: 'safe' | 'review', summary: string, ops: BundleOp[], reports?: BundleReports }} BundleChange
 */

export const BUNDLE_VERSION = 1;
export const BUNDLE_TOOL = 'semantic-model-checklist';
export const MODEL_FOLDER_SUFFIX = '.SemanticModel';

export const LIMITS = Object.freeze({
  parts: 5000,
  pathChars: 240,
  totalBytes: 48_000_000,
  changes: 200,
  opsPerChange: 500,
  reportsPerChange: 20,
  usesPerReport: 8,
  skipped: 200,
  resourceChars: 1_500_000,
  // Past this many edits a file is written as a whole-file replacement: the cost of a line diff grows with the square of the number of edits, and the output must not depend on the speed of a machine.
  maxEditLength: 2000,
});

/** Files that belong to a person's machine, not to the model: never in a bundle, never removed from a folder, never sent to Fabric. Lower case. */
export const LOCAL_ONLY = Object.freeze({
  names: Object.freeze(['.gitignore', '.gitattributes', '.ds_store', 'thumbs.db', 'desktop.ini']),
  paths: Object.freeze(['.pbi/localsettings.json', '.pbi/cache.abf']),
});

export function isLocalOnly(path) {
  const lower = String(path).toLowerCase();
  return LOCAL_ONLY.paths.includes(lower) || LOCAL_ONLY.names.includes(lower.slice(lower.lastIndexOf('/') + 1));
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROUTES = new Set(['agent-editable', 'user-config', 'desktop-config', 'data-agent', 'service-only', 'process']);
const RISKS = new Set(['safe', 'review']);
const EFFECTS = new Set(['breaks', 'numbers', 'order', 'other']);
const RESERVED_NAMES = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
// Control characters, bidirectional overrides and zero-width characters: they make a text look like something it is not.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const ZERO_WIDTH_SPACE = '\u200b';

const CLI_IMPORT = '../rayfin-app/packages/functions/src/core/definition-apply.js';
const REVIEW_NOTES = {
  dax: 'changes the DAX of a measure: reports that use it will show different numbers',
  rename: 'renames an object: reports and DAX that use the old name can break',
  relationship: 'changes a relationship: results that cross these tables can change',
  dataType: 'changes a data type: values and formatting can change',
  sortByColumn: 'changes how a column is sorted',
  isKey: 'changes which column is the key of a table',
  annotation: 'changes an annotation that other tools may read',
  other: 'a change the app could not sort as safe: read it in the files below',
};
const ROUTE_LABELS = {
  'agent-editable': 'App change',
  'user-config': 'You configure',
  'desktop-config': 'You configure in Power BI Desktop',
  'data-agent': 'Data Agent setting',
  'service-only': 'Power BI service only',
  process: 'Process',
};
const RISK_LABELS = { safe: 'Safe', review: 'Needs review' };

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Text helpers. Everything that came from a person, a model or an agent is untrusted: it is shortened, stripped of invisible characters and, in Markdown, made inert.

function cleanLine(value, max) {
  const text = String(value ?? '').normalize('NFC').replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim();
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, Math.max(1, max - 1)).join('').trimEnd()}…` : text;
}

/** Text for a Markdown paragraph, list item or table cell: nothing in it can format, link, mention a person, refer to an issue or contain HTML. */
export function mdText(value, max = 200) {
  return cleanLine(value, max)
    .replace(/&/g, '&amp;')
    .replace(/[\\`*_{}[\]<>()+!|~]/g, '\\$&')
    .replace(/@/g, `@${ZERO_WIDTH_SPACE}`)
    .replace(/#/g, `#${ZERO_WIDTH_SPACE}`)
    .replace(/\b(https?|ftp):\/\//gi, `$1:${ZERO_WIDTH_SPACE}//`)
    .replace(/\bwww\./gi, `www${ZERO_WIDTH_SPACE}.`);
}

function codeSpan(value, max = 160) {
  return `\`${cleanLine(value, max).replace(/`/g, "'").replace(/\|/g, '\\|')}\``;
}

/** Text for the subject of a commit and the title of a pull request: letters, digits and a few marks, nothing a shell or a terminal could take for syntax. */
function subjectText(value, max) {
  return cleanLine(String(value ?? '').replace(/[^\p{L}\p{N} .,:;_()+\-/&#%]/gu, ' '), max).replace(/\s+/g, ' ').trim();
}

const idText = (value) => String(value ?? '').replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 64) || 'item';
const lf = (text) => String(text).replace(/\r\n?/g, '\n');
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** Replaces {{NAME}} markers once; a marker the caller gave no value for is an error, and a value is never scanned for markers. */
export function renderTemplate(template, values, label = 'template') {
  const text = lf(template);
  const known = new Set(Object.keys(values));
  for (const match of text.matchAll(/\{\{([A-Z0-9_]+)\}\}/g)) {
    if (!known.has(match[1])) throw new Error(`The ${label} uses {{${match[1]}}}, which this version does not know.`);
  }
  return text.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_all, name) => String(values[name]));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Names and paths

/** A name that is safe as a folder name on every system: letters, digits, space, dash, underscore, dot; never empty, never a device name, never `.` or `..`. */
export function sanitizeFolderName(displayName) {
  let name = String(displayName ?? '').normalize('NFC').replace(/[^\p{L}\p{N}\p{M} ._-]/gu, '_').replace(/ {2,}/g, ' ');
  name = Array.from(name).slice(0, 80).join('').replace(/^[ .]+|[ .]+$/g, '');
  if (!name) name = 'Model';
  if (RESERVED_NAMES.test(name.split('.')[0].trim())) name = `_${name}`;
  return name;
}

export const modelFolderName = (displayName) => `${sanitizeFolderName(displayName)}${MODEL_FOLDER_SUFFIX}`;

function asciiName(name) {
  const text = String(name).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return text.slice(0, 60).replace(/-+$/g, '') || 'model';
}

/** A part path as it may be written below a folder on any system. Throws a plain error naming the path. */
export function validatePartPath(path) {
  if (typeof path !== 'string' || !path) throw new Error('The model definition has a file without a name.');
  const shown = cleanLine(path, 80);
  if (path.length > LIMITS.pathChars) throw new Error(`The model definition has a file name that is too long: ${shown}`);
  if (/[\u0000-\u001f\u007f\\<>:"|?*]/.test(path) || path.startsWith('/') || path.endsWith('/')) {
    throw new Error(`The model definition has a file name that cannot be stored in a folder: ${shown}`);
  }
  if (path.split('/').some((segment) => !segment || segment === '.' || segment === '..' || /[ .]$/.test(segment))) {
    throw new Error(`The model definition has a file name that cannot be stored in a folder: ${shown}`);
  }
  if (isLocalOnly(path)) throw new Error(`The model definition has a file that belongs to a person's machine, not to the model: ${shown}`);
  return path;
}

/** Decodes and validates definition parts: path rules, strict base64, no duplicates (also not by capital letters), size caps. */
function decodeParts(parts, label) {
  if (!Array.isArray(parts) || !parts.length) throw new Error(`The ${label} model definition has no files.`);
  if (parts.length > LIMITS.parts) throw new Error(`The ${label} model definition has more than ${LIMITS.parts} files.`);
  const files = new Map();
  const seen = new Set();
  let total = 0;
  for (const part of parts) {
    if (!part || typeof part !== 'object') throw new Error(`The ${label} model definition has an entry that is not a file.`);
    const path = validatePartPath(part.path);
    if (part.payloadType !== undefined && part.payloadType !== 'InlineBase64') throw new Error(`The ${label} model definition has a file of a type that a bundle cannot carry: ${cleanLine(path, 80)}`);
    const payload = part.payload;
    if (typeof payload !== 'string' || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) {
      throw new Error(`The ${label} model definition has a file whose content is not valid: ${cleanLine(path, 80)}`);
    }
    const key = path.toLowerCase();
    if (seen.has(key)) throw new Error(`The ${label} model definition has the file ${cleanLine(path, 80)} twice.`);
    seen.add(key);
    const bytes = Buffer.from(payload, 'base64');
    total += bytes.length;
    if (total > LIMITS.totalBytes) throw new Error(`The ${label} model definition is larger than the ${Math.round(LIMITS.totalBytes / 1_000_000)} MB a bundle can hold.`);
    files.set(path, bytes);
  }
  return files;
}

const sameBytes = (a, b) => a.length === b.length && Buffer.compare(a, b) === 0;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The patch: unified diffs that `git apply` takes, with paths relative to the model folder

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function textOf(bytes) {
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}

/** A file name the way git writes it in a diff: quoted with C escapes when it has anything but plain printable ASCII. */
function gitName(prefix, path) {
  const name = `${prefix}${path}`;
  if (!/[^\x20-\x7e]|["\\]/.test(name)) return name;
  let out = '';
  for (const byte of Buffer.from(name, 'utf8')) {
    if (byte === 0x22) out += '\\"';
    else if (byte === 0x5c) out += '\\\\';
    else if (byte === 0x0a) out += '\\n';
    else if (byte === 0x09) out += '\\t';
    else if (byte === 0x0d) out += '\\r';
    else if (byte < 0x20 || byte >= 0x7f) out += `\\${byte.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(byte);
  }
  return `"${out}"`;
}

const withTabIfSpaced = (name) => (name.includes(' ') && !name.startsWith('"') ? `${name}\t` : name);

function hunksOf(before, after) {
  const patch = structuredPatch('a', 'b', before, after, '', '', { context: 3, maxEditLength: LIMITS.maxEditLength });
  if (patch) return patch.hunks;
  const oldLines = before ? before.replace(/\n$/, '').split('\n') : [];
  const newLines = after ? after.replace(/\n$/, '').split('\n') : [];
  const marker = (text) => (text && !text.endsWith('\n') ? ['\\ No newline at end of file'] : []);
  return [{
    oldStart: 1, oldLines: oldLines.length, newStart: 1, newLines: newLines.length,
    lines: [...oldLines.map((line) => `-${line}`), ...marker(before), ...newLines.map((line) => `+${line}`), ...marker(after)],
  }];
}

const countLines = (hunks, sign) => hunks.reduce((total, hunk) => total + hunk.lines.filter((line) => line[0] === sign).length, 0);
const start = (from, lines) => (lines === 0 ? from - 1 : from);

/** The changed files in path order: { path, status: 'added' | 'removed' | 'modified', binary, added, removed, patch }. */
function fileChanges(baseFiles, proposedFiles) {
  const paths = [...new Set([...baseFiles.keys(), ...proposedFiles.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const changes = [];
  for (const path of paths) {
    const before = baseFiles.get(path);
    const after = proposedFiles.get(path);
    if (before && after && sameBytes(before, after)) continue;
    const status = !before ? 'added' : !after ? 'removed' : 'modified';
    const a = withTabIfSpaced(gitName('a/', path));
    const b = withTabIfSpaced(gitName('b/', path));
    const head = [`diff --git ${gitName('a/', path)} ${gitName('b/', path)}`];
    if (status === 'added') head.push('new file mode 100644');
    if (status === 'removed') head.push('deleted file mode 100644');
    const oldText = before ? textOf(before) : '';
    const newText = after ? textOf(after) : '';
    if (oldText === undefined || newText === undefined) {
      head.push(`Binary files ${status === 'added' ? '/dev/null' : gitName('a/', path)} and ${status === 'removed' ? '/dev/null' : gitName('b/', path)} differ`);
      changes.push({ path, status, binary: true, added: 0, removed: 0, patch: `${head.join('\n')}\n` });
      continue;
    }
    const hunks = hunksOf(oldText, newText);
    // A file that is empty on both sides has no hunk, and git writes no ---/+++ lines for it.
    const lines = hunks.length ? [...head, `--- ${status === 'added' ? '/dev/null' : a}`, `+++ ${status === 'removed' ? '/dev/null' : b}`] : head;
    for (const hunk of hunks) {
      lines.push(`@@ -${start(hunk.oldStart, hunk.oldLines)},${hunk.oldLines} +${start(hunk.newStart, hunk.newLines)},${hunk.newLines} @@`, ...hunk.lines);
    }
    changes.push({ path, status, binary: false, added: countLines(hunks, '+'), removed: countLines(hunks, '-'), patch: `${lines.join('\n')}\n` });
  }
  return changes;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Input checks

function requireText(value, name, max) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`The bundle needs ${name}.`);
  return cleanLine(value, max);
}

function checkModel(model) {
  if (!model || typeof model !== 'object') throw new Error('The bundle needs the model it is for.');
  if (!GUID.test(String(model.workspaceId))) throw new Error('The workspace id of the model is not valid.');
  if (!GUID.test(String(model.modelId))) throw new Error('The id of the model is not valid.');
  return { workspaceId: model.workspaceId.toLowerCase(), modelId: model.modelId.toLowerCase(), displayName: requireText(model.displayName, 'the name of the model', 256) };
}

const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

/** What the reports of the workspace were found to use of what a change touches: the same facts as the page, bounded and stripped like every other text of the bundle. */
function checkReports(reports) {
  if (reports === undefined || reports === null) return undefined;
  if (typeof reports !== 'object' || Array.isArray(reports)) throw new Error('The reports that a change reaches are not valid.');
  const list = Array.isArray(reports.reports) ? reports.reports : [];
  return {
    checkedAt: cleanLine(reports.checkedAt, 40),
    connected: count(reports.connected),
    targets: count(reports.targets),
    unmapped: count(reports.unmapped),
    unread: count(reports.unread),
    more: count(reports.more) + Math.max(0, list.length - LIMITS.reportsPerChange),
    reports: list.slice(0, LIMITS.reportsPerChange).map((report) => ({
      name: cleanLine(report?.name, 120),
      uses: (Array.isArray(report?.uses) ? report.uses : []).slice(0, LIMITS.usesPerReport).map((use) => ({
        field: cleanLine(use?.field, 120), effect: EFFECTS.has(use?.effect) ? use.effect : 'other', change: cleanLine(use?.change, 120),
        ...(use?.via ? { via: cleanLine(use.via, 120) } : {}), visuals: count(use?.visuals),
      })),
      more: count(report?.more) + Math.max(0, (Array.isArray(report?.uses) ? report.uses.length : 0) - LIMITS.usesPerReport),
    })),
  };
}

function checkChanges(changes) {
  if (!Array.isArray(changes) || !changes.length) throw new Error('There is nothing to export: choose at least one change.');
  if (changes.length > LIMITS.changes) throw new Error(`A bundle can hold at most ${LIMITS.changes} changes.`);
  return changes.map((change) => {
    if (!change || typeof change !== 'object') throw new Error('A change in the bundle is not valid.');
    const proposalId = idText(change.proposalId);
    if (!RISKS.has(change.risk)) throw new Error(`The change ${proposalId} has risk "${cleanLine(change.risk, 20)}", and only safe or reviewed changes can be exported.`);
    if (!ROUTES.has(change.route)) throw new Error(`The change ${proposalId} has a route this version does not know.`);
    if (!Array.isArray(change.ops) || !change.ops.length) throw new Error(`The change ${proposalId} has no edits to export.`);
    if (change.ops.length > LIMITS.opsPerChange) throw new Error(`The change ${proposalId} has more than ${LIMITS.opsPerChange} edits.`);
    const ops = change.ops.map((op) => {
      if (!op || !RISKS.has(op.risk)) throw new Error(`The change ${proposalId} has an edit that is blocked or has no risk: blocked edits are never exported.`);
      return { path: cleanLine(op.path, LIMITS.pathChars), kind: idText(op.kind), risk: op.risk, object: cleanLine(op.object, 120) };
    });
    const reports = checkReports(change.reports);
    return { proposalId, itemId: idText(change.itemId), title: cleanLine(change.title, 200), route: change.route, risk: change.risk, summary: cleanLine(change.summary, 500), ops, ...(reports ? { reports } : {}) };
  });
}

function checkSkipped(skipped) {
  if (skipped === undefined || skipped === null) return [];
  if (!Array.isArray(skipped)) throw new Error('The list of skipped changes is not valid.');
  return skipped.slice(0, LIMITS.skipped).map((entry) => ({ proposalId: idText(entry?.proposalId), reason: cleanLine(entry?.reason, 300) }));
}

function checkResource(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`The bundle needs the file for ${name}.`);
  if (value.length > LIMITS.resourceChars) throw new Error(`The file for ${name} is too large.`);
  return value;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The tool a pipeline runs: the files are copied as .mjs (always modules, whatever package.json of the repository says) and import their neighbours by name.

const SPECIFIER_PATTERNS = [
  /\b(?:import|export)\b[^'"`;]*?\bfrom\s*(['"])([^'"\n]+)\1/g,
  /\bimport\s*(['"])([^'"\n]+)\1/g,
  /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
  /\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
];

/** The tool is handed to people who run it with nothing installed: only Node.js itself and its own neighbouring files may be imported. */
function assertSelfContained(source, allowed, label) {
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[2];
      if (!specifier.startsWith('node:') && !allowed.includes(specifier)) {
        throw new Error(`${label} imports "${cleanLine(specifier, 80)}", which the pipeline tool cannot bring along: it may only use Node.js itself and its own files.`);
      }
    }
  }
}

export function rewriteCliSource(source) {
  const text = checkResource(source, 'the pipeline tool');
  if (!text.includes(CLI_IMPORT)) throw new Error('The pipeline tool does not import the apply code the way the bundle expects.');
  const out = text.split(CLI_IMPORT).join('./definition-apply.mjs');
  assertSelfContained(out, ['./definition-apply.mjs'], 'The pipeline tool');
  return out;
}

export function rewriteCoreSource(source) {
  const text = checkResource(source, 'the apply code');
  const out = text.split("'./fingerprint.js'").join("'./fingerprint.mjs'").split('"./fingerprint.js"').join('"./fingerprint.mjs"');
  assertSelfContained(out, ['./fingerprint.mjs'], 'The apply code');
  return out;
}

export function checkFingerprintSource(source) {
  const text = checkResource(source, 'the fingerprint code');
  assertSelfContained(text, [], 'The fingerprint code');
  return text;
}

function coreSources(resources) {
  const core = resources.core;
  if (core && typeof core === 'object') return { definitionApply: core.definitionApply, fingerprint: core.fingerprint };
  return { definitionApply: core, fingerprint: resources.fingerprint };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Texts

function summaryOf(changes) {
  const safe = changes.filter((change) => change.risk === 'safe').length;
  const review = changes.length - safe;
  return `${plural(changes.length, 'change')} (${safe} safe, ${review} to review)`;
}

function commitMessage({ model, changes, createdAt, baseFingerprint }) {
  const name = subjectText(model.displayName, 60);
  const subject = `Improve semantic model ${name ? `${name}: ` : ''}${summaryOf(changes)}`;
  const shown = changes.slice(0, 30).map((change) => `- ${subjectText(change.itemId, 24)}: ${subjectText(change.title, 90) || 'change'} (${change.risk})`);
  if (changes.length > shown.length) shown.push(`- and ${changes.length - shown.length} more`);
  return `${[subject, '', `Prepared by the Semantic Model Checklist app on ${createdAt.slice(0, 10)}.`, '', ...shown, '', `Based on the live model with fingerprint ${baseFingerprint}.`].join('\n')}\n`;
}

function changesTable(changes) {
  const rows = changes.slice(0, 100).map((change) => {
    const objects = [...new Set(change.ops.map((op) => op.object).filter(Boolean))];
    const where = objects.slice(0, 4).map((object) => codeSpan(object, 60)).join(', ') + (objects.length > 4 ? ` and ${objects.length - 4} more` : '');
    const what = [mdText(change.title, 200), change.summary && change.summary !== change.title ? mdText(change.summary, 300) : ''].filter(Boolean).join(': ');
    return `| ${codeSpan(change.itemId, 24)} | ${what} | ${ROUTE_LABELS[change.route]} | ${RISK_LABELS[change.risk]} | ${where || '-'} |`;
  });
  if (changes.length > 100) rows.push(`| | and ${changes.length - 100} more changes: see \`change-set.json\` | | | |`);
  return ['| Finding | Change | Route | Risk | Where |', '|---|---|---|---|---|', ...rows].join('\n');
}

const EFFECT_WORDS = { breaks: 'stops working', numbers: 'shows other numbers', order: 'may sort differently', other: 'may change' };

/** Under a change that needs review: which reports of the workspace use what it changes, as far as the app could read them, and what it did not see. */
function reportsLines(change) {
  const found = change.reports;
  if (!found) return '\n  - Which reports use these names was **not checked**: the reports of the workspace had not been read when this was exported. Look at the lineage view of the workspace before you merge.';
  const read = found.checkedAt ? `read on ${found.checkedAt.slice(0, 10)}` : 'read earlier';
  // "None found" never covers a report that could not be read, was read in part, or was not read at all.
  const them = found.unread === 1 ? 'it' : 'they';
  const unread = found.unread
    ? `\n  - ${plural(found.unread, found.connected || found.reports.length ? 'other report' : 'report')} of the workspace could not be read in full, or ${found.unread === 1 ? 'was' : 'were'} not read, so ${them} may use what it changes: check ${found.unread === 1 ? 'it' : 'them'} too.`
    : '';
  if (found.reports.length) {
    const rows = found.reports.map((report) => {
      const uses = report.uses.slice(0, 3).map((use) => {
        const what = use.via ? `shows other numbers (it is made of ${codeSpan(use.via, 60)})` : `${EFFECT_WORDS[use.effect]}${use.change ? ` (${mdText(use.change, 80)})` : ''}`;
        return `${codeSpan(use.field, 60)} ${what}${use.visuals ? ` in ${plural(use.visuals, 'visual')}` : ''}`;
      });
      const more = report.uses.length - uses.length + report.more;
      return `\n    - **${mdText(report.name, 80)}**: ${uses.join('; ')}${more > 0 ? `; and ${plural(more, 'more use')}` : ''}`;
    });
    const cut = found.more ? `\n    - and ${plural(found.more, 'more report')} that use it, which this list leaves out` : '';
    const unknown = found.unmapped ? '\n  - Some of its changes could not be tied to a report, so others may be affected too.' : '';
    return `\n  - Reports of the workspace that use what it changes (${read}; reports elsewhere are not covered). The pipeline cannot repair a report: when a name changes, the reports that use it have to be edited to use the new one.${rows.join('')}${cut}${unknown}${unread}`;
  }
  if (found.unmapped || !found.targets) return `\n  - The app could not tell which reports use all of these changes: treat every report that uses the model as possibly affected.${unread}`;
  const head = found.connected
    ? `None of the ${plural(found.connected, 'report')} connected to this model in the workspace uses a field that it can break or change (${read}).`
    : `No report${found.unread ? ' that could be read' : ''} in the workspace is connected to this model (${read}).`;
  return `\n  - ${head} Reports elsewhere (other workspaces, Excel, paginated reports) are not covered.${unread}`;
}

function reviewSection(changes) {
  const items = [];
  for (const change of changes) {
    const kinds = [...new Set(change.ops.filter((op) => op.risk === 'review').map((op) => op.kind))];
    if (change.risk !== 'review' && !kinds.length) continue;
    const notes = (kinds.length ? kinds : ['other']).map((kind) => REVIEW_NOTES[kind] ?? REVIEW_NOTES.other);
    items.push(`- **${mdText(change.title, 200)}** (${codeSpan(change.itemId, 24)}): ${[...new Set(notes)].join('; ')}.${reportsLines(change)}`);
  }
  if (!items.length) return '';
  return `## Please look closely at these\n\nThese changes can change numbers or break reports that use the names involved. The rest only describe or format the model.\n\n${items.join('\n')}\n\n`;
}

function skippedSection(skipped) {
  if (!skipped.length) return '';
  return `## Proposals that are not in this pull request\n\n${skipped.map((entry) => `- ${codeSpan(entry.proposalId, 64)}: ${mdText(entry.reason, 300) || 'not included'}`).join('\n')}\n\n`;
}

function filesList(files) {
  const lines = files.slice(0, 100).map((file) => `- ${codeSpan(file.path, 160)} (${file.status}${file.binary ? ', not a text file' : `, +${file.added} -${file.removed}`})`);
  if (files.length > 100) lines.push(`- and ${files.length - 100} more files`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * @param {{
 *   model: { workspaceId: string, modelId: string, displayName: string },
 *   baseline: Part[], proposed: Part[],
 *   changes: BundleChange[], skipped?: { proposalId: string, reason: string }[],
 *   resources: {
 *     cli: string,                                          scripts/model-ci.mjs
 *     core: string | { definitionApply: string, fingerprint: string },   core/definition-apply.js (and core/fingerprint.js: here, or in `fingerprint`)
 *     fingerprint?: string,
 *     githubWorkflow: string, azurePipeline: string,        infra/ci/github-actions.yml, infra/ci/azure-pipelines.yml
 *     readme: string,                                       infra/ci/README.md: the set-up guide, shipped as .smc/README.md
 *     applyPs1: string, applySh: string,                    infra/ci/apply-bundle.ps1.tpl, infra/ci/apply-bundle.sh.tpl
 *     prBody: string, bundleReadme: string,                 infra/ci/pr-body.md.tpl, infra/ci/bundle-readme.md.tpl
 *   },
 *   now?: Date | number | string }} options
 * @returns {{ filename: string, bytes: Uint8Array, manifest: object, summary: string, files: { path: string, status: string, added: number, removed: number }[] }}
 */
export function buildBundle(options) {
  const { resources } = options ?? {};
  if (!resources || typeof resources !== 'object') throw new Error('The bundle needs its resources (the pipeline tool and the templates).');
  const model = checkModel(options.model);
  const when = options.now === undefined ? new Date() : new Date(options.now);
  if (Number.isNaN(when.getTime())) throw new Error('The time given to the bundle is not valid.');
  const createdAt = when.toISOString();

  const baseFiles = decodeParts(options.baseline, 'current');
  const proposedFiles = decodeParts(options.proposed, 'proposed');
  const changes = checkChanges(options.changes);
  const skipped = checkSkipped(options.skipped);
  const baseFingerprint = fingerprintParts(options.baseline);
  const proposedFingerprint = fingerprintParts(options.proposed);
  if (baseFingerprint === proposedFingerprint) throw new Error('There is nothing to export: the proposed model is identical to the current one.');

  const sources = coreSources(resources);
  const cli = lf(rewriteCliSource(resources.cli));
  const definitionApply = lf(rewriteCoreSource(sources.definitionApply));
  const fingerprint = lf(checkFingerprintSource(sources.fingerprint));
  const texts = Object.fromEntries(['githubWorkflow', 'azurePipeline', 'readme', 'applyPs1', 'applySh', 'prBody', 'bundleReadme'].map((key) => [key, lf(checkResource(resources[key], key))]));

  const folder = modelFolderName(model.displayName);
  const files = fileChanges(baseFiles, proposedFiles);
  const manifest = {
    version: BUNDLE_VERSION,
    createdAt,
    tool: BUNDLE_TOOL,
    model,
    base: { fingerprint: baseFingerprint, partCount: baseFiles.size },
    proposed: { fingerprint: proposedFingerprint, partCount: proposedFiles.size },
    changes,
    skipped,
  };

  const summary = summaryOf(changes);
  const common = {
    MODEL_NAME: mdText(model.displayName, 120),
    FOLDER: folder,
    CREATED_AT: createdAt,
    CREATED_DATE: createdAt.slice(0, 10),
    BASE_FINGERPRINT: baseFingerprint,
    PROPOSED_FINGERPRINT: proposedFingerprint,
    CHANGE_SUMMARY: summary,
  };
  const prBody = renderTemplate(texts.prBody, {
    ...common,
    CHANGES_TABLE: changesTable(changes),
    REVIEW_SECTION: reviewSection(changes),
    FILES_LIST: filesList(files),
    SKIPPED_SECTION: skippedSection(skipped),
  }, 'pull request text');
  const readme = renderTemplate(texts.bundleReadme, { ...common, FILE_COUNT: String(files.length) }, 'bundle guide');
  const patch = files.map((file) => file.patch).join('');

  const entries = [
    ['README.md', strToU8(readme), 0o644],
    ['PR-BODY.md', strToU8(prBody), 0o644],
    ['COMMIT-MESSAGE.txt', strToU8(commitMessage({ model, changes, createdAt, baseFingerprint })), 0o644],
    ['change-set.json', strToU8(`${JSON.stringify(manifest, null, 2)}\n`), 0o644],
    ['patch/changes.patch', strToU8(patch), 0o644],
    ['apply-bundle.ps1', strToU8(texts.applyPs1), 0o644],
    ['apply-bundle.sh', strToU8(texts.applySh), 0o755],
    ['.smc/README.md', strToU8(texts.readme), 0o644],
    ['.smc/model-ci.mjs', strToU8(cli), 0o755],
    ['.smc/definition-apply.mjs', strToU8(definitionApply), 0o644],
    ['.smc/fingerprint.mjs', strToU8(fingerprint), 0o644],
    ['.smc/github/apply-semantic-model.yml', strToU8(texts.githubWorkflow), 0o644],
    ['.smc/azure-pipelines/apply-semantic-model.yml', strToU8(texts.azurePipeline), 0o644],
    ...[...proposedFiles].sort(byPath).map(([path, bytes]) => [`proposed/${folder}/${path}`, bytes, 0o644]),
    ...[...baseFiles].sort(byPath).map(([path, bytes]) => [`baseline/${folder}/${path}`, bytes, 0o644]),
  ];

  // The DOS time of a ZIP entry has no time zone and the library writes it from local time: noon of the day (never inside a daylight-saving gap) gives the same bytes everywhere.
  const stamp = new Date(when.getUTCFullYear(), when.getUTCMonth(), when.getUTCDate(), 12, 0, 0);
  const data = {};
  for (const [path, bytes, mode] of entries) data[path] = [bytes, { mtime: stamp, os: 3, attrs: ((0o100000 | mode) << 16) >>> 0, level: 6 }];
  const pad = (value) => String(value).padStart(2, '0');
  const filename = `${asciiName(sanitizeFolderName(model.displayName))}-changes-${when.getUTCFullYear()}${pad(when.getUTCMonth() + 1)}${pad(when.getUTCDate())}-${pad(when.getUTCHours())}${pad(when.getUTCMinutes())}.zip`;
  return {
    filename,
    bytes: zipSync(data, { level: 6 }),
    manifest,
    summary,
    files: files.map(({ path, status, added, removed }) => ({ path, status, added, removed })),
  };
}

const byPath = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
