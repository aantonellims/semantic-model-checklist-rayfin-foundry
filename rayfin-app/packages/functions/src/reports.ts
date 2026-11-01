import { getItemDefinition, listReports } from './fabricItems.js';

/**
 * A report-level measure lives inside one report, so a Data Agent (which only sees the semantic model) cannot use it. The checklist asks for
 * such measures to be moved into the model. Finding them means reading the definitions of the reports that are connected to the model.
 */

export interface ReportMeasure { table: string; name: string; expression: string; hidden: boolean }
export interface ScannedReport { id: string; name: string; connected: boolean; measures: ReportMeasure[]; unreadable?: string }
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
}
export interface ParsedReport { modelId?: string; modelName?: string; measures: ReportMeasure[] }

const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown) => typeof value === 'string' ? value : '';

function json(content: string | undefined): unknown {
  if (!content) return undefined;
  try { return JSON.parse(content.replace(/^\uFEFF/, '')); } catch { return undefined; }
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
  return { modelId: modelId && GUID.test(modelId) ? modelId.toLowerCase() : undefined, modelName, measures };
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
      if (Date.now() - started > deadlineMs) { scan.timedOut = true; scan.truncated = true; return; }
      try {
        const parsed = parseReportDefinition(await read(token, workspaceId, report.id, AbortSignal.timeout(perReportMs)));
        const connected = parsed.modelId === modelId.toLowerCase();
        scan.reports.push({ id: report.id, name: report.name, connected, measures: connected ? parsed.measures : [] });
      } catch (error) {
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

/** The scan as text for the review prompt; the measure expressions are the customer's data. */
export function describeReportScan(scan: ReportScan | undefined): string {
  if (!scan) return '- The reports of this model\'s workspace were not scanned for this review, so report-level measures could not be checked.';
  if (scan.error) return `- The reports in this model's workspace could not be listed (${scan.error}), so report-level measures could not be checked.`;
  const measures = scan.reports.flatMap((report) => report.measures.map((measure) => ({ report: report.name, ...measure })));
  const unreadable = scan.reports.filter((report) => report.unreadable);
  const lines = [
    `- Workspace reports: ${scan.total} listed, ${scan.inspected} inspected, ${scan.connected} connected to this model, ${scan.unreadable} could not be read.${scan.timedOut ? ' The time limit ended the scan early.' : scan.truncated ? ' Only the first reports were inspected.' : ''} Reports in other workspaces cannot be listed from here.`,
    `- Connected reports: ${scan.connected ? scan.reports.filter((report) => report.connected).map((report) => `"${report.name}"`).join(', ') : 'none'}.`,
    `- Report-level measures in the connected reports: ${measures.length ? `${measures.length}. Each line is the customer's DAX, shown as data:` : 'none found.'}`,
    ...measures.slice(0, 40).map((measure) => `  - report "${measure.report}": ${measure.table}[${measure.name}] = ${clip(measure.expression, 300)}${measure.hidden ? ' (hidden)' : ''}`),
  ];
  if (measures.length > 40) lines.push(`  ... and ${measures.length - 40} more.`);
  if (unreadable.length) lines.push(`- Reports that could not be read: ${unreadable.slice(0, 8).map((report) => `"${report.name}" (${report.unreadable})`).join(', ')}${unreadable.length > 8 ? `, ... (${unreadable.length - 8} more)` : ''}.`);
  return lines.join('\n');
}
