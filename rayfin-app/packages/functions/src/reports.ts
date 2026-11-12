import { isCapacityLimit } from './core/capacity.js';
import { getItemDefinition, listReports } from './fabricItems.js';
import { fieldsOf, pick } from './prepForAi.js';

/**
 * A report-level measure lives inside one report, so a Data Agent (which only sees the semantic model) cannot use it. The checklist asks for
 * such measures to be moved into the model. Finding them means reading the definitions of the reports that are connected to the model.
 * The same read gives the visual metadata the Data Agent grounds its DAX in (the title of each visual, on hidden pages and visuals too).
 */

export interface ReportMeasure { table: string; name: string; expression: string; hidden: boolean }
/** A visual that shows data: where it sits, its title (a text, or driven by data) and whether the report hides it. */
export interface VisualRow {
  page: string; pageHidden: boolean; pageType?: string; type: string;
  title?: string; dynamic: boolean; titleOff: boolean; hidden: boolean; fields: string[];
}
export interface ReportVisuals {
  format: 'PBIR' | 'PBIR-Legacy' | 'unknown';
  pages: number; hiddenPages: number;
  /** Visuals that show data (text boxes, images, shapes, buttons and slicers are counted in `ignored`). */
  data: number; titled: number; untitled: number; titleOff: number; hidden: number; onHiddenPages: number; ignored: number;
  /** More visuals exist than are listed in `rows`, which hold the untitled ones first. */
  truncated: boolean;
  rows: VisualRow[];
}
export interface ScannedReport { id: string; name: string; connected: boolean; measures: ReportMeasure[]; visuals?: ReportVisuals; unreadable?: string }
export interface ReportScan {
  workspaceId: string;
  total: number;
  inspected: number;
  connected: number;
  unreadable: number;
  /** More reports exist than were inspected. */
  truncated: boolean;
  /** The time limit ended the scan before every report was read. */
  timedOut: boolean;
  reports: ScannedReport[];
  /** Why the scan could not run at all. */
  error?: string;
  /**
   * Fabric refused to export a report because its capacity is over its limits. The scan stopped there and says nothing about the reports (a report that
   * was refused is not "unreadable"), so the checks that need it cannot be assessed: the step ends without asking the agent.
   */
  capacityLimited?: boolean;
}
export interface ParsedReport { modelId?: string; modelName?: string; measures: ReportMeasure[]; visuals: ReportVisuals }

const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown) => typeof value === 'string' ? value : '';
/** Visuals kept per report in the scan, untitled ones first. */
const MAX_LISTED_VISUALS = 150;
const PAGE_PART = /^definition\/pages\/([^/]+)\/page\.json$/;
const VISUAL_PART = /^definition\/pages\/([^/]+)\/visuals\/([^/]+)\/visual\.json$/;

function json(content: string | undefined): unknown {
  if (!content) return undefined;
  try { return JSON.parse(content.replace(/^\uFEFF/, '')); } catch { return undefined; }
}

/** The title of a visual: a quoted DAX literal, or an expression when the title is driven by data. `show: false` switches it off in the report. */
function titleOf(objects: unknown): Pick<VisualRow, 'title' | 'dynamic' | 'titleOff'> {
  const properties = pick(objects, 'title', 0, 'properties');
  const expression = pick(properties, 'text', 'expr');
  const literal = pick(expression, 'Literal', 'Value');
  const switchedOff = pick(properties, 'show', 'expr', 'Literal', 'Value') === 'false';
  if (typeof literal === 'string') {
    const title = literal.replace(/^'([\s\S]*)'$/, '$1').replace(/''/g, "'").trim();
    return { title: title || undefined, dynamic: false, titleOff: switchedOff && !!title };
  }
  return { title: undefined, dynamic: isObject(expression), titleOff: false };
}

interface Page { name: string; hidden: boolean; type?: string }
interface RawVisuals { format: 'PBIR' | 'PBIR-Legacy' | 'unknown'; pages: Page[]; rows: VisualRow[]; ignored: number }

/** Pages and the visuals that show data from the `definition/` folder of a PBIR report. Groups only matter for hiding their members. */
function pbirVisuals(parts: Map<string, string>): RawVisuals {
  const pages = new Map<string, Page>();
  const pageOf = (id: string): Page => {
    if (!pages.has(id)) pages.set(id, { name: id, hidden: false });
    return pages.get(id) as Page;
  };
  const containers: { page: string; container: Record<string, unknown> }[] = [];
  for (const [path, content] of parts) {
    const page = PAGE_PART.exec(path);
    if (page) {
      const definition = json(content);
      if (isObject(definition)) Object.assign(pageOf(page[1]), { name: text(definition.displayName) || text(definition.name) || page[1], hidden: definition.visibility === 'HiddenInViewMode', type: text(definition.type) || undefined });
      continue;
    }
    const visual = VISUAL_PART.exec(path);
    const container = visual ? json(content) : undefined;
    if (visual && isObject(container)) containers.push({ page: visual[1], container });
  }
  const groups = new Map(containers.filter(({ container }) => isObject(container.visualGroup)).map(({ page, container }): [string, { hidden: boolean; parent: string }] => [
    `${page}/${text(container.name).toLowerCase()}`, { hidden: container.isHidden === true, parent: text(container.parentGroupName).toLowerCase() },
  ]));
  const hiddenByGroup = (page: string, name: string) => {
    for (let depth = 0, current = name; current && depth < 8; depth += 1) {
      const group = groups.get(`${page}/${current}`);
      if (!group) return false;
      if (group.hidden) return true;
      current = group.parent;
    }
    return false;
  };
  const rows: VisualRow[] = [];
  let ignored = 0;
  for (const { page: pageId, container } of containers) {
    const visual = container.visual;
    if (!isObject(visual)) continue;
    const type = text(visual.visualType);
    const fields = fieldsOf(pick(visual, 'query', 'queryState'));
    // Text boxes, images, shapes and buttons carry no query, and a slicer is a filter, not an answer.
    if (!fields.length || /slicer/i.test(type)) { ignored += 1; continue; }
    const page = pageOf(pageId);
    rows.push({
      page: page.name, pageHidden: page.hidden, pageType: page.type, type, ...titleOf(visual.visualContainerObjects),
      hidden: container.isHidden === true || hiddenByGroup(pageId, text(container.parentGroupName).toLowerCase()),
      fields: fields.slice(0, 4).map((field) => `${field.table}[${field.name}]`),
    });
  }
  return { format: 'PBIR', pages: [...pages.values()], rows, ignored };
}

/** The older single-file layout: sections (pages) holding visual containers whose `config` is a JSON string. The property names are those of PBIR. */
function legacyVisuals(report: Record<string, unknown>): RawVisuals {
  const inner = (value: unknown) => typeof value === 'string' ? json(value) : value;
  const pages: Page[] = [];
  const rows: VisualRow[] = [];
  let ignored = 0;
  for (const section of list(report.sections)) {
    if (!isObject(section)) continue;
    const settings = inner(section.config);
    const page: Page = {
      name: text(section.displayName) || text(section.name) || `page ${pages.length + 1}`,
      hidden: [section.visibility, pick(settings, 'visibility')].some((value) => value === 1 || value === 'HiddenInViewMode'),
    };
    pages.push(page);
    const configs = list(section.visualContainers).map((container) => inner(pick(container, 'config'))).filter(isObject);
    const hiddenGroups = new Set(configs.filter((config) => isObject(config.singleVisualGroup) && config.isHidden === true).map((config) => text(config.name)));
    for (const config of configs) {
      const single = config.singleVisual;
      if (!isObject(single)) continue;
      const projections = Object.values(isObject(single.projections) ? single.projections : {}).flatMap((role) => list(role).map((entry) => text(pick(entry, 'queryRef'))).filter(Boolean));
      const type = text(single.visualType);
      if (!projections.length || /slicer/i.test(type)) { ignored += 1; continue; }
      rows.push({
        page: page.name, pageHidden: page.hidden, type, ...titleOf(single.vcObjects),
        hidden: config.isHidden === true || hiddenGroups.has(text(config.parentGroupName)), fields: [...new Set(projections)].slice(0, 4),
      });
    }
  }
  return { format: 'PBIR-Legacy', pages, rows, ignored };
}

/** What the visuals of a report say about themselves, in counts, with the visuals that have no title listed first. */
function summarizeVisuals({ format, pages, rows, ignored }: RawVisuals): ReportVisuals {
  const ordered = [...rows].sort((a, b) => Number(!!(a.title || a.dynamic)) - Number(!!(b.title || b.dynamic)) || a.page.localeCompare(b.page));
  return {
    format,
    pages: pages.length,
    hiddenPages: pages.filter((page) => page.hidden).length,
    data: rows.length,
    titled: rows.filter((row) => row.title || row.dynamic).length,
    untitled: rows.filter((row) => !row.title && !row.dynamic).length,
    titleOff: rows.filter((row) => row.titleOff).length,
    hidden: rows.filter((row) => row.hidden).length,
    onHiddenPages: rows.filter((row) => row.pageHidden).length,
    ignored,
    truncated: rows.length > MAX_LISTED_VISUALS,
    rows: ordered.slice(0, MAX_LISTED_VISUALS),
  };
}

/** The pages and visuals of a report definition; `format` is 'unknown' when it has neither the PBIR nor the older layout. */
function parseVisuals(parts: Map<string, string>, legacy: unknown): ReportVisuals {
  if ([...parts.keys()].some((path) => PAGE_PART.test(path) || VISUAL_PART.test(path))) return summarizeVisuals(pbirVisuals(parts));
  if (isObject(legacy) && Array.isArray(legacy.sections)) return summarizeVisuals(legacyVisuals(legacy));
  return summarizeVisuals({ format: 'unknown', pages: [], rows: [], ignored: 0 });
}

/** A report extension (PBIR `definition/reportExtensions.json`, or an entry of the legacy `modelExtensions`) holds measures per extended table. */
function extensionMeasures(extension: unknown): ReportMeasure[] {
  if (!isObject(extension) || !Array.isArray(extension.entities)) return [];
  return extension.entities.flatMap((entity) => {
    if (!isObject(entity) || !Array.isArray(entity.measures)) return [];
    const table = text(entity.extends) || text(entity.name);
    return entity.measures.flatMap((measure) => isObject(measure) && text(measure.name)
      ? [{ table, name: text(measure.name), expression: text(measure.expression), hidden: measure.hidden === true }] : []);
  });
}

/** Which model a report is connected to, and its report-level measures, from the definition parts Fabric returns for a report. */
export function parseReportDefinition(files: Map<string, string>): ParsedReport {
  const parts = new Map([...files].map(([path, content]) => [path.replace(/\\/g, '/').toLowerCase(), content]));
  const reference = json(parts.get('definition.pbir'));
  const connection = isObject(reference) && isObject(reference.datasetReference) && isObject(reference.datasetReference.byConnection) ? reference.datasetReference.byConnection : {};
  const connectionString = text(connection.connectionString);
  const modelId = /semanticmodelid\s*=\s*([^;\s]+)/i.exec(connectionString)?.[1] ?? text(connection.pbiModelDatabaseName);
  const modelName = /initial catalog\s*=\s*([^;]+)/i.exec(connectionString)?.[1]?.trim();
  const measures = extensionMeasures(json(parts.get('definition/reportextensions.json')));
  // Reports saved in the older format keep them in report.json, inside the config string.
  const legacy = json(parts.get('report.json'));
  if (isObject(legacy)) {
    const config = typeof legacy.config === 'string' ? json(legacy.config) : legacy.config;
    if (isObject(config) && Array.isArray(config.modelExtensions)) measures.push(...config.modelExtensions.flatMap(extensionMeasures));
  }
  return { modelId: modelId && GUID.test(modelId) ? modelId.toLowerCase() : undefined, modelName, measures, visuals: parseVisuals(parts, legacy) };
}

export interface ScanOptions {
  workspaceId: string;
  modelId: string;
  token: string;
  /** At most this many reports are read; the rest are counted. */
  maxReports?: number;
  concurrency?: number;
  /** No new report is started after this long. */
  deadlineMs?: number;
  perReportMs?: number;
  /** Replaceable for tests. */
  list?: typeof listReports;
  read?: typeof getItemDefinition;
}

export async function scanReportMeasures(options: ScanOptions): Promise<ReportScan> {
  const { workspaceId, modelId, token, maxReports = 30, concurrency = 4, deadlineMs = 45_000, perReportMs = 30_000, list = listReports, read = getItemDefinition } = options;
  const scan: ReportScan = { workspaceId, total: 0, inspected: 0, connected: 0, unreadable: 0, truncated: false, timedOut: false, reports: [] };
  let listed;
  try {
    listed = await list(token, workspaceId, AbortSignal.timeout(30_000));
  } catch (error) {
    return { ...scan, error: error instanceof Error ? error.message.slice(0, 200) : 'The reports could not be listed.' };
  }
  scan.total = listed.items.length;
  scan.truncated = listed.truncated || listed.items.length > maxReports;
  const queue = listed.items.slice(0, maxReports);
  const started = Date.now();
  const worker = async () => {
    for (let report = queue.shift(); report; report = queue.shift()) {
      // A capacity that refused one export refuses the next: the other reports are not asked.
      if (scan.capacityLimited) return;
      if (Date.now() - started > deadlineMs) { scan.timedOut = true; scan.truncated = true; return; }
      try {
        const parsed = parseReportDefinition(await read(token, workspaceId, report.id, AbortSignal.timeout(perReportMs)));
        const connected = parsed.modelId === modelId.toLowerCase();
        scan.reports.push({ id: report.id, name: report.name, connected, measures: connected ? parsed.measures : [], visuals: connected ? parsed.visuals : undefined });
      } catch (error) {
        if (isCapacityLimit(error)) {
          scan.capacityLimited = true;
          return;
        }
        scan.reports.push({ id: report.id, name: report.name, connected: false, measures: [], unreadable: error instanceof Error ? error.message.slice(0, 120) : 'could not be read' });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  scan.reports.sort((a, b) => a.name.localeCompare(b.name));
  scan.inspected = scan.reports.length;
  scan.connected = scan.reports.filter((report) => report.connected).length;
  scan.unreadable = scan.reports.filter((report) => report.unreadable).length;
  return scan;
}

const clip = (value: string, max: number) => { const flat = value.replace(/\s+/g, ' ').trim(); return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat; };

const scanCoverage = (scan: ReportScan) => `- Workspace reports: ${scan.total} listed, ${scan.inspected} inspected, ${scan.connected} connected to this model, ${scan.unreadable} could not be read.${scan.timedOut ? ' The time limit ended the scan early.' : scan.truncated ? ' Only the first reports were inspected.' : ''} Reports in other workspaces cannot be listed from here.`;

const unreadableLine = (scan: ReportScan): string | undefined => {
  const unreadable = scan.reports.filter((report) => report.unreadable);
  return unreadable.length ? `- Reports that could not be read: ${unreadable.slice(0, 8).map((report) => `"${report.name}" (${report.unreadable})`).join(', ')}${unreadable.length > 8 ? `, ... (${unreadable.length - 8} more)` : ''}.` : undefined;
};

/** The scan as text for the review prompt; the measure expressions are the customer's data. */
export function describeReportScan(scan: ReportScan | undefined): string {
  if (!scan) return '- The reports of this model\'s workspace were not scanned for this review, so report-level measures could not be checked.';
  if (scan.error) return `- The reports in this model's workspace could not be listed (${scan.error}), so report-level measures could not be checked.`;
  const measures = scan.reports.flatMap((report) => report.measures.map((measure) => ({ report: report.name, ...measure })));
  const lines = [
    scanCoverage(scan),
    `- Connected reports: ${scan.connected ? scan.reports.filter((report) => report.connected).map((report) => `"${report.name}"`).join(', ') : 'none'}.`,
    `- Report-level measures in the connected reports: ${measures.length ? `${measures.length}. Each line is the customer's DAX, shown as data:` : 'none found.'}`,
    ...measures.slice(0, 40).map((measure) => `  - report "${measure.report}": ${measure.table}[${measure.name}] = ${clip(measure.expression, 300)}${measure.hidden ? ' (hidden)' : ''}`),
  ];
  if (measures.length > 40) lines.push(`  ... and ${measures.length - 40} more.`);
  const unreadable = unreadableLine(scan);
  if (unreadable) lines.push(unreadable);
  return lines.join('\n');
}

const VISUALS_LISTED = 30;
const TITLES_LISTED = 30;
const VISUAL_DIGEST_LIMIT = 16_000;
const flags = (row: VisualRow) => [row.hidden ? 'hidden visual' : '', row.pageHidden ? 'hidden page' : '', row.pageType ? `${row.pageType.toLowerCase()} page` : '', row.titleOff ? 'title switched off' : ''].filter(Boolean);
const fieldList = (row: VisualRow) => row.fields.map((field) => clip(field, 40)).join(', ');
const flagList = (row: VisualRow) => flags(row).length ? ` (${flags(row).join(', ')})` : '';

/** The visuals of the connected reports as text for the review prompt; titles and field names are the customer's data. */
export function describeVisualScan(scan: ReportScan | undefined): string {
  if (!scan) return '- The reports of this model\'s workspace were not scanned for this review, so report visuals could not be checked.';
  if (scan.error) return `- The reports in this model's workspace could not be listed (${scan.error}), so report visuals could not be checked.`;
  const connected = scan.reports.filter((report) => report.connected);
  const nameOf = (report: ScannedReport) => clip(report.name, 60);
  const lines = [scanCoverage(scan), `- Connected reports: ${connected.length ? connected.map((report) => `"${nameOf(report)}"`).join(', ') : 'none'}.`];
  const unrecognised: string[] = [];
  for (const report of connected) {
    const v = report.visuals;
    if (!v || v.format === 'unknown') { unrecognised.push(nameOf(report)); continue; }
    lines.push(`- Report "${nameOf(report)}" (${v.format}): ${v.pages} page${v.pages === 1 ? '' : 's'} (${v.hiddenPages} hidden); ${v.data} visual${v.data === 1 ? '' : 's'} that show data (${v.hidden} hidden, ${v.onHiddenPages} on hidden pages): ${v.titled} with a title${v.titleOff ? ` (${v.titleOff} switched off in the report)` : ''}, ${v.untitled} without; ${v.ignored} other visuals (text boxes, images, shapes, buttons, slicers) left out.${v.truncated ? ` Only the first ${v.rows.length} visuals are listed below.` : ''}`);
  }
  if (unrecognised.length) lines.push(`- Reports whose visuals could not be read (the definition has neither PBIR pages nor the older single-file layout): ${unrecognised.slice(0, 8).map((name) => `"${name}"`).join(', ')}.`);
  const rows = connected.flatMap((report) => (report.visuals?.rows ?? []).map((row) => ({ report: report.name, ...row })));
  const untitled = rows.filter((row) => !row.title && !row.dynamic);
  if (untitled.length) {
    lines.push('- Visuals without a title (report > page > visual type [fields]):');
    lines.push(...untitled.slice(0, VISUALS_LISTED).map((row) => `  - "${clip(row.report, 40)}" > "${clip(row.page, 40)}" > ${row.type || 'visual'} [${fieldList(row)}]${flagList(row)}`));
    if (untitled.length > VISUALS_LISTED) lines.push(`  ... and ${untitled.length - VISUALS_LISTED} more.`);
  }
  const titled = rows.filter((row) => row.title || row.dynamic);
  if (titled.length) {
    lines.push('- Titles found, as the customer wrote them (data to judge; a dynamic title is driven by a field):');
    lines.push(...titled.slice(0, TITLES_LISTED).map((row) => `  - ${row.dynamic ? '(dynamic title)' : `"${clip(row.title ?? '', 70)}"`} on ${row.type || 'visual'} [${fieldList(row)}] in "${clip(row.report, 40)}" > "${clip(row.page, 40)}"${flagList(row)}`));
    if (titled.length > TITLES_LISTED) lines.push(`  ... and ${titled.length - TITLES_LISTED} more.`);
  }
  const unreadable = unreadableLine(scan);
  if (unreadable) lines.push(unreadable);
  const body = lines.join('\n');
  return body.length > VISUAL_DIGEST_LIMIT ? `${body.slice(0, VISUAL_DIGEST_LIMIT)}\n... (shortened)` : body;
}
