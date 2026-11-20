import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BATCH_PLAN, CATEGORIES, DEFAULT_SETTINGS, DIFFICULTIES, KINDS, LEVELS, MAX_DAX, MAX_QUESTIONS, MAX_TEXT, SIZES, TARGET_COUNT, UNANSWERABLE_EXPECTED,
  asksPercentage, cleanColumnName, csvCell, describeBatch, formatCell, formatQuestionId, isReadOnlyDax, namesPeriod, normalizeQuestionSet, normalizeSettings, parseQuestionCsv, planFor,
  questionKey, questionSignature, renderResultText, toCsv, toDataAgentEvaluationCsv, toQuestionCsv, validateQuestionInput,
} from '../src/core/questions.js';

const valid = (input) => {
  const result = validateQuestionInput(input);
  assert.equal(result.ok, true, result.ok ? '' : result.errors.join(' | '));
  return result.question;
};
const invalid = (input) => {
  const result = validateQuestionInput(input);
  assert.equal(result.ok, false, 'expected the question to be refused');
  return result.errors.join(' | ');
};
const base = { text: 'What were total sales in 2023?', difficulty: 'simple', category: 'total', kind: 'answerable', referenceDax: 'EVALUATE ROW("Total", [Total Sales])' };

test('the batch plan has five batches that add up to a balanced set of 25 questions', () => {
  assert.equal(BATCH_PLAN.length, 5);
  assert.ok(BATCH_PLAN.every((batch, index) => batch.index === index && batch.questions.length === 5));
  assert.equal(TARGET_COUNT, 25);
  assert.equal(MAX_QUESTIONS, 60);
  const all = BATCH_PLAN.flatMap((batch) => batch.questions);
  const count = (difficulty) => all.filter((slot) => slot.difficulty === difficulty).length;
  assert.deepEqual([count('simple'), count('medium'), count('complex')], [9, 9, 7]);
  assert.ok(all.every((slot) => DIFFICULTIES.includes(slot.difficulty) && KINDS.includes(slot.kind) && CATEGORIES.includes(slot.category)));
});

test('each batch has the mix the plan asks for', () => {
  const mix = (index) => BATCH_PLAN[index].questions.map((slot) => `${slot.difficulty}:${slot.category}:${slot.kind}`);
  assert.deepEqual(mix(0).map((entry) => entry.split(':')[0]), Array(5).fill('simple'));
  assert.deepEqual(new Set(mix(0).map((entry) => entry.split(':')[1])), new Set(['total', 'count', 'filter']));
  assert.deepEqual(mix(1), [...Array(3).fill('simple:group-by:answerable'), ...Array(2).fill('medium:group-by:answerable')]);
  assert.deepEqual(mix(2), ['medium:ranking:answerable', 'medium:ranking:answerable', 'medium:time:answerable', 'medium:time:answerable', 'medium:comparison:answerable']);
  assert.deepEqual(mix(3), ['complex:ratio:answerable', 'complex:ratio:answerable', 'complex:multi-step:answerable', 'complex:multi-step:answerable', 'complex:time:answerable']);
  assert.deepEqual(mix(4), ['complex:comparison:answerable', 'complex:comparison:answerable', 'medium:ambiguous:answerable', 'simple:unanswerable:unanswerable', 'medium:unanswerable:unanswerable']);
});

test('a batch is described slot by slot for the question writer, and an unknown batch is refused', () => {
  const batch = describeBatch(4);
  assert.equal(batch.count, 5);
  assert.equal(batch.lines.length, 5);
  assert.match(batch.lines[0], /^1\. difficulty complex, category comparison, kind answerable: /);
  assert.match(batch.lines[2], /ambiguous.*variant_dax/);
  assert.match(batch.lines[3], /kind unanswerable.*does NOT contain/);
  for (let index = 0; index < 5; index += 1) assert.ok(describeBatch(index).lines.every((line) => !/undefined|\[object/.test(line)), `batch ${index}`);
  assert.throws(() => describeBatch(5), RangeError);
  assert.throws(() => describeBatch(-1), RangeError);
});

test('the questions that ask for a measure are told to name their period, so that the default of the AI instructions cannot decide the answer', () => {
  assert.match(describeBatch(0).lines[0], /total, average or maximum of an important measure for a named period/);
  assert.match(describeBatch(0).lines[2], /name a period when what is counted happens over time/);
  assert.match(describeBatch(1).lines[0], /broken down by one attribute, for a named period/);
  assert.match(describeBatch(1).lines[3], /by two attributes, for a named period/);
  assert.match(describeBatch(2).lines[0], /top N or bottom N list for a named period/);
  assert.match(describeBatch(2).lines[2], /within a named range/);
  assert.match(describeBatch(3).lines[0], /for a named period/);
  assert.match(describeBatch(3).lines[2], /for a named period/);
  for (let index = 0; index < 5; index += 1) assert.ok(describeBatch(index).lines.every((line) => !/\boverall\b/i.test(line)), `batch ${index} asks for no overall figure`);
});

test('the period of a question is named by a year, a quarter, a month, a window or a range, and not by "overall" or a breakdown', () => {
  for (const text of [
    'Total sales in 2025?', 'Sales in Q3?', 'Sales in the first quarter?', 'What did we sell in March?', 'Sales in Jan', 'Sales today?', 'Units produced yesterday',
    'Sales in the last 30 days?', 'Sales over the past 12 months', 'Sales this year', 'Production in the previous quarter?', 'Latest month sales?', 'Year-to-date sales', 'YTD sales',
    'Sales since the launch?', 'Sales between Jan and Mar', 'Revenue for all time', 'Highest ever sales', 'Sales during the promotion?', 'Sales in the same period last year',
  ]) assert.equal(namesPeriod(text), true, text);
  for (const text of [
    'How many units have we produced overall?', 'What are total sales?', 'Sales by plant?', 'Show production by month', 'Which products have the highest margin?',
    'How many plants are there?', 'What is the scrap rate in total?', 'Sales by region and product', '', undefined, null, 42,
  ]) assert.equal(namesPeriod(text), false, String(text));
});

test('a question asks for a percentage when it says so', () => {
  for (const text of [
    'What percentage of orders were late?', 'What percent of inventory is below its reorder point?', 'The per cent of scrap by plant', 'Which plants were below 100%?',
    'Margin %, by product', 'what PERCENTAGE of units were good',
  ]) assert.equal(asksPercentage(text), true, text);
  for (const text of ['How many units were scrapped?', 'What is the scrap rate?', 'Which plants had the highest yield?', 'Compare the share of sales by region', '', undefined, null, 42]) {
    assert.equal(asksPercentage(text), false, String(text));
  }
});

test('two questions with the same words are the same question, whatever the case, punctuation or spacing', () => {
  assert.equal(questionKey('What were total sales in 2023?'), questionKey('  what WERE total-sales in 2023 '));
  assert.notEqual(questionKey('Total sales in 2023'), questionKey('Total sales in 2024'));
  assert.equal(questionKey('Café revenue?'), 'café revenue');
  assert.equal(questionKey(undefined), '');
});

test('the signature of a question follows what decides its answer and nothing else', () => {
  const question = { text: 'Total sales', kind: 'answerable', ordered: false, referenceDax: 'EVALUATE ROW("a", 1)', variantDax: [] };
  const signature = questionSignature(question);
  assert.match(signature, /^[a-f0-9]{24}$/);
  assert.equal(questionSignature({ ...question, referenceDax: '  EVALUATE ROW("a", 1)\n' }), signature, 'surrounding blanks do not matter');
  for (const change of [{ text: 'Total sales!' }, { ordered: true }, { referenceDax: 'EVALUATE ROW("a", 2)' }, { variantDax: ['EVALUATE ROW("a", 3)'] }, { kind: 'unanswerable' }]) {
    assert.notEqual(questionSignature({ ...question, ...change }), signature, JSON.stringify(change));
  }
});

test('a question CSV preserves a supplied JSON table rather than a shortened display sample', () => {
  const expectedAnswer = JSON.stringify({ columns: ['Region', 'Sales'], rows: Array.from({ length: 25 }, (_, index) => [`Region ${index}`, index]) });
  const csv = toQuestionCsv([{ ...base, id: 'q01', referenceDax: '', expectedAnswer, ground: { columns: ['Region', 'Sales'], sample: [['Region 0', 0]], rowCount: 25 } }]);
  const parsed = parseQuestionCsv(csv);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.questions[0].expectedAnswer, expectedAnswer);
  assert.deepEqual(JSON.parse(parsed.questions[0].expectedAnswer).rows.at(-1), ['Region 24', 24]);
});

test('only queries that read are accepted: EVALUATE or DEFINE after any comments', () => {
  for (const dax of ['EVALUATE ROW("a", 1)', 'evaluate {1}', '  \n DEFINE MEASURE T[x] = 1 EVALUATE ROW("a", [x])', '-- note\nEVALUATE {1}', '// note\r\nEVALUATE {1}', '/* a\nb */ EVALUATE {1}', 'EVALUATE{1}']) {
    assert.equal(isReadOnlyDax(dax), true, dax);
  }
  for (const dax of ['', '   ', '<Execute>Refresh</Execute>', 'SELECT * FROM $SYSTEM.TMSCHEMA_MEASURES', 'EVALUATEX 1', 'CREATE TABLE x', '-- EVALUATE\nDROP', null, undefined, 5, {}]) {
    assert.equal(isReadOnlyDax(dax), false, String(dax));
  }
});

test('a plain question gets its defaults and a clean shape', () => {
  assert.deepEqual(valid({ text: '  Which region sells most?  ' }), {
    id: '', text: 'Which region sells most?', difficulty: 'medium', category: 'other', kind: 'answerable', ordered: false,
    referenceDax: '', variantDax: [], crosscheckDax: '', origin: 'user',
  });
});

test('a complete question keeps everything it was given', () => {
  const question = valid({
    ...base, id: 'q07', ordered: true, variantDax: ['EVALUATE ROW("a", 1)', 'EVALUATE ROW("a", 2)'], crosscheckDax: 'EVALUATE ROW("a", 3)', origin: 'imported',
  });
  assert.deepEqual([question.id, question.ordered, question.variantDax.length, question.crosscheckDax, question.origin], ['q07', true, 2, 'EVALUATE ROW("a", 3)', 'imported']);
});

test('the question text is one clean line of at most 300 characters', () => {
  assert.equal(valid({ text: 'Total\n\tsales \u0000 by\u2028region' }).text, 'Total sales by region');
  assert.equal(valid({ text: 'a'.repeat(MAX_TEXT) }).text.length, MAX_TEXT);
  assert.match(invalid({ text: 'a'.repeat(MAX_TEXT + 1) }), /301 characters; the limit is 300/);
  for (const text of ['', '   ', '\n\t', undefined, null, 42, {}]) assert.match(invalid({ text }), /text is empty/);
});

test('anything that is not an object is refused', () => {
  for (const input of [null, undefined, 'a question', 7, [], [{ text: 'x' }]]) assert.match(invalid(input), /not valid/);
});

test('difficulty and kind must come from the known words, in any case, and an empty value takes the default', () => {
  assert.equal(valid({ text: 'q', difficulty: ' COMPLEX ' }).difficulty, 'complex');
  assert.equal(valid({ text: 'q', kind: 'Unanswerable' }).kind, 'unanswerable');
  assert.equal(valid({ text: 'q', difficulty: ' Very-Complex ' }).difficulty, 'very-complex');
  assert.match(invalid({ text: 'q', difficulty: 'hard' }), /difficulty must be simple, medium, complex, very-complex \(got "hard"\)/);
  assert.match(invalid({ text: 'q', kind: 'maybe' }), /kind must be answerable or unanswerable/);
  assert.match(invalid({ text: 'q', difficulty: 'x'.repeat(100) }), /got "x{20}"/, 'the echoed word is bounded');
});

test('the default settings reproduce the batch plan exactly, and unknown settings fall back to them', () => {
  assert.deepEqual(DEFAULT_SETTINGS, { size: 25, levels: ['simple', 'medium', 'complex'] });
  assert.deepEqual(planFor(DEFAULT_SETTINGS), BATCH_PLAN);
  assert.deepEqual(planFor(undefined), BATCH_PLAN);
  assert.deepEqual(planFor({ size: 25, levels: ['complex', 'simple', 'medium', 'simple'] }), BATCH_PLAN, 'the order and duplicates of the levels do not matter');
  assert.deepEqual(normalizeSettings('{"size":15,"levels":["medium"]}'), { size: 15, levels: ['medium'] });
  for (const raw of [undefined, null, '', 'not json', 7, [], { size: 7 }, { levels: 'simple' }]) assert.deepEqual(normalizeSettings(raw), DEFAULT_SETTINGS, JSON.stringify(raw));
  assert.deepEqual(normalizeSettings({ size: 40, levels: ['very-complex', 'bogus', 'simple'] }), { size: 40, levels: ['simple', 'very-complex'] }, 'unknown levels are dropped and the rest keep the order of LEVELS');
});

test('at least one level is always enforced, so that a plan is never empty', () => {
  assert.deepEqual(LEVELS, DIFFICULTIES);
  for (const levels of [[], ['bogus'], 'simple', null]) assert.deepEqual(normalizeSettings({ size: 10, levels }), { size: 10, levels: DEFAULT_SETTINGS.levels });
  assert.deepEqual(normalizeSettings({ size: 10, levels: ['complex'] }).levels, ['complex']);
});

test('a plan of the hardest level only has five batches that add up to the size asked for, with the unanswerable and the ambiguous questions kept', () => {
  for (const size of SIZES) {
    const plan = planFor({ size, levels: ['very-complex'] });
    assert.equal(plan.length, 5, `size ${size}`);
    assert.ok(plan.every((batch, index) => batch.index === index && batch.title));
    const all = plan.flatMap((batch) => batch.questions);
    assert.equal(all.length, size, `size ${size}: the batches add up to the size`);
    assert.ok(all.length <= MAX_QUESTIONS);
    assert.ok(plan.every((batch) => batch.questions.length >= 1 && batch.questions.length <= 8), `size ${size}: no batch is too big for one agent step`);
    assert.ok(all.every((slot) => slot.difficulty === 'very-complex' && KINDS.includes(slot.kind) && CATEGORIES.includes(slot.category)));
    assert.equal(all.filter((slot) => slot.kind === 'unanswerable').length, size >= 25 ? 2 : 1);
    assert.equal(all.filter((slot) => slot.category === 'ambiguous').length, 1);
    assert.ok(all.every((slot) => slot.kind === 'unanswerable' ? slot.category === 'unanswerable' : slot.category !== 'unanswerable'));
  }
  const plan = planFor({ size: 25, levels: ['very-complex'] });
  assert.deepEqual(plan.map((batch) => batch.questions.length), [5, 5, 5, 5, 5]);
  assert.match(describeBatch(0, plan).lines[0], /difficulty very-complex, category multi-step, kind answerable: a question with two or more dependent steps/, 'the hardest level has its own brief');
  assert.throws(() => describeBatch(5, plan), /no question batch 5/);
});

test('several levels share the answerable questions, and the extras take the lowest level', () => {
  const all = planFor({ size: 25, levels: ['medium', 'very-complex'] }).flatMap((batch) => batch.questions);
  assert.equal(all.length, 25);
  const count = (difficulty) => all.filter((slot) => slot.difficulty === difficulty && slot.kind === 'answerable' && slot.category !== 'ambiguous').length;
  assert.deepEqual([count('medium'), count('very-complex')], [11, 11]);
  assert.deepEqual(all.filter((slot) => slot.category === 'ambiguous' || slot.kind === 'unanswerable').map((slot) => slot.difficulty), ['medium', 'medium', 'medium']);
});

test('categories are matched loosely, and unknown ones become "other" instead of failing the question', () => {
  for (const [given, expected] of [['Group By', 'group-by'], ['group_by', 'group-by'], ['groupby', 'group-by'], ['multi step', 'multi-step'], ['TIME', 'time'], ['aggregation', 'total'], ['whatever', 'other'], ['', 'other'], [undefined, 'other']]) {
    assert.equal(valid({ text: 'q', category: given }).category, expected, String(given));
  }
});

test('a question the model cannot answer is always in the unanswerable category, and an answerable one never is', () => {
  const negative = valid({ text: 'What is the churn rate?', kind: 'unanswerable', category: 'ratio', ordered: true });
  assert.deepEqual([negative.category, negative.ordered, negative.referenceDax, negative.variantDax], ['unanswerable', false, '', []]);
  assert.equal(valid({ ...base, category: 'unanswerable' }).category, 'other');
});

test('"ordered" accepts the usual yes/no spellings and refuses anything else', () => {
  for (const [given, expected] of [[true, true], [false, false], ['yes', true], ['No', false], ['TRUE', true], ['1', true], [0, false], ['', false], [undefined, false], [null, false]]) {
    assert.equal(valid({ text: 'q', ordered: given }).ordered, expected, String(given));
  }
  for (const given of ['maybe', 2, {}]) assert.match(invalid({ text: 'q', ordered: given }), /"Ordered" must be yes or no/);
});

test('reference, alternative and cross-check queries must be read-only, and bounded', () => {
  assert.match(invalid({ ...base, referenceDax: 'DROP TABLE x' }), /reference query must be a read-only DAX query/);
  assert.match(invalid({ ...base, variantDax: ['<Execute/>'] }), /alternative query must be a read-only/);
  assert.match(invalid({ ...base, crosscheckDax: 'REFRESH' }), /cross-check query must be a read-only/);
  assert.match(invalid({ ...base, referenceDax: `EVALUATE {${'1,'.repeat(MAX_DAX)}1}` }), /longer than 6000 characters/);
  assert.match(invalid({ ...base, referenceDax: 42 }), /reference query must be text/);
});

test('a question has at most two alternative queries; blanks do not count and a single string is one alternative', () => {
  const queries = ['EVALUATE {1}', 'EVALUATE {2}', 'EVALUATE {3}'];
  assert.match(invalid({ ...base, variantDax: queries }), /at most 2 alternative queries/);
  assert.deepEqual(valid({ ...base, variantDax: ['EVALUATE {1}', '  ', '', 'EVALUATE {2}'] }).variantDax, ['EVALUATE {1}', 'EVALUATE {2}']);
  assert.deepEqual(valid({ ...base, variantDax: 'EVALUATE {1}' }).variantDax, ['EVALUATE {1}']);
  assert.deepEqual(valid({ ...base, variantDax: 7 }).variantDax, []);
});

test('an unanswerable question cannot carry a query', () => {
  for (const extra of [{ referenceDax: 'EVALUATE {1}' }, { variantDax: ['EVALUATE {1}'] }, { crosscheckDax: 'EVALUATE {1}' }]) {
    assert.match(invalid({ text: 'q', kind: 'unanswerable', ...extra }), /has no reference query/);
  }
});

test('every problem of a question is reported together', () => {
  const message = invalid({ text: '', difficulty: 'hard', kind: 'maybe', ordered: 'perhaps', referenceDax: 'DROP' });
  for (const expected of [/text is empty/, /difficulty must be/, /kind must be/, /"Ordered"/, /reference query must be/]) assert.match(message, expected);
});

test('an id is kept only when it has the form q01, and an unknown origin is a user question', () => {
  assert.equal(valid({ text: 'q', id: ' q12 ' }).id, 'q12');
  for (const id of ['x1', 'q1', 'q', '../etc', 12, 'Q01']) assert.equal(valid({ text: 'q', id }).id, '', String(id));
  assert.equal(valid({ text: 'q', origin: 'generated' }).origin, 'generated');
  assert.equal(valid({ text: 'q', origin: 'robot' }).origin, 'user');
});

test('a set is deduplicated by the text of its questions, and new questions are numbered from q01', () => {
  const questions = ['Total sales?', 'total sales', 'Sales by region'].map((text) => valid({ text }));
  const result = normalizeQuestionSet(questions);
  assert.deepEqual(result.questions.map((question) => [question.id, question.text]), [['q01', 'Total sales?'], ['q02', 'Sales by region']]);
  assert.deepEqual(result.duplicates.map((question) => question.text), ['total sales']);
  assert.equal(result.nextId, 3);
  assert.deepEqual(result.overflow, []);
});

test('existing ids are kept, new ones continue after the highest and an id is never handed out twice', () => {
  const questions = [valid({ text: 'a', id: 'q05' }), valid({ text: 'b' }), valid({ text: 'c', id: 'q05' }), valid({ text: 'd', id: 'q02' })];
  const result = normalizeQuestionSet(questions);
  assert.deepEqual(result.questions.map((question) => question.id), ['q05', 'q06', 'q07', 'q02']);
  assert.equal(result.nextId, 8);
  assert.equal(new Set(result.questions.map((question) => question.id)).size, 4);
});

test('numbering continues from the counter of the set, so a deleted id does not come back for another question', () => {
  const result = normalizeQuestionSet([valid({ text: 'only one left', id: 'q03' }), valid({ text: 'brand new' })], { nextId: 26 });
  assert.deepEqual(result.questions.map((question) => question.id), ['q03', 'q26']);
  assert.equal(result.nextId, 27);
  assert.equal(formatQuestionId(5), 'q05');
  assert.equal(formatQuestionId(100), 'q100');
});

test('a set is cut at the maximum and the questions that did not fit are returned', () => {
  const questions = Array.from({ length: MAX_QUESTIONS + 3 }, (_, index) => valid({ text: `Question number ${index}` }));
  const result = normalizeQuestionSet(questions);
  assert.equal(result.questions.length, MAX_QUESTIONS);
  assert.deepEqual(result.overflow.map((question) => question.text), ['Question number 60', 'Question number 61', 'Question number 62']);
  assert.equal(result.questions.at(-1).id, 'q60');
  assert.deepEqual(normalizeQuestionSet([]), { questions: [], duplicates: [], overflow: [], nextId: 1 });
});

test('a CSV cell is quoted when it needs to be and cannot be read as a formula by a spreadsheet', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('line\nbreak'), '"line\nbreak"');
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(12.5), '12.5');
  assert.equal(csvCell({ a: 1 }), '"{""a"":1}"');
  for (const dangerous of ['=HYPERLINK("http://x")', '+1+1', '@SUM(A1)', '-1+2', '\tcmd', '-abc']) assert.equal(csvCell(dangerous).replace(/^"/, '').startsWith("'"), true, dangerous);
  for (const safe of ['-5', '-12.75', '0.5']) assert.equal(csvCell(safe), safe);
  assert.equal(toCsv([['a', 'b'], ['1', 'x,y']]), 'a,b\r\n1,"x,y"\r\n');
});

const header = 'question,difficulty,category,reference_dax,expected_answer';

test('a CSV of questions is read with its quotes, line breaks and the columns it has', () => {
  const text = [
    header,
    'What were total sales?,simple,total,"EVALUATE ROW(""Total"", [Total Sales])",1234',
    '"Sales by region, ranked",medium,ranking,"EVALUATE\nTOPN(5, VALUES(Geo[Region]))",',
  ].join('\r\n');
  const { questions, errors, ignoredColumns } = parseQuestionCsv(text);
  assert.deepEqual(errors, []);
  assert.deepEqual(ignoredColumns, []);
  assert.equal(questions.length, 2);
  assert.deepEqual([questions[0].text, questions[0].difficulty, questions[0].category, questions[0].origin, questions[0].expectedAnswer, questions[0].row], ['What were total sales?', 'simple', 'total', 'imported', '1234', 2]);
  assert.equal(questions[0].referenceDax, 'EVALUATE ROW("Total", [Total Sales])');
  assert.equal(questions[1].text, 'Sales by region, ranked');
  assert.match(questions[1].referenceDax, /^EVALUATE\nTOPN/);
});

test('line endings, a byte-order mark and blank lines do not matter', () => {
  for (const eol of ['\n', '\r\n', '\r']) {
    const text = `\uFEFFquestion,difficulty${eol}First,simple${eol}${eol}Second,complex${eol}`;
    const { questions, errors } = parseQuestionCsv(text);
    assert.deepEqual(questions.map((question) => [question.text, question.difficulty, question.row]), [['First', 'simple', 2], ['Second', 'complex', 4]], JSON.stringify(eol));
    assert.deepEqual(errors, []);
  }
});

test('a file saved by a spreadsheet with semicolons or tabs is read as well', () => {
  assert.deepEqual(parseQuestionCsv('question;difficulty;category\nHow many orders?;simple;count').questions.map((q) => [q.text, q.category]), [['How many orders?', 'count']]);
  assert.deepEqual(parseQuestionCsv('Question\tDifficulty\nHow many orders?\tcomplex').questions.map((q) => [q.text, q.difficulty]), [['How many orders?', 'complex']]);
  assert.equal(parseQuestionCsv('question\nOnly one column').questions[0].text, 'Only one column');
});

test('column names are matched loosely and the optional columns are used when present', () => {
  const text = 'ID,Question,Kind,Ordered,Reference DAX,Variant DAX 1,variant_dax_2,Crosscheck_DAX,Notes\nq09,Top 3 products?,answerable,yes,EVALUATE {1},EVALUATE {2},EVALUATE {3},EVALUATE {4},anything';
  const { questions, ignoredColumns } = parseQuestionCsv(text);
  assert.deepEqual(ignoredColumns, ['Notes']);
  const [question] = questions;
  assert.deepEqual([question.id, question.ordered, question.referenceDax, question.variantDax, question.crosscheckDax], ['q09', true, 'EVALUATE {1}', ['EVALUATE {2}', 'EVALUATE {3}'], 'EVALUATE {4}']);
  assert.deepEqual(parseQuestionCsv('Text,dax\nCount orders,EVALUATE {1}').questions.map((q) => q.referenceDax), ['EVALUATE {1}']);
});

test('rows that cannot be used are reported with their row number while the good rows are kept', () => {
  const text = [header, 'Good one,simple,total,EVALUATE {1},', ',simple,total,,', 'Bad level,hard,total,,', 'Bad query,medium,count,DROP TABLE x,', 'Fine again,complex,ratio,,'].join('\n');
  const { questions, errors } = parseQuestionCsv(text);
  assert.deepEqual(questions.map((question) => question.text), ['Good one', 'Fine again']);
  assert.deepEqual(errors.map((error) => error.row), [3, 4, 5]);
  assert.match(errors[0].message, /text is empty/);
  assert.match(errors[1].message, /difficulty must be/);
  assert.match(errors[2].message, /read-only DAX/);
});

test('a file without a question column, an empty file and a broken quote are refused with a plain message', () => {
  assert.match(parseQuestionCsv('difficulty,category\nsimple,total').errors[0].message, /must name the columns.*"question"/);
  assert.deepEqual(parseQuestionCsv('difficulty,category\nsimple,total').questions, []);
  for (const empty of ['', '   \n  ', undefined, null]) assert.match(parseQuestionCsv(empty).errors[0].message, /file is empty/);
  const broken = parseQuestionCsv('question\n"never closed\nnext');
  assert.match(broken.errors[0].message, /never closed/);
  assert.deepEqual(broken.questions, []);
  assert.match(parseQuestionCsv(`question\n${'x'.repeat(1_000_001)}`).errors[0].message, /larger than 1,000,000/);
});

test('an import is limited to the maximum number of questions and says what it left out', () => {
  const rows = Array.from({ length: 70 }, (_, index) => `Question number ${index}`);
  const { questions, errors } = parseQuestionCsv(['question', ...rows].join('\n'));
  assert.equal(questions.length, MAX_QUESTIONS);
  assert.deepEqual(errors, [{ row: 62, message: 'Only the first 60 questions are imported; the rest were left out.' }]);
});

test('the apostrophe that guards a formula in an exported cell is removed when the file is read back', () => {
  const { questions } = parseQuestionCsv("question\n'=Total sales this year\n'-trend of sales\n'quoted words");
  assert.deepEqual(questions.map((question) => question.text), ['=Total sales this year', '-trend of sales', "'quoted words"]);
});

test('the question set survives a trip through the CSV file', () => {
  const questions = [
    { id: 'q01', text: 'Total sales, in EUR', difficulty: 'simple', category: 'total', kind: 'answerable', ordered: false, referenceDax: 'EVALUATE ROW("Total", [Sales])', variantDax: [], crosscheckDax: '', ground: { columns: ['[Total]'], rows: [[1234.5]], rowCount: 1 } },
    { id: 'q02', text: 'Top "3" products', difficulty: 'medium', category: 'ranking', kind: 'answerable', ordered: true, referenceDax: 'EVALUATE\nTOPN(3, VALUES(P[Name]))', variantDax: ['EVALUATE {1}', 'EVALUATE {2}'], crosscheckDax: 'EVALUATE {3}' },
    { id: 'q03', text: 'What is our churn?', difficulty: 'simple', category: 'unanswerable', kind: 'unanswerable', ordered: false, referenceDax: '', variantDax: [], crosscheckDax: '' },
  ];
  const text = toQuestionCsv(questions);
  assert.match(text.split('\r\n')[0], /^id,question,difficulty,category,kind,ordered,reference_dax,variant_dax_1,variant_dax_2,crosscheck_dax,expected_answer$/);
  assert.ok(text.endsWith('\r\n'));
  const parsed = parseQuestionCsv(text);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.questions.map(({ expectedAnswer, row, origin, ...question }) => question), questions.map(({ ground, ...question }) => question));
  assert.deepEqual(parsed.questions.map((question) => question.expectedAnswer), ['1,234.5', '', UNANSWERABLE_EXPECTED]);
});

test('an exported question that starts like a formula is neutralised for spreadsheets', () => {
  const text = toQuestionCsv([{ id: 'q01', text: '=cmd|\' /C calc\'!A0', difficulty: 'simple', category: 'total', kind: 'answerable', ordered: false, referenceDax: 'EVALUATE {1}', variantDax: [] }]);
  assert.match(text.split('\r\n')[1], /^q01,'=cmd/);
});

test('the Data Agent evaluation file has two columns and the ground truth as readable text', () => {
  const text = toDataAgentEvaluationCsv([
    { text: 'Total sales?', kind: 'answerable', ground: { columns: ['[Total]'], rows: [[1500]], rowCount: 1 } },
    { text: 'Sales by region?', kind: 'answerable', ground: { columns: ['Geo[Region]', '[Sales]'], rows: [['East', 10], ['West', 20.5]], rowCount: 2 } },
    { text: 'Churn rate?', kind: 'unanswerable' },
    { text: 'Broken one', kind: 'answerable', status: 'invalid' },
    { text: 'No ground truth', kind: 'answerable' },
  ]);
  assert.equal(text, `question,expected_answer\r\nTotal sales?,"1,500"\r\nSales by region?,"East: 10\nWest: 20.5"\r\nChurn rate?,"${UNANSWERABLE_EXPECTED}"\r\n`);
});

test('a result is read back as plain text: a lone value, a label and a value, or several named values', () => {
  assert.equal(renderResultText({ columns: ['[Total]'], rows: [[1234567.891234]] }), '1,234,567.8912');
  assert.equal(renderResultText({ columns: ['Geo[Region]', '[Sales]'], rows: [['East', 10], ['West', null]] }), 'East: 10\nWest: blank');
  assert.equal(renderResultText({ columns: ['A', 'B', 'C'], rows: [[1, 'x', true]] }), 'A: 1, B: x, C: true');
  assert.equal(renderResultText({ columns: ['A'], rows: [[1], [2]] }), 'A: 1\nA: 2');
  assert.equal(renderResultText({ columns: ['A'], rows: [] }), 'No rows.');
  assert.equal(renderResultText(undefined), 'No result.');
  assert.equal(renderResultText({ columns: ['A'], sample: [[7]] }), '7');
});

test('a long result is shortened and says how many rows were left out', () => {
  const rows = Array.from({ length: 12 }, (_, index) => [`Region ${index}`, index]);
  const text = renderResultText({ columns: ['R', 'V'], rows, rowCount: 12 }, { maxRows: 3 });
  assert.equal(text, 'Region 0: 0\nRegion 1: 1\nRegion 2: 2\n... and 9 more rows');
  assert.match(renderResultText({ columns: ['R', 'V'], rows: rows.slice(0, 2), rowCount: 5 }), /\.\.\. and 3 more rows$/);
  assert.match(renderResultText({ columns: ['R', 'V'], rows: rows.slice(0, 2), rowCount: 3 }), /\.\.\. and 1 more row$/);
});

test('values are formatted the way a person reads them', () => {
  assert.deepEqual([null, undefined, 1000, 0.5, -2.5, 0.123456, 0.00001234, 0, true, false, 'text', '2023-01-31T00:00:00', '2023-01-31T00:00:00.000Z', '2023-01-31T10:30:00'].map(formatCell), [
    'blank', 'blank', '1,000', '0.5', '-2.5', '0.1235', '0.0000123', '0', 'true', 'false', 'text', '2023-01-31', '2023-01-31', '2023-01-31T10:30:00',
  ]);
  assert.equal(formatCell(Number.POSITIVE_INFINITY), 'Infinity');
  assert.equal(formatCell({ a: 1 }), '{"a":1}');
});

test('a column header is shown without its table and brackets', () => {
  for (const [header, expected] of [['Sales[Region]', 'Region'], ["'Dim Date'[Year]", 'Year'], ['[Total Sales]', 'Total Sales'], ['Total', 'Total'], ["'It''s'[A]]B]", 'A]B'], ['  Sales[ Amount ] ', 'Amount']]) {
    assert.equal(cleanColumnName(header), expected, header);
  }
});

test('the question writer can record every level that the app accepts: the tool deployed with the agent lists the same levels', async () => {
  const { readFileSync } = await import('node:fs');
  const tools = JSON.parse(readFileSync(new URL('../../../../infra/agents/tools.json', import.meta.url), 'utf8'));
  const record = Object.values(tools).flat().find((tool) => tool.name === 'record_eval_questions');
  // A level that the tool does not list can never be written: the agent picks the nearest one (found when a run of "very complex" only came back as "complex").
  assert.deepEqual(record.parameters.properties.cases.items.properties.difficulty.enum, [...DIFFICULTIES]);
});
