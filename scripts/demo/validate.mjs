// Checks of a generated model: of its description (names, relationships, sort columns, the AI data schema against the lineage tags, the dependencies of the measures), of what the checklist
// app's own parsers read from it, and of what Fabric returns when the definition is read back. A light TMDL scan reads the generated files the way the app does.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { relationshipName } from './tmdl.mjs';

const MAX_INSTRUCTIONS = 2500;
const lower = (value) => String(value).toLowerCase();
const indentLevel = (raw) => {
  const indent = /^[\t ]*/.exec(raw)[0];
  return (indent.match(/\t/g) ?? []).length + Math.floor((indent.match(/ /g) ?? []).length / 4);
};

/** A TMDL name: bare, or in single quotes with '' standing for a quote. Whatever follows it (an `=` and an expression) is ignored. */
function nameOf(raw) {
  const text = raw.trim();
  if (!text.startsWith("'")) return text.split(/[\s=]/)[0];
  let name = '';
  for (let index = 1; index < text.length; index += 1) {
    if (text[index] === "'") {
      if (text[index + 1] !== "'") break;
      index += 1;
    }
    name += text[index];
  }
  return name;
}
const restAfterName = (raw) => {
  const text = raw.trim();
  if (!text.startsWith("'")) return text.slice(nameOf(text).length).trim();
  let index = 1;
  while (index < text.length && !(text[index] === "'" && text[index + 1] !== "'")) index += text[index] === "'" ? 2 : 1;
  return text.slice(index + 1).trim();
};

/** `Sales.'Order Date'` or `'Sales Table'.ProductKey` as a table and a column. */
function qualified(raw) {
  const text = raw.trim();
  if (text.startsWith("'")) return { table: nameOf(text), column: nameOf(restAfterName(text).replace(/^\./, '')) };
  const dot = text.indexOf('.');
  return dot < 0 ? { table: text, column: '' } : { table: text.slice(0, dot), column: nameOf(text.slice(dot + 1)) };
}

/**
 * Reads the .tmdl files of a definition ({ path, text }[]) the way the checklist app does (by indentation): the model, its tables with their columns and measures (description, hidden,
 * lineage tag, data type, format string, summarization, sort column, display folder, expression) and the relationships.
 */
export function scanTmdl(parts) {
  const scan = { model: { description: '', discourageImplicitMeasures: false }, tables: new Map(), relationships: [] };
  const apply = (target, line) => {
    const flag = /^(isHidden|isKey|isDefaultLabel)(?:\s*[:=]\s*(true|false))?$/i.exec(line);
    if (flag) {
      target[{ ishidden: 'hidden', iskey: 'key', isdefaultlabel: 'label' }[lower(flag[1])]] = lower(flag[2] ?? 'true') !== 'false';
      return;
    }
    const property = /^([A-Za-z]\w*)\s*:\s*(.*)$/.exec(line);
    if (!property) return;
    const key = lower(property[1]);
    const value = property[2].trim();
    if (key === 'lineagetag') target.lineageTag = value;
    else if (key === 'datatype') target.dataType = value;
    else if (key === 'formatstring') target.formatString = /^"[^"]*"$/.test(value) ? value.slice(1, -1) : value;
    else if (key === 'summarizeby') target.summarizeBy = lower(value);
    else if (key === 'sortbycolumn') target.sortBy = nameOf(value);
    else if (key === 'displayfolder') target.displayFolder = value;
    else if (key === 'datacategory') target.dataCategory = value;
  };
  for (const part of parts) {
    if (!/\.tmdl$/i.test(part.path)) continue;
    let table;
    let child;
    let relationship;
    let inModel = false;
    let collecting = false;
    let description = [];
    for (const raw of part.text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const level = indentLevel(raw);
      if (level >= 3 && collecting && child) {
        child.expression = `${child.expression ?? ''}${child.expression ? '\n' : ''}${raw.replace(/^\t{3}/, '')}`;
        continue;
      }
      if (level <= 2) collecting = false;
      if (line.startsWith('///')) {
        if (level <= 1) description.push(line.slice(3).replace(/^ /, ''));
        continue;
      }
      if (line.startsWith('//')) continue;
      const documented = description.join('\n');
      if (level <= 1) description = [];
      if (level === 0) {
        child = undefined;
        relationship = undefined;
        inModel = /^model\b/.test(line);
        const header = /^table\s+(.+)$/.exec(line);
        if (header) {
          const name = nameOf(header[1]);
          table = scan.tables.get(lower(name)) ?? { name, description: '', hidden: false, columns: [], measures: [], partitions: 0 };
          if (documented) table.description = documented;
          scan.tables.set(lower(name), table);
        } else {
          table = undefined;
          if (inModel && documented) scan.model.description = documented;
          if (/^relationship\b/.test(line)) {
            relationship = { name: nameOf(line.replace(/^relationship\s+/, '')), active: true, crossFilter: '', fromCardinality: 'many', toCardinality: 'one' };
            scan.relationships.push(relationship);
          }
        }
      } else if (level === 1 && inModel) {
        if (/^discourageImplicitMeasures(?:\s*[:=]\s*(true|false))?$/i.test(line)) scan.model.discourageImplicitMeasures = !/false$/i.test(line);
      } else if (level === 1 && relationship) {
        const property = /^([A-Za-z]\w*)\s*:\s*(.*)$/.exec(line);
        const value = property?.[2].trim() ?? '';
        const key = lower(property?.[1] ?? '');
        if (key === 'fromcolumn') relationship.from = qualified(value);
        else if (key === 'tocolumn') relationship.to = qualified(value);
        else if (key === 'isactive') relationship.active = lower(value) !== 'false';
        else if (key === 'crossfilteringbehavior') relationship.crossFilter = value;
        else if (key === 'fromcardinality') relationship.fromCardinality = lower(value);
        else if (key === 'tocardinality') relationship.toCardinality = lower(value);
      } else if (level === 1 && table) {
        child = undefined;
        const declaration = /^(column|measure)\b\s*(.*)$/.exec(line);
        if (declaration) {
          const name = nameOf(declaration[2]);
          const rest = restAfterName(declaration[2]);
          child = { name, description: documented, hidden: false, key: false, label: false, kind: declaration[1] };
          if (rest.startsWith('=')) {
            const inline = rest.slice(1).trim();
            if (inline) child.expression = inline;
            else collecting = true;
          }
          (declaration[1] === 'column' ? table.columns : table.measures).push(child);
        } else if (/^partition\b/.test(line)) table.partitions += 1;
        else if (!/^(?:hierarchy|calculationGroup|annotation|extendedProperty|changedProperty)\b/.test(line)) apply(table, line);
      } else if (level === 2 && child) apply(child, line);
    }
  }
  return scan;
}

// ---------- the dependencies of a DAX expression ----------
const stripDax = (expression) => expression.replace(/"(?:[^"]|"")*"/g, '""').replace(/\/\/.*$/gm, '');

/** The objects a DAX expression of the model refers to: tables ("Sales"), columns ("Sales[Net Amount]") and measures ("[Net Sales]"), as the keys of what the model holds. */
export function dependenciesOf(expression, tables, measureNames) {
  const text = stripDax(expression);
  const found = new Set();
  const known = new Map(tables.map((table) => [lower(table.name), table]));
  for (const match of text.matchAll(/(?:'((?:[^']|'')+)'|\b([A-Za-z_][A-Za-z0-9_]*))\s*\[((?:[^\]]|\]\])+)\]/g)) {
    const tableName = (match[1] ?? match[2]).replace(/''/g, "'");
    const table = known.get(lower(tableName));
    if (!table) continue;
    found.add(table.name);
    const member = match[3].replace(/\]\]/g, ']');
    if (table.columns.some((column) => lower(column.name) === lower(member))) found.add(`${table.name}[${member}]`);
    else if (measureNames.has(lower(member))) found.add(`[${member}]`);
  }
  for (const match of text.matchAll(/(?<![\w'\]])\[((?:[^\]]|\]\])+)\]/g)) {
    const member = match[1].replace(/\]\]/g, ']');
    if (measureNames.has(lower(member))) found.add(`[${member}]`);
  }
  // Bare table names are looked for outside the brackets, so that "Sales" inside the name of a measure is not taken for the table.
  const outside = text.replace(/\[(?:[^\]]|\]\])*\]/g, (name) => `[${' '.repeat(Math.max(0, name.length - 2))}]`);
  for (const table of tables) {
    const quoted = `'${table.name.replace(/'/g, "''")}'`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = /^[A-Za-z_][A-Za-z0-9_]*$/.test(table.name)
      ? new RegExp(`(?<![\\w\\[\\]'.])${table.name}(?![\\w\\[\\]'(])(?!\\s*\\[)`, 'i')
      : new RegExp(`${quoted}(?!\\s*\\[)`, 'i');
    if (pattern.test(outside)) found.add(table.name);
  }
  return found;
}

// ---------- structure of a model ----------
/** What is wrong with a model description and its generated files, as a list of sentences; empty when nothing is. */
export function checkSpec(spec, definition) {
  const problems = [];
  const tables = new Map();
  for (const table of spec.tables) {
    if (tables.has(lower(table.name))) problems.push(`Duplicate table name ${table.name}.`);
    tables.set(lower(table.name), table);
    const columns = new Set();
    for (const column of table.columns) {
      if (columns.has(lower(column.name))) problems.push(`Duplicate column ${table.name}[${column.name}].`);
      columns.add(lower(column.name));
      if (!column.calculated && typeof column.value !== 'function') problems.push(`${table.name}[${column.name}] has no value.`);
      if (column.sortBy && !table.columns.some((other) => other.name === column.sortBy)) problems.push(`${table.name}[${column.name}] is sorted by ${column.sortBy}, which does not exist.`);
    }
    if (table.columns.filter((column) => column.label).length > 1) problems.push(`${table.name} has more than one row label.`);
    if (table.dataCategory === 'Time' && table.columns.filter((column) => column.key).length !== 1) problems.push(`${table.name} is a date table and needs exactly one key column.`);
  }
  const measureNames = new Set();
  for (const table of spec.tables) {
    for (const measure of table.measures ?? []) {
      if (measureNames.has(lower(measure.name))) problems.push(`Duplicate measure name ${measure.name}.`);
      measureNames.add(lower(measure.name));
      if (table.columns.some((column) => lower(column.name) === lower(measure.name))) problems.push(`The measure ${measure.name} has the name of a column of ${table.name}.`);
    }
  }
  const names = new Set();
  for (const relationship of spec.relationships) {
    const name = relationshipName(relationship);
    if (names.has(name)) problems.push(`Duplicate relationship ${name}.`);
    names.add(name);
    for (const [tableName, columnName] of [relationship.from, relationship.to]) {
      const table = tables.get(lower(tableName));
      if (!table) problems.push(`Relationship ${name}: the table ${tableName} does not exist.`);
      else if (!table.columns.some((column) => column.name === columnName)) problems.push(`Relationship ${name}: ${tableName}[${columnName}] does not exist.`);
    }
    const [from, to] = [tables.get(lower(relationship.from[0])), tables.get(lower(relationship.to[0]))];
    const typeOf = (table, name) => table?.columns.find((column) => column.name === name)?.type;
    if (from && to && typeOf(from, relationship.from[1]) !== typeOf(to, relationship.to[1])) problems.push(`Relationship ${name} joins columns of different types.`);
  }
  if (!definition) return problems;

  // The generated files hold what the description says.
  const scan = scanTmdl(definition.parts);
  for (const table of spec.tables) {
    const scanned = scan.tables.get(lower(table.name));
    if (!scanned) { problems.push(`The generated files have no table ${table.name}.`); continue; }
    if (scanned.columns.length !== table.columns.length) problems.push(`${table.name}: ${table.columns.length} columns described, ${scanned.columns.length} generated.`);
    if (scanned.measures.length !== (table.measures ?? []).length) problems.push(`${table.name}: ${(table.measures ?? []).length} measures described, ${scanned.measures.length} generated.`);
    if (scanned.partitions !== 1) problems.push(`${table.name} has ${scanned.partitions} partitions.`);
  }
  if (scan.relationships.length !== spec.relationships.length) problems.push(`${spec.relationships.length} relationships described, ${scan.relationships.length} generated.`);
  if (spec.prep) problems.push(...checkPrep(spec, definition, scan));
  return problems;
}

const visibleInAi = (object) => !(object.hidden || object.aiHidden);

/** What the visible measures read although the AI cannot use it (hidden in the model or left out of the AI data schema): { measure, dependency }[], a dependency written as Table[Column], [Measure] or Table. */
export function excludedDependencies(spec) {
  const found = [];
  const measureNames = new Set(spec.tables.flatMap((table) => (table.measures ?? []).map((measure) => lower(measure.name))));
  const measureByName = new Map(spec.tables.flatMap((table) => (table.measures ?? []).map((measure) => [lower(measure.name), { ...measure, table }])));
  for (const table of spec.tables) {
    for (const measure of table.measures ?? []) {
      if (!visibleInAi(measure) || table.aiHidden) continue;
      for (const dependency of dependenciesOf(measure.expression, spec.tables, measureNames)) {
        const match = /^(.+)\[(.+)\]$/.exec(dependency);
        const owner = match ? spec.tables.find((candidate) => candidate.name === match[1]) : spec.tables.find((candidate) => candidate.name === dependency);
        let excluded;
        if (dependency.startsWith('[')) {
          const target = measureByName.get(lower(dependency.slice(1, -1)));
          excluded = !target || target.table.aiHidden || !visibleInAi(target);
        } else if (match) {
          const column = owner?.columns.find((candidate) => candidate.name === match[2]);
          excluded = !column || owner.aiHidden || !visibleInAi(column);
        } else excluded = !owner || owner.aiHidden;
        if (excluded) found.push({ measure: measure.name, dependency });
      }
    }
  }
  return found;
}

/**
 * The hidden columns that visible measures read on purpose, as a Map of the column to its measures. A model lists them in prep.hiddenDependencies: the engine evaluates such a measure all the
 * same, but the checklist asks for the dependencies of the selected measures to be available to the AI, so every one of them is a decision to explain (docs/demo-models.md).
 */
export function acceptedDependencies(spec) {
  const accepted = new Set(spec.prep?.hiddenDependencies ?? []);
  const found = new Map();
  for (const { measure, dependency } of excludedDependencies(spec)) if (accepted.has(dependency)) found.set(dependency, [...(found.get(dependency) ?? []), measure]);
  return found;
}

/** The checks of what Prep data for AI stores: the AI data schema against the lineage tags, the dependencies of the visible measures, synonyms, the length of the instructions. */
function checkPrep(spec, definition, scan) {
  const problems = [];
  const part = (name) => definition.parts.find((candidate) => candidate.path === name)?.text;
  let schema;
  try { schema = JSON.parse(part('Copilot/schema.json')); } catch { return [...problems, 'Copilot/schema.json is not valid JSON.']; }
  const tags = new Map();
  for (const table of scan.tables.values()) {
    tags.set(lower(table.lineageTag ?? ''), `table ${table.name}`);
    for (const column of table.columns) tags.set(lower(column.lineageTag ?? ''), `column ${table.name}[${column.name}]`);
    for (const measure of table.measures) tags.set(lower(measure.lineageTag ?? ''), `measure ${table.name}[${measure.name}]`);
  }
  const seen = new Set();
  for (const entry of schema.tables ?? []) {
    for (const [kind, object] of [['table', entry], ...(entry.columns ?? []).map((column) => ['column', column]), ...(entry.measures ?? []).map((measure) => ['measure', measure])]) {
      const expected = kind === 'table' ? `table ${entry.name}` : `${kind} ${entry.name}[${object.name}]`;
      if (!object.id || tags.get(lower(object.id)) !== expected) problems.push(`The AI data schema id of ${expected} is not the lineage tag of that object.`);
      if (seen.has(lower(object.id ?? ''))) problems.push(`The AI data schema lists ${expected} twice.`);
      seen.add(lower(object.id ?? ''));
    }
  }
  for (const table of spec.tables) {
    const entry = (schema.tables ?? []).find((candidate) => candidate.name === table.name);
    if (!entry) { problems.push(`The AI data schema has no table ${table.name}.`); continue; }
    for (const column of table.columns) if (!(entry.columns ?? []).some((candidate) => candidate.name === column.name)) problems.push(`The AI data schema lacks ${table.name}[${column.name}].`);
    for (const measure of table.measures ?? []) if (!(entry.measures ?? []).some((candidate) => candidate.name === measure.name)) problems.push(`The AI data schema lacks [${measure.name}].`);
  }

  // A visible measure must not depend on something the AI cannot see, except the hidden columns that the model lists and that a measure still reads.
  const accepted = new Set(spec.prep?.hiddenDependencies ?? []);
  const used = new Set();
  for (const { measure, dependency } of excludedDependencies(spec)) {
    if (accepted.has(dependency)) used.add(dependency);
    else problems.push(`The visible measure [${measure}] depends on ${dependency}, which the AI cannot use.`);
  }
  for (const dependency of accepted) if (!used.has(dependency)) problems.push(`The accepted hidden dependency ${dependency} is read by no visible measure: remove it from prep.hiddenDependencies.`);

  // Synonyms must not be shared by two objects.
  const owners = new Map();
  for (const table of spec.tables) {
    const add = (synonyms, label) => {
      for (const synonym of synonyms ?? []) {
        const key = lower(synonym.trim());
        if (owners.has(key) && owners.get(key) !== label) problems.push(`The synonym "${synonym}" belongs to ${owners.get(key)} and to ${label}.`);
        owners.set(key, label);
      }
    };
    add(table.synonyms, `table ${table.name}`);
    for (const column of table.columns) add(column.synonyms, `${table.name}[${column.name}]`);
    for (const measure of table.measures ?? []) add(measure.synonyms, `[${measure.name}]`);
  }
  const instructions = part('Copilot/Instructions/instructions.md') ?? '';
  if (instructions.length > MAX_INSTRUCTIONS) problems.push(`The AI instructions are ${instructions.length} characters long (the limit of this model is ${MAX_INSTRUCTIONS}).`);
  if (!spec.description) problems.push('The model has no description.');
  if (!/PBI_ProTooling\s*=.*CopilotTooling_PrepDataForAI/.test(part('definition/model.tmdl') ?? '')) problems.push('model.tmdl lacks the CopilotTooling_PrepDataForAI annotation.');
  return problems;
}

/** How many tables, columns and measures have a description, of the ones the AI schema leaves available (all of them when there is no schema). */
export function describeCoverage(scan, schema) {
  const excluded = new Map();
  for (const table of schema?.tables ?? []) {
    excluded.set(`t|${lower(table.name)}`, table.visibility === 'Hidden');
    for (const column of table.columns ?? []) excluded.set(`c|${lower(table.name)}|${lower(column.name)}`, column.visibility === 'Hidden');
    for (const measure of table.measures ?? []) excluded.set(`m|${lower(table.name)}|${lower(measure.name)}`, measure.visibility === 'Hidden');
  }
  const counts = { tables: { total: 0, described: 0 }, columns: { total: 0, described: 0 }, measures: { total: 0, described: 0 } };
  const count = (kind, object) => { counts[kind].total += 1; if (object.description.trim()) counts[kind].described += 1; };
  for (const table of scan.tables.values()) {
    if (excluded.get(`t|${lower(table.name)}`)) continue;
    count('tables', table);
    for (const column of table.columns) if (!excluded.get(`c|${lower(table.name)}|${lower(column.name)}`)) count('columns', column);
    for (const measure of table.measures) if (!excluded.get(`m|${lower(table.name)}|${lower(measure.name)}`)) count('measures', measure);
  }
  return counts;
}

// ---------- the app's own parsers ----------
/** Loads the compiled modules of the checklist app (read only), or undefined when they were not built. */
export async function loadApp(distDir) {
  const file = (name) => path.join(distDir, name);
  if (!distDir || !['aiScope.js', 'prepForAi.js', 'aiContext.js'].every((name) => fs.existsSync(file(name)))) return undefined;
  const load = (name) => import(pathToFileURL(file(name)).href);
  return { aiScope: await load('aiScope.js'), prep: await load('prepForAi.js'), context: await load('aiContext.js') };
}

/** What the app reads from a generated model, as problems (for the AI ready model) and a few lines for the report. Skipped, with a note, when the app was not built. */
export async function validateWithApp(key, spec, definition, distDir, say = () => {}) {
  let app;
  try { app = await loadApp(distDir); } catch (error) { say(`  the app's parsers could not be loaded (${error.message}); only the local checks ran.`); return []; }
  if (!app) { say(`  the app's parsers were not found in ${distDir}; only the local checks ran.`); return []; }
  const files = new Map(definition.parts.map((part) => [part.path, part.text]));
  const info = { displayName: spec.name };
  const problems = [];
  const counts = app.aiScope.descriptionCounts(files, info);
  const prep = app.prep.readPrepForAi(files);
  const scope = app.context.buildAiContext(files, info);
  say(`  app parsers (${spec.name}): ${['tables', 'columns', 'measures'].map((kind) => `${kind} ${counts[kind].described}/${counts[kind].total} described`).join(', ')}; AI schema ${prep.schemaFile ? `${prep.schema?.length ?? 0} tables` : 'none'}; `
    + `instructions ${prep.instructions === undefined ? 'none' : `${prep.instructions.length} characters`}; example prompts ${prep.examplePrompts.length}; excluded from the AI ${scope.hidden.tables.length} tables, ${scope.hidden.columns.length} columns, ${scope.hidden.measures.length} measures.`);
  if (!spec.prep) {
    if (prep.schemaFile || prep.hasCopilotParts) problems.push('The generic model must have no Copilot/ parts.');
    return problems;
  }
  for (const kind of ['tables', 'columns', 'measures']) if (counts[kind].described !== counts[kind].total) problems.push(`Only ${counts[kind].described} of ${counts[kind].total} in-scope ${kind} have a description.`);
  if (!prep.schemaFile || !prep.schema?.length) problems.push('The app cannot read the AI data schema.');
  if (prep.problems.length) problems.push(`The app could not read: ${prep.problems.join('; ')}.`);
  if (!prep.copilotTooling) problems.push('The app does not see the Copilot tooling experience.');
  const objects = app.prep.scanModelObjects(files);
  for (const table of prep.schema ?? []) {
    for (const [kind, object] of [['table', table], ...table.columns.map((column) => ['column', column]), ...table.measures.map((measure) => ['measure', measure])]) {
      if (objects.tagged.get(String(object.id).toLowerCase())?.kind !== kind) problems.push(`The app cannot match the AI schema entry ${table.name}${kind === 'table' ? '' : `.${object.name}`} to an object by its id.`);
    }
  }
  const text = app.prep.describePrepForAi(files);
  if (/could not be summarised|Parts that could not be read/i.test(text)) problems.push('describePrepForAi reports a problem.');
  return problems;
}

// ---------- reading the definition back ----------
const jsonOf = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** What Fabric returned for a definition against what was sent: parts that were dropped or added, descriptions, lineage tags and the Copilot parts. */
export function compareRoundTrip(sent, returned) {
  const sentPaths = new Map(sent.map((part) => [part.path.toLowerCase(), part]));
  const returnedPaths = new Map(returned.map((part) => [part.path.toLowerCase(), part]));
  const missing = [...sentPaths.keys()].filter((key) => !returnedPaths.has(key)).map((key) => sentPaths.get(key).path);
  const extra = [...returnedPaths.keys()].filter((key) => !sentPaths.has(key)).map((key) => returnedPaths.get(key).path);
  const before = scanTmdl(sent);
  const after = scanTmdl(returned);
  const counts = (scan) => {
    const total = { model: scan.model.description ? 1 : 0, tables: 0, columns: 0, measures: 0, tags: 0 };
    for (const table of scan.tables.values()) {
      if (table.description) total.tables += 1;
      for (const column of table.columns) if (column.description) total.columns += 1;
      for (const measure of table.measures) if (measure.description) total.measures += 1;
    }
    return total;
  };
  const tagMap = (scan) => new Map([...scan.tables.values()].flatMap((table) => [[`t|${table.name}`, table.lineageTag], ...table.columns.map((column) => [`c|${table.name}|${column.name}`, column.lineageTag]), ...table.measures.map((measure) => [`m|${table.name}|${measure.name}`, measure.lineageTag])]));
  const tagsBefore = tagMap(before);
  const tagsAfter = tagMap(after);
  const changedTags = [...tagsBefore].filter(([key, tag]) => tagsAfter.get(key) !== tag).length;
  const get = (parts, name) => parts.find((part) => part.path.toLowerCase() === name.toLowerCase())?.text;
  const copilot = {};
  for (const name of ['Copilot/schema.json', 'Copilot/examplePrompts.json', 'Copilot/settings.json']) {
    if (get(sent, name) !== undefined) copilot[name] = same(jsonOf(get(sent, name)), jsonOf(get(returned, name) ?? 'null'));
  }
  if (get(sent, 'Copilot/Instructions/instructions.md') !== undefined) copilot['Copilot/Instructions/instructions.md'] = (get(sent, 'Copilot/Instructions/instructions.md') ?? '').trim() === (get(returned, 'Copilot/Instructions/instructions.md') ?? '').trim();
  const descriptions = { sent: counts(before), returned: counts(after) };
  const problems = [];
  for (const name of missing) if (/^(copilot\/|definition\/(tables|relationships|model))/i.test(name)) problems.push(`Fabric did not return ${name}.`);
  for (const [name, equal] of Object.entries(copilot)) if (!equal) problems.push(`${name} differs after the round trip.`);
  for (const kind of ['model', 'tables', 'columns', 'measures']) if (descriptions.returned[kind] < descriptions.sent[kind]) problems.push(`Fabric kept ${descriptions.returned[kind]} of ${descriptions.sent[kind]} ${kind} descriptions.`);
  if (changedTags) problems.push(`${changedTags} lineage tags changed.`);
  const summary = `parts missing ${missing.length}, added ${extra.length}; descriptions kept (model/tables/columns/measures) ${descriptions.returned.model}/${descriptions.returned.tables}/${descriptions.returned.columns}/${descriptions.returned.measures} of ${descriptions.sent.model}/${descriptions.sent.tables}/${descriptions.sent.columns}/${descriptions.sent.measures}; lineage tags changed ${changedTags}; Copilot parts equal ${Object.values(copilot).filter(Boolean).length}/${Object.keys(copilot).length}`;
  return { missing, extra, descriptions, changedLineageTags: changedTags, copilot, summary, problems };
}
