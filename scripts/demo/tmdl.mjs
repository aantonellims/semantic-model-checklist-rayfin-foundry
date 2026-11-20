// Emits the files of a semantic model definition (TMDL, plus the Copilot/ parts of Prep data for AI) from a small description of the model, and embeds the data of every
// table in its Import partition: Binary.Decompress(Binary.FromText(<base64 of gzip of the CSV>)), so that the model needs no data source and no credentials.
//
// ModelSpec = { key, name, description?, qnaEnabled, discourageImplicitMeasures?, autoDateTimeOff?, tables: [TableSpec], relationships: [RelSpec], prep?: PrepSpec }
// TableSpec = { name, description?, dataCategory?, aiHidden?, synonyms?, rows, columns: [ColumnSpec], measures?: [MeasureSpec] }
// ColumnSpec = { name, type: 'text' | 'int' | 'decimal' | 'number' | 'date' | 'bool', value(row), scale?, description?, hidden?, aiHidden?, key?, label?, summarize?, format?, sortBy?,
//                synonyms?, index?, calculated? (a DAX expression: the column is not in the data) }
// MeasureSpec = { name, expression, format?, folder?, description?, synonyms?, hidden?, aiHidden? }
// RelSpec = { from: [table, column], to: [table, column], active?: boolean, bothDirections?: boolean, manyToMany?: boolean }
// PrepSpec = { instructions, examplePrompts, indexingEnabled?, hiddenDependencies? (the hidden columns that visible measures read on purpose, written Table[Column]) }
import { constants, gzipSync } from 'node:zlib';
import { hashedGuid, toCsv } from './data.mjs';

const TYPES = {
  text: { tmdl: 'string', m: 'type text' },
  int: { tmdl: 'int64', m: 'Int64.Type' },
  decimal: { tmdl: 'decimal', m: 'Currency.Type' },
  number: { tmdl: 'double', m: 'type number' },
  date: { tmdl: 'dateTime', m: 'type date' },
  bool: { tmdl: 'boolean', m: 'type logical' },
};
const NUMERIC = new Set(['int', 'decimal', 'number']);
const DEFAULT_FORMAT = { int: '0', decimal: '#,0.00', number: '#,0.00', date: 'yyyy-MM-dd' };
const CHUNK = 8000;
const SCHEMA_BASE = 'https://developer.microsoft.com/json-schemas/fabric';

/** A TMDL (and DAX) name: bare when it is a plain identifier, otherwise in single quotes with a quote doubled. */
export const quoteName = (name) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`);
const mString = (text) => `"${String(text).replace(/"/g, '""')}"`;
/** The lineage tag of an object: stable for the same model and path, so that the AI data schema keeps pointing at the same objects when the model is rebuilt. */
export const tagOf = (modelKey, ...path) => hashedGuid(`${modelKey}|${path.join('|')}`);

const documentation = (text, indent) => (text ? String(text).split('\n').map((line) => `${indent}/// ${line}`.trimEnd()) : []);
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

// ---------- the data of a table, embedded in its partition ----------
export function dataColumns(table) {
  return table.columns.filter((column) => !column.calculated);
}

export function embeddedPartition(table) {
  const columns = dataColumns(table);
  const csv = toCsv(columns, table.rows);
  const packed = gzipSync(csv, { level: constants.Z_BEST_COMPRESSION }).toString('base64');
  const chunks = packed.match(new RegExp(`.{1,${CHUNK}}`, 'g')) ?? [''];
  const types = columns.map((column) => `{${mString(column.name)}, ${TYPES[column.type].m}}`).join(', ');
  const source = [
    'let',
    '    Source = Csv.Document(',
    '        Binary.Decompress(',
    '            Binary.FromText(',
    '                Text.Combine({',
    ...chunks.map((chunk, index) => `                    "${chunk}"${index < chunks.length - 1 ? ',' : ''}`),
    '                }),',
    '                BinaryEncoding.Base64',
    '            ),',
    '            Compression.GZip',
    '        ),',
    `        [Delimiter = ",", Columns = ${columns.length}, Encoding = 65001, QuoteStyle = QuoteStyle.Csv]`,
    '    ),',
    '    #"Promoted Headers" = Table.PromoteHeaders(Source, [PromoteAllScalars = true]),',
    `    #"Changed Type" = Table.TransformColumnTypes(#"Promoted Headers", {${types}}, "en-US")`,
    'in',
    '    #"Changed Type"',
  ].join('\n');
  return { csv, source, csvBytes: csv.length, packedBytes: Buffer.byteLength(packed), chunks: chunks.length };
}

// ---------- TMDL ----------
function emitColumn(modelKey, table, column) {
  const type = TYPES[column.type];
  const lines = [...documentation(column.description, '\t')];
  if (column.calculated) lines.push(`\tcolumn ${quoteName(column.name)} = ${column.calculated}`, `\t\tdataType: ${type.tmdl}`, '\t\tisDataTypeInferred');
  else lines.push(`\tcolumn ${quoteName(column.name)}`, `\t\tdataType: ${type.tmdl}`);
  if (column.hidden) lines.push('\t\tisHidden');
  if (column.key) lines.push('\t\tisUnique', '\t\tisKey', '\t\tisNullable: false');
  if (column.label) lines.push('\t\tisDefaultLabel');
  const format = column.format ?? DEFAULT_FORMAT[column.type];
  if (format) lines.push(`\t\tformatString: ${format}`);
  lines.push(`\t\tlineageTag: ${tagOf(modelKey, 'column', table.name, column.name)}`);
  lines.push(`\t\tsummarizeBy: ${column.summarize ?? (NUMERIC.has(column.type) ? 'sum' : 'none')}`);
  if (column.sortBy) lines.push(`\t\tsortByColumn: ${quoteName(column.sortBy)}`);
  if (!column.calculated) lines.push(`\t\tsourceColumn: ${column.name}`);
  if (column.type === 'date') lines.push('', '\t\tannotation UnderlyingDateTimeDataType = Date');
  lines.push('');
  return lines;
}

function emitMeasure(modelKey, table, measure) {
  const lines = [...documentation(measure.description, '\t')];
  const expression = measure.expression.trim();
  if (expression.includes('\n')) {
    lines.push(`\tmeasure ${quoteName(measure.name)} =`, ...expression.split('\n').map((line) => `\t\t\t${line}`.trimEnd()));
  } else lines.push(`\tmeasure ${quoteName(measure.name)} = ${expression}`);
  if (measure.format) lines.push(`\t\tformatString: ${measure.format}`);
  if (measure.hidden) lines.push('\t\tisHidden');
  if (measure.folder) lines.push(`\t\tdisplayFolder: ${measure.folder}`);
  lines.push(`\t\tlineageTag: ${tagOf(modelKey, 'measure', table.name, measure.name)}`, '');
  return lines;
}

function emitTable(modelKey, table, partition) {
  const lines = [...documentation(table.description, ''), `table ${quoteName(table.name)}`];
  if (table.dataCategory) lines.push(`\tdataCategory: ${table.dataCategory}`);
  lines.push(`\tlineageTag: ${tagOf(modelKey, 'table', table.name)}`, '');
  for (const column of table.columns) lines.push(...emitColumn(modelKey, table, column));
  for (const measure of table.measures ?? []) lines.push(...emitMeasure(modelKey, table, measure));
  lines.push(`\tpartition ${quoteName(table.name)} = m`, '\t\tmode: import', '\t\tsource =', ...partition.source.split('\n').map((line) => `\t\t\t\t${line}`.trimEnd()), '', '\tannotation PBI_ResultType = Table', '');
  return lines.join('\n');
}

export const relationshipName = (relationship) => `${relationship.from[0]}_${relationship.from[1]}_${relationship.to[0]}_${relationship.to[1]}`.replace(/\W+/g, '');

function emitRelationships(relationships) {
  const lines = [];
  for (const relationship of relationships) {
    lines.push(`relationship ${relationshipName(relationship)}`);
    if (relationship.active === false) lines.push('\tisActive: false');
    if (relationship.bothDirections) lines.push('\tcrossFilteringBehavior: bothDirections');
    if (relationship.manyToMany) lines.push('\tfromCardinality: many', '\ttoCardinality: many');
    lines.push(`\tfromColumn: ${quoteName(relationship.from[0])}.${quoteName(relationship.from[1])}`, `\ttoColumn: ${quoteName(relationship.to[0])}.${quoteName(relationship.to[1])}`, '');
  }
  return lines.join('\n');
}

function emitModel(spec) {
  const lines = [...documentation(spec.description, ''), 'model Model', '\tculture: en-US', '\tdefaultPowerBIDataSourceVersion: powerBI_V3'];
  if (spec.discourageImplicitMeasures) lines.push('\tdiscourageImplicitMeasures');
  lines.push('\tsourceQueryCulture: en-US', '\tdataAccessOptions', '\t\tlegacyRedirects', '\t\treturnErrorValuesAsNull', '');
  if (spec.autoDateTimeOff) lines.push('annotation __PBI_TimeIntelligenceEnabled = 0', '');
  lines.push(`annotation PBI_QueryOrder = ${JSON.stringify(spec.tables.map((table) => table.name))}`, '');
  if (spec.prep) lines.push('annotation PBI_ProTooling = ["CopilotTooling_PrepDataForAI", "DaxQueryView_Desktop", "TMDLView_Desktop", "WebModelingEdit"]', '');
  for (const table of spec.tables) lines.push(`ref table ${quoteName(table.name)}`);
  lines.push('', 'ref cultureInfo en-US', '');
  return lines.join('\n');
}

/** The AI data schema (Copilot/schema.json): which tables, columns and measures the AI may use, with their synonyms. The id of every object is its lineage tag. */
export function copilotSchema(spec) {
  const visibility = (object) => (object.hidden || object.aiHidden ? 'Hidden' : 'Visible');
  return {
    $schema: `${SCHEMA_BASE}/item/semanticModel/copilot/schema/1.0.0/schema.json`,
    tables: spec.tables.map((table) => ({
      id: tagOf(spec.key, 'table', table.name),
      name: table.name,
      visibility: table.aiHidden ? 'Hidden' : 'Visible',
      columns: table.columns.map((column) => ({
        id: tagOf(spec.key, 'column', table.name, column.name),
        name: column.name,
        visibility: visibility(column),
        ...((column.index ?? (column.type === 'text' ? (visibility(column) === 'Hidden' ? 'None' : 'All') : undefined)) ? { index: column.index ?? (visibility(column) === 'Hidden' ? 'None' : 'All') } : {}),
        synonyms: column.synonyms ?? [],
      })),
      measures: (table.measures ?? []).map((measure) => ({
        id: tagOf(spec.key, 'measure', table.name, measure.name), name: measure.name, visibility: visibility(measure), synonyms: measure.synonyms ?? [],
      })),
      hierarchies: [],
      synonyms: table.synonyms ?? [],
    })),
  };
}

/** Everything a model needs: the parts as { path, text }, the schema, and the sizes of what was embedded. */
export function buildDefinition(spec) {
  const parts = [];
  const add = (path, text) => parts.push({ path, text });
  const stats = [];
  add('.platform', json({
    $schema: `${SCHEMA_BASE}/gitIntegration/platformProperties/2.0.0/schema.json`,
    metadata: { type: 'SemanticModel', displayName: spec.name },
    config: { version: '2.0', logicalId: '00000000-0000-0000-0000-000000000000' },
  }));
  add('definition.pbism', json({ $schema: `${SCHEMA_BASE}/item/semanticModel/definitionProperties/1.0.0/schema.json`, version: '6.0', settings: { qnaEnabled: spec.qnaEnabled } }));
  add('.pbi/editorSettings.json', json({
    $schema: `${SCHEMA_BASE}/item/semanticModel/editorSettings/1.0.0/schema.json`,
    autodetectRelationships: true, parallelQueryLoading: true, typeDetectionEnabled: true, relationshipImportEnabled: true, shouldNotifyUserOfNameConflictResolution: true,
  }));
  add('definition/database.tmdl', 'database\n\tcompatibilityLevel: 1606\n\n');
  add('definition/model.tmdl', emitModel(spec));
  add('definition/relationships.tmdl', emitRelationships(spec.relationships));
  add('definition/cultures/en-US.tmdl', 'cultureInfo en-US\n');
  for (const table of spec.tables) {
    const partition = embeddedPartition(table);
    add(`definition/tables/${table.name}.tmdl`, emitTable(spec.key, table, partition));
    stats.push({ table: table.name, rows: table.rows.length, columns: dataColumns(table).length, csvBytes: partition.csvBytes, packedBytes: partition.packedBytes, chunks: partition.chunks });
  }
  let schema;
  if (spec.prep) {
    schema = copilotSchema(spec);
    add('Copilot/settings.json', json({ $schema: `${SCHEMA_BASE}/item/semanticModel/copilot/settings/1.0.0/schema.json`, indexingEnabled: spec.prep.indexingEnabled ?? true }));
    add('Copilot/version.json', json({ $schema: `${SCHEMA_BASE}/item/version/1.0.0/schema.json`, version: '1.0.0' }));
    add('Copilot/examplePrompts.json', json({ $schema: `${SCHEMA_BASE}/item/semanticModel/copilot/examplePrompts/1.0.0/schema.json`, prompts: spec.prep.examplePrompts }));
    add('Copilot/schema.json', json(schema));
    add('Copilot/Instructions/instructions.md', `${spec.prep.instructions.trim()}\n`);
    add('Copilot/Instructions/version.json', json({ $schema: `${SCHEMA_BASE}/item/version/1.0.0/schema.json`, version: '1.0.0' }));
  }
  return { parts, schema, stats };
}

/** The parts as the Fabric REST API takes them. */
export const toApiParts = (parts) => parts.map((part) => ({ path: part.path, payload: Buffer.from(part.text, 'utf8').toString('base64'), payloadType: 'InlineBase64' }));
