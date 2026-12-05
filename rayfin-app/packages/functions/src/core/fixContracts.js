import { CHANGE_KINDS, classifyChange, classifyOps, replayOps } from './changeSet.js';

/**
 * What a change to the model definition has to do to count as a fix of a checklist item. The check decides it, never the agent that proposes:
 * a comment on a table is a fix of "Add descriptions" and no fix of "Use a star schema".
 *
 * `resolves`   kinds of change (the kinds of changeSet.js) that resolve the check. A proposal needs at least one of them.
 * `alongside`  kinds the change may need on the way, for example the DAX that has to follow a rename. Any other kind is off topic for the check.
 * `limits`     what a proposal of this check leaves undone, shown with it.
 * `cannot`     what no edit of the definition can do for this check, shown when nothing acceptable can be proposed.
 *
 * An item without an entry cannot be fixed by an edit of the definition at all: the app never offers to propose one for it.
 * @typedef {{ intent: string, resolves: readonly string[], alongside: readonly string[], limits: string, limitsFor: string, cannot: string }} FixContract
 */

/** @returns {FixContract} `limitsFor` names the kind of change the limits are about: they are then shown only for a proposal that makes it. */
const contract = (intent, resolves, { alongside = [], limits = '', limitsFor = '', cannot = '' } = {}) => Object.freeze({
  intent, resolves: Object.freeze([...resolves]), alongside: Object.freeze([...alongside]), limits, limitsFor, cannot,
});

/** A DAX fix may correct the description of the measure it changes: after the change, Copilot reads the description, never the old formula. */
const DAX_ONLY = (intent, extra = {}) => contract(intent, ['dax'], { alongside: ['description'], ...extra });

/** @type {Readonly<Record<string, FixContract>>} */
export const FIX_CONTRACTS = Object.freeze({
  i01: contract('how the facts connect to the dimensions (relationships and key columns)', ['relationship', 'key', 'newMeasure'], {
    alongside: ['hidden'],
    cannot: 'Flattening a snowflake, merging or splitting tables, un-pivoting columns or changing a source needs Power Query or the data source, so the app does not propose it. A description does not change the schema.',
  }),
  i02: contract('model hygiene that the Best Practice Analyzer flags and no other check covers (format strings, hidden keys, display folders, data categories, sort-by columns)',
    ['formatString', 'hidden', 'displayFolder', 'dataCategory', 'key', 'sortByColumn'], {
      cannot: 'Names, descriptions, data types, default summarization, row labels, relationships and DAX have a check of their own and are proposed there.',
    }),
  i05: contract('columns stored with the wrong data type', ['dataType'], {
    alongside: ['summarizeBy', 'formatString', 'dataCategory', 'sortByColumn'],
    limits: 'The app changes the type in the model only. When the source returns another type, the refresh can fail until the Power Query step matches: check it in Power BI Desktop.',
  }),
  i06: contract('columns and tables the model does not need', ['hidden'], {
    limits: 'Hiding keeps the data in the model. Removing a column or a table needs Power Query or Power BI Desktop, which this app never does.',
    cannot: 'Removing columns or tables is never done by the app.',
  }),
  i08: contract('business-friendly names', ['rename'], {
    alongside: ['dax', 'sortByColumn', 'relationship', 'hierarchy'],
    limits: 'The app updates every reference inside the model. Reports and queries that use the old names can still break.',
  }),
  i09: contract('descriptions of tables, columns and measures', ['description']),
  i11: contract('row labels on dimension tables', ['defaultLabel'], { alongside: ['key'] }),
  i12: contract('explicit measures instead of implicit sums', ['newMeasure'], { alongside: ['hidden', 'summarizeBy', 'formatString', 'displayFolder', 'description'] }),
  i13: contract('the default summarization of numeric columns', ['summarizeBy']),
  i14: contract('report-level measures that belong in the model', ['newMeasure'], {
    alongside: ['formatString', 'displayFolder', 'description'],
    limits: 'The report keeps its own copy of the measure until someone rebinds the report to the model measure and deletes the copy in Power BI.',
  }),
  i15: contract('duplicate or overlapping measures', ['hidden', 'rename', 'description'], {
    alongside: ['dax'],
    limits: 'Hiding or renaming does not delete a duplicate: removing it is never done by the app.',
  }),
  i28: contract('the fields that verified answers need being visible', ['hidden']),
  i57: contract('measures that return wrong or empty results', ['dax', 'newMeasure'], { alongside: ['description'] }),
  i58: DAX_ONLY('FILTER over entire tables inside measures'),
  i59: DAX_ONLY('repeated calculations that need variables'),
  i60: DAX_ONLY('divisions that can fail on zero or blank'),
  i61: DAX_ONLY('IFERROR and ISERROR in measures'),
  i62: contract('expensive iterator patterns', ['dax', 'newMeasure'], { alongside: ['description'] }),
  i63: DAX_ONLY('how columns and measures are referenced in DAX'),
  i64: DAX_ONLY('IF(HASONEVALUE(...)) patterns that SELECTEDVALUE replaces'),
  i65: contract('time intelligence: the Date table and the functions built on it', ['dataCategory', 'key', 'dax'], { alongside: ['relationship'] }),
  i66: contract('calculated columns that should be measures or source columns', ['newMeasure', 'dax'], {
    limits: 'The calculated column itself stays in the model: removing it needs Power Query or Power BI Desktop, which this app never does.',
  }),
  i67: DAX_ONLY('zero or text returned instead of BLANK, and hard-coded numbers'),
  i68: DAX_ONLY('query patterns such as SUMMARIZE with extension columns, FILTER with CONTAINS and LOOKUPVALUE'),
  i69: contract('totals and subtotals that change when a measure is sliced', ['dax', 'hidden'], {
    alongside: ['description'],
    limits: 'Hiding a calendar column of a fact table takes it out of the field list, not out of an AI data schema that is already set up: deselect it in Prep data for AI as well.',
    limitsFor: 'hidden',
  }),
  i72: contract('measures that questions can reuse without guessing', ['description', 'rename', 'newMeasure']),
  i73: contract('results that differ between two ways of calculating them', ['dax', 'relationship'], { alongside: ['description'] }),
  i74: DAX_ONLY('slow DAX patterns'),
  i75: contract('questions the model answers badly because a measure, a name or a description is missing', ['newMeasure', 'rename', 'description']),
  i76: contract('questions that get different answers depending on how they are worded', ['description', 'rename']),
  i77: contract('business terms and filter values that do not resolve', ['description']),
});

/** Raise it when the rules above change in a way that makes a proposal made under the older rules worth making again: those proposals are then shown as out of date. */
export const FIX_RULES_VERSION = 5;

/** Plain words for a kind of change, for the places where a person reads what a check accepts. */
export const KIND_WORDS = Object.freeze({
  description: 'descriptions', hidden: 'showing or hiding fields', rename: 'names', dax: 'DAX expressions', newMeasure: 'new measures',
  summarizeBy: 'default summarization', formatString: 'format strings', displayFolder: 'display folders', dataCategory: 'data categories',
  defaultLabel: 'row labels', dataType: 'data types', sortByColumn: 'sort-by columns', key: 'key columns', relationship: 'relationships',
  hierarchy: 'hierarchies', newColumn: 'new columns', annotation: 'annotations', syncMarker: 'markers that keep a change across a schema sync', other: 'other metadata',
});

/** Spacing and line breaks change nothing, and a sync marker only keeps the change it goes with: they never make a change off topic, and never count as a fix either. */
const NEUTRAL = new Set(['formatting', 'none', 'syncMarker']);

/** The longest title a check is shown with: every title of the checklist fits (the longest is about 260 characters), as on the Review page. */
const TITLE_MAX = 300;

/** The text of a checklist item without the warning sign that marks a critical one; a text longer than a title can be is cut at a word, with an ellipsis. */
export const plainTitle = (text) => {
  const title = String(text ?? '').replace(/^(?:\s|\u26A0\uFE0F?|\u{1F6AB})+/u, '').trim();
  if (title.length <= TITLE_MAX) return title;
  const cut = title.slice(0, TITLE_MAX - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), TITLE_MAX / 2)).replace(/[\s,;:(]+$/u, '')}…`;
};

export const contractOf = (itemId) => FIX_CONTRACTS[itemId];
export const canFixInDefinition = (itemId) => Object.hasOwn(FIX_CONTRACTS, itemId);

const unique = (values) => [...new Set(values)];
const joined = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);
export const wordsOf = (kinds) => joined(unique(kinds).map((kind) => KIND_WORDS[kind] ?? kind));
const named = (changes) => {
  const objects = unique(changes.map((change) => change.object));
  return `${objects.slice(0, 3).join(', ')}${objects.length > 3 ? ` and ${objects.length - 3} more` : ''}`;
};
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/**
 * Whether the changes between two versions of a definition (the output of `classifyChange`) are a fix of the item.
 * A change that the app never applies (a blocked one) is left to the risk of the proposal, which already refuses it: `blocked` says there is one.
 * @param {string} itemId
 * @param {{ kind: string, risk: string, object: string }[]} changes
 */
export function judgeChanges(itemId, changes) {
  const all = changes ?? [];
  const counted = all.filter((change) => !NEUTRAL.has(change.kind) && change.risk !== 'blocked');
  const blocked = all.some((change) => change.risk === 'blocked');
  const found = contractOf(itemId);
  if (!found) return { ok: false, blocked, resolving: [], offTopic: counted, alongside: [] };
  const resolving = counted.filter((change) => found.resolves.includes(change.kind));
  const offTopic = counted.filter((change) => !found.resolves.includes(change.kind) && !found.alongside.includes(change.kind));
  const alongside = counted.filter((change) => !found.resolves.includes(change.kind) && found.alongside.includes(change.kind));
  return { ok: resolving.length > 0 && offTopic.length === 0, blocked, resolving, offTopic, alongside };
}

/**
 * Why changes are not a fix of the item, in words for the agent and for the person who reads the proposal.
 * @param {string} itemId
 * @param {string} title
 * @param {ReturnType<typeof judgeChanges>} judgement
 */
export function refusalOf(itemId, title, judgement) {
  const found = contractOf(itemId);
  if (!found) return `No change to the model definition resolves "${title}".`;
  const counts = `Only changes to ${wordsOf(found.resolves)} count for this check.`;
  const cannot = found.cannot ? ` ${found.cannot}` : '';
  if (!judgement.resolving.length) {
    return judgement.offTopic.length
      ? `The edits only change ${wordsOf(judgement.offTopic.map((change) => change.kind))} (${named(judgement.offTopic)}), which does not resolve "${title}". ${counts}${cannot}`
      : `The edits change nothing that "${title}" looks at. ${counts}${cannot}`;
  }
  return `The edits also change ${wordsOf(judgement.offTopic.map((change) => change.kind))} (${named(judgement.offTopic)}), which this check does not cover. ${counts}`;
}

/** What the agent reads when its ending is refused: the reason, and the two ways out. */
export function feedbackOf(itemId, title, judgement, noneTool) {
  const way = judgement.resolving.length
    ? 'Undo the other edits with replace_in_model_file (put the old text back), then finish again.'
    : `Make a change of an accepted kind, or call ${noneTool} with one sentence that says why none is possible and what the model owner has to do.`;
  return `Not accepted. ${refusalOf(itemId, title, judgement)} ${way}`;
}

/**
 * The edits without the ones that make a change this check does not cover, when the rest are a fix of it and still replay in order.
 * Each edit is judged by the kind of change it makes in the context of all of them (a reference that follows a rename is part of the rename).
 * An edit that mixes kinds is judged by its main one. Nothing changes in the arguments.
 * @param {string} itemId
 * @param {Map<string, string>} files the definition the edits were made on
 * @param {{ path: string, oldStr: string, newStr: string, replaceAll?: boolean }[]} ops
 * @returns {{ ops: typeof ops, files: Map<string, string>, dropped: { kind: string, object: string }[], summary: string } | undefined} undefined when nothing can be left out
 */
export function trimToContract(itemId, files, ops) {
  const found = contractOf(itemId);
  if (!found || !ops.length) return undefined;
  const { ops: classified, problems } = classifyOps(files, ops);
  if (problems.length) return undefined;
  const allowed = (op) => NEUTRAL.has(op.kind) || op.risk === 'blocked' || found.resolves.includes(op.kind) || found.alongside.includes(op.kind);
  const dropped = classified.filter((op) => !allowed(op)).map((op) => ({ kind: op.kind, object: op.object }));
  if (!dropped.length) return undefined;
  const kept = ops.filter((_, index) => allowed(classified[index]));
  try {
    const replayed = replayOps(files, kept).files;
    const judged = judgeChanges(itemId, classifyChange(files, replayed));
    if (!judged.ok) return undefined;
    // The agent's own summary described the edits that were left out too, so the summary is made from what is kept.
    const objects = unique(judged.resolving.map((change) => change.object)).length;
    return { ops: kept, files: replayed, dropped, summary: `Changes ${wordsOf(judged.resolving.map((change) => change.kind))} on ${plural(objects, 'object')}.` };
  } catch {
    return undefined;
  }
}

/** What the person is told when edits were left out of a proposal because this check does not cover them. */
export function trimNote(dropped) {
  const objects = unique(dropped.map((entry) => entry.object));
  const note = `Left out ${plural(dropped.length, 'edit')} that this check does not cover: ${wordsOf(dropped.map((entry) => entry.kind))} (${objects.slice(0, 3).join(', ')}${objects.length > 3 ? ` and ${objects.length - 3} more` : ''}).`;
  return note.length > 200 ? `${note.slice(0, 199)}…` : note;
}

/** The part of the task that tells the agent what counts as a fix of the item. */
export function describeContract(itemId, noneTool) {
  const found = contractOf(itemId);
  if (!found) return '';
  const alongside = found.alongside.length ? ` and, where the change needs them, ${wordsOf(found.alongside)}` : '';
  return [
    `What counts as a fix of this check: changes to ${wordsOf(found.resolves)}${alongside}. The check is about ${found.intent}.`,
    `A proposal without such a change is refused, and so is one that also changes anything else: do not make edits of other kinds (a description does not resolve a structural check).${found.cannot ? ` ${found.cannot}` : ''}`,
    `When no such change is possible and safe, call ${noneTool} with one sentence that says why and what the model owner has to do.`,
  ].join(' ');
}

/** What a reviewer is told about `fixable` for the item, so that a finding is only called fixable when a change of an accepted kind resolves it. */
export function describeFixable(itemId) {
  const found = contractOf(itemId);
  if (!found) return ' Set fixable to false: no change to the model definition resolves this check, so say in the recommendation what the model owner has to do.';
  return ` Set fixable to true when a change to ${wordsOf(found.resolves)} in the model definition resolves at least part of what you found, and say in the recommendation what such a change does, apart from what only the model owner can do.${found.cannot ? ` ${found.cannot}` : ''} Set fixable to false when no such change resolves any of it, or when the finding only says that something could not be verified; then say in the recommendation what the model owner has to do.`;
}

/** The kinds of change that add an object rather than change one. */
const ADDITIONS = new Set(['newMeasure', 'newColumn']);
/** What a group of changes does, in words: "adds new measures (2 objects)", "changes descriptions on 3 objects". */
const doesWhat = (changes) => {
  const kinds = unique(changes.map((change) => change.kind));
  const objects = plural(unique(changes.map((change) => change.object)).length, 'object');
  const adds = kinds.filter((kind) => ADDITIONS.has(kind));
  const edits = kinds.filter((kind) => !ADDITIONS.has(kind));
  if (!edits.length) return `adds ${wordsOf(adds)} (${objects})`;
  return `${adds.length ? `adds ${wordsOf(adds)} and ` : ''}changes ${wordsOf(edits)} on ${objects}`;
};

/**
 * What the page shows about how a proposal answers the check, or nothing when it does not. The changes that only come with the fix are named too, so that the text
 * says everything the proposal changes.
 * @param {string} itemId
 * @param {ReturnType<typeof judgeChanges>} judgement
 */
export function groundingOf(itemId, judgement) {
  const found = contractOf(itemId);
  if (!found || !judgement.ok) return undefined;
  const also = judgement.alongside ?? [];
  const limitApplies = !found.limitsFor || judgement.resolving.some((change) => change.kind === found.limitsFor);
  return {
    fixes: `This check is about ${found.intent}. The proposal ${doesWhat(judgement.resolving)}.${also.length ? ` It also ${doesWhat(also)}.` : ''}`,
    limit: limitApplies ? found.limits : '',
  };
}

/** For the tests: every kind a contract names must be one the classifier can produce. */
export const KNOWN_KINDS = Object.freeze(Object.keys(CHANGE_KINDS));
