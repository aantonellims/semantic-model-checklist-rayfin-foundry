import { referencedObjects } from './core/comparator.js';
import { scanModel } from './core/modelAreas.js';
import { parseReportDefinition } from './reports.js';

/**
 * Which reports use what a proposal changes. A report that is connected to the model names the fields it uses (tables, columns, measures, hierarchies) in
 * its visuals, filters, sort orders, conditional formatting, bookmarks and report-level measures. A change that renames one of them breaks those places,
 * a change of DAX, of a data type or of a relationship changes what they show, and the proposal's own words ("reports that use these names can break")
 * can say nothing more exact than that until somebody looks. This reads the report definitions (with the user's own token, elsewhere) and does the looking.
 *
 * It sees only what the definition of a report holds: reports of this workspace that are connected to this model. Reports in other workspaces,
 * Excel workbooks, paginated reports, dashboards, apps and other models built on this one are not in what it reads, and the page says so.
 */

export type FieldKind = 'column' | 'measure' | 'hierarchy' | 'table';

/** One field of the model as one report uses it. */
export interface FieldUse {
  kind: FieldKind;
  table: string;
  name: string;
  /** Visuals that use it: in what they show, their sort order, their filters or their formatting. */
  visuals: number;
  /** The pages of those visuals, and the pages whose own filters use it. */
  pages: string[];
  /** A filter of the report or of a page, or a bookmark, uses it, whatever the visuals do. */
  shared: boolean;
  /** Report-level measures whose DAX uses it. */
  measures: string[];
}

export interface ReportUsage {
  id: string;
  name: string;
  format: 'PBIR' | 'PBIR-Legacy' | 'unknown';
  pages: number;
  /** Visuals that the report holds, with or without a field of the model. */
  visuals: number;
  fields: FieldUse[];
  /** The report uses more fields than are kept here. */
  truncated: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown) => (typeof value === 'string' ? value : '');
const lower = (value: string) => value.toLowerCase();
const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/** What one report may cost: the nodes of its JSON that are visited, how deep they nest, how many fields are kept and how many pages are named per field. */
const MAX_NODES = 600_000;
const MAX_DEPTH = 60;
export const MAX_FIELDS_PER_REPORT = 1_500;
const MAX_PAGES_PER_FIELD = 12;
const MAX_NAME = 160;
/** A string that holds JSON (the older layout keeps visual settings that way) is read only up to this size. */
const MAX_EMBEDDED = 1_500_000;

const PAGE_PART = /^definition\/pages\/([^/]+)\/page\.json$/;
const VISUAL_PART = /^definition\/pages\/([^/]+)\/visuals\/([^/]+)\/visual\.json$/;
const BOOKMARK_PART = /^definition\/bookmarks\/[^/]+\.bookmark\.json$/;

interface Where { visual?: string; page?: string; shared?: boolean; measure?: string }
interface Draft { kind: FieldKind; table: string; name: string; visuals: Set<string>; pages: Set<string>; shared: boolean; measures: Set<string> }

/** The fields a report uses, counted once each however often they appear. */
class Uses {
  private readonly drafts = new Map<string, Draft>();

  add(kind: FieldKind, table: string, name: string, where: Where): void {
    if (!table && kind !== 'measure') return;
    if (!name && kind !== 'table') return;
    // A measure is known by its name alone: the table that a visual names is only where the measure is kept, and a report-level measure's DAX names no table.
    const key = kind === 'measure' ? `measure||${lower(name)}` : `${kind}|${lower(table)}|${lower(name)}`;
    let draft = this.drafts.get(key);
    if (!draft) {
      draft = { kind, table: clip(table, MAX_NAME), name: clip(name, MAX_NAME), visuals: new Set(), pages: new Set(), shared: false, measures: new Set() };
      this.drafts.set(key, draft);
    } else if (!draft.table && table) draft.table = clip(table, MAX_NAME);
    if (where.visual) draft.visuals.add(where.visual);
    if (where.page) draft.pages.add(where.page);
    if (where.shared) draft.shared = true;
    if (where.measure) draft.measures.add(where.measure);
  }

  /** The fields, the most used first; `truncated` when there were more than may be kept. */
  finish(skip: ReadonlySet<string>): { fields: FieldUse[]; truncated: boolean } {
    const all = [...this.drafts.values()]
      .filter((draft) => !(draft.kind === 'measure' && skip.has(lower(draft.name))))
      .map((draft): FieldUse => ({
        kind: draft.kind, table: draft.table, name: draft.name, visuals: draft.visuals.size, pages: [...draft.pages].sort().slice(0, MAX_PAGES_PER_FIELD),
        shared: draft.shared, measures: [...draft.measures].sort().slice(0, 6),
      }))
      .sort((a, b) => b.visuals - a.visuals || a.table.localeCompare(b.table) || a.name.localeCompare(b.name));
    return { fields: all.slice(0, MAX_FIELDS_PER_REPORT), truncated: all.length > MAX_FIELDS_PER_REPORT };
  }
}

const KINDS: Record<string, FieldKind | undefined> = { Column: 'column', Measure: 'measure', Hierarchy: 'hierarchy' };

/** The table a field refers to: its own name, or the alias that the nearest `From` of a query gives it. */
function tableOf(expression: unknown, aliases: ReadonlyMap<string, string>): string {
  const source = isObject(expression) && isObject(expression.SourceRef) ? expression.SourceRef : undefined;
  if (!source) return '';
  return text(source.Entity) || aliases.get(text(source.Source)) || '';
}

/** A string that holds a JSON object or array, as the older report layout keeps its visual settings, filters and queries. Too large to read is a report that was not read in full. */
function embedded(value: string, budget: Budget): unknown {
  if (value.length < 2) return undefined;
  const head = value.trimStart()[0];
  if (head !== '{' && head !== '[') return undefined;
  if (value.length > MAX_EMBEDDED) { budget.exhausted = true; return undefined; }
  try { return JSON.parse(value); } catch { return undefined; }
}

/** `nodes` counts what was visited; `exhausted` is set when a limit stopped the reading, so that a report that was read in part is not taken for one that uses little. */
interface Budget { nodes: number; exhausted: boolean }

/**
 * Every field a piece of a report refers to, wherever it sits: projections, sort definitions, filters, conditional formatting, queries. A field is a
 * `Column`, `Measure` or `Hierarchy` with the table it belongs to (named, or given an alias by a `From`), and an aggregation or a hierarchy level only wraps one.
 * The date hierarchy that Power BI makes by itself for a date column (`PropertyVariationSource`) names the column it is made from, and that column is used.
 */
function walk(node: unknown, aliases: ReadonlyMap<string, string>, found: (kind: FieldKind, table: string, name: string) => void, budget: Budget, depth = 0): void {
  if (depth > MAX_DEPTH || ++budget.nodes > MAX_NODES) { budget.exhausted = true; return; }
  if (typeof node === 'string') {
    const inner = embedded(node, budget);
    if (inner !== undefined) walk(inner, aliases, found, budget, depth + 1);
    return;
  }
  if (Array.isArray(node)) {
    for (const entry of node) walk(entry, aliases, found, budget, depth + 1);
    return;
  }
  if (!isObject(node)) return;
  let scope = aliases;
  if (Array.isArray(node.From)) {
    const next = new Map(aliases);
    for (const source of node.From) if (isObject(source) && text(source.Name) && text(source.Entity)) next.set(text(source.Name), text(source.Entity));
    scope = next;
  }
  for (const [key, value] of Object.entries(node)) {
    const kind = KINDS[key];
    if (kind && isObject(value)) {
      const table = tableOf(value.Expression, scope);
      const name = key === 'Hierarchy' ? text(value.Hierarchy) : text(value.Property);
      if (table && name) found(kind, table, name);
    } else if (key === 'PropertyVariationSource' && isObject(value)) {
      const table = tableOf(value.Expression, scope);
      const column = text(value.Property);
      if (table && column) found('column', table, column);
    }
    walk(value, scope, found, budget, depth + 1);
  }
}

const NO_ALIASES: ReadonlyMap<string, string> = new Map();

function json(content: string | undefined): unknown {
  if (!content) return undefined;
  try { return JSON.parse(content.replace(/^\uFEFF/, '')); } catch { return undefined; }
}

interface Layout { format: ReportUsage['format']; pages: number; visuals: number }

/** The fields used by the pages, visuals, filters and bookmarks of a report saved in the PBIR layout (a folder of small JSON files). */
function pbirUses(parts: Map<string, string>, uses: Uses, budget: Budget): Layout {
  const pageNames = new Map<string, string>();
  for (const [path, content] of parts) {
    const page = PAGE_PART.exec(path);
    if (!page) continue;
    const definition = json(content);
    pageNames.set(page[1], isObject(definition) ? clip(text(definition.displayName) || text(definition.name) || page[1], 80) : page[1]);
  }
  const pageOf = (id: string) => pageNames.get(id) ?? id;
  let visuals = 0;
  for (const [path, content] of parts) {
    const visual = VISUAL_PART.exec(path);
    const page = PAGE_PART.exec(path);
    const shared = path === 'definition/report.json' || BOOKMARK_PART.test(path);
    if (!visual && !page && !shared) continue;
    const definition = json(content);
    if (!isObject(definition)) continue;
    if (visual) {
      if (isObject(definition.visual)) visuals += 1;
      const where: Where = { visual: `${visual[1]}/${visual[2]}`, page: pageOf(visual[1]) };
      walk(definition, NO_ALIASES, (kind, table, name) => uses.add(kind, table, name, where), budget);
    } else if (page) {
      const where: Where = { page: pageOf(page[1]), shared: true };
      walk(definition, NO_ALIASES, (kind, table, name) => uses.add(kind, table, name, where), budget);
    } else {
      walk(definition, NO_ALIASES, (kind, table, name) => uses.add(kind, table, name, { shared: true }), budget);
    }
  }
  return { format: 'PBIR', pages: pageNames.size, visuals };
}

/** The older layout: one `report.json` with sections (pages) whose visual containers keep their settings, filters and queries as JSON strings. */
function legacyUses(report: Record<string, unknown>, uses: Uses, budget: Budget): Layout {
  const sections = Array.isArray(report.sections) ? report.sections : [];
  let visuals = 0;
  // The settings of the report hold its report-level measures (read apart), and its filters are shared by every page.
  walk(report.filters, NO_ALIASES, (kind, table, name) => uses.add(kind, table, name, { shared: true }), budget);
  sections.forEach((section, sectionIndex) => {
    if (!isObject(section)) return;
    const page = clip(text(section.displayName) || text(section.name) || `Page ${sectionIndex + 1}`, 80);
    walk(section.filters, NO_ALIASES, (kind, table, name) => uses.add(kind, table, name, { page, shared: true }), budget);
    (Array.isArray(section.visualContainers) ? section.visualContainers : []).forEach((container, containerIndex) => {
      if (!isObject(container)) return;
      visuals += 1;
      const where: Where = { visual: `${sectionIndex}/${containerIndex}`, page };
      walk([container.config, container.filters, container.query, container.dataTransforms], NO_ALIASES, (kind, table, name) => uses.add(kind, table, name, where), budget);
    });
  });
  return { format: 'PBIR-Legacy', pages: sections.length, visuals };
}

/** What a model's field name looks like in DAX: `Table[Name]` or, for a measure, `[Name]`. */
const FIELD_LABEL = /^(.*?)\[(.+)\]$/;

/** The fields that a report-level measure's DAX refers to: they break with the report's own measure, not with a visual. */
function measureUses(measures: { name: string; expression: string }[], uses: Uses): void {
  for (const measure of measures) {
    const refs = referencedObjects(measure.expression);
    const where: Where = { measure: measure.name };
    for (const key of refs.columns) {
      const label = FIELD_LABEL.exec(refs.labels[key] ?? key);
      if (label?.[1] && label[2]) uses.add('column', label[1], label[2], where);
    }
    for (const key of refs.measures) {
      const label = FIELD_LABEL.exec(refs.labels[key] ?? key);
      if (label && !label[1] && label[2]) uses.add('measure', '', label[2], where);
    }
    for (const key of refs.tables) uses.add('table', refs.labels[key] ?? key, '', where);
  }
}

/**
 * The model a report is connected to and the fields it uses, from the definition parts Fabric returns for a report. A definition that cannot be read
 * gives a report that uses nothing, never an error: the caller has already decided whether the report is connected to the model.
 */
export function readReportUsage(id: string, name: string, files: Map<string, string>): ReportUsage & { modelId?: string } {
  const parsed = parseReportDefinition(files);
  const parts = new Map([...files].map(([path, content]) => [path.replace(/\\/g, '/').toLowerCase(), content]));
  const uses = new Uses();
  const budget: Budget = { nodes: 0, exhausted: false };
  const legacy = json(parts.get('report.json'));
  const hasPbir = [...parts.keys()].some((path) => PAGE_PART.test(path) || VISUAL_PART.test(path));
  let layout: Layout = { format: 'unknown', pages: 0, visuals: 0 };
  if (hasPbir) layout = pbirUses(parts, uses, budget);
  else if (isObject(legacy) && Array.isArray(legacy.sections)) layout = legacyUses(legacy, uses, budget);
  measureUses(parsed.measures, uses);
  const own = new Set(parsed.measures.map((measure) => lower(measure.name)));
  const { fields, truncated } = uses.finish(own);
  return { id, name: clip(name, 200), format: layout.format, pages: layout.pages, visuals: layout.visuals, fields, truncated: truncated || budget.exhausted, ...(parsed.modelId ? { modelId: parsed.modelId } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// What a proposal changes, in terms a report can be asked about

interface Refs { measures: Set<string>; columns: Set<string>; tables: Set<string> }
interface ModelMeasure { name: string; table: string; refs: Refs }
export interface ModelGraph {
  tables: Map<string, string>;
  measures: Map<string, ModelMeasure>;
}

const refsOf = (expression: string): Refs => {
  const found = referencedObjects(expression);
  return { measures: new Set(found.measures), columns: new Set(found.columns), tables: new Set(found.tables) };
};

/** The tables and measures of a model with what each measure's DAX refers to, to find the measures that a change reaches. */
export function modelGraphOf(files: Map<string, string>): ModelGraph {
  const { tables } = scanModel(files);
  const graph: ModelGraph = { tables: new Map(), measures: new Map() };
  for (const table of tables.values()) {
    graph.tables.set(lower(table.name), table.name);
    for (const measure of table.measures) graph.measures.set(lower(measure.name), { name: measure.name, table: table.name, refs: refsOf(measure.expression) });
  }
  return graph;
}

/**
 * The measures whose value depends on a measure or a column (directly or through other measures), most direct first. They show other numbers when
 * what they are made of changes, even if no visual uses the changed object itself.
 */
export function measuresDependingOn(graph: ModelGraph, seed: { measure: string } | { table: string; column: string }): string[] {
  const direct = (measure: ModelMeasure) => ('measure' in seed ? measure.refs.measures.has(`[${lower(seed.measure)}]`) : measure.refs.columns.has(`${lower(seed.table)}[${lower(seed.column)}]`));
  const reached = new Set<string>();
  const order: string[] = [];
  let frontier = [...graph.measures.values()].filter(direct);
  while (frontier.length) {
    const next: ModelMeasure[] = [];
    for (const measure of frontier) {
      const key = lower(measure.name);
      if (reached.has(key) || ('measure' in seed && key === lower(seed.measure))) continue;
      reached.add(key);
      order.push(measure.name);
      for (const other of graph.measures.values()) if (!reached.has(lower(other.name)) && other.refs.measures.has(`[${key}]`)) next.push(other);
    }
    frontier = next;
  }
  return order;
}

export type Effect = 'breaks' | 'numbers' | 'order' | 'other';

/** A part of the model that a proposal changes in a way that can reach a report. */
export interface Target {
  type: 'measure' | 'column' | 'table' | 'relationship';
  table?: string;
  name?: string;
  /** The two tables of a relationship. */
  tables?: string[];
  effect: Effect;
  /** The object as the proposal names it: `[Total Sales]`, `Plants[Name]`, `Assets[PlantID] -> Plants[ID]`. */
  label: string;
  /** What happens to it, in a few words. */
  change: string;
  /** A measure that reaches the changed object, when this is not the changed object itself. */
  via?: string;
}

/** The part of a classified change that matters here: what kind it is and the object it names (the labels are the ones the proposal shows). */
export interface ChangeEntry { kind: string; risk: string; object: string }

type Resolved = { type: 'measure'; name: string } | { type: 'column'; table: string; name: string } | { type: 'table'; name: string };

/** The object a label names: `[Name]` is a measure, `Table[Name]` a column (or a hierarchy), and a bare name is a table of the model. */
function resolve(label: string, graph: ModelGraph): Resolved | undefined {
  const value = label.trim();
  const field = FIELD_LABEL.exec(value);
  if (field) return field[1].trim() ? { type: 'column', table: field[1].trim(), name: field[2] } : { type: 'measure', name: field[2] };
  const table = graph.tables.get(lower(value));
  return table ? { type: 'table', name: table } : undefined;
}

const ARROW = ' -> ';

function describe(resolved: Resolved): string {
  return resolved.type === 'measure' ? `[${resolved.name}]` : resolved.type === 'column' ? `${resolved.table}[${resolved.name}]` : resolved.name;
}

/**
 * The parts of the model that a proposal changes in a way that can reach a report, from its classified changes, and how many changes could not be tied
 * to a part (the proposal says "something the app does not recognize": a report can be hit and nobody can tell). Safe changes, new objects, annotations
 * and the DAX that merely follows a rename reach no report that is not already named by the rename itself.
 */
export function targetsOf(entries: readonly ChangeEntry[], graph: ModelGraph): { targets: Target[]; unmapped: number } {
  const targets = new Map<string, Target>();
  let unmapped = 0;
  const add = (target: Target) => { targets.set(`${target.type}|${lower(target.label)}|${target.change}|${target.via ?? ''}`, target); };
  const dependents = (target: Target, seed: Parameters<typeof measuresDependingOn>[1]) => {
    for (const measure of measuresDependingOn(graph, seed)) {
      add({ type: 'measure', name: measure, effect: 'numbers', label: `[${measure}]`, change: `its numbers change with ${target.label}`, via: target.label });
    }
  };
  for (const entry of entries) {
    if (entry.risk !== 'review') continue;
    switch (entry.kind) {
      case 'rename': {
        const cut = entry.object.indexOf(ARROW);
        const from = cut > 0 ? resolve(entry.object.slice(0, cut), graph) : undefined;
        if (!from) { unmapped += 1; break; }
        add({ ...from, effect: 'breaks', label: describe(from), change: `renamed to ${entry.object.slice(cut + ARROW.length).trim()}` });
        break;
      }
      case 'dax': case 'dataType': case 'sortByColumn': case 'key': case 'hierarchy': {
        const object = resolve(entry.object, graph);
        if (!object || object.type === 'table') { unmapped += 1; break; }
        const label = describe(object);
        const effect: Effect = entry.kind === 'sortByColumn' ? 'order' : entry.kind === 'key' || entry.kind === 'hierarchy' ? 'other' : 'numbers';
        const change = ({ dax: 'DAX changes', dataType: 'data type changes', sortByColumn: 'sort column changes', key: 'key changes', hierarchy: 'hierarchy changes' } as Record<string, string>)[entry.kind];
        const target: Target = { ...object, effect, label, change };
        add(target);
        if (entry.kind === 'dax' && (object.type === 'measure' || object.type === 'column')) dependents(target, object.type === 'measure' ? { measure: object.name } : { table: object.table, column: object.name });
        if (entry.kind === 'dataType' && object.type === 'column') dependents(target, { table: object.table, column: object.name });
        break;
      }
      case 'relationship': {
        const cut = entry.object.indexOf(ARROW);
        const sides = cut > 0 ? [entry.object.slice(0, cut), entry.object.slice(cut + ARROW.length)].map((side) => resolve(side, graph)) : [];
        const tables = sides.flatMap((side) => (side?.type === 'column' ? [side.table] : []));
        if (tables.length !== 2) { unmapped += 1; break; }
        add({ type: 'relationship', tables: [...new Set(tables)], effect: 'numbers', label: entry.object.trim(), change: 'relationship changes' });
        break;
      }
      case 'other': unmapped += 1; break;
      default: break;
    }
  }
  return { targets: [...targets.values()], unmapped };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Which reports a change reaches

/** A report's use of one changed part of the model: the field of the report that is hit, and why. */
export interface ReportHitUse {
  /** The field as the report uses it: `[Total Sales]`, `Plants[Name]`, or a table. */
  field: string;
  /** The changed part of the model that it is hit through (the same as the field unless a table, a relationship or a measure behind it changed). */
  label: string;
  change: string;
  effect: Effect;
  via?: string;
  visuals: number;
  pages: string[];
  shared: boolean;
  measures: string[];
}
export interface ReportHit { id: string; name: string; uses: ReportHitUse[]; /** Uses beyond those listed. */ more: number }
export interface ProposalImpact {
  /** What the proposal changes that a report can notice. */
  targets: { label: string; change: string; effect: Effect; via?: string }[];
  /** Changes that could not be tied to a part of the model: reports may use those too. */
  unmapped: number;
  /** The connected reports that use at least one of the targets: the first ones, those with the most visuals first. */
  reports: ReportHit[];
  /** Reports that use a target and are not listed. */
  moreReports: number;
  /** The worst that happens to any of them, listed or not. */
  worst?: Effect;
}

const MAX_HIT_REPORTS = 50;
const MAX_HIT_USES = 8;
/** What a use says first: a name that stops working before numbers that change, before a sort order, before the rest. */
const SEVERITY: Record<Effect, number> = { breaks: 0, numbers: 1, order: 2, other: 3 };

function matches(field: FieldUse, target: Target): boolean {
  switch (target.type) {
    case 'measure': return field.kind === 'measure' && lower(field.name) === lower(target.name ?? '');
    case 'column': return (field.kind === 'column' || field.kind === 'hierarchy') && lower(field.table) === lower(target.table ?? '') && lower(field.name) === lower(target.name ?? '');
    case 'table': return lower(field.table) === lower(target.name ?? '');
    case 'relationship': return (target.tables ?? []).some((table) => lower(field.table) === lower(table));
  }
}

const fieldLabel = (field: FieldUse) => (field.kind === 'measure' ? `[${field.name}]` : field.kind === 'table' ? field.table : `${field.table}[${field.name}]`);

/** Which of the connected reports use the parts of the model that a proposal changes. */
export function impactOf(entries: readonly ChangeEntry[], graph: ModelGraph, reports: readonly ReportUsage[]): ProposalImpact {
  const { targets, unmapped } = targetsOf(entries, graph);
  const hits: (ReportHit & { visuals: number; worst: Effect })[] = [];
  for (const report of reports) {
    const uses: ReportHitUse[] = [];
    for (const target of targets) {
      for (const field of report.fields) {
        if (!matches(field, target)) continue;
        uses.push({
          field: fieldLabel(field), label: target.label, change: target.change, effect: target.effect, ...(target.via ? { via: target.via } : {}),
          visuals: field.visuals, pages: field.pages, shared: field.shared, measures: field.measures,
        });
      }
    }
    if (!uses.length) continue;
    uses.sort((a, b) => SEVERITY[a.effect] - SEVERITY[b.effect] || b.visuals - a.visuals || a.field.localeCompare(b.field));
    hits.push({ id: report.id, name: report.name, uses: uses.slice(0, MAX_HIT_USES), more: Math.max(0, uses.length - MAX_HIT_USES), visuals: uses.reduce((sum, use) => sum + use.visuals, 0), worst: uses[0].effect });
  }
  hits.sort((a, b) => b.visuals - a.visuals || a.name.localeCompare(b.name));
  const worst = hits.reduce<Effect | undefined>((found, hit) => (found === undefined || SEVERITY[hit.worst] < SEVERITY[found] ? hit.worst : found), undefined);
  return {
    targets: targets.map(({ label, change, effect, via }) => ({ label, change, effect, ...(via ? { via } : {}) })), unmapped,
    reports: hits.slice(0, MAX_HIT_REPORTS).map(({ visuals: _visuals, worst: _worst, ...hit }) => hit), moreReports: Math.max(0, hits.length - MAX_HIT_REPORTS),
    ...(worst ? { worst } : {}),
  };
}
