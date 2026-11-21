import { describe, expect, it } from 'vitest';
import {
  beyondRoutine, cleanQuestion, coverageFrom, evalStateFrom, exportOutputFrom, gateFrom, gateSignature, generateOutputFrom, groupFixes, hasNoScore, isModelFix, isReadOnlyDax, labelFor, latestRunOf,
  parseCsvRecords, parseQuestionCsv, percent, plural, previousRunOf, questionFrom, questionIssues, resultFrom, runQuestionOutputFrom, runSummaryFrom, safeFileName,
  saveOutputFrom, serializeQuestions, startOutputFrom, stateEnvelopeFrom, toEditable, validQuestions, VERDICT_ORDER, whyNotContinue, type EditableQuestion, type EvalRunSummary,
} from '@/eval-data';
import { tabbables } from '@/evaluate/dom';
import { domId, formatCell, formatDay, formatWhen, minutesFor } from '@/evaluate/format';
import { coverage, coverageArea, evalState, finishedState, gate, ground, question, questions, result, runSummary } from '@/test/fixtures-eval';

const wire = <T>(value: T): unknown => JSON.parse(JSON.stringify(value));
const editable = (over: Partial<EditableQuestion> = {}): EditableQuestion => ({
  text: 'What is the total sales?', difficulty: 'simple', category: 'total', kind: 'answerable', ordered: false, referenceDax: 'EVALUATE ROW("x", [Total Sales])', ...over,
});

describe('questions', () => {
  it('reads a complete question, with its frozen ground truth', () => {
    const parsed = questionFrom(wire(question(3, { variantDax: ['EVALUATE ROW("y", 1)'], crosscheckDax: 'EVALUATE ROW("z", 1)', ordered: true })));
    expect(parsed).toMatchObject({ id: 'q03', difficulty: 'simple', kind: 'answerable', ordered: true, status: 'ok', origin: 'generated' });
    expect(parsed.variantDax).toEqual(['EVALUATE ROW("y", 1)']);
    expect(parsed.ground).toEqual(ground());
  });

  it('fills in what a question may leave out, and none of it for a question the model must refuse', () => {
    const minimal = { id: 'q01', text: 'How many?', difficulty: 'medium', category: 'count', kind: 'unanswerable', status: 'ok' };
    expect(questionFrom(minimal)).toEqual({
      id: 'q01', text: 'How many?', difficulty: 'medium', category: 'count', kind: 'unanswerable', ordered: false, area: '', referenceDax: '', variantDax: [],
      crosscheckDax: '', origin: 'generated', status: 'ok', invalidReason: '',
    });
  });

  it('reads the subject area of a question, cuts one that is absurdly long, and has none when the server tells none', () => {
    expect(questionFrom(wire(question(1, { area: 'Sales' }))).area).toBe('Sales');
    const long = questionFrom({ ...(wire(question(1)) as object), area: 'A'.repeat(300) }).area;
    expect(long).toHaveLength(80);
    expect(long.endsWith('…')).toBe(true);
    for (const odd of [undefined, null, 42, { name: 'Sales' }]) expect(questionFrom({ ...(wire(question(1)) as object), area: odd }).area).toBe('');
  });

  it.each([
    ['an unknown difficulty', { difficulty: 'hard' }],
    ['an unknown kind', { kind: 'maybe' }],
    ['an unknown status', { status: 'unknown' }],
    ['an unknown origin', { origin: 'robot' }],
    ['a text that is not text', { text: 42 }],
    ['an id with a path in it', { id: '../q01' }],
    ['an empty id', { id: '' }],
    ['a reference query that is far too long', { referenceDax: 'x'.repeat(50_001) }],
    ['alternative queries that are not a list', { variantDax: 'EVALUATE ROW("y", 1)' }],
    ['a ground truth with a negative row count', { ground: { columns: [], rowCount: -1, sample: [], truncated: false, frozenAt: '' } }],
  ])('rejects %s', (_name, change) => {
    expect(() => questionFrom({ ...(wire(question(1)) as object), ...change })).toThrow(/^The server returned an invalid/);
  });

  it('refuses something that is not an object, with the project\'s plain error', () => {
    for (const bad of [null, undefined, 'q01', 4, [], true]) expect(() => questionFrom(bad)).toThrow('The server returned an invalid response.');
  });

  it('cuts the reason a question is invalid, and cells of a sample that are objects or far too long', () => {
    const parsed = questionFrom({
      ...(wire(question(1, { status: 'invalid' })) as object), invalidReason: 'r'.repeat(900),
      ground: { columns: ['a', 'b', 'c'], rowCount: 1, sample: [[{ nested: true }, 'v'.repeat(900), undefined]], truncated: false, frozenAt: NOW_TEXT },
    });
    expect(parsed.invalidReason).toHaveLength(400);
    expect(parsed.invalidReason.endsWith('…')).toBe(true);
    expect(parsed.ground?.sample[0][0]).toBe('{"nested":true}');
    expect((parsed.ground?.sample[0][1] as string).length).toBe(500);
    expect(parsed.ground?.sample[0][2]).toBeNull();
  });

  it('cuts a table that is bigger than the page shows instead of refusing it', () => {
    const rows = Array.from({ length: 40 }, (_, index) => [index]);
    const columns = Array.from({ length: 50 }, (_, index) => `c${index}`);
    const parsed = resultFrom({ ...(wire(result('q01', 'ev-1', 'fail')) as object), expected: { columns, rows, rowCount: 40, truncated: true } });
    expect(parsed.expected?.rows).toHaveLength(20);
    expect(parsed.expected?.columns).toHaveLength(30);
    expect(parsed.expected?.rowCount).toBe(40);
  });
});
const NOW_TEXT = '2026-11-10T09:00:00.000Z';

describe('runs', () => {
  it('reads a run that is still going, with no score yet', () => {
    const parsed = runSummaryFrom(wire(runSummary('ev-1', { status: 'running', finishedAt: undefined, answered: 3 })));
    expect(parsed).toMatchObject({ id: 'ev-1', status: 'running', answered: 3, current: true, backend: 'simulated' });
    expect(parsed.confidence).toBeUndefined();
    expect(parsed.counts).toBeUndefined();
  });

  it('reads a scored run, with its counts and its breakdown by difficulty and category', () => {
    const parsed = runSummaryFrom(wire(finishedState(['pass', 'fail', 'partial', 'error', 'abstained']).runs[0]));
    expect(parsed.counts).toEqual({ pass: 1, partial: 1, fail: 1, error: 1, abstained: 1 });
    expect(parsed.byDifficulty).toEqual({ simple: { total: 5, passed: 1 } });
    expect(parsed.label).toBe('low');
    expect(parsed.confidence).toBeCloseTo(0.45);
  });

  it('keeps a score between 0 and 1, whatever the server sends', () => {
    expect(runSummaryFrom(wire(runSummary('ev-1', { confidence: 1.4 }))).confidence).toBe(1);
    expect(runSummaryFrom(wire(runSummary('ev-1', { confidence: -2 }))).confidence).toBe(0);
  });

  it('reads how the questions of each subject area fared, and has nothing for a run from before the areas were told', () => {
    const byArea = { Sales: { total: 6, passed: 5 }, Production: { total: 4, passed: 1 } };
    expect(runSummaryFrom(wire(runSummary('ev-1', { byArea }))).byArea).toEqual(byArea);
    expect(runSummaryFrom(wire(runSummary('ev-1'))).byArea).toBeUndefined();
    expect(() => runSummaryFrom({ ...(wire(runSummary('ev-1')) as object), byArea: { Sales: { total: 'x', passed: 1 } } })).toThrow(/^The server returned an invalid/);
  });

  it.each([
    ['a status it does not know', { status: 'paused' }],
    ['a label it does not know', { label: 'great' }],
    ['a count that is not a whole number', { answered: 1.5 }],
    ['a negative count', { questionCount: -1 }],
    ['a confidence that is text', { confidence: 'high' }],
    ['counts with a missing member', { counts: { pass: 1 } }],
    ['a tally with a text total', { byDifficulty: { simple: { total: 'x', passed: 1 } } }],
    ['an id that is not safe', { id: 'a b' }],
  ])('rejects %s', (_name, change) => {
    expect(() => runSummaryFrom({ ...(wire(runSummary('ev-1')) as object), ...change })).toThrow(/^The server returned an invalid/);
  });

  it('finds the latest run, and the run before it that was scored', () => {
    const state = evalState({
      runs: [runSummary('ev-3', { status: 'stopped' }), runSummary('ev-2', { confidence: 0.5 }), runSummary('ev-1', { confidence: 0.9 })], latestRunId: 'ev-3',
    });
    expect(latestRunOf(state)?.id).toBe('ev-3');
    expect(previousRunOf(state, state.runs[0])?.id).toBe('ev-2');
    expect(previousRunOf(state, state.runs[1])?.id).toBe('ev-1');
    expect(previousRunOf(state, state.runs[2])).toBeUndefined();
    expect(latestRunOf({ ...state, latestRunId: undefined })?.id).toBe('ev-3');
    expect(latestRunOf(evalState())).toBeUndefined();
  });

  it('skips runs that never finished when it looks for the previous score', () => {
    const state = evalState({ runs: [runSummary('ev-2', { confidence: 0.7 }), runSummary('ev-1', { status: 'stopped', confidence: 0.4 })] });
    expect(previousRunOf(state, state.runs[0])).toBeUndefined();
  });

  it('reads a run that stopped because every question ended in an error', () => {
    expect(runSummaryFrom(wire(runSummary('ev-1', { status: 'error', counts: { pass: 0, partial: 0, fail: 0, error: 3, abstained: 0 } })))).toMatchObject({ status: 'error', answered: 25 });
  });

  describe('whether a run that did not finish can be carried on', () => {
    const stopped = runSummary('ev-1', { status: 'stopped', createdAt: '2026-11-10T09:00:00.000Z' });
    const stateWith = (updatedAt?: string) => evalState({ set: { approved: true, source: 'edited', context: '', targetCount: 25, batchesDone: [], ...(updatedAt ? { updatedAt } : {}) } });

    it('can when the model is the same and the questions were last saved before the run started, or never', () => {
      expect(whyNotContinue(stateWith('2026-11-10T08:59:59.000Z'), stopped)).toBeUndefined();
      expect(whyNotContinue(stateWith('2026-11-10T09:00:00.000Z'), stopped)).toBeUndefined();
      expect(whyNotContinue(stateWith(), stopped)).toBeUndefined();
    });

    it('cannot once the questions were saved after the run started, because the server grades a run against the questions it began with', () => {
      expect(whyNotContinue(stateWith('2026-11-10T09:00:01.000Z'), stopped)).toBe('questions-changed');
    });

    it('cannot for a model that has changed, whatever happened to the questions', () => {
      expect(whyNotContinue(stateWith('2026-11-10T08:00:00.000Z'), { ...stopped, current: false })).toBe('model-changed');
      expect(whyNotContinue(stateWith('2026-11-10T10:00:00.000Z'), { ...stopped, current: false })).toBe('model-changed');
    });

    it('does not guess when a date is missing or unreadable', () => {
      expect(whyNotContinue(stateWith('not a date'), stopped)).toBeUndefined();
      expect(whyNotContinue(stateWith('2026-11-10T10:00:00.000Z'), { ...stopped, createdAt: '' })).toBeUndefined();
    });
  });

  describe('whether a run has no score although every question has an answer', () => {
    const noScore = (verdicts: Parameters<typeof finishedState>[0], over: Partial<EvalRunSummary> = {}) => {
      const state = finishedState(verdicts);
      Object.assign(state.runs[0], { status: 'stopped', ...over });
      return { state, run: state.runs[0] };
    };

    it('is the case when it was stopped with every question answered and a question still in an error', () => {
      const { state, run } = noScore(['pass', 'error', 'error']);
      expect(hasNoScore(state, run)).toBe(true);
    });

    it('is not the case when the run was stopped before every question was answered: there is something to carry on', () => {
      const { state, run } = noScore(['pass', 'error', 'error'], { answered: 2 });
      expect(hasNoScore(state, run)).toBe(false);
    });

    it('is not the case when no question of it is still in an error: it was asked again and the run was not closed, which Continue does', () => {
      const { state, run } = noScore(['pass', 'pass', 'pass']);
      expect(hasNoScore(state, run)).toBe(false);
    });

    it('is not the case for a run that is finished, running, or ended in an error of every question', () => {
      for (const status of ['complete', 'running', 'error'] as const) {
        const { state, run } = noScore(['pass', 'error', 'error'], { status });
        expect(hasNoScore(state, run), status).toBe(false);
      }
    });

    it('looks only at the errors of that run', () => {
      const { state, run } = noScore(['pass', 'pass', 'pass']);
      state.results.push(result('q02', 'ev-0', 'error'));
      expect(hasNoScore(state, run)).toBe(false);
    });
  });
});

describe('results', () => {
  it.each(['pass', 'partial', 'fail', 'error', 'abstained'] as const)('reads a %s result', (verdict) => {
    const parsed = resultFrom(wire(result('q02', 'ev-1', verdict)));
    expect(parsed.verdict).toBe(verdict);
    expect(parsed.questionId).toBe('q02');
    expect(parsed.score).toBeGreaterThanOrEqual(0);
    expect(parsed.score).toBeLessThanOrEqual(1);
  });

  it('reads the tables, the assistant\'s answer, the hint and the suggested fixes of a failure', () => {
    const parsed = resultFrom(wire(result('q02', 'ev-1', 'fail')));
    expect(parsed.expected).toEqual({ columns: ['Total'], rows: [[1200]], rowCount: 1, truncated: false });
    expect(parsed.actual?.rows).toEqual([[999]]);
    expect(parsed.tags).toEqual(['different-measure']);
    expect(parsed.fix).toEqual([{ route: 'user-config', text: 'Add an AI instruction that routes "total sales" to [Total Sales].' }]);
    expect(parsed.evaluatorStatus).toBe('answered');
    expect(parsed.hint).toBe('Why q02 did not pass.');
  });

  it('does not need the optional parts of a result', () => {
    const parsed = resultFrom({ questionId: 'q01', evalRunId: 'ev-1', verdict: 'error', score: 0 });
    expect(parsed).toMatchObject({ tags: [], fix: [], answer: '', hint: '', evaluatorStatus: 'none', durationMs: 0 });
    expect(parsed.expected).toBeUndefined();
    expect(parsed.actual).toBeUndefined();
  });

  it.each([
    ['a verdict it does not know', { verdict: 'great' }],
    ['a score that is text', { score: '1' }],
    ['a score that is not a number', { score: Number.NaN }],
    ['a fix route it does not know', { fix: [{ route: 'magic', text: 'x' }] }],
    ['a fix with no text', { fix: [{ route: 'process' }] }],
    ['tags that are not a list', { tags: 'dax-error' }],
    ['an assistant status it does not know', { evaluatorStatus: 'thinking' }],
    ['a table that is not an object', { expected: 'rows' }],
  ])('rejects %s', (_name, change) => {
    expect(() => resultFrom(wire({ ...result('q01', 'ev-1', 'fail'), ...(change as object) }))).toThrow(/^The server returned an invalid/);
  });

  it('cuts text that is only displayed', () => {
    const parsed = resultFrom(wire(result('q01', 'ev-1', 'fail', { answer: 'a'.repeat(9_000), hint: 'h'.repeat(2_000), tags: ['t'.repeat(100)] })));
    expect(parsed.answer).toHaveLength(4_000);
    expect(parsed.hint).toHaveLength(600);
    expect(parsed.tags[0]).toHaveLength(40);
  });

  it('puts the worst verdict first', () => {
    const order = Object.entries(VERDICT_ORDER).sort((a, b) => a[1] - b[1]).map(([verdict]) => verdict);
    expect(order).toEqual(['error', 'fail', 'partial', 'abstained', 'pass']);
  });

  it('groups the same suggested fix across questions, the most common first, and ignores passes', () => {
    const shared = { route: 'user-config' as const, text: 'Add an AI instruction.' };
    const groups = groupFixes([
      result('q01', 'ev-1', 'fail', { fix: [{ route: 'agent-editable', text: 'Describe [Sales].' }, shared] }),
      result('q02', 'ev-1', 'fail', { fix: [shared, shared] }),
      result('q03', 'ev-1', 'pass', { fix: [shared] }),
      result('q04', 'ev-1', 'partial', { fix: [shared] }),
    ]);
    expect(groups).toEqual([
      { ...shared, questionIds: ['q01', 'q02', 'q04'] },
      { route: 'agent-editable', text: 'Describe [Sales].', questionIds: ['q01'] },
    ]);
  });

  it('leaves a step of the evaluation itself out of the changes to make, and says which fixes belong to the model', () => {
    const again = { route: 'process' as const, text: 'Run this question again.' };
    const synonym = { route: 'user-config' as const, text: 'Add synonyms.' };
    expect(groupFixes([result('q01', 'ev-1', 'error', { fix: [again] }), result('q02', 'ev-1', 'fail', { fix: [again, synonym] })])).toEqual([{ ...synonym, questionIds: ['q02'] }]);
    expect(groupFixes([result('q01', 'ev-1', 'error', { fix: [again] })])).toEqual([]);
    expect([again, synonym].map(isModelFix)).toEqual([false, true]);
    expect((['agent-editable', 'user-config', 'data-agent', 'service-only'] as const).every((route) => isModelFix({ route }))).toBe(true);
  });
});

describe('the evaluation gate', () => {
  it.each(['none', 'stale', 'low', 'ok'] as const)('reads the %s state', (state) => {
    expect(gateFrom(wire(gate({ state, score: 0.5, runId: 'ev-1', finishedAt: NOW_TEXT, ackRequired: state !== 'ok', acknowledged: true })))).toMatchObject({
      state, score: 0.5, threshold: 0.8, runId: 'ev-1', acknowledged: true, ackRequired: state !== 'ok',
    });
  });

  it('rejects a state it does not know, and a gate with no threshold', () => {
    expect(() => gateFrom({ state: 'maybe', threshold: 0.8 })).toThrow('The server returned an invalid evaluation state.');
    expect(() => gateFrom({ state: 'ok' })).toThrow('The server returned an invalid threshold.');
  });

  describe('telling that the shell’s copy of it is out of date', () => {
    const at = (over: Parameters<typeof gate>[0] = {}) => evalState({ gate: gate({ state: 'ok', score: 0.9, runId: 'ev-1', finishedAt: NOW_TEXT, ackRequired: false, ...over }) });

    it('is the same for two states with the same gate, whatever else they hold', () => {
      expect(gateSignature(at())).toBe(gateSignature(at()));
      expect(gateSignature(at())).toBe(gateSignature({ ...at(), questions: questions(3) }));
    });

    it.each([
      ['state', { state: 'stale' as const }],
      ['score', { score: 0.7 }],
      ['run', { runId: 'ev-2' }],
      ['finishing time', { finishedAt: '2026-11-11T09:00:00.000Z' }],
      ['acknowledgement', { acknowledged: true }],
      ['threshold', { threshold: 0.9 }],
    ])('differs when the %s differs', (_what, over) => {
      expect(gateSignature(at(over))).not.toBe(gateSignature(at()));
    });
  });
});

describe('the whole evaluation state', () => {
  it('reads an empty state', () => {
    const parsed = evalStateFrom(wire(evalState()));
    expect(parsed.questions).toEqual([]);
    expect(parsed.set).toEqual({ approved: false, source: 'none', context: '', targetCount: 25, batchesDone: [] });
    expect(parsed.limits).toEqual({ maxQuestions: 60, concurrency: 2, batches: 5 });
    expect(parsed.backend.label).toBe('Simulated Copilot');
    expect(parsed.latestRunId).toBeUndefined();
  });

  it('reads a state with a finished run', () => {
    const source = finishedState(['pass', 'fail', 'pass']);
    const parsed = evalStateFrom(wire(source));
    expect(parsed.questions).toHaveLength(3);
    expect(parsed.results.map((item) => item.verdict)).toEqual(['pass', 'fail', 'pass']);
    expect(parsed.latestRunId).toBe('ev-1');
    expect(parsed.gate.state).toBe('low');
    expect(validQuestions(parsed)).toHaveLength(3);
  });

  it('falls back to the default limits and backend rather than refusing a state that says nothing about them', () => {
    const rest = wire(evalState()) as Record<string, unknown>;
    delete rest.limits;
    delete rest.backend;
    const parsed = evalStateFrom(rest);
    expect(parsed.limits).toEqual({ maxQuestions: 60, concurrency: 2, batches: 5 });
    expect(parsed.backend).toEqual({ id: 'simulated', label: 'Simulated assistant', note: '' });
    expect(evalStateFrom({ ...rest, limits: { concurrency: 0, batches: 'many', maxQuestions: -4 } }).limits).toEqual({ maxQuestions: 60, concurrency: 2, batches: 5 });
    expect(evalStateFrom({ ...rest, limits: { concurrency: 3 } }).limits.concurrency).toBe(3);
  });

  it.each([
    ['questions that are not a list', { questions: 'q01' }],
    ['no questions at all', { questions: undefined }],
    ['no question set', { set: undefined }],
    ['a question set with an unknown source', { set: { source: 'dreamed', batchesDone: [] } }],
    ['batches that are not numbers', { set: { source: 'none', batchesDone: ['a'] } }],
    ['a run history that is not a list', { runs: {} }],
    ['no gate', { gate: null }],
    ['an absurd number of questions', { questions: Array.from({ length: 201 }, (_, index) => wire(question(index + 1))) }],
    ['a result that is broken', { results: [{ questionId: 'q01' }] }],
  ])('rejects %s', (_name, change) => {
    expect(() => evalStateFrom({ ...(wire(evalState()) as object), ...change })).toThrow(/^The server returned an invalid/);
  });

  it('refuses a payload that is not an object', () => {
    for (const bad of [null, [], 'state', 3]) expect(() => evalStateFrom(bad)).toThrow('The server returned an invalid response.');
  });

  it('reads how the questions spread over the subject areas of the model, and has nothing when the server tells none', () => {
    const spread = coverage({ blind: ['Sales'], gaps: ['Inventory'], concentrated: { area: 'Production', questions: 4, share: 0.4 }, overused: [{ measure: 'Total Sales', questions: 3 }], unclassified: 1 });
    expect(evalStateFrom(wire(evalState({ coverage: spread }))).coverage).toEqual(spread);
    expect(evalStateFrom(wire(evalState())).coverage).toBeUndefined();
    expect('coverage' in evalStateFrom(wire(evalState()))).toBe(false);
  });

  it('keeps the page when what it is told about the coverage is wrong: the card is left out and nothing else', () => {
    const base = wire(evalState({ questions: questions(2) })) as Record<string, unknown>;
    const good = wire(coverage()) as Record<string, unknown>;
    const bad = [
      'Sales', { areas: 'Sales' }, { ...good, classified: -1 }, { ...good, tables: { used: [42], unused: [] } }, { ...good, overused: [{ measure: 'Total Sales' }] },
      { ...good, areas: Array.from({ length: 61 }, (_, index) => wire(coverageArea(`Area ${index}`, 1))) },
    ];
    for (const change of bad) {
      const parsed = evalStateFrom({ ...base, coverage: change });
      expect(parsed.coverage).toBeUndefined();
      expect(parsed.questions).toHaveLength(2);
    }
  });

  it('cuts the names of areas, measures and tables to what the card can show, and keeps a share between 0 and 1', () => {
    const long = 'N'.repeat(300);
    const parsed = coverageFrom(wire(coverage({
      areas: [coverageArea(long, 1), coverageArea('Sales', 1)], tables: { used: [long], unused: [] }, gaps: [long], blind: [long],
      concentrated: { area: long, questions: 1, share: 1.7 }, overused: [{ measure: long, questions: 5 }],
    })));
    for (const name of [parsed.areas[0].name, parsed.tables.used[0], parsed.gaps[0], parsed.blind[0], parsed.concentrated?.area, parsed.overused[0].measure]) expect(name).toHaveLength(80);
    expect(parsed.concentrated?.share).toBe(1);
  });
});

describe('what each function answers', () => {
  it('reads { state } whether the client decoded it or left it as JSON text', () => {
    const envelope = { state: wire(finishedState(['pass'])) };
    expect(stateEnvelopeFrom(envelope).questions).toHaveLength(1);
    expect(stateEnvelopeFrom(JSON.stringify(envelope)).questions).toHaveLength(1);
    expect(() => stateEnvelopeFrom({ nothing: true })).toThrow('The server returned an invalid response.');
    expect(() => stateEnvelopeFrom('not json')).toThrow();
  });

  it('reads what a batch of questions produced: the new state, how many were added, what was dropped and the notice', () => {
    const parsed = generateOutputFrom({
      state: wire(evalState()), added: 4, dropped: [{ text: 'Q?', reason: 'The query returned no rows.' }, { text: 7, reason: null }], notice: 'Done.',
    });
    expect(parsed.added).toBe(4);
    expect(parsed.dropped).toEqual([{ text: 'Q?', reason: 'The query returned no rows.' }, { text: '', reason: '' }]);
    expect(parsed.notice).toBe('Done.');
    expect(generateOutputFrom({ state: wire(evalState()) })).toMatchObject({ added: 0, dropped: [], notice: '' });
    expect(() => generateOutputFrom({ state: wire(evalState()), added: -1 })).toThrow('The server returned an invalid count.');
    expect(() => generateOutputFrom({ state: wire(evalState()), dropped: 'none' })).toThrow('The server returned an invalid collection.');
  });

  it('reads the answer to a save, a start and a question', () => {
    expect(saveOutputFrom({ state: wire(evalState()), notice: 'Saved.' }).notice).toBe('Saved.');
    expect(startOutputFrom({ state: wire(evalState()), evalRunId: 'ev-9' }).evalRunId).toBe('ev-9');
    expect(() => startOutputFrom({ state: wire(evalState()) })).toThrow('The server returned an invalid run id.');
    const answered = runQuestionOutputFrom({ result: wire(result('q01', 'ev-1', 'pass')), progress: { done: 2, total: 5 } });
    expect(answered.progress).toEqual({ done: 2, total: 5 });
    expect(answered.result.verdict).toBe('pass');
    expect(() => runQuestionOutputFrom({ result: wire(result('q01', 'ev-1')), progress: { done: -1, total: 5 } })).toThrow('The server returned an invalid count.');
    expect(() => runQuestionOutputFrom({ progress: { done: 1, total: 5 } })).toThrow('The server returned an invalid response.');
  });

  it('reads an export, with a file name that cannot leave the download folder and a type from a short list', () => {
    expect(exportOutputFrom({ filename: 'evaluation.csv', mime: 'text/csv; charset=utf-8', content: 'a,b' })).toEqual({ filename: 'evaluation.csv', mime: 'text/csv', content: 'a,b' });
    expect(exportOutputFrom({ filename: '..\\..\\evil/name:?.csv', mime: 'text/html', content: '<script>' })).toEqual({ filename: '_.._evil_name__.csv', mime: 'text/plain', content: '<script>' });
    expect(exportOutputFrom({ filename: '..', mime: 'application/json', content: '{}' }).filename).toBe('evaluation.txt');
    expect(() => exportOutputFrom({ filename: 'a.csv', mime: 'text/csv', content: 5 })).toThrow('The server returned an invalid text field.');
    expect(() => exportOutputFrom({ filename: 'a.csv', mime: 'text/csv', content: 'x'.repeat(10_000_001) })).toThrow('The server returned an invalid file.');
  });

  it('makes a safe file name out of anything', () => {
    expect(safeFileName('report 1.csv', 'x')).toBe('report 1.csv');
    expect(safeFileName('a/b\\c\u0001d', 'x')).toBe('a_b_c_d');
    expect(safeFileName('   ', 'fallback.txt')).toBe('fallback.txt');
    expect(safeFileName('n'.repeat(300), 'x')).toHaveLength(100);
  });
});

describe('queries the server will accept', () => {
  it.each([
    ['EVALUATE ROW("x", 1)', true],
    ['  evaluate\n  SUMMARIZECOLUMNS(...)', true],
    ['DEFINE MEASURE Sales[x] = 1 EVALUATE ROW("y", [x])', true],
    ['// the total\nEVALUATE ROW("x", 1)', true],
    ['/* a\nmulti-line comment */ EVALUATE ROW("x", 1)', true],
    ['-- sql style\nEVALUATE ROW("x", 1)', true],
    ['EVALUATEX', false],
    ['SELECT * FROM t', false],
    ['', false],
    ['   ', false],
    ['/* never closed EVALUATE ROW("x", 1)', false],
    ['// EVALUATE only in a comment', false],
    ['CALCULATE(1)', false],
  ])('%j is allowed: %s', (dax, allowed) => {
    expect(isReadOnlyDax(dax)).toBe(allowed);
  });
});

describe('checking a question before it is sent', () => {
  it('accepts a question with a reference query', () => {
    expect(questionIssues(editable())).toEqual({});
  });

  it('asks for the question, and for a question that is not too long', () => {
    expect(questionIssues(editable({ text: '   ' })).text).toBe('Write the question.');
    expect(questionIssues(editable({ text: 'x'.repeat(301) })).text).toBe('Keep the question to 300 characters or fewer.');
    expect(questionIssues(editable({ text: 'x'.repeat(300) })).text).toBeUndefined();
  });

  it('asks for a reference query that is read-only, and for the same in the alternatives and the cross-check', () => {
    expect(questionIssues(editable({ referenceDax: '' })).referenceDax).toBe('Add a reference query or a supplied expected answer.');
    expect(questionIssues(editable({ referenceDax: 'DELETE FROM x' })).referenceDax).toMatch(/not allowed.*EVALUATE/);
    const issues = questionIssues(editable({ variantDax: ['EVALUATE ROW("y", 1)', 'DROP'], crosscheckDax: 'nope' }));
    expect(issues.variant0).toBeUndefined();
    expect(issues.variant1).toMatch(/alternative query is not allowed/);
    expect(issues.crosscheckDax).toMatch(/cross-check query is not allowed/);
  });

  it('accepts a JSON scalar or complete table as an alternative to DAX and refuses malformed or mixed oracles', () => {
    for (const value of ['1500', '"West"', 'true', 'null', '9007199254740991', '"9007199254740993"', '{"columns":["ID"],"rows":[["9007199254740993"]]}', '{"columns":["Region","Sales"],"rows":[["West",1500]]}']) {
      expect(questionIssues(editable({ referenceDax: '', expectedAnswer: value }))).toEqual({});
    }
    for (const value of ['not json', '[1,2]', '{"columns":["X","x"],"rows":[[1,2]]}', '{"columns":["A","B"],"rows":[[1]]}', '1e400', '9007199254740993', '{"columns":["ID"],"rows":[[9007199254740993]]}']) {
      expect(questionIssues(editable({ referenceDax: '', expectedAnswer: value })).expectedAnswer).toBeTruthy();
    }
    expect(questionIssues(editable({ expectedAnswer: '1500' })).expectedAnswer).toBeTruthy();
  });

  it('asks for a query that is no longer than the server keeps, in the reference, the alternatives and the cross-check', () => {
    const long = `EVALUATE ROW("x", ${'1+'.repeat(3000)}1)`;
    const fits = `EVALUATE ROW("x", ${'1+'.repeat(2900)}1)`;
    expect(questionIssues(editable({ referenceDax: long })).referenceDax).toBe('Keep the query to 6,000 characters or fewer.');
    expect(questionIssues(editable({ referenceDax: fits, variantDax: [fits, long], crosscheckDax: long }))).toEqual({
      variant1: 'Keep the query to 6,000 characters or fewer.', crosscheckDax: 'Keep the query to 6,000 characters or fewer.',
    });
    expect(questionIssues(editable({ variantDax: [long] })).variant0).toBe('Keep the query to 6,000 characters or fewer.');
  });

  it('asks for no query on a question the model must refuse to answer', () => {
    expect(questionIssues(editable({ kind: 'unanswerable', referenceDax: '', category: 'unanswerable' }))).toEqual({});
    expect(questionIssues(editable({ kind: 'unanswerable', referenceDax: 'nonsense' }))).toEqual({});
  });

  it('sends the question trimmed, with the queries only on a question that can be answered', () => {
    expect(cleanQuestion(editable({ id: 'q04', text: '  What   is\nthe total? ', category: ' ', variantDax: [' EVALUATE ROW("y", 1) ', '', ' '], crosscheckDax: ' EVALUATE ROW("z", 1) ' }))).toEqual({
      id: 'q04', text: 'What is the total?', difficulty: 'simple', category: 'other', kind: 'answerable', ordered: false,
      referenceDax: 'EVALUATE ROW("x", [Total Sales])', variantDax: ['EVALUATE ROW("y", 1)'], crosscheckDax: 'EVALUATE ROW("z", 1)',
    });
    expect(cleanQuestion(editable({ kind: 'unanswerable', variantDax: ['EVALUATE ROW("y", 1)'], crosscheckDax: 'EVALUATE ROW("z", 1)', origin: 'user' }))).toEqual({
      text: 'What is the total sales?', difficulty: 'simple', category: 'total', kind: 'unanswerable', ordered: false, referenceDax: '', variantDax: [], crosscheckDax: '', origin: 'user',
    });
    expect(cleanQuestion(editable({ variantDax: ['a', 'b', 'c'].map((entry) => `EVALUATE ROW("${entry}", 1)`) })).variantDax).toHaveLength(2);
  });

  it('turns a question the server holds into the form that is sent back, and serializes a list of them', () => {
    const held = questionFrom(wire(question(2, { text: 'Held', referenceDax: 'EVALUATE ROW("x", 1)' })));
    expect(toEditable(held)).toEqual({
      id: 'q02', text: 'Held', difficulty: 'simple', category: 'total', kind: 'answerable', ordered: false, referenceDax: 'EVALUATE ROW("x", 1)',
      variantDax: [], crosscheckDax: '', origin: 'generated',
    });
    expect(JSON.parse(serializeQuestions([toEditable(held)]))).toHaveLength(1);
    expect(toEditable(held)).not.toHaveProperty('status');
    expect(toEditable(held)).not.toHaveProperty('ground');
  });
});

describe('reading CSV', () => {
  it('splits records on CRLF, LF and CR, and keeps an empty value', () => {
    expect(parseCsvRecords('a,b\r\nc,\nd,e\rf,g').records).toEqual([['a', 'b'], ['c', ''], ['d', 'e'], ['f', 'g']]);
  });

  it('reads quoted values with separators, doubled quotes and line breaks in them', () => {
    expect(parseCsvRecords('"a,b","say ""hi""","line\nbreak"\nx,y,z\n').records).toEqual([['a,b', 'say "hi"', 'line\nbreak'], ['x', 'y', 'z']]);
  });

  it('skips blank lines, drops a leading byte order mark and reads a last record that has no line break', () => {
    expect(parseCsvRecords('\uFEFFa,b\n\n\nc,d').records).toEqual([['a', 'b'], ['c', 'd']]);
    expect(parseCsvRecords('').records).toEqual([]);
  });

  it('reads a semicolon or a tab as the separator when the header uses one (a spreadsheet\'s regional setting)', () => {
    expect(parseCsvRecords('a;b;c\n1;2;3').records).toEqual([['a', 'b', 'c'], ['1', '2', '3']]);
    expect(parseCsvRecords('a\tb\n1\t2').records).toEqual([['a', 'b'], ['1', '2']]);
    expect(parseCsvRecords('"a;b",c\n1,2').records).toEqual([['a;b', 'c'], ['1', '2']]);
  });

  it('reports a file that ends inside a quoted value', () => {
    expect(parseCsvRecords('a,b\n"open').unterminated).toBe(true);
    expect(parseCsvRecords('a,b\n"closed",2').unterminated).toBe(false);
  });

  it('reads a golden set: the columns are found by name, in any order and any case', () => {
    const csv = ['Difficulty,Category,Question,Reference DAX,expected_answer,id', 'Hard,Ranking,"Top 3 products, by sales?","EVALUATE TOPN(3, Product)",Bike; Car,q77'].join('\n');
    const parsed = parseQuestionCsv(csv);
    expect(parsed.problems).toEqual([]);
    expect(parsed.questions).toEqual([{
      text: 'Top 3 products, by sales?', difficulty: 'complex', category: 'ranking', kind: 'answerable', ordered: false, referenceDax: 'EVALUATE TOPN(3, Product)',
      variantDax: [], crosscheckDax: '', origin: 'imported',
    }]);
  });

  it('imports full supplied JSON without approval and keeps DAX alternatives while explaining DAX precedence', () => {
    const table = '{"columns":["Region","Sales"],"rows":[["West",1500],["East",700]]}';
    const quotedTable = `"${table.replace(/"/g, '""')}"`;
    const csv = [
      'id,question,difficulty,category,kind,ordered,reference_dax,variant_dax_1,variant_dax_2,crosscheck_dax,expected_answer',
      `q01,Sales by region?,medium,group-by,answerable,no,,,,,${quotedTable}`,
      'q02,Total?,simple,total,answerable,no,EVALUATE {1},EVALUATE {2},,EVALUATE {3},1',
    ].join('\r\n');
    const parsed = parseQuestionCsv(csv);
    expect(parsed.problems).toEqual([]);
    expect(parsed.questions[0]).toMatchObject({ expectedAnswer: table, referenceDax: '', origin: 'imported' });
    expect(parsed.questions[0]).not.toHaveProperty('approveExpected');
    expect(parsed.questions[1]).toMatchObject({ referenceDax: 'EVALUATE {1}', variantDax: ['EVALUATE {2}'], crosscheckDax: 'EVALUATE {3}' });
    expect(parsed.questions[1]).not.toHaveProperty('expectedAnswer');
    expect(parsed.notes).toEqual([{ row: 3, message: 'DAX is used; expected_answer is informational for this row.' }]);
  });

  it('understands the names "text" and "dax", easy and hard, yes for ordered, and a question the model must refuse', () => {
    const csv = ['text,dax,difficulty,category,ordered,kind', 'Q one,"EVALUATE ROW(""x"",1)",easy,Group By,yes,', 'Q two,,moderate,unanswerable,,', 'Q three,EVALUATE x,whatever,,TRUE,unanswerable'].join('\n');
    const { questions: parsed, problems } = parseQuestionCsv(csv);
    expect(problems).toEqual([]);
    expect(parsed.map((item) => [item.difficulty, item.category, item.kind, item.ordered, item.referenceDax])).toEqual([
      ['simple', 'group-by', 'answerable', true, 'EVALUATE ROW("x",1)'],
      ['medium', 'unanswerable', 'unanswerable', false, ''],
      ['medium', 'other', 'unanswerable', true, ''],
    ]);
  });

  it('keeps a question that has no reference query: the server marks it for repair', () => {
    expect(parseQuestionCsv('question\nHow many orders?').questions).toMatchObject([{ text: 'How many orders?', referenceDax: '', kind: 'answerable', difficulty: 'medium', category: 'other' }]);
  });

  it('skips and reports a row it cannot use, with its row number, and keeps the others', () => {
    const csv = [
      'question,reference_dax', 'Good one,EVALUATE ROW("x",1)', ',EVALUATE ROW("x",1)', `${'x'.repeat(301)},EVALUATE ROW("x",1)`, 'Bad query,DROP TABLE x', 'Another good one,',
    ].join('\n');
    const parsed = parseQuestionCsv(csv);
    expect(parsed.questions.map((item) => item.text)).toEqual(['Good one', 'Another good one']);
    expect(parsed.rows).toBe(5);
    expect(parsed.problems).toEqual([
      { row: 3, message: 'The question is empty.' },
      { row: 4, message: 'The question is longer than 300 characters.' },
      { row: 5, message: 'The reference query must start with EVALUATE (or DEFINE).' },
    ]);
  });

  it('skips a row whose reference query is longer than the server keeps, because the server would refuse the whole file for it', () => {
    const long = `EVALUATE {${'1+'.repeat(3000)}1}`;
    const parsed = parseQuestionCsv(['question,reference_dax', `Too long,"${long}"`, 'Fine,EVALUATE ROW("x",1)'].join('\n'));
    expect(parsed.questions.map((item) => item.text)).toEqual(['Fine']);
    expect(parsed.problems).toEqual([{ row: 2, message: 'The reference query is longer than 6,000 characters.' }]);
  });

  it('adds only as many questions as there is room for, and says which rows were left out', () => {
    const csv = ['question', 'One', 'Two', 'Three'].join('\n');
    const parsed = parseQuestionCsv(csv, { room: 2 });
    expect(parsed.questions.map((item) => item.text)).toEqual(['One', 'Two']);
    expect(parsed.problems).toEqual([{ row: 4, message: 'Not added: there is room for only 2 more questions.' }]);
    expect(parseQuestionCsv(csv, { room: 0 }).problems[0].message).toBe('Not added: the question set is full.');
    expect(parseQuestionCsv('question\nOne\nTwo', { room: 1 }).problems[0].message).toBe('Not added: there is room for only 1 more question.');
  });

  it.each([
    ['an empty file', '', 'The file is empty.'],
    ['a file with only blank lines', '\n\n', 'The file is empty.'],
    ['a file with no question column', 'difficulty,category\nsimple,total', 'The first row must name the columns, and one of them must be "question".'],
    ['a header and nothing else', 'question,difficulty', 'The file has a header row but no questions.'],
  ])('refuses %s', (_name, csv, message) => {
    const parsed = parseQuestionCsv(csv);
    expect(parsed.questions).toEqual([]);
    expect(parsed.problems[0].message).toBe(message);
  });

  it('refuses a file that is far too large, and warns about a file that ends inside a quote', () => {
    expect(parseQuestionCsv(`question\n${'x'.repeat(1_000_001)}`).problems[0].message).toBe('The file is too large. Use a file under 1 MB.');
    const open = parseQuestionCsv('question\nFine\n"Unfinished');
    expect(open.problems.at(-1)?.message).toBe('The file ends inside a quoted value, so the last row may be incomplete.');
    expect(open.questions.map((item) => item.text)).toContain('Fine');
  });
});

describe('showing values', () => {
  it('shows the values of a result table as a person reads them', () => {
    expect([null, 1234.5, 0, 0.1 + 0.2, 1234567.891234567, 1e-9, -42, true, false, 'text'].map(formatCell)).toEqual([
      '(blank)', '1,234.5', '0', '0.3', '1,234,567.891235', '1.000e-9', '-42', 'TRUE', 'FALSE', 'text',
    ]);
  });

  it('estimates the minutes of a run from the number of questions and how many are answered at once', () => {
    expect([[25, 2], [24, 2], [1, 2], [0, 2], [5, 0], [7, 3]].map(([count, at]) => minutesFor(count, at))).toEqual([13, 12, 1, 1, 5, 3]);
  });

  it('makes an id for an element of the page out of a value the server sent', () => {
    expect(domId('result', 'q01')).toBe('result-q01');
    expect(domId('result', 'a b/c"d')).toBe('result-a_b_c_d');
  });

  it('shows a date and time, and leaves a value that is not a date as it came', () => {
    expect(formatWhen('2026-11-10T09:00:00.000Z')).toContain('2026');
    expect(formatDay('2026-11-10T09:00:00.000Z')).toContain('2026');
    expect(formatDay('2026-11-10T09:00:00.000Z')).not.toMatch(/:/);
    expect(formatWhen('not a date')).toBe('not a date');
    expect(formatDay('not a date')).toBe('not a date');
    expect(formatWhen(undefined)).toBe('');
    expect(formatDay('')).toBe('');
  });

  it('finds what the Tab key reaches in the order of the page, and skips what is hidden in a closed disclosure', () => {
    document.body.innerHTML = '<div id="root"><button id="a">a</button><textarea id="t"></textarea><details><summary id="s">s</summary><input id="hidden"></details><button id="d" disabled>d</button><a href="#x" id="l">l</a></div>';
    expect(tabbables(document.getElementById('root')!).map((element) => element.id)).toEqual(['a', 't', 's', 'l']);
    document.querySelector('details')!.setAttribute('open', '');
    expect(tabbables(document.getElementById('root')!).map((element) => element.id)).toEqual(['a', 't', 's', 'hidden', 'l']);
    document.body.innerHTML = '';
  });
});

describe('wording', () => {
  it('keeps from a notice about a batch only what the headline and the list of dropped questions do not already say', () => {
    expect(beyondRoutine('Added 5 questions (batch 1 of 5).')).toBe('');
    expect(beyondRoutine('Added 1 question (batch 5 of 5).')).toBe('');
    expect(beyondRoutine('Added 4 questions (batch 2 of 5). 1 question was dropped: see the list.')).toBe('');
    expect(beyondRoutine('Added 3 questions (batch 3 of 5). 2 questions were dropped: see the list. 1 cross-check query could not run and was ignored.')).toBe('1 cross-check query could not run and was ignored.');
    expect(beyondRoutine('The agent wrote questions, but none of them could be used. 2 questions were dropped: see the list.')).toBe('The agent wrote questions, but none of them could be used.');
    expect(beyondRoutine('Added 1 question (batch 5 of 5). The agent stopped before it finished, but its questions were kept.')).toBe('The agent stopped before it finished, but its questions were kept.');
    expect(beyondRoutine('Three questions were not usable.')).toBe('Three questions were not usable.');
    expect(beyondRoutine('')).toBe('');
  });

  it('labels a confidence the way the page explains it', () => {
    expect([1, 0.8, 0.79, 0.6, 0.59, 0].map(labelFor)).toEqual(['high', 'high', 'medium', 'medium', 'low', 'low']);
  });

  it('writes a percentage with a space, and counts in plain words', () => {
    expect(percent(0.864)).toBe('86 %');
    expect(percent(0)).toBe('0 %');
    expect(percent(0.8)).toBe('80 %');
    expect(percent(0.6)).toBe('60 %');
    expect(plural(1, 'question')).toBe('1 question');
    expect(plural(3, 'question')).toBe('3 questions');
    expect(plural(0, 'batch', 'batches')).toBe('0 batches');
    expect(plural(2, 'batch', 'batches')).toBe('2 batches');
  });

  it('never rounds a score up to the bar of the label it has not earned: "80 %" beside "medium" would contradict itself', () => {
    expect(percent(0.796)).toBe('79.6 %');
    expect(percent(0.799)).toBe('79.9 %');
    expect(percent(0.596)).toBe('59.6 %');
    expect(percent(0.79)).toBe('79 %');
  });

  it('finds the questions that can run', () => {
    expect(validQuestions(evalState({ questions: questions(4, (n) => (n === 2 ? { status: 'invalid' } : {})) })).map((item) => item.id)).toEqual(['q01', 'q03', 'q04']);
  });
});
