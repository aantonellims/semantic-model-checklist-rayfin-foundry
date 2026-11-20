import { referencedObjects } from './comparator.js';

/**
 * The subject areas of a semantic model, and what a spread of questions over them needs: a light scan of the TMDL files, the areas that the measures
 * make up (a business user asks about sales, stock or deliveries, not about tables), how a question's reference query belongs to one of them, how many
 * questions each area should get, and what the question writer may still write. Pure JavaScript with no dependency but the DAX reader of the comparator.
 *
 * An area is a group of measures. When the measures sit in at least two display folders that say what they are about, the folders are the areas
 * (Sales, Inventory, Procurement...); otherwise the table that a measure aggregates is (its expression is followed through the measures it uses).
 */

/** The most that one area may have of the answerable questions of a set, when the model has at least three areas. */
export const AREA_SHARE_MAX = 0.4;
/** What an area gets at least, when there are enough questions to go round. */
export const AREA_MIN = 2;

/**
 * @typedef {{ name: string, folder: string, home: string, exposed: boolean }} AreaMeasure
 * @typedef {{ table: string, column: string }} Slicer
 * @typedef {{
 *   name: string, tables: string[], measures: AreaMeasure[], exposedCount: number, slicers: Slicer[], mentioned: boolean,
 * }} Area
 * @typedef {{ name: string, hidden: boolean, dataType: string, isKey: boolean }} ScannedColumn
 * @typedef {{ name: string, home: string, folder: string, hidden: boolean, expression: string, formatString: string }} ScannedMeasure
 * @typedef {{ name: string, hidden: boolean, dataCategory: string, columns: ScannedColumn[], measures: ScannedMeasure[] }} ScannedTable
 * @typedef {{
 *   from?: { table: string, column: string }, to?: { table: string, column: string }, active: boolean, fromCardinality: string, toCardinality: string,
 * }} ScannedRelationship
 * @typedef {{
 *   areas: Area[], measureCount: number, businessTables: string[], qualifiedMeasures: { pattern: RegExp, bare: string }[],
 *   byMeasure: Map<string, { area: string, measure: string, tables: string[] }>, tableAreas: Map<string, string[]>, slicerAreas: Map<string, string[]>, tableNames: Map<string, string>,
 * }} ModelAreas
 * @typedef {{ area: string, measure: string, measures: string[], tables: string[] }} Classified
 * @typedef {{ difficulty: string, category: string, kind: string }} PlanSlot
 * @typedef {{ area: string, measures: string[], slicers: string[] }} Assignment
 */

const lower = (/** @type {unknown} */ value) => String(value ?? '').toLowerCase();
const sum = (/** @type {number[]} */ values) => values.reduce((total, value) => total + value, 0);

// ---- A light TMDL scan: tables, columns, measures with their expressions, and relationships ----

function indentLevel(/** @type {string} */ raw) {
  const indent = /^[\t ]*/.exec(raw)?.[0] ?? '';
  return (indent.match(/\t/g) ?? []).length + Math.floor((indent.match(/ /g) ?? []).length / 4);
}

/** A TMDL name, bare or in single quotes (a doubled quote stands for one), and what follows it on the line. */
function readName(/** @type {string} */ raw) {
  const text = raw.trimStart();
  if (!text.startsWith("'")) {
    const name = /^[^\s=]+/.exec(text)?.[0] ?? '';
    return { name, rest: text.slice(name.length) };
  }
  let name = '';
  let index = 1;
  for (; index < text.length; index += 1) {
    if (text[index] === "'") {
      if (text[index + 1] !== "'") break;
      index += 1;
    }
    name += text[index];
  }
  return { name, rest: text.slice(index + 1) };
}

/** `Sales.ProductKey` or `'Sales Table'.'Order Date'` as table and column. */
function qualified(/** @type {string} */ raw) {
  const text = raw.trim();
  let table;
  let rest;
  if (text.startsWith("'")) ({ name: table, rest } = readName(text));
  else {
    const dot = text.indexOf('.');
    if (dot < 0) return undefined;
    table = text.slice(0, dot);
    rest = text.slice(dot);
  }
  if (!rest.startsWith('.')) return undefined;
  const column = readName(rest.slice(1)).name;
  return table && column ? { table, column } : undefined;
}

/** A property line of a member, as opposed to a line of a measure's expression. */
const PROPERTY = /^(?:(?:annotation|extendedProperty|changedProperty|isHidden|isKey|isUnique|isNullable|isActive)\b|[A-Za-z]\w*\s*:)/;
const SPLIT_PROPERTY = /^([A-Za-z]\w*)\s*:\s*(.*)$/;
const FENCE = /```/g;

/**
 * The tables, columns, measures (with their expressions) and relationships of a model, read from its TMDL files.
 * @param {Map<string, string>} files
 */
export function scanModel(files) {
  /** @type {Map<string, ScannedTable>} */
  const tables = new Map();
  /** @type {ScannedRelationship[]} */
  const relationships = [];
  for (const [path, content] of files) {
    if (typeof content !== 'string' || !/\.tmdl$/i.test(path)) continue;
    /** @type {ScannedTable | undefined} */
    let table;
    /** @type {ScannedMeasure | ScannedColumn | undefined} */
    let member;
    /** @type {ScannedRelationship | undefined} */
    let relationship;
    let isMeasure = false;
    let fenced = false;
    for (const raw of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
      if (fenced) {
        if (member && isMeasure) /** @type {ScannedMeasure} */ (member).expression += `\n${raw}`;
        if ((raw.match(FENCE) ?? []).length % 2 === 1) fenced = false;
        continue;
      }
      const line = raw.trim();
      if (!line || line.startsWith('//')) continue;
      const level = indentLevel(raw);
      if (level === 0) {
        member = undefined;
        relationship = undefined;
        table = undefined;
        const header = /^table\s+(.+)$/.exec(line);
        if (header) {
          const name = readName(header[1]).name;
          table = tables.get(lower(name)) ?? { name, hidden: false, dataCategory: '', columns: [], measures: [] };
          tables.set(lower(name), table);
        } else if (/^relationship\b/.test(line)) {
          relationship = { active: true, fromCardinality: '', toCardinality: '' };
          relationships.push(relationship);
        }
      } else if (level === 1 && relationship) {
        const property = SPLIT_PROPERTY.exec(line);
        const value = property?.[2].trim() ?? '';
        const key = lower(property?.[1]);
        if (key === 'fromcolumn') relationship.from = qualified(value);
        else if (key === 'tocolumn') relationship.to = qualified(value);
        else if (key === 'isactive') relationship.active = lower(value) !== 'false';
        else if (key === 'fromcardinality') relationship.fromCardinality = lower(value);
        else if (key === 'tocardinality') relationship.toCardinality = lower(value);
      } else if (level === 1 && table) {
        member = undefined;
        const declaration = /^(column|measure)\b\s*(.*)$/.exec(line);
        if (declaration) {
          const { name, rest } = readName(declaration[2]);
          if (!name) continue;
          isMeasure = declaration[1] === 'measure';
          const body = rest.replace(/^\s*=\s*/, '');
          if (isMeasure) {
            // A table that a file declares twice keeps the first measure of a name.
            const existing = table.measures.find((candidate) => lower(candidate.name) === lower(name));
            /** @type {ScannedMeasure} */
            const measure = existing ?? { name, home: table.name, folder: '', hidden: false, expression: body, formatString: '' };
            if (!existing) table.measures.push(measure);
            member = existing ? undefined : measure;
            if (body.startsWith('```') && (body.match(FENCE) ?? []).length % 2 === 1) fenced = true;
          } else {
            /** @type {ScannedColumn} */
            const column = { name, hidden: false, dataType: '', isKey: false };
            table.columns.push(column);
            member = column;
          }
        } else if (/^(?:hierarchy|partition|calculationGroup|annotation|extendedProperty|changedProperty|refreshPolicy)\b/.test(line)) member = undefined;
        else if (/^isHidden\b(?!\s*:\s*false)/i.test(line)) table.hidden = true;
        else {
          const property = SPLIT_PROPERTY.exec(line);
          if (property && lower(property[1]) === 'datacategory') table.dataCategory = property[2].trim();
        }
      } else if (level >= 2 && member) {
        const nested = level >= 3 || !PROPERTY.test(line);
        if (nested && isMeasure) {
          /** @type {ScannedMeasure} */ (member).expression += `\n${line}`;
          continue;
        }
        if (nested) continue;
        const property = SPLIT_PROPERTY.exec(line);
        const key = lower(property?.[1]);
        const value = property?.[2].trim() ?? '';
        if (/^isHidden\b/i.test(line)) member.hidden = !/^isHidden\s*:\s*false/i.test(line);
        else if (/^isKey\b/i.test(line)) /** @type {ScannedColumn} */ (member).isKey = !/^isKey\s*:\s*false/i.test(line);
        else if (key === 'displayfolder' && isMeasure) /** @type {ScannedMeasure} */ (member).folder = value;
        else if (key === 'datatype' && !isMeasure) /** @type {ScannedColumn} */ (member).dataType = value;
        else if (key === 'formatstring' && isMeasure) /** @type {ScannedMeasure} */ (member).formatString = value.replace(/^"(.*)"$/, '$1');
      }
    }
  }
  return { tables, relationships };
}

// ---- What the scan says about the model ----

const DATE_FORMAT = /^(?:general|short|long|medium) (?:date|time)$|yyyy|dd[/-]mm|mm[/-]dd/i;
const HELPER_NAME = /\b(?:label|title|subtitle|tooltip|colou?r|parameter|helper)\b/i;
/** Words of a folder that say its measures are for the report and not about the business: whole words, so that `Information` is not `format`. */
const HELPER_FOLDER_WORDS = /\b(?:helpers?|debug(?:ging)?|formats?|formatting|labels?|titles?|subtitles?|tooltips?|colou?rs?|parameters?)\b/i;
/** Names that only say that when they are the whole folder (`Technical Support` and `Utilities Billing` are subjects). */
const HELPER_FOLDER_NAMES = /^(?:technical(?: measures?)?|utilit(?:y|ies)(?: measures?)?)$/i;
const helperFolder = (/** @type {string} */ folder) => folder.split(/[;\\/]/).some((part) => HELPER_FOLDER_WORDS.test(part) || HELPER_FOLDER_NAMES.test(part.trim()));
/** A folder that names a technique or a convention, not a subject: it says nothing about what its measures are about. */
const PLAIN_FOLDER = /^(?:measures?|base(?: measures?)?|kpis?|key (?:performance )?indicators?|calculations?|calculated|calc|time intelligence|helpers?|utilit(?:y|ies)|technical|hidden|misc(?:ellaneous)?|other|general|all|new|temp|test|dev)$/i;

/** The first folder of a measure's display folder (`Sales\Time Intelligence` is in `Sales`), or none when the folder says nothing about a subject. */
function subjectFolder(/** @type {string} */ displayFolder) {
  const top = displayFolder.split(';')[0].split(/[\\/]/)[0].trim();
  return top && !PLAIN_FOLDER.test(top) ? top : '';
}

/** The table names a person would say: `PurchaseOrders` as `purchase orders`. */
const spoken = (/** @type {string} */ name) => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_]+/g, ' ').toLowerCase();
const escapeRegExp = (/** @type {string} */ text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether the business context names an area, by the area, one of its tables or one of its measures. */
function mentionedIn(/** @type {string} */ context, /** @type {Area} */ area) {
  const text = lower(context);
  if (!text.trim()) return false;
  const terms = new Set([area.name, ...area.tables.flatMap((table) => [table, spoken(table)]), ...area.measures.map((measure) => measure.name)].map(lower));
  return [...terms].some((term) => term.length >= 4 && new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(term)}(?:$|[^a-z0-9])`).test(text));
}

/**
 * The areas of a model.
 * @param {Map<string, string>} files the definition files
 * @param {{ exposed?: string[] }} [options] `exposed` are the measures that the AI assistant can see, as `Table[Measure]`; without it every measure is taken as visible
 * @returns {ModelAreas}
 */
export function modelAreas(files, { exposed } = {}) {
  const { tables, relationships } = scanModel(files);
  const visible = exposed ? new Set(exposed.map(lower)) : undefined;

  // The relationships that filter: the many side filters nothing, the one side filters the many side.
  const edges = [];
  for (const relationship of relationships) {
    const { from, to } = relationship;
    if (!from || !to || !relationship.active || !tables.has(lower(from.table)) || !tables.has(lower(to.table))) continue;
    const swapped = relationship.fromCardinality === 'one' && relationship.toCardinality === 'many';
    const [many, one] = swapped ? [to, from] : [from, to];
    edges.push({ many: lower(many.table), one: lower(one.table), oneColumn: lower(one.column) });
  }
  const manySide = new Set(edges.map((edge) => edge.many));
  const oneSide = new Set(edges.map((edge) => edge.one));

  const dateTables = new Set([...tables].filter(([, table]) => lower(table.dataCategory) === 'time').map(([key]) => key));
  for (const edge of edges) {
    const column = tables.get(edge.one)?.columns.find((candidate) => lower(candidate.name) === edge.oneColumn);
    if (column && /^date/i.test(column.dataType)) dateTables.add(edge.one);
  }
  const holders = new Set([...tables].filter(([, table]) => table.measures.length && !table.columns.some((column) => !column.hidden)).map(([key]) => key));
  const isFact = (/** @type {string} */ key) => manySide.has(key) && !oneSide.has(key) && !dateTables.has(key) && !holders.has(key);

  /** @type {Map<string, ScannedMeasure>} */
  const measureByKey = new Map();
  for (const table of tables.values()) for (const measure of table.measures) measureByKey.set(`[${lower(measure.name)}]`, measure);

  /** The tables that a measure is about: the fact tables among the tables its expression names, directly or through the measures it uses. */
  /** @type {Map<string, string[]>} */
  const subjectMemo = new Map();
  const subjectsOf = (/** @type {ScannedMeasure} */ measure, /** @type {Set<string>} */ trail = new Set()) => {
    const key = `[${lower(measure.name)}]`;
    const known = subjectMemo.get(key);
    if (known) return known;
    if (trail.has(key)) return [];
    trail.add(key);
    const refs = referencedObjects(measure.expression);
    /** @type {string[]} */
    const found = [];
    const add = (/** @type {string} */ table) => { if (!found.includes(table)) found.push(table); };
    for (const table of refs.tables) if (tables.has(table)) add(table);
    for (const used of refs.measures) {
      const other = measureByKey.get(used);
      if (other) for (const table of subjectsOf(other, trail)) add(table);
    }
    trail.delete(key);
    const usable = found.filter((table) => !dateTables.has(table) && !holders.has(table));
    const facts = usable.filter(isFact);
    const home = lower(measure.home);
    const result = facts.length ? facts : usable.length ? usable : holders.has(home) || dateTables.has(home) ? [] : [home];
    subjectMemo.set(key, result);
    return result;
  };

  /** The measures a person may be asked about: not hidden, not on a date table, not a helper for a report. */
  /** @type {ScannedMeasure[]} */
  const usable = [];
  for (const [key, table] of tables) {
    if (dateTables.has(key)) continue;
    for (const measure of table.measures) {
      if (measure.hidden || DATE_FORMAT.test(measure.formatString) || HELPER_NAME.test(measure.name) || helperFolder(measure.folder)) continue;
      usable.push(measure);
    }
  }
  const folders = new Set(usable.map((measure) => lower(subjectFolder(measure.folder))).filter(Boolean));
  const byFolder = folders.size >= 2;

  /** @type {Map<string, { name: string, tables: string[], measures: AreaMeasure[] }>} */
  const grouped = new Map();
  /** How many measures of each area are mainly about a table: the table says best which area it belongs to where it is the main subject of most measures. */
  /** @type {Map<string, Map<string, number>>} */
  const tableWeights = new Map();
  for (const measure of usable) {
    const subjects = subjectsOf(measure);
    const folder = subjectFolder(measure.folder);
    const name = byFolder && folder ? folder : subjects.length ? tables.get(subjects[0])?.name ?? subjects[0] : folder || 'General';
    const group = grouped.get(lower(name)) ?? { name, tables: [], measures: [] };
    grouped.set(lower(name), group);
    subjects.forEach((subject, position) => {
      if (!group.tables.includes(subject)) group.tables.push(subject);
      const weights = tableWeights.get(subject) ?? new Map();
      weights.set(group.name, (weights.get(group.name) ?? 0) + (position === 0 ? 1 : 0));
      tableWeights.set(subject, weights);
    });
    group.measures.push({ name: measure.name, folder: measure.folder.split(';')[0].trim(), home: measure.home, exposed: !visible || visible.has(lower(`${measure.home}[${measure.name}]`)) });
  }

  /** The dimension tables a fact table is filtered by, nearest first. */
  const slicersOf = (/** @type {string[]} */ facts) => {
    /** @type {Slicer[]} */
    const found = [];
    const seen = new Set(facts);
    let frontier = facts;
    for (let depth = 0; depth < 2 && frontier.length; depth += 1) {
      /** @type {string[]} */
      const next = [];
      for (const edge of edges) {
        if (!frontier.includes(edge.many) || seen.has(edge.one) || dateTables.has(edge.one) || holders.has(edge.one)) continue;
        seen.add(edge.one);
        next.push(edge.one);
        const table = tables.get(edge.one);
        const attributes = (table?.columns ?? []).filter((column) => !column.hidden && !column.isKey && /^string$/i.test(column.dataType) && !/(?:^|[\s_])(?:id|key|code|number|no|sort|order)$/i.test(column.name));
        for (const column of attributes.slice(0, 2)) found.push({ table: table?.name ?? edge.one, column: column.name });
      }
      frontier = next;
    }
    return found;
  };

  /** @type {Area[]} */
  const areas = [...grouped.values()].map((group) => {
    /** @type {Area} */
    const area = {
      name: group.name.slice(0, 80), tables: group.tables.map((key) => tables.get(key)?.name ?? key), measures: group.measures,
      exposedCount: group.measures.filter((measure) => measure.exposed).length, slicers: slicersOf(group.tables), mentioned: false,
    };
    return area;
  }).sort((a, b) => b.measures.length - a.measures.length || a.name.localeCompare(b.name));

  /** @type {Map<string, { area: string, measure: string, tables: string[] }>} */
  const byMeasure = new Map();
  /** @type {Map<string, string[]>} */
  const tableAreas = new Map();
  /** @type {Map<string, string[]>} */
  const slicerAreas = new Map();
  const push = (/** @type {Map<string, string[]>} */ map, /** @type {string} */ key, /** @type {string} */ value) => {
    const list = map.get(key) ?? [];
    if (!list.includes(value)) list.push(value);
    map.set(key, list);
  };
  for (const area of areas) {
    for (const measure of area.measures) {
      const subjects = (subjectMemo.get(`[${lower(measure.name)}]`) ?? []).map((key) => tables.get(key)?.name ?? key);
      byMeasure.set(`[${lower(measure.name)}]`, { area: area.name, measure: measure.name, tables: subjects });
    }
    for (const slicer of area.slicers) push(slicerAreas, lower(slicer.table), area.name);
  }
  for (const [table, weights] of tableWeights) {
    tableAreas.set(table, [...weights].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name));
  }
  const businessTables = [...tables].filter(([key, table]) => !table.hidden && !dateTables.has(key) && !holders.has(key)).map(([, table]) => table.name)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  // A measure may be written with its table in front (`'Business Measures'[Total Sales]`), which reads like a column: these turn it back into `[Total Sales]`.
  const qualifiedMeasures = areas.flatMap((area) => area.measures).map((measure) => {
    const home = escapeRegExp(measure.home);
    const front = /^[A-Za-z_]\w*$/.test(measure.home) ? `(?:'${home}'|(?<![\\w'.])${home})` : `'${home}'`;
    return { pattern: new RegExp(`${front}\\s*\\[\\s*${escapeRegExp(measure.name)}\\s*\\]`, 'gi'), bare: `[${measure.name}]` };
  });
  return {
    areas, measureCount: sum(areas.map((area) => area.measures.length)), businessTables, byMeasure, tableAreas, slicerAreas, qualifiedMeasures,
    tableNames: new Map([...tables].map(([key, table]) => [key, table.name])),
  };
}

// ---- Which area a question is about ----

/**
 * The model with the areas that the business context names marked (the context changes while the model does not, so it is applied apart).
 * @param {ModelAreas} model
 * @param {string} context
 * @returns {ModelAreas}
 */
export const withContext = (model, context) => ({ ...model, areas: model.areas.map((area) => ({ ...area, mentioned: mentionedIn(context, area) })) });

/**
 * The area of a question, from its reference query: the first measure it uses says it, then the first table that belongs to an area, then a dimension
 * table that only one area is filtered by. A query that names none of them (a question with no query, or one the model cannot answer) has no area:
 * it is never guessed from the words of the question.
 * @param {ModelAreas} model
 * @param {string} dax
 * @returns {Classified}
 */
export function classifyDax(model, dax) {
  if (!String(dax ?? '').trim()) return { area: '', measure: '', measures: [], tables: [] };
  // A function, so that a `$` in a measure's name is text and not a replacement pattern.
  const text = model.qualifiedMeasures.reduce((query, { pattern, bare }) => query.replace(pattern, () => bare), String(dax));
  const refs = referencedObjects(text);
  const measures = refs.measures.flatMap((key) => model.byMeasure.get(key) ?? []);
  const named = refs.tables.filter((key) => model.tableNames.has(key));
  let area = measures[0]?.area ?? '';
  if (!area) area = named.map((key) => model.tableAreas.get(key)?.[0]).find(Boolean) ?? '';
  if (!area) {
    const filtered = [...new Set(named.flatMap((key) => model.slicerAreas.get(key) ?? []))];
    if (filtered.length === 1) area = filtered[0];
  }
  // The tables a question is about are the ones its query names and the ones that its measures add up.
  const tables = [...new Set([...named.map((key) => model.tableNames.get(key) ?? key), ...measures.flatMap((entry) => entry.tables)])];
  return { area, measure: measures[0]?.measure ?? '', measures: measures.map((entry) => entry.measure), tables };
}

// ---- How many questions each area should get ----

/**
 * The questions each area gets out of `total` answerable ones: every area its minimum, the rest in proportion to the square root of the measures the
 * AI can see (a big area gets more than a small one, but not in proportion to its size), and an area the business context names a half more. An area
 * whose measures are all hidden from the AI gets one question, to confirm that: it must not decide the score.
 * @param {Area[]} areas
 * @param {number} total
 * @returns {Map<string, number>}
 */
export function allocate(areas, total) {
  /** @type {Map<string, number>} */
  const targets = new Map();
  const blind = areas.filter((area) => area.exposedCount === 0);
  const live = areas.filter((area) => area.exposedCount > 0);
  for (const area of blind) targets.set(area.name, total >= areas.length ? 1 : 0);
  const room = Math.max(0, total - sum([...targets.values()]));
  if (!live.length) return targets;
  const floor = room >= AREA_MIN * live.length ? AREA_MIN : room >= live.length ? 1 : 0;
  const cap = live.length >= 3 ? Math.max(floor, Math.floor(AREA_SHARE_MAX * total)) : room;
  const weight = (/** @type {Area} */ area) => Math.sqrt(area.exposedCount) * (area.mentioned ? 1.5 : 1);
  const weights = sum(live.map(weight));
  for (const area of live) targets.set(area.name, Math.min(floor, room));
  for (let left = room - sum(live.map((area) => targets.get(area.name) ?? 0)); left > 0; left -= 1) {
    let best;
    let bestGap = -Infinity;
    for (const area of live) {
      const have = targets.get(area.name) ?? 0;
      if (have >= cap) continue;
      const gap = (weight(area) / weights) * room - have;
      if (gap > bestGap + 1e-9 || (Math.abs(gap - bestGap) <= 1e-9 && best && area.name < best.name)) {
        best = area;
        bestGap = gap;
      }
    }
    // Every area is at the cap (a few areas and a lot of questions): the rest goes to the heaviest.
    best ??= [...live].sort((a, b) => weight(b) - weight(a) || a.name.localeCompare(b.name))[0];
    targets.set(best.name, (targets.get(best.name) ?? 0) + 1);
  }
  return targets;
}

/** How many questions may have the same measure as their main subject: a few measures must not carry the whole set. */
export const measureCap = (/** @type {number} */ total, /** @type {number} */ measures) => Math.max(2, Math.ceil(total / Math.max(1, measures)) + 1);

/**
 * The most questions a measure may have as its main subject in a set of `total` answerable questions: its share of the set, and more where an area with
 * few measures has a large share (an area of two measures that gets eleven questions needs six of one of them). The planner enforces it and the
 * coverage reports against it, so that a set that followed the plan is never told that it did not.
 * @param {ModelAreas} model
 * @param {Map<string, number>} targets what each area gets of the `total` (empty when the model has fewer than two areas)
 * @param {number} total
 */
export function measureLimitFor(model, targets, total) {
  const areaNeed = Math.max(0, ...model.areas.map((area) => Math.ceil((targets.get(area.name) ?? 0) / Math.max(1, area.measures.length))));
  return Math.max(measureCap(total, model.measureCount), areaNeed + 1);
}

// ---- What the question writer is asked for, and what it may still write ----

/** The shapes of question that are about a breakdown by an attribute: they are the ones that spread over the dimension tables. */
const SLICED = new Set(['group-by', 'ranking', 'filter', 'multi-step']);
const MEASURES_SUGGESTED = 3;
/** How many of the answerable questions of a set may name no measure or table of an area (a count of customers, say): they would escape the areas. */
const UNCLASSIFIED_SHARE = 0.15;

/**
 * The areas for the slots of a batch, from what the set already has: each slot goes to the area furthest below its share, so that a batch that came
 * out short, a question that was dropped or a set that was imported are made up for by the batches that follow.
 * @param {ModelAreas} model
 * @param {{ slots: PlanSlot[], existing: Classified[], remaining?: number }} input `existing` are the answerable questions already in the set; `remaining` the
 *   answerable slots of the batches that are still to be written after this one
 */
export function planBatch(model, { slots, existing, remaining = 0 }) {
  /** @type {Map<string, number>} */
  const areaUses = new Map();
  /** @type {Map<string, number>} */
  const measureUses = new Map();
  /** @type {Map<string, number>} */
  const tableUses = new Map();
  const count = (/** @type {Map<string, number>} */ map, /** @type {string} */ key) => map.set(key, (map.get(key) ?? 0) + 1);
  for (const question of existing) {
    if (question.area) count(areaUses, question.area);
    if (question.measure) count(measureUses, lower(question.measure));
    for (const table of question.tables) count(tableUses, lower(table));
  }
  const answerable = slots.flatMap((slot, index) => (slot.kind === 'answerable' ? [{ slot, index }] : []));
  const total = existing.length + answerable.length + remaining;
  const spread = model.areas.length >= 2;
  const targets = spread ? allocate(model.areas, total) : new Map();
  const measureLimit = measureLimitFor(model, targets, total);
  /** @type {(Assignment | undefined)[]} */
  const assignments = slots.map(() => undefined);
  /** @type {Map<string, number>} */
  const quotas = new Map();
  const folderUses = new Map();
  for (const { slot, index } of answerable) {
    const gap = (/** @type {Area} */ area) => (targets.get(area.name) ?? 0) - (areaUses.get(area.name) ?? 0);
    const area = spread
      ? [...model.areas].sort((a, b) => gap(b) - gap(a) || b.exposedCount - a.exposedCount || a.name.localeCompare(b.name))[0]
      : model.areas[0];
    if (!area) continue;
    const measures = suggestMeasures(area, measureUses, folderUses, measureLimit);
    count(areaUses, area.name);
    if (measures[0]) {
      count(measureUses, lower(measures[0]));
      count(folderUses, lower(area.measures.find((measure) => measure.name === measures[0])?.folder ?? ''));
    }
    /** @type {string[]} */
    const slicers = [];
    if (SLICED.has(slot.category)) {
      const tableOrder = [...new Set(area.slicers.map((slicer) => slicer.table))].sort((a, b) => (tableUses.get(lower(a)) ?? 0) - (tableUses.get(lower(b)) ?? 0));
      for (const table of tableOrder.slice(0, 2)) slicers.push(`${table}[${area.slicers.find((slicer) => slicer.table === table)?.column}]`);
      if (tableOrder[0]) count(tableUses, lower(tableOrder[0]));
    }
    assignments[index] = { area: area.name, measures, slicers };
    if (spread) quotas.set(area.name, (quotas.get(area.name) ?? 0) + 1);
  }
  // A measure may carry its share of the questions of an area: see `measureLimitFor`.
  /** @type {Map<string, number>} */
  const used = new Map();
  for (const question of existing) if (question.measure) count(used, lower(question.measure));
  return {
    assignments, quotas, targets, total, measureLimit, measureUses: used,
    unclassifiedUses: existing.filter((question) => !question.area).length, unclassifiedLimit: Math.max(3, Math.ceil(UNCLASSIFIED_SHARE * total)),
  };
}

/**
 * The measures of an area that a question could be about, those used least first (and those the AI can see before those it cannot). A measure that is
 * already the main subject of as many questions as a set may give one is left out: the writer would be refused if it followed the suggestion.
 */
export function suggestMeasures(
  /** @type {Area} */ area, /** @type {Map<string, number>} */ uses, /** @type {Map<string, number>} */ folderUses = new Map(), /** @type {number} */ limit = Infinity,
) {
  return area.measures
    .map((measure, index) => ({ measure, index }))
    .filter(({ measure }) => (uses.get(lower(measure.name)) ?? 0) < limit)
    .sort((a, b) => Number(b.measure.exposed) - Number(a.measure.exposed)
      || (uses.get(lower(a.measure.name)) ?? 0) - (uses.get(lower(b.measure.name)) ?? 0)
      || (folderUses.get(lower(a.measure.folder)) ?? 0) - (folderUses.get(lower(b.measure.folder)) ?? 0) || a.index - b.index)
    .slice(0, MEASURES_SUGGESTED).map(({ measure }) => measure.name);
}

/**
 * What a batch may still take, kept as the writer records its questions: an area that has no room left in the batch and a measure that is at the limit
 * are refused with what to do instead, so that the writer can put it right in the same step.
 * @param {ModelAreas} model
 * @param {ReturnType<typeof planBatch>} plan
 */
export function batchLedger(model, plan) {
  const room = new Map(plan.quotas);
  const uses = new Map(plan.measureUses);
  let unclassified = plan.unclassifiedUses;
  const free = (/** @type {string} */ area) => {
    const found = model.areas.find((candidate) => candidate.name === area);
    return found ? suggestMeasures(found, uses, new Map(), plan.measureLimit) : [];
  };
  return {
    /**
     * Whether a question may be written, and why not when it may not. A question whose query names no measure or table of an area has no area: a few
     * of them are taken (a count of customers, say), and when the model has several areas no more than that, because they would escape the areas.
     * @param {Classified} question
     * @returns {{ ok: true } | { ok: false, reason: string }}
     */
    admit(question) {
      if (!question.area) {
        if (!room.size || unclassified < plan.unclassifiedLimit) return { ok: true };
        const open = [...room].filter(([, left]) => left > 0).map(([name]) => name);
        return { ok: false, reason: `its reference query names no measure of the model's subject areas, and the set already has ${unclassified} questions like that. Write it with a measure${open.length ? ` of ${open.join(' or ')}` : ''}, as suggested on its line.` };
      }
      if (room.size && (room.get(question.area) ?? 0) <= 0) {
        const open = [...room].filter(([, left]) => left > 0).map(([name, left]) => `${name}${left > 1 ? ` (${left})` : ''}`);
        return { ok: false, reason: `this batch has no room for another question about ${question.area}${open.length ? `; its questions are about ${open.join(', ')}` : ''}. Write it about one of those areas, with the measures suggested on its line.` };
      }
      if (question.measure && (uses.get(lower(question.measure)) ?? 0) >= plan.measureLimit) {
        const others = free(question.area).filter((name) => lower(name) !== lower(question.measure));
        return { ok: false, reason: `[${question.measure}] is already the main subject of ${uses.get(lower(question.measure))} questions of the set, and no measure may be the main subject of more than ${plan.measureLimit}. Ask about another measure of ${question.area}${others.length ? `, for example ${others.map((name) => `[${name}]`).join(', ')}` : ''}.` };
      }
      return { ok: true };
    },
    /** Takes a question that was recorded. @param {Classified} question */
    take(question) {
      if (!question.area) unclassified += 1;
      if (question.area && room.has(question.area)) room.set(question.area, (room.get(question.area) ?? 0) - 1);
      if (question.measure) uses.set(lower(question.measure), (uses.get(lower(question.measure)) ?? 0) + 1);
    },
  };
}

/** The lines of the prompt that tell the writer what the batch is about and what the whole set has so far. @param {ModelAreas} model @param {ReturnType<typeof planBatch>} plan @param {Classified[]} existing */
export function describePlan(model, plan, existing) {
  if (!model.areas.length) return [];
  const counted = (/** @type {number} */ count, /** @type {string} */ noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  const perArea = new Map();
  for (const question of existing) if (question.area) perArea.set(question.area, (perArea.get(question.area) ?? 0) + 1);
  const touched = new Set(existing.flatMap((question) => question.tables.map(lower)));
  const unused = model.businessTables.filter((table) => !touched.has(lower(table)));
  const atLimit = [...plan.measureUses].filter(([, uses]) => uses >= plan.measureLimit).map(([key]) => model.byMeasure.get(`[${key}]`)?.measure ?? key);
  return [
    model.areas.length >= 2
      ? 'The questions of the whole set must spread over the subject areas of this model, and the application chose the area of each question below: it is part of the test, so stay in it. The areas, with their measures and the questions they already have:'
      : 'The questions of the whole set must spread over the measures of this model, not over the few most prominent ones. The measures, and the questions that already have them:',
    ...model.areas.map((area) => `- ${area.name}: ${counted(area.measures.length, 'measure')}${area.exposedCount < area.measures.length ? ` (${area.exposedCount === 0 ? 'none' : area.exposedCount} visible to the AI assistant)` : ''}, ${counted(perArea.get(area.name) ?? 0, 'question')} so far${area.mentioned ? ' (named in the business context)' : ''}`),
    `No measure may be the main subject of more than ${plan.measureLimit} questions of the set.${atLimit.length ? ` Already at that limit: ${atLimit.slice(0, 8).map((name) => `[${name}]`).join(', ')}.` : ''} The main subject is the first measure the reference query names.`,
    ...(unused.length ? [`Tables that no question touches yet: ${unused.slice(0, 10).join(', ')}. Use one of them when it fits the area.`] : []),
  ];
}

// ---- What the set covers ----

/**
 * How a set of questions spreads over the areas of the model.
 * @param {ModelAreas} model
 * @param {(Classified & { kind: string })[]} questions
 */
export function coverageOf(model, questions) {
  const answerable = questions.filter((question) => question.kind === 'answerable');
  const classified = answerable.filter((question) => question.area);
  const areas = model.areas.map((area) => {
    const own = classified.filter((question) => question.area === area.name);
    return {
      name: area.name, measures: area.measures.length, exposed: area.exposedCount, questions: own.length,
      measuresUsed: new Set(own.flatMap((question) => (question.measure ? [lower(question.measure)] : []))).size, mentioned: area.mentioned,
    };
  });
  const touched = new Set(questions.flatMap((question) => question.tables.map(lower)));
  const top = [...areas].sort((a, b) => b.questions - a.questions)[0];
  const share = classified.length && top ? top.questions / classified.length : 0;
  /** @type {Map<string, number>} */
  const mainUses = new Map();
  for (const question of classified) if (question.measure) mainUses.set(question.measure, (mainUses.get(question.measure) ?? 0) + 1);
  // The limit of the planner for a set of this size, so that a set that followed the plan is never reported as one that did not.
  const size = Math.max(answerable.length, 1);
  const limit = measureLimitFor(model, model.areas.length >= 2 ? allocate(model.areas, size) : new Map(), size);
  return {
    areas,
    classified: classified.length,
    unclassified: answerable.length - classified.length,
    tables: { used: model.businessTables.filter((table) => touched.has(lower(table))), unused: model.businessTables.filter((table) => !touched.has(lower(table))) },
    gaps: areas.filter((area) => area.exposed > 0 && area.questions === 0).map((area) => area.name),
    blind: areas.filter((area) => area.exposed === 0).map((area) => area.name),
    ...(areas.length >= 3 && classified.length >= 6 && share > 0.5 && top ? { concentrated: { area: top.name, questions: top.questions, share: Math.round(share * 100) / 100 } } : {}),
    overused: [...mainUses].filter(([, uses]) => uses > limit).map(([measure, uses]) => ({ measure, questions: uses })).sort((a, b) => b.questions - a.questions),
  };
}
