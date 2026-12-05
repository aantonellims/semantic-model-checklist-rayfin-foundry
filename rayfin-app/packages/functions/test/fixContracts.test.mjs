import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadChecklist } from '../dist/core/checklist.js';
import { classifyChange, CHANGE_KINDS } from '../dist/core/changeSet.js';
import {
  FIX_CONTRACTS, KIND_WORDS, canFixInDefinition, contractOf, describeContract, describeFixable, feedbackOf, groundingOf, judgeChanges, plainTitle, refusalOf, trimNote, trimToContract, wordsOf,
} from '../dist/core/fixContracts.js';
import { foundryGuidance } from '../dist/foundryGuidance.js';
import { routeOf } from '../dist/routes.js';
import { resourceDir } from '../dist/resources.js';

after(() => rmSync(resourceDir(), { recursive: true, force: true }));
const items = () => loadChecklist(join(resourceDir(), 'checklist.md'), join(resourceDir(), 'checklist-extra.md')).flatMap((section) => section.items);

const PLANTS = ['/// Plant dimension.', 'table Plants', '\tlineageTag: t1', '', '\tcolumn Id', '\t\tdataType: int64', '\t\tsummarizeBy: sum', '\t\tsourceColumn: Id', '',
  '\tcolumn Name', '\t\tdataType: string', '\t\tsourceColumn: Name', '', "\tmeasure 'Total Units' = SUM(Production[Units])", '\t\tformatString: #,0', ''].join('\n');
const RELATIONSHIPS = ['relationship r1', '\tfromColumn: Production.PlantId', '\ttoColumn: Plants.Id', '\tisActive: false', ''].join('\n');
const before = () => new Map([['definition/tables/Plants.tmdl', PLANTS], ['definition/relationships.tmdl', RELATIONSHIPS]]);
const changed = (path, from, to) => {
  const files = before();
  files.set(path, files.get(path).replace(from, to));
  return classifyChange(before(), files);
};
const redescribed = () => changed('definition/tables/Plants.tmdl', '/// Plant dimension.', '/// Plant dimension; filters Production through Lines.');
const noSum = () => changed('definition/tables/Plants.tmdl', 'dataType: int64\n\t\tsummarizeBy: sum', 'dataType: int64\n\t\tsummarizeBy: none');
const activated = () => changed('definition/relationships.tmdl', '\tisActive: false\n', '');

test('every contract names kinds of change that the classifier knows, with words for them', () => {
  assert.ok(Object.keys(FIX_CONTRACTS).length >= 30);
  for (const [id, contract] of Object.entries(FIX_CONTRACTS)) {
    assert.match(id, /^i\d{2}$/);
    assert.ok(contract.intent.length > 10, id);
    assert.ok(contract.resolves.length > 0, id);
    for (const kind of [...contract.resolves, ...contract.alongside]) {
      assert.ok(Object.hasOwn(CHANGE_KINDS, kind), `${id}: ${kind}`);
      assert.notEqual(CHANGE_KINDS[kind], 'blocked', `${id}: ${kind} is never applied by the app, so it cannot resolve a check`);
      assert.ok(KIND_WORDS[kind], `${id}: words for ${kind}`);
    }
    assert.equal(new Set([...contract.resolves, ...contract.alongside]).size, contract.resolves.length + contract.alongside.length, `${id}: no kind twice`);
    assert.equal(Object.isFrozen(contract), true, id);
  }
});

test('a contract belongs to a checklist item of the model, DAX or question sections, never to a setting the user configures', () => {
  const known = new Set(items().map((item) => item.id));
  for (const id of Object.keys(FIX_CONTRACTS)) {
    assert.ok(known.has(id), id);
    assert.ok(['agent-editable', 'process', 'user-config'].includes(routeOf(id, false)), `${id}: ${routeOf(id, false)}`);
    assert.equal(routeOf(id, true), 'agent-editable', id);
  }
  for (const id of ['i10', 'i16', 'i17', 'i22', 'i30', 'i35', 'i39', 'i78', 'i79']) assert.equal(canFixInDefinition(id), false, id);
});

test('what no edit of the definition can resolve is a process step even when the reviewer calls it fixable', () => {
  for (const id of ['i03', 'i70', 'i71']) {
    assert.equal(contractOf(id), undefined, id);
    assert.equal(routeOf(id, true), 'process', id);
    assert.equal(routeOf(id, false), 'process', id);
    assert.match(describeFixable(id), /Set fixable to false: no change to the model definition resolves this check/, id);
  }
});

test('the reviewer is told, for each check an edit can resolve, which changes count, and nothing for a setting or a step', () => {
  const how = (id) => foundryGuidance(id).how;
  assert.match(how('i01'), /Set fixable to true when a change to relationships, key columns and new measures in the model definition resolves at least part of what you found, and say in the recommendation what such a change does, apart from what only the model owner can do\./);
  assert.match(how('i01'), /Flattening a snowflake, merging or splitting tables, un-pivoting columns or changing a source needs Power Query/);
  assert.match(how('i01'), /Set fixable to false when no such change resolves any of it, or when the finding only says that something could not be verified; then say in the recommendation what the model owner has to do\./);
  assert.match(how('i09'), /a change to descriptions in the model definition resolves at least part of what you found/);
  assert.match(how('i58'), /a change to DAX expressions in the model definition resolves at least part of what you found/);
  assert.match(how('i03'), /Set fixable to false: no change to the model definition resolves this check/);
  assert.match(how('i28'), /a change to showing or hiding fields/);
  assert.doesNotMatch(how('i07'), /Set fixable to true/);
  assert.doesNotMatch(how('i10'), /Set fixable to true/);
  assert.doesNotMatch(how('i30'), /Set fixable to true/);
});

test('a comment on a table is not a fix of the star schema check, and a change of a relationship is', () => {
  const comment = judgeChanges('i01', redescribed());
  assert.equal(comment.ok, false);
  assert.deepEqual(comment.resolving, []);
  assert.deepEqual(comment.offTopic.map((change) => change.kind), ['description']);
  const message = refusalOf('i01', 'Use star schema with clear fact and dimension tables', comment);
  assert.match(message, /^The edits only change descriptions \(Plants\), which does not resolve "Use star schema with clear fact and dimension tables"\. Only changes to relationships, key columns and new measures count for this check\./);
  assert.match(message, /Flattening a snowflake, merging or splitting tables/);
  const relationship = judgeChanges('i01', activated());
  assert.equal(relationship.ok, true, JSON.stringify(relationship));
  assert.deepEqual(relationship.resolving.map((change) => change.kind), ['relationship']);
  assert.match(groundingOf('i01', relationship).fixes, /^This check is about how the facts connect to the dimensions \(relationships and key columns\)\. The proposal changes relationships on 1 object\.$/);
});

test('descriptions fix the description check and nothing else, and an extra change of another kind is refused with its objects named', () => {
  const described = judgeChanges('i09', redescribed());
  assert.equal(described.ok, true);
  assert.equal(groundingOf('i09', described).limit, '');
  assert.equal(judgeChanges('i13', redescribed()).ok, false);
  const both = new Map(before());
  both.set('definition/tables/Plants.tmdl', PLANTS.replace('/// Plant dimension.', '/// Plant dimension; one row per site.').replace('summarizeBy: sum', 'summarizeBy: none'));
  const mixed = judgeChanges('i09', classifyChange(before(), both));
  assert.equal(mixed.ok, false);
  assert.deepEqual(mixed.resolving.map((change) => change.kind), ['description']);
  assert.deepEqual(mixed.offTopic.map((change) => change.kind), ['summarizeBy']);
  assert.match(refusalOf('i09', 'Add descriptions', mixed), /^The edits also change default summarization \(Plants\[Id\]\), which this check does not cover\. Only changes to descriptions count for this check\.$/);
  assert.match(feedbackOf('i09', 'Add descriptions', mixed, 'no_change'), /Undo the other edits with replace_in_model_file \(put the old text back\), then finish again\.$/);
  assert.match(feedbackOf('i01', 'Star schema', judgeChanges('i01', redescribed()), 'no_change'), /^Not accepted\. .* Make a change of an accepted kind, or call no_change with one sentence that says why none is possible and what the model owner has to do\.$/);
});

test('default summarization, names with their references, and a hidden field count where their check says so', () => {
  assert.equal(judgeChanges('i13', noSum()).ok, true);
  assert.equal(judgeChanges('i05', noSum()).ok, false, 'default summarization has a check of its own: a type check needs a change of a type');
  const retyped = changed('definition/tables/Plants.tmdl', 'column Id\n\t\tdataType: int64\n\t\tsummarizeBy: sum', 'column Id\n\t\tdataType: string\n\t\tsummarizeBy: none');
  assert.deepEqual([...new Set(retyped.map((change) => change.kind))].sort(), ['dataType', 'summarizeBy']);
  assert.equal(judgeChanges('i05', retyped).ok, true, 'a type change with the summarization that goes with it');
  assert.equal(judgeChanges('i13', retyped).ok, false, 'and a summarization check does not cover a change of type');
  assert.equal(judgeChanges('i09', noSum()).ok, false);
  const renamed = new Map(before());
  renamed.set('definition/tables/Plants.tmdl', PLANTS.replaceAll('Total Units', 'Units Produced'));
  const rename = judgeChanges('i08', classifyChange(before(), renamed));
  assert.equal(rename.ok, true);
  assert.deepEqual([...new Set(rename.resolving.map((change) => change.kind))], ['rename']);
  assert.equal(judgeChanges('i09', classifyChange(before(), renamed)).ok, false);
  const hidden = changed('definition/tables/Plants.tmdl', '\tcolumn Name\n', '\tcolumn Name\n\t\tisHidden\n');
  assert.equal(judgeChanges('i06', hidden).ok, true);
  assert.match(groundingOf('i06', judgeChanges('i06', hidden)).limit, /Hiding keeps the data in the model/);
  assert.equal(judgeChanges('i01', hidden).ok, false, 'hiding a field is a companion of a star schema fix, never the fix');
});

test('a DAX fix may correct the description of the measure it changes, and hiding a calendar column of a fact fixes the slicing check', () => {
  const files = before();
  files.set('definition/tables/Plants.tmdl', PLANTS.replace("\tmeasure 'Total Units' = SUM(Production[Units])", "\t/// Units produced at the latest date of the selection.\n\tmeasure 'Total Units' = CALCULATE(SUM(Production[Units]), LASTDATE('Date'[Date]))"));
  const rewritten = classifyChange(before(), files);
  assert.deepEqual([...new Set(rewritten.map((change) => change.kind))].sort(), ['dax', 'description']);
  for (const id of ['i57', 'i58', 'i69']) assert.equal(judgeChanges(id, rewritten).ok, true, id);
  // The text that says how the proposal answers the check names everything it changes, the description that comes with the DAX included.
  assert.match(groundingOf('i57', judgeChanges('i57', rewritten)).fixes, /The proposal changes DAX expressions on 1 object\. It also changes descriptions on 1 object\.$/);
  const added = { ok: true, resolving: [{ kind: 'newMeasure', object: '[A]' }, { kind: 'newMeasure', object: '[B]' }], offTopic: [], alongside: [{ kind: 'formatString', object: '[A]' }] };
  assert.match(groundingOf('i12', added).fixes, /The proposal adds new measures \(2 objects\)\. It also changes format strings on 1 object\.$/, 'a new measure is added, not changed');
  assert.equal(judgeChanges('i57', redescribed()).ok, false, 'a description alone is not a fix of a measure that returns wrong results');
  const hidden = changed('definition/tables/Plants.tmdl', '\tcolumn Name\n', '\tcolumn Name\n\t\tisHidden\n');
  assert.equal(judgeChanges('i69', hidden).ok, true);
  assert.match(groundingOf('i69', judgeChanges('i69', hidden)).limit, /deselect it in Prep data for AI as well/);
  assert.equal(groundingOf('i69', judgeChanges('i69', rewritten)).limit, '', 'the note about hidden columns is shown only for a proposal that hides one');
});

test('whitespace changes and changes the app never applies do not decide whether the edits are a fix', () => {
  const spacing = new Map(before());
  spacing.set('definition/tables/Plants.tmdl', PLANTS.replace('\tcolumn Name', '    column Name'));
  const space = judgeChanges('i09', classifyChange(before(), spacing));
  assert.deepEqual(space, { ok: false, blocked: false, resolving: [], offTopic: [], alongside: [] });
  assert.match(refusalOf('i09', 'Add descriptions', space), /^The edits change nothing that "Add descriptions" looks at\. Only changes to descriptions count/);
  const source = changed('definition/tables/Plants.tmdl', 'sourceColumn: Name', 'sourceColumn: PlantName');
  assert.equal(source.some((change) => change.risk === 'blocked'), true);
  assert.deepEqual(judgeChanges('i09', source), { ok: false, blocked: true, resolving: [], offTopic: [], alongside: [] }, 'a blocked change is left to the risk of the proposal');
});

test('an item without a contract has no fix, and the words say so', () => {
  assert.deepEqual(judgeChanges('i03', redescribed()).resolving, []);
  assert.equal(judgeChanges('i03', redescribed()).ok, false);
  assert.equal(refusalOf('i03', 'Run the Memory Analyzer', judgeChanges('i03', redescribed())), 'No change to the model definition resolves "Run the Memory Analyzer".');
  assert.equal(describeContract('i03', 'no_change'), '');
  assert.equal(groundingOf('i03', { ok: true, resolving: [{ kind: 'description', object: 'x' }], offTopic: [] }), undefined);
});

test('the agent is told what counts, what is refused, and how to end when nothing can be done', () => {
  const text = describeContract('i01', 'no_change');
  assert.match(text, /^What counts as a fix of this check: changes to relationships, key columns and new measures and, where the change needs them, showing or hiding fields\. The check is about how the facts connect to the dimensions/);
  assert.match(text, /A proposal without such a change is refused, and so is one that also changes anything else/);
  assert.match(text, /call no_change with one sentence that says why and what the model owner has to do\.$/);
  assert.match(describeContract('i09', 'no_fix'), /changes to descriptions\. The check is about descriptions of tables, columns and measures\./);
  assert.match(describeContract('i09', 'no_fix'), /call no_fix with one sentence/);
});

test('plain words for lists of kinds and for the title of a critical check', () => {
  assert.equal(wordsOf(['description']), 'descriptions');
  assert.equal(wordsOf(['relationship', 'key']), 'relationships and key columns');
  assert.equal(wordsOf(['hidden', 'rename', 'description', 'rename']), 'showing or hiding fields, names and descriptions');
  assert.equal(plainTitle('⚠️Use star schema with clear fact and dimension tables'), 'Use star schema with clear fact and dimension tables');
  assert.equal(plainTitle('  🚫DO NOT add instructions'), 'DO NOT add instructions');
  // The longest titles of the checklist are shown whole, as on the Review page: one of 171 characters was cut to "... or to a de".
  const term = 'Filter values and business terms resolve: what users type (categories, regions, product names, a period such as "holiday season") maps to real values or to a defined range';
  assert.equal(plainTitle(term), term);
  const long = plainTitle(`${'word '.repeat(80)}end`);
  assert.ok(long.length <= 300 && long.endsWith('word…'), 'a text longer than any title is cut at a word, with an ellipsis');
});

const PATH = 'definition/tables/Plants.tmdl';
const describeOp = { path: PATH, oldStr: '/// Plant dimension.', newStr: '/// Plant dimension; one row per site.', replaceAll: false };
const noSumOp = { path: PATH, oldStr: 'dataType: int64\n\t\tsummarizeBy: sum', newStr: 'dataType: int64\n\t\tsummarizeBy: none', replaceAll: false };
const hideOp = { path: PATH, oldStr: '\tcolumn Name\n', newStr: '\tcolumn Name\n\t\tisHidden\n', replaceAll: false };

test('edits that a check does not cover are left out when the rest is a fix of it, and the rest is what is kept', () => {
  const trimmed = trimToContract('i13', before(), [describeOp, noSumOp]);
  assert.deepEqual(trimmed.ops, [noSumOp]);
  assert.deepEqual(trimmed.dropped, [{ kind: 'description', object: 'Plants' }]);
  assert.match(trimmed.files.get(PATH), /summarizeBy: none/);
  assert.match(trimmed.files.get(PATH), /^\/\/\/ Plant dimension\.\ntable Plants/, 'the description edit is not in what is kept');
  assert.equal(trimmed.summary, 'Changes default summarization on 1 object.');
  assert.equal(trimNote(trimmed.dropped), 'Left out 1 edit that this check does not cover: descriptions (Plants).');
  assert.equal(before().get(PATH).includes('one row per site'), false, 'the arguments are not changed');
  const several = trimToContract('i09', before(), [describeOp, noSumOp, hideOp]);
  assert.deepEqual(several.ops, [describeOp]);
  assert.equal(trimNote(several.dropped), 'Left out 2 edits that this check does not cover: default summarization and showing or hiding fields (Plants[Id], Plants[Name]).');
});

test('nothing is left out when everything counts, when nothing that counts remains, or when the rest could not be replayed without what was left out', () => {
  assert.equal(trimToContract('i09', before(), [describeOp]), undefined, 'everything counts');
  assert.equal(trimToContract('i01', before(), [describeOp]), undefined, 'nothing that counts remains');
  assert.equal(trimToContract('i03', before(), [describeOp, noSumOp]), undefined, 'a check without a contract');
  assert.equal(trimToContract('i09', before(), []), undefined);
  const hideWithType = { path: PATH, oldStr: '\tcolumn Name\n\t\tdataType: string', newStr: '\tcolumn Name\n\t\tisHidden\n\t\tdataType: string', replaceAll: false };
  const retype = { path: PATH, oldStr: 'isHidden\n\t\tdataType: string', newStr: 'isHidden\n\t\tdataType: int64', replaceAll: false };
  assert.equal(trimToContract('i05', before(), [hideWithType, retype]), undefined, 'an edit of text that only an edit left out wrote');
  assert.equal(trimToContract('i09', before(), [{ ...describeOp, oldStr: 'missing' }]), undefined, 'an edit that cannot be replayed');
});

test('a long list of objects is cut in the note, and the note fits the room the page has for a warning', () => {
  const many = Array.from({ length: 9 }, (_, index) => ({ kind: 'description', object: `Table${index}[A very long column name number ${index}]` }));
  const note = trimNote(many);
  assert.ok(note.length <= 200, note.length);
  assert.match(note, /^Left out 9 edits that this check does not cover: descriptions \(/);
});

/** One small edit of each kind a contract can name, made on the sample model: what the classifier calls it is what the contracts are judged by. */
const EDITS = {
  description: () => changed(PATH, '/// Plant dimension.', '/// Plant dimension; one row per site.'),
  hidden: () => changed(PATH, '\tcolumn Name\n', '\tcolumn Name\n\t\tisHidden\n'),
  rename: () => changed(PATH, "measure 'Total Units'", "measure 'Units Produced'"),
  dax: () => changed(PATH, '= SUM(Production[Units])', '= SUMX(Production, Production[Units])'),
  newMeasure: () => changed(PATH, '\tcolumn Name\n', "\tmeasure 'Plant Count' = COUNTROWS(Plants)\n\n\tcolumn Name\n"),
  summarizeBy: () => changed(PATH, 'summarizeBy: sum', 'summarizeBy: none'),
  formatString: () => changed(PATH, 'formatString: #,0', 'formatString: 0'),
  displayFolder: () => changed(PATH, 'formatString: #,0', 'formatString: #,0\n\t\tdisplayFolder: Output'),
  dataCategory: () => changed(PATH, 'table Plants\n', 'table Plants\n\tdataCategory: Time\n'),
  defaultLabel: () => changed(PATH, '\tcolumn Name\n', '\tcolumn Name\n\t\tisDefaultLabel\n'),
  dataType: () => changed(PATH, 'dataType: string', 'dataType: int64'),
  sortByColumn: () => changed(PATH, '\tcolumn Name\n', '\tcolumn Name\n\t\tsortByColumn: Id\n'),
  key: () => changed(PATH, '\tcolumn Id\n', '\tcolumn Id\n\t\tisKey\n'),
  hierarchy: () => changed(PATH, "\tmeasure 'Total Units'", "\thierarchy Sites\n\t\tlevel Site\n\t\t\tcolumn: Name\n\n\tmeasure 'Total Units'"),
  relationship: () => activated(),
};

test('each kind of change counts for a check exactly where its contract says, whatever the check: the table of contracts is judged against what the classifier says', () => {
  const named = new Set([...Object.values(FIX_CONTRACTS).flatMap((contract) => [...contract.resolves, ...contract.alongside])]);
  for (const kind of named) assert.ok(EDITS[kind], `a sample edit of the kind ${kind}`);
  for (const [kind, make] of Object.entries(EDITS)) {
    const kinds = [...new Set(make().filter((change) => change.kind !== 'formatting').map((change) => change.kind))];
    assert.deepEqual(kinds, [kind], `the sample edit of ${kind} is classified as ${kinds.join(', ')}`);
    for (const [id, contract] of Object.entries(FIX_CONTRACTS)) {
      const judged = judgeChanges(id, make());
      assert.equal(judged.ok, contract.resolves.includes(kind), `${id}: ${kind} (${judged.resolving.length} resolving, ${judged.offTopic.length} off topic)`);
      assert.equal(judged.offTopic.length > 0, !contract.resolves.includes(kind) && !contract.alongside.includes(kind), `${id}: ${kind} is off topic only when the contract names it nowhere`);
    }
  }
});

