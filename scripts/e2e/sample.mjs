// The pure part of scripts/e2e-sample.mjs: nothing here reads a file or calls a service.
//
// A semantic model whose Import partitions read public CSV files, Csv.Document(Web.Contents(...)), needs a connection with credentials before it can refresh, and
// the credentials of such a data source are shared by every model that reads the same address. A copy for an end-to-end test must not depend on that, so it carries
// a downsampled copy of every file inside its own M queries: the first step of each partition becomes the same Csv.Document call (same options record) over bytes
// that are embedded in the query, Binary.Decompress(Binary.FromText("<base64>", BinaryEncoding.Base64), Compression.GZip), and every later step stays as it was.
import { constants, gunzipSync, gzipSync } from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';

export const DEFAULT_MAX_ROWS = 3000;

const unquoteName = (name) => (name.startsWith("'") ? name.slice(1, -1).replace(/''/g, "'") : name);
const unquoteText = (literal) => literal.slice(1, -1).replace(/""/g, '"');
const TEXT_LITERAL = /^"(?:[^"]|"")*"$/;
const QUOTED_IDENTIFIER = /^#"(?:[^"]|"")*"$/;
const excerpt = (text, length = 80) => (text.length > length ? `${text.slice(0, length)}...` : text);

// ---------- the M text of a partition ----------
/** The M text with the inside of string literals and quoted identifiers (#"...") and all comments blanked out (same length): brackets and commas can then be found without being fooled by them. */
function maskM(text) {
  let masked = '';
  let copied = 0;
  const blank = (from, to) => { masked += text.slice(copied, from) + ' '.repeat(to - from); copied = to; };
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '"' || (c === '#' && text[i + 1] === '"')) {
      // The quotes stay, so that a literal is still one token after trimming; only what is between them goes.
      const open = i + (c === '#' ? 2 : 1);
      let close = open;
      while (close < text.length && (text[close] !== '"' || text[close + 1] === '"')) close += text[close] === '"' ? 2 : 1;
      blank(open, close);
      i = Math.min(close + 1, text.length);
    } else if (c === '/' && text[i + 1] === '/') {
      const lineEnd = text.indexOf('\n', i);
      const end = lineEnd < 0 ? text.length : lineEnd;
      blank(i, end);
      i = end;
    } else if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      const end = close < 0 ? text.length : close + 2;
      blank(i, end);
      i = end;
    } else i++;
  }
  return masked + text.slice(copied);
}

const CLOSER = { '(': ')', '[': ']', '{': '}' };
const OPENERS = '([{';
const CLOSERS = ')]}';

// The index of the bracket that closes the one at `open`, in masked text.
function closing(masked, open) {
  const expected = [];
  for (let i = open; i < masked.length; i++) {
    const c = masked[i];
    if (OPENERS.includes(c)) expected.push(CLOSER[c]);
    else if (CLOSERS.includes(c)) {
      if (expected.pop() !== c) break;
      if (!expected.length) return i;
    }
  }
  throw new Error('the brackets of the M query do not match');
}

// The [start, end) ranges of the comma separated parts between two indexes of masked text, at the top level only.
function splitTopLevel(masked, from, to) {
  const ranges = [];
  let depth = 0;
  let start = from;
  for (let i = from; i < to; i++) {
    const c = masked[i];
    if (OPENERS.includes(c)) depth++;
    else if (CLOSERS.includes(c)) depth--;
    else if (c === ',' && depth === 0) { ranges.push([start, i]); start = i + 1; }
  }
  ranges.push([start, to]);
  return ranges;
}

function trimmed(masked, [start, end]) {
  while (start < end && /\s/.test(masked[start])) start++;
  while (end > start && /\s/.test(masked[end - 1])) end--;
  return [start, end];
}

function findCall(masked, name) {
  const found = new RegExp(`(?<![\\w.#])${name.replace(/\./g, '\\.')}\\s*\\(`).exec(masked);
  if (!found) return undefined;
  const open = found.index + found[0].length - 1;
  return { open, close: closing(masked, open) };
}

// The fields of a record literal, [A = 1, B = "x"], as name -> text of the value.
function recordFields(text, masked, [start, end]) {
  if (masked[start] !== '[' || masked[end - 1] !== ']' || closing(masked, start) !== end - 1) throw new Error(`${excerpt(text.slice(start, end))} is not a record`);
  const fields = new Map();
  for (const range of splitTopLevel(masked, start + 1, end - 1)) {
    const [from, to] = trimmed(masked, range);
    if (from === to) continue;
    const field = /^(#"(?:[^"]|"")*"|[A-Za-z_][\w.]*)\s*=\s*([\s\S]*)$/.exec(text.slice(from, to));
    if (!field) throw new Error(`the record field ${excerpt(text.slice(from, to))} is not Name = value`);
    fields.set(field[1].startsWith('#') ? unquoteText(field[1].slice(1)) : field[1], field[2].trim());
  }
  return fields;
}

// Where the first Csv.Document call of the M text is, and the two arguments it can have: the source and the options record.
function locate(m) {
  const masked = maskM(m);
  const call = findCall(masked, 'Csv.Document');
  if (!call) throw new Error('its source is not a Csv.Document(...) call');
  const [first, second, ...extra] = splitTopLevel(masked, call.open + 1, call.close).map((range) => trimmed(masked, range));
  if (extra.length) throw new Error('Csv.Document has positional arguments after the source; only the options record is supported');
  if (first[0] === first[1]) throw new Error('Csv.Document has no source argument');
  if (second && second[0] === second[1]) throw new Error('Csv.Document has an empty second argument');
  return { masked, first, second };
}

/**
 * What the Source step of a partition reads: the first Csv.Document(Web.Contents(address, [RelativePath = "..."]), options) call of its M text.
 * Returns { url, parameter, relativePath, options }: the address is a text literal (url) or the name of a parameter (parameter); relativePath is the
 * RelativePath option of Web.Contents when it has one; options is the text of the second argument of Csv.Document (undefined when it has none).
 */
export function parseSourceM(m) {
  const { masked, first, second } = locate(m);
  const web = /^Web\.Contents\s*\(/.exec(masked.slice(first[0], first[1]));
  if (!web) throw new Error(`Csv.Document does not read Web.Contents(...): ${excerpt(m.slice(first[0], first[1]))}`);
  const open = first[0] + web[0].length - 1;
  if (closing(masked, open) !== first[1] - 1) throw new Error('the source of Csv.Document is more than one Web.Contents(...) call');
  const [address, settings, ...extra] = splitTopLevel(masked, open + 1, first[1] - 1).map((range) => trimmed(masked, range));
  if (extra.length || address[0] === address[1]) throw new Error('Web.Contents needs an address and at most an options record');
  const addressText = m.slice(...address);
  const parsed = {};
  if (TEXT_LITERAL.test(addressText)) parsed.url = unquoteText(addressText);
  else if (QUOTED_IDENTIFIER.test(addressText)) parsed.parameter = unquoteText(addressText.slice(1));
  else if (/^[A-Za-z_][\w.]*$/.test(addressText)) parsed.parameter = addressText;
  else throw new Error(`the address of Web.Contents is neither a text nor a parameter: ${excerpt(addressText)}`);
  if (settings && settings[0] !== settings[1]) {
    const fields = recordFields(m, masked, settings);
    for (const name of ['Query', 'Content']) if (fields.has(name)) throw new Error(`Web.Contents has the option ${name}, which changes the request: the file cannot be fetched from its address alone`);
    if (fields.has('RelativePath')) {
      if (!TEXT_LITERAL.test(fields.get('RelativePath'))) throw new Error(`RelativePath is not a text: ${excerpt(fields.get('RelativePath'))}`);
      parsed.relativePath = unquoteText(fields.get('RelativePath'));
    }
  }
  if (second) {
    recordFields(m, masked, second);
    parsed.options = m.slice(...second);
  }
  return parsed;
}

/** The address of the file a parsed source reads, and its name: the address (or the value of the parameter) with the RelativePath appended the way Web.Contents does. */
export function resolveSource(parsed, parameters = new Map()) {
  const base = parsed.url ?? parameters.get(parsed.parameter);
  if (typeof base !== 'string') throw new Error(`the address is the parameter ${parsed.parameter}, which is not a text parameter of the model`);
  let url = base;
  if (parsed.relativePath !== undefined) {
    const segments = parsed.relativePath.split('/').filter((segment) => segment !== '');
    if (segments.includes('..')) throw new Error(`the RelativePath "${excerpt(parsed.relativePath)}" leaves the folder of the address`);
    url = [base.replace(/\/+$/, ''), ...segments.map(encodeURIComponent)].join('/');
  }
  const file = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() ?? '');
  if (!file) throw new Error(`the address ${excerpt(url)} does not name a file`);
  return { url, file };
}

// ---------- CSV ----------
const LF = 0x0a;
const CR = 0x0d;
const QUOTE = 0x22;
// Encodings in which a byte below 0x80 can be part of a longer character: a CSV in them cannot be cut at line breaks by looking at bytes.
const BYTE_UNSAFE_ENCODINGS = new Set([1200, 1201, 12000, 12001, 65000, 50220, 50221, 50222, 50225, 50227, 50229, 52936]);

/** The CSV dialect a Csv.Document options record asks for: { delimiter, quoted } ("quoted" is false for QuoteStyle.None, where a quote is an ordinary character). */
export function csvDialect(options) {
  const dialect = { delimiter: ',', quoted: true };
  if (!options) return dialect;
  const fields = recordFields(options, maskM(options), [0, options.length]);
  if (fields.has('Delimiter')) {
    const raw = fields.get('Delimiter');
    if (!TEXT_LITERAL.test(raw)) throw new Error(`Delimiter is not a text: ${excerpt(raw)}`);
    const delimiter = unquoteText(raw).replace(/#\((tab|cr|lf)\)/g, (_, name) => ({ tab: '\t', cr: '\r', lf: '\n' })[name]).replace(/#\(([0-9a-f]{4})\)/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (delimiter.length !== 1 || delimiter.charCodeAt(0) > 0x7f || delimiter === '\r' || delimiter === '\n' || delimiter === '"') throw new Error(`the delimiter ${JSON.stringify(delimiter)} is not supported`);
    dialect.delimiter = delimiter;
  }
  if (fields.has('QuoteStyle')) {
    const style = fields.get('QuoteStyle');
    if (!/^QuoteStyle\.(?:None|Csv)$/.test(style)) throw new Error(`QuoteStyle ${excerpt(style)} is not supported`);
    dialect.quoted = style === 'QuoteStyle.Csv';
  }
  if (fields.has('Encoding')) {
    const encoding = fields.get('Encoding');
    if (BYTE_UNSAFE_ENCODINGS.has(Number(encoding)) || /^TextEncoding\.(?:Utf16|Unicode|BigEndianUnicode|Utf32)$/.test(encoding)) throw new Error(`the encoding ${encoding} is not supported: its characters are not made of single bytes`);
  }
  return dialect;
}

const FIELD_START = 0;
const IN_FIELD = 1;
const IN_QUOTES = 2;
const QUOTE_IN_QUOTES = 3;

/**
 * The offset where each record of a CSV file starts (RFC 4180: a line break inside a quoted field does not end the record). A record runs up to the start of the next
 * one, so it includes its own line break; empty lines stay with the record before them, and a file that does not end with a line break has a last record without one.
 */
export function recordStarts(bytes, { delimiter = ',', quoted = true } = {}) {
  const delimiterByte = delimiter.charCodeAt(0);
  const starts = [];
  let state = FIELD_START;
  let inRecord = false;
  // A byte order mark is not part of the first field.
  for (let i = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (state === IN_QUOTES) {
      if (byte === QUOTE) state = QUOTE_IN_QUOTES;
      continue;
    }
    if (byte === LF || byte === CR) {
      state = FIELD_START;
      inRecord = false;
      continue;
    }
    if (!inRecord) {
      starts.push(starts.length ? i : 0);
      inRecord = true;
    }
    if (state === QUOTE_IN_QUOTES) {
      // A quote after a closing quote is a quote of the text; anything else that follows a closing quote is taken as the rest of an unquoted field.
      if (byte === QUOTE) state = IN_QUOTES;
      else state = byte === delimiterByte ? FIELD_START : IN_FIELD;
    } else if (byte === delimiterByte) state = FIELD_START;
    else if (state === FIELD_START && byte === QUOTE && quoted) state = IN_QUOTES;
    else state = IN_FIELD;
  }
  return starts;
}

/** The indexes of `keep` of `total` items, evenly spaced, the first and the last included. */
export function evenlySpaced(total, keep) {
  if (keep >= total) return Array.from({ length: total }, (_, index) => index);
  if (keep < 1) return [];
  if (keep === 1) return [0];
  return Array.from({ length: keep }, (_, index) => Math.round((index * (total - 1)) / (keep - 1)));
}

/**
 * At most `maxRows` data rows of a CSV file. The header (the first record) is always kept. A file with no more data rows than that is returned as it is; otherwise the
 * rows are evenly spaced, so the sample spans the whole file, and each is copied with its own line break. Returns { bytes, totalRows, keptRows, sampled }.
 */
export function sampleCsv(bytes, { maxRows = DEFAULT_MAX_ROWS, delimiter, quoted } = {}) {
  if (!Number.isInteger(maxRows) || maxRows < 1) throw new Error('maxRows must be a whole number of at least 1.');
  const starts = recordStarts(bytes, { delimiter, quoted });
  const totalRows = Math.max(0, starts.length - 1);
  if (totalRows <= maxRows) return { bytes, totalRows, keptRows: totalRows, sampled: false };
  const record = (index) => bytes.subarray(starts[index], starts[index + 1] ?? bytes.length);
  const kept = [record(0), ...evenlySpaced(totalRows, maxRows).map((row) => record(row + 1))];
  return { bytes: Buffer.concat(kept), totalRows, keptRows: maxRows, sampled: true };
}

// ---------- embedding ----------
export const gzipBase64 = (bytes) => gzipSync(bytes, { level: constants.Z_BEST_COMPRESSION }).toString('base64');
const embeddedSource = (bytes) => `Binary.Decompress(Binary.FromText("${gzipBase64(bytes)}", BinaryEncoding.Base64), Compression.GZip)`;
const EMBEDDED = /^Binary\.Decompress\(\s*Binary\.FromText\(\s*"([A-Za-z0-9+/=]*)"\s*,\s*BinaryEncoding\.Base64\s*\)\s*,\s*Compression\.GZip\s*\)$/;

const CONNECTORS = /(?<![\w.#])((?:Web|File|Folder|Sql|Odbc|OleDb|Oracle|PostgreSQL|MySQL|AzureStorage|Lakehouse|Warehouse|SharePoint|OData|AnalysisServices|Snowflake|GoogleBigQuery|Databricks|Salesforce|Teradata|SapHana|Exchange|ActiveDirectory|AzureDataExplorer|Kusto|CosmosDb|Dataverse|CommonDataService)\.\w+)\s*\(/g;
const connectorCalls = (masked) => [...new Set([...masked.matchAll(CONNECTORS)].map((match) => match[1]))];

/** The M text with the source of its first Csv.Document call (a Web.Contents call) replaced by the given bytes, embedded. Everything else is kept as it was. */
export function rewriteSourceM(m, bytes) {
  parseSourceM(m);
  const { first } = locate(m);
  const rewritten = m.slice(0, first[0]) + embeddedSource(bytes) + m.slice(first[1]);
  const left = connectorCalls(maskM(rewritten));
  if (left.length) throw new Error(`the query still calls ${left.join(', ')}, so it would still need a data source`);
  return rewritten;
}

/** The bytes embedded in the first Csv.Document call of an M text by rewriteSourceM, or undefined when its source is something else. */
export function extractEmbedded(m) {
  let located;
  try { located = locate(m); } catch { return undefined; }
  const found = EMBEDDED.exec(m.slice(...located.first));
  return found ? gunzipSync(Buffer.from(found[1], 'base64')) : undefined;
}

// The M text with the source of its first Csv.Document call replaced by a marker, so that two texts can be compared apart from their source.
function maskSource(m) {
  try {
    const { first } = locate(m);
    return `${m.slice(0, first[0])}<source>${m.slice(first[1])}`;
  } catch {
    return m;
  }
}

// ---------- the parts of a definition ----------
// A part is { path, payload, payloadType: 'InlineBase64' }, as Fabric returns and accepts it.
export const partText = (part) => Buffer.from(part.payload, 'base64').toString('utf8');
export const makePart = (path, text) => ({ path, payload: Buffer.from(text, 'utf8').toString('base64'), payloadType: 'InlineBase64' });
const TABLE_PART = /^definition\/tables\/[^/]+\.tmdl$/;
const KINDS_WITHOUT_EXTERNAL_DATA = new Set(['m', 'calculated', 'calculationGroup', 'none']);

function lineRanges(text) {
  const lines = [];
  for (let start = 0; start < text.length;) {
    const lineFeed = text.indexOf('\n', start);
    let end = lineFeed < 0 ? text.length : lineFeed;
    const next = lineFeed < 0 ? text.length : lineFeed + 1;
    if (end > start && text[end - 1] === '\r') end--;
    lines.push({ start, end, text: text.slice(start, end) });
    start = next;
  }
  return lines;
}

const depthOf = (line) => /^\t*/.exec(line)[0].length;

// Where the expression of a `source =` line is: the text after the "=", then the lines indented deeper than that line.
function expressionRange(lines, at, depth, rest) {
  let first;
  let last = at;
  for (let k = at + 1; k < lines.length; k++) {
    if (!lines[k].text.trim()) continue;
    if (depthOf(lines[k].text) <= depth) break;
    first ??= k;
    last = k;
  }
  const inline = rest.trim();
  if (!inline && first === undefined) return undefined;
  const start = inline ? lines[at].start + (lines[at].text.length - rest.length) + (rest.length - rest.trimStart().length) : lines[first].start;
  return { start, end: lines[last].start + lines[last].text.trimEnd().length };
}

/** The table named by a table file of a TMDL definition. */
export function tableName(tmdl) {
  const head = /^table\s+('(?:[^']|'')+'|\S+)/m.exec(tmdl);
  if (!head) throw new Error('the part is not a table file');
  return unquoteName(head[1]);
}

/** The partitions of a table file: { name, kind, mode, source: { start, end } } where source is where the text of its expression is in the file. */
export function tmdlPartitions(text) {
  const lines = lineRanges(text);
  const partitions = [];
  for (let n = 0; n < lines.length; n++) {
    const head = /^(\t+)partition\s+('(?:[^']|'')+'|\S+)\s*=\s*(\w+)\s*$/.exec(lines[n].text);
    if (!head) continue;
    const depth = head[1].length;
    const partition = { name: unquoteName(head[2]), kind: head[3] };
    for (let m = n + 1; m < lines.length; m++) {
      const line = lines[m].text;
      if (!line.trim()) continue;
      if (depthOf(line) <= depth) break;
      if (depthOf(line) !== depth + 1) continue;
      const mode = /^\t+mode:\s*(\w+)/.exec(line);
      if (mode) partition.mode = mode[1];
      const source = /^\t+source\s*=(.*)$/.exec(line);
      if (source) partition.source = expressionRange(lines, m, depth + 1, source[1]);
    }
    partitions.push(partition);
  }
  return partitions;
}

/** The text parameters of the model (expression Name = "text" meta [...]) as name -> value. */
function textParameters(parts) {
  const parameters = new Map();
  const file = parts.find((part) => part.path === 'definition/expressions.tmdl');
  if (!file) return parameters;
  for (const match of partText(file).matchAll(/^expression\s+('(?:[^']|'')+'|[^\s=]+)\s*=\s*("(?:[^"]|"")*")/gm)) parameters.set(unquoteName(match[1]), unquoteText(match[2]));
  return parameters;
}

/**
 * Every partition of every table of a definition, in file order: { table, partition, path, kind } and, for an M partition, the file it reads:
 * { url, file, options } (options: the text of the options record of Csv.Document). It throws, naming the table, for an M partition that is not Csv.Document over Web.Contents.
 */
export function listSources(parts) {
  const parameters = textParameters(parts);
  const sources = [];
  for (const part of parts.filter((candidate) => TABLE_PART.test(candidate.path))) {
    const text = partText(part);
    const table = tableName(text);
    for (const partition of tmdlPartitions(text)) {
      const entry = { table, partition: partition.name, path: part.path, kind: partition.kind };
      if (partition.kind === 'm') {
        try {
          if (!partition.source) throw new Error('it has no source');
          const parsed = parseSourceM(text.slice(partition.source.start, partition.source.end));
          Object.assign(entry, resolveSource(parsed, parameters), { options: parsed.options });
        } catch (error) {
          throw new Error(`Table ${table}, partition ${partition.name}: ${error.message}`);
        }
      }
      sources.push(entry);
    }
  }
  return sources;
}

// A part that still calls a data source function would need a connection and credentials again.
export function assertSelfContained(parts) {
  const problems = [];
  const look = (where, masked) => { for (const call of connectorCalls(masked)) problems.push(`${where}: ${call}`); };
  for (const part of parts) {
    if (part.path === 'definition/expressions.tmdl') look(part.path, maskM(partText(part)));
    else if (TABLE_PART.test(part.path)) {
      const text = partText(part);
      for (const partition of tmdlPartitions(text)) if (partition.kind === 'm' && partition.source) look(`${part.path} (${partition.name})`, maskM(text.slice(partition.source.start, partition.source.end)));
    }
  }
  if (problems.length) throw new Error(`The definition still reads data from outside the model: ${problems.join('; ')}`);
}

function renamePlatform(text, displayName) {
  const renamed = text.replace(/("displayName"\s*:\s*)"(?:[^"\\]|\\.)*"/, (_, key) => `${key}${JSON.stringify(displayName)}`);
  if (JSON.parse(renamed).metadata?.displayName !== displayName) throw new Error('.platform has no metadata.displayName to rename');
  return renamed;
}

/**
 * The parts of a definition with the Source step of every M partition replaced by the sample of its table, so the model needs no data source. samples maps a table
 * name to the sampled bytes (a Map, or an object). Nothing else changes, except the displayName of .platform when `displayName` is given. Calculated partitions are left as
 * they are; a partition that reads data from outside the model in another way (DirectQuery, Direct Lake, incremental refresh) is refused, and so is a table without a sample.
 */
export function rewriteParts(parts, samples, { displayName } = {}) {
  const byTable = samples instanceof Map ? samples : new Map(Object.entries(samples));
  const used = new Set();
  const rewritten = parts.map((part) => {
    if (part.path === '.platform' && displayName !== undefined) return makePart(part.path, renamePlatform(partText(part), displayName));
    if (!TABLE_PART.test(part.path)) return part;
    const text = partText(part);
    const table = tableName(text);
    const partitions = tmdlPartitions(text);
    for (const partition of partitions) {
      if (!KINDS_WITHOUT_EXTERNAL_DATA.has(partition.kind)) throw new Error(`Table ${table}, partition ${partition.name}: its type (${partition.kind}) reads data that is not in the definition`);
    }
    const imports = partitions.filter((partition) => partition.kind === 'm');
    if (!imports.length) return part;
    if (imports.length > 1) throw new Error(`Table ${table} has ${imports.length} import partitions; one sample per table cannot fill them`);
    const sample = byTable.get(table);
    if (!sample) throw new Error(`No sample was given for the table ${table}.`);
    used.add(table);
    const { source } = imports[0];
    if (!source) throw new Error(`Table ${table}, partition ${imports[0].name}: it has no source`);
    return makePart(part.path, text.slice(0, source.start) + rewriteSourceM(text.slice(source.start, source.end), sample) + text.slice(source.end));
  });
  const unused = [...byTable.keys()].filter((table) => !used.has(table));
  if (unused.length) throw new Error(`Samples were given for tables without an import partition: ${unused.join(', ')}`);
  assertSelfContained(rewritten);
  return rewritten;
}

// A table file with the source of each of its M partitions replaced by a marker.
function maskTable(text) {
  let masked = text;
  for (const partition of tmdlPartitions(text).filter((candidate) => candidate.kind === 'm' && candidate.source).reverse()) {
    const { start, end } = partition.source;
    masked = masked.slice(0, start) + maskSource(text.slice(start, end)) + masked.slice(end);
  }
  return masked;
}

function firstDifference(expected, actual) {
  const left = expected.split('\n');
  const right = actual.split('\n');
  const line = left.findIndex((text, index) => text !== right[index]);
  const at = line < 0 ? left.length : line;
  return { line: at + 1, expected: excerpt(left[at] ?? '(end of part)', 120), actual: excerpt(right[at] ?? '(end of part)', 120) };
}

const withoutKey = (json, ...keys) => {
  const copy = structuredClone(json);
  let target = copy;
  for (const key of keys.slice(0, -1)) target = target?.[key];
  if (target && typeof target === 'object') delete target[keys.at(-1)];
  return copy;
};

/**
 * Compares the parts of the definition a copy was made from (`expected`) with the parts the service returns for the copy (`actual`), part by part. Three differences are
 * expected and reported as such: the source of the M partitions, the displayName of .platform, and the version of definition.pbism. Anything else is a difference
 * that should not be there. Returns { ok, identical, expectedChanges: [{ path, change }], changed: [{ path, line, expected, actual }], missing, extra }.
 */
export function compareDefinitions(expected, actual) {
  const returned = new Map(actual.map((part) => [part.path, part]));
  const report = { ok: false, identical: [], expectedChanges: [], changed: [], missing: [], extra: [] };
  for (const part of expected) {
    const other = returned.get(part.path);
    if (!other) { report.missing.push(part.path); continue; }
    returned.delete(part.path);
    if (Buffer.from(part.payload, 'base64').equals(Buffer.from(other.payload, 'base64'))) { report.identical.push(part.path); continue; }
    const before = partText(part);
    const after = partText(other);
    let change;
    try {
      if (part.path === '.platform' && isDeepStrictEqual(withoutKey(JSON.parse(before), 'metadata', 'displayName'), withoutKey(JSON.parse(after), 'metadata', 'displayName'))) change = 'displayName';
      else if (part.path === 'definition.pbism' && isDeepStrictEqual(withoutKey(JSON.parse(before), 'version'), withoutKey(JSON.parse(after), 'version'))) change = 'version';
    } catch { /* not JSON: it is a difference */ }
    if (!change && TABLE_PART.test(part.path) && maskTable(before) === maskTable(after)) change = 'partition source';
    if (change) report.expectedChanges.push({ path: part.path, change });
    else report.changed.push({ path: part.path, ...firstDifference(before, after) });
  }
  report.extra = [...returned.keys()];
  report.ok = !report.missing.length && !report.extra.length && !report.changed.length;
  return report;
}

// ---------- DAX and the model ----------
export const daxText = (text) => `"${String(text).replace(/"/g, '""')}"`;
export const daxTable = (name) => `'${String(name).replace(/'/g, "''")}'`;
export const daxMeasure = (name) => `[${String(name).replace(/\]/g, ']]')}]`;

/** The names of the measures a table file declares. */
export function measureNames(tmdl) {
  return [...tmdl.matchAll(/^\tmeasure\s+('(?:[^']|'')+'|[^\s=]+)\s*(?:=|$)/gm)].map((match) => unquoteName(match[1]));
}

// ---------- what the script may write ----------
const GUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * Throws for any request that changes something, or asks the service to do work (getDefinition, refreshes and executeQueries are POSTs), unless it is one of the few the
 * script makes, and inside the one workspace it was given: creating, updating, reading and deleting a semantic model, refreshing it, and running a DAX query on it.
 * Nothing about connections, gateways, data sources, capacities or other workspaces is allowed. Reads (GET) are not restricted.
 */
export function assertAllowedWrite(method, url, workspaceId) {
  const verb = String(method).toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') return;
  const target = new URL(url);
  const workspace = String(workspaceId).toLowerCase();
  const path = target.pathname.toLowerCase().replace(/\/+$/, '');
  const allowed = [
    ['api.fabric.microsoft.com', 'POST', `/v1/workspaces/${workspace}/semanticmodels`],
    ['api.fabric.microsoft.com', 'POST', `/v1/workspaces/${workspace}/semanticmodels/${GUID}/(?:getdefinition|updatedefinition)`],
    ['api.fabric.microsoft.com', 'DELETE', `/v1/workspaces/${workspace}/semanticmodels/${GUID}`],
    ['api.powerbi.com', 'POST', `/v1.0/myorg/groups/${workspace}/datasets/${GUID}/(?:refreshes|executequeries)`],
  ];
  if (/^[0-9a-f-]{36}$/.test(workspace) && target.protocol === 'https:' && allowed.some(([host, allowedVerb, pattern]) => target.hostname === host && verb === allowedVerb && new RegExp(`^${pattern}$`).test(path))) return;
  throw new Error(`Refused: ${verb} ${target.hostname}${target.pathname} is not a change this script makes inside the workspace ${workspaceId}.`);
}
