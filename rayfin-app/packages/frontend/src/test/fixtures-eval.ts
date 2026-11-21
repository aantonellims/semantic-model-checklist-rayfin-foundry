import { vi } from 'vitest';
import { CAPACITY_LIMIT_TEXT, CAPACITY_TAG, QUERY_BLOCK_TAG, QUERY_BLOCK_TEXT } from '@/capacity';
import type {
  ContextSuggestion, CoverageArea, EditableQuestion, EvalCoverage, EvalQuestion, EvalResult, EvalRunSummary, EvalState, EvaluationGate, GroundTruth, ResultTable, Verdict,
} from '@/eval-data';
import type { ImproveContext } from '@/improve-data';
import type { PageProps } from '@/page-contracts';
import type { Run } from '@/review-data';

/** Valid sample payloads, and a stateful fake of the nine evaluation functions that the specs of the Evaluate page share. */

export const RUN_ID = 'run-1';
export const NOW = '2026-11-10T09:00:00.000Z';

export const run: Run = { id: RUN_ID, displayName: 'Sample model', modelUrl: '', dataAgentUrl: '', agentModel: 'test-deployment', status: 'complete' };

export const qid = (n: number) => `q${String(n).padStart(2, '0')}`;

export function ground(over: Partial<GroundTruth> = {}): GroundTruth {
  return { columns: ['Region', 'Total Sales'], rowCount: 12, sample: [['East', 1200.5], ['West', 980], ['North', null]], truncated: false, frozenAt: NOW, ...over };
}

export function question(n: number, over: Partial<EvalQuestion> = {}): EvalQuestion {
  return {
    id: qid(n), text: `What is the total sales for region ${n}?`, difficulty: 'simple', category: 'total', kind: 'answerable', ordered: false, area: '',
    referenceDax: `EVALUATE ROW("Total", [Total Sales ${n}])`, variantDax: [], crosscheckDax: '', origin: 'generated', status: 'ok', invalidReason: '',
    ground: ground(), ...over,
  };
}
export const questions = (count: number, over: (n: number) => Partial<EvalQuestion> = () => ({})) => Array.from({ length: count }, (_, index) => question(index + 1, over(index + 1)));

export function table(over: Partial<ResultTable> = {}): ResultTable {
  return { columns: ['Total'], rows: [[1200]], rowCount: 1, truncated: false, ...over };
}

const SCORES: Record<Verdict, number> = { pass: 1, partial: 0.5, fail: 0, error: 0, abstained: 0.75 };

export function result(questionId: string, evalRunId: string, verdict: Verdict = 'pass', over: Partial<EvalResult> = {}): EvalResult {
  const failing = verdict === 'fail' || verdict === 'partial';
  return {
    questionId, evalRunId, verdict, score: SCORES[verdict],
    tags: verdict === 'fail' ? ['different-measure'] : verdict === 'partial' ? ['extra-rows'] : verdict === 'error' ? ['dax-error'] : [],
    evaluatorStatus: verdict === 'abstained' ? 'needs_clarification' : verdict === 'error' ? 'none' : 'answered',
    answer: verdict === 'error' ? '' : 'The total sales is 1,234.', assumptions: verdict === 'error' ? '' : 'Assumed the current fiscal year.',
    evaluatorDax: verdict === 'error' ? '' : 'EVALUATE ROW("Total", [Sales Amount])',
    ...(verdict === 'error' || verdict === 'abstained' ? {} : { expected: table(), actual: failing ? table({ rows: [[999]] }) : table() }),
    hint: verdict === 'pass' ? '' : `Why ${questionId} did not pass.`,
    fix: verdict === 'fail' ? [{ route: 'user-config', text: 'Add an AI instruction that routes "total sales" to [Total Sales].' }] : [],
    durationMs: 42_000, at: NOW, ...over,
  };
}

export function runSummary(id: string, over: Partial<EvalRunSummary> = {}): EvalRunSummary {
  return { id, backend: 'simulated', status: 'complete', createdAt: NOW, finishedAt: NOW, current: true, questionCount: 25, answered: 25, ...over };
}

export const coverageArea = (name: string, questions: number, over: Partial<CoverageArea> = {}): CoverageArea => (
  { name, measures: 6, exposed: 6, questions, measuresUsed: Math.min(questions, 6), mentioned: false, ...over }
);

/** How a set of questions spreads over a model of three subject areas, as the server tells it. */
export function coverage(over: Partial<EvalCoverage> = {}): EvalCoverage {
  const areas = over.areas ?? [coverageArea('Production', 4), coverageArea('Sales', 3), coverageArea('Inventory', 3)];
  return {
    areas, classified: areas.reduce((sum, area) => sum + area.questions, 0), unclassified: 0,
    tables: { used: ['Sales', 'ProductionLog', 'Products'], unused: ['Assets'] }, gaps: [], blind: [], overused: [], ...over,
  };
}

export function gate(over: Partial<EvaluationGate> = {}): EvaluationGate {
  return { state: 'none', threshold: 0.8, ackRequired: true, acknowledged: false, ...over };
}

export function evalState(over: Partial<EvalState> = {}): EvalState {
  return {
    questions: [], set: { approved: false, source: 'none', context: '', targetCount: 25, batchesDone: [] }, runs: [], results: [], gate: gate(),
    limits: { maxQuestions: 60, concurrency: 2, batches: 5 }, backend: { id: 'simulated', label: 'Simulated Copilot', note: 'It approximates Copilot; it is not Copilot.' },
    ...over,
  };
}

/** A finished run with the given verdicts, one per question, as the server would hold it after `evalFinishRun`. */
export function finishedState(verdicts: Verdict[], over: Partial<EvalState> = {}): EvalState {
  const items = questions(verdicts.length);
  const id = 'ev-1';
  const results = items.map((item, index) => result(item.id, id, verdicts[index]));
  const confidence = results.reduce((sum, item) => sum + item.score, 0) / (results.length || 1);
  const count = (verdict: Verdict) => verdicts.filter((entry) => entry === verdict).length;
  return evalState({
    questions: items, set: { approved: true, source: 'generated', context: '', targetCount: 25, batchesDone: [0, 1, 2, 3, 4] },
    runs: [runSummary(id, {
      questionCount: items.length, answered: items.length, confidence, passRate: count('pass') / (items.length || 1),
      label: confidence >= 0.8 ? 'high' : confidence >= 0.6 ? 'medium' : 'low',
      counts: { pass: count('pass'), partial: count('partial'), fail: count('fail'), error: count('error'), abstained: count('abstained') },
      byDifficulty: { simple: { total: items.length, passed: count('pass') } }, byCategory: { total: { total: items.length, passed: count('pass') } },
    })],
    latestRunId: id, results,
    gate: gate({ state: confidence >= 0.8 ? 'ok' : 'low', score: confidence, runId: id, finishedAt: NOW, ackRequired: confidence < 0.8 }),
    ...over,
  });
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const WEIGHT = { simple: 1, medium: 2, complex: 3, 'very-complex': 4 } as const;

/**
 * The server as the page sees it: every function answers from one state that the calls change, the way the real ones do.
 * Set `hold` to make calls wait, `fail` to make one fail, or replace any `functions.<name>.invoke` for a single test.
 */
export class FakeEval {
  state: EvalState;
  tokens = 0;
  inFlight = 0;
  maxInFlight = 0;
  /** The verdict the fake assistant earns for each question; everything else passes. */
  verdicts = new Map<string, Verdict>();
  /** Questions whose queries Fabric refuses because its capacity is over its limits: the server shows the refusal and saves nothing. */
  refused = new Set<string>();
  /** Questions whose queries Power BI refuses because it blocks the account: the server shows the block and saves nothing. */
  blocked = new Set<string>();
  /** Called with the question id before the fake assistant answers; the call stays in flight until it settles. */
  beforeAnswer?: (questionId: string) => Promise<void> | void;
  /** Questions the next `evalGenerate` adds, by batch; default five per batch. */
  perBatch = 5;
  dropped: { text: string; reason: string }[] = [];
  notice = '';
  improveContext: ImproveContext = { consumption: 'both', stability: 'unknown', business: '' };
  suggestion: ContextSuggestion = {
    context: 'The model describes sales by region.',
    evidence: [{ path: 'definition/tables/Sales.tmdl', quote: 'table Sales' }],
    unknowns: ['Who uses the model?'],
  };
  private nextQuestion: number;
  private nextRun = 1;
  private tick = 0;

  constructor(state: EvalState = evalState()) {
    this.state = clone(state);
    this.nextQuestion = this.state.questions.length + 1;
    this.improveContext.business = state.sharedContext ?? '';
  }

  /** The server's clock: every change it saves is a second later than the one before, starting just after `NOW`. */
  private stamp() {
    return new Date(Date.parse(NOW) + ++this.tick * 1000).toISOString();
  }

  readonly functions = {
    evalState: { invoke: vi.fn(async () => ({ state: clone(this.state) })) },
    evalSuggestContext: { invoke: vi.fn(async () => ({ suggestion: clone(this.suggestion) })) },
    improveState: {
      invoke: vi.fn(async () => ({
        state: { writes: { enabled: false, reason: '' }, context: clone(this.improveContext), plan: [], proposals: [], backups: [], changes: [] },
      })),
    },
    improveSaveContext: {
      invoke: vi.fn(async (input: { runId: string; contextJson: string }) => {
        this.improveContext = JSON.parse(input.contextJson) as ImproveContext;
        this.state.sharedContext = this.improveContext.business;
        return { state: clone(this.state) };
      }),
    },
    evalGenerate: {
      invoke: vi.fn(async (input: { runId: string; batch: number; businessContext: string; userToken: string }) => {
        if (this.state.set.batchesDone.includes(input.batch)) {
          return { state: clone(this.state), added: 0, dropped: [], notice: `Batch ${input.batch + 1} of 5 was already written. Delete the questions you do not want to get a fresh set.` };
        }
        const added = Array.from({ length: this.perBatch }, () => question(this.nextQuestion++, { difficulty: input.batch < 2 ? 'simple' : 'medium' }));
        this.state.questions.push(...added);
        if (!this.state.set.batchesDone.includes(input.batch)) this.state.set.batchesDone.push(input.batch);
        this.state.set.source = 'generated';
        this.state.set.context = input.businessContext;
        this.state.set.updatedAt = this.stamp();
        return { state: clone(this.state), added: added.length, dropped: this.dropped, notice: this.notice };
      }),
    },
    evalSaveQuestions: {
      invoke: vi.fn(async (input: { runId: string; questions: string; userToken: string }) => {
        const incoming = JSON.parse(input.questions) as EditableQuestion[];
        const before = new Map(this.state.questions.map((item) => [item.id, item]));
        this.state.questions = incoming.map((item) => {
          const known = item.id ? before.get(item.id) : undefined;
          const id = known?.id ?? qid(this.nextQuestion++);
          const manual = !!item.expectedAnswer;
          const unchanged = !!known && known.text === item.text && known.ordered === item.ordered
            && known.expectedAnswer === item.expectedAnswer && known.referenceDax === item.referenceDax;
          const expectedApproved = manual && (item.approveExpected === true || (unchanged && known?.expectedApproved === true));
          const bad = item.kind === 'answerable' && (manual ? !expectedApproved : !item.referenceDax || item.referenceDax.includes('FAIL'));
          return {
            id, text: item.text, difficulty: item.difficulty, category: item.category, kind: item.kind, ordered: item.ordered, area: known?.area ?? '',
            referenceDax: item.referenceDax, variantDax: item.variantDax ?? [], crosscheckDax: item.crosscheckDax ?? '', origin: item.origin ?? 'user',
            status: bad ? 'invalid' : 'ok', invalidReason: bad ? manual ? 'Review and approve this supplied expected answer before it can be scored.' : 'The reference query returned no rows.' : '',
            ...(manual ? { expectedAnswer: item.expectedAnswer, expectedApproved } : {}),
            ...(item.referenceDax && !item.refreshReference && (item.approveReference || (unchanged && known?.referenceReviewed)) ? { referenceReviewed: true } : {}),
            ...(bad || item.kind === 'unanswerable' ? {} : { ground: ground() }),
          } satisfies EvalQuestion;
        });
        this.state.set.approved = incoming.length > 0;
        this.state.set.source = !incoming.length ? 'none' : incoming.some((item) => item.origin === 'imported') ? 'mixed' : 'edited';
        if (!incoming.length) this.state.set.batchesDone = [];
        this.state.set.updatedAt = this.stamp();
        return { state: clone(this.state), notice: incoming.some((item) => item.refreshReference)
          ? 'The expected result was refreshed. Review it again before marking the reference DAX reviewed.' : `${incoming.length} questions saved.` };
      }),
    },
    evalStartRun: {
      invoke: vi.fn(async () => {
        const id = `ev-${this.nextRun++}`;
        const valid = this.state.questions.filter((item) => item.status === 'ok');
        this.state.runs.unshift(runSummary(id, { status: 'running', createdAt: this.stamp(), finishedAt: undefined, questionCount: valid.length, answered: 0 }));
        this.state.latestRunId = id;
        this.state.results = [];
        return { state: clone(this.state), evalRunId: id };
      }),
    },
    evalRunQuestion: {
      invoke: vi.fn(async (input: { runId: string; evalRunId: string; questionId: string; userToken: string }) => {
        this.maxInFlight = Math.max(this.maxInFlight, ++this.inFlight);
        try {
          await this.beforeAnswer?.(input.questionId);
        } finally {
          this.inFlight--;
        }
        const total = this.state.questions.filter((item) => item.status === 'ok').length;
        if (this.refused.has(input.questionId)) {
          const refusal = result(input.questionId, input.evalRunId, 'error', { tags: [CAPACITY_TAG], hint: CAPACITY_LIMIT_TEXT });
          return { result: clone(refusal), progress: { done: this.state.results.length, total } };
        }
        if (this.blocked.has(input.questionId)) {
          const block = result(input.questionId, input.evalRunId, 'error', { tags: [QUERY_BLOCK_TAG], hint: QUERY_BLOCK_TEXT });
          return { result: clone(block), progress: { done: this.state.results.length, total } };
        }
        const answer = result(input.questionId, input.evalRunId, this.verdicts.get(input.questionId) ?? 'pass');
        this.state.results = [...this.state.results.filter((item) => item.questionId !== input.questionId), answer];
        const summary = this.state.runs.find((item) => item.id === input.evalRunId);
        if (summary) summary.answered = this.state.results.length;
        return { result: clone(answer), progress: { done: this.state.results.length, total } };
      }),
    },
    evalFinishRun: {
      invoke: vi.fn(async (input: { runId: string; evalRunId: string }) => {
        const summary = this.state.runs.find((item) => item.id === input.evalRunId);
        if (!summary) throw new Error('This evaluation run was not found.');
        const valid = this.state.questions.filter((item) => item.status === 'ok');
        const results = this.state.results.filter((item) => item.evalRunId === input.evalRunId);
        let points = 0;
        let weights = 0;
        for (const item of results) {
          const weight = WEIGHT[valid.find((entry) => entry.id === item.questionId)?.difficulty ?? 'simple'];
          points += weight * item.score;
          weights += weight;
        }
        const confidence = weights ? points / weights : 0;
        const count = (verdict: Verdict) => results.filter((item) => item.verdict === verdict).length;
        Object.assign(summary, {
          status: valid.every((item) => results.some((entry) => entry.questionId === item.id)) ? 'complete' : 'stopped', finishedAt: NOW, answered: results.length,
          confidence, passRate: count('pass') / (results.length || 1), label: confidence >= 0.8 ? 'high' : confidence >= 0.6 ? 'medium' : 'low',
          counts: { pass: count('pass'), partial: count('partial'), fail: count('fail'), error: count('error'), abstained: count('abstained') },
          byDifficulty: { simple: { total: results.length, passed: count('pass') } }, byCategory: { total: { total: results.length, passed: count('pass') } },
        });
        if (summary.status === 'complete') {
          this.state.gate = gate({ state: confidence >= 0.8 ? 'ok' : 'low', score: confidence, runId: summary.id, finishedAt: NOW, ackRequired: confidence < 0.8 });
        }
        return { state: clone(this.state) };
      }),
    },
    evalAcknowledge: { invoke: vi.fn(async () => ({ gate: clone(this.state.gate) })) },
    evalExport: {
      invoke: vi.fn(async (input: { runId: string; evalRunId: string; format: string }) => ({
        filename: input.evalRunId ? `evaluation-${input.format}.${input.format === 'md' ? 'md' : input.format === 'json' ? 'json' : 'csv'}` : `questions-${input.format}.csv`,
        mime: input.format === 'json' ? 'application/json' : input.format === 'md' ? 'text/markdown' : 'text/csv',
        content: `exported ${input.format}`,
      })),
    },
    evalDelete: {
      invoke: vi.fn(async () => {
        this.state = evalState({ limits: this.state.limits, backend: this.state.backend });
        this.nextQuestion = 1;
        return { state: clone(this.state) };
      }),
    },
  };

  readonly client = { functions: this.functions, auth: undefined } as unknown as PageProps['client'];

  /** Every id the page asked `evalRunQuestion` to answer, in order. */
  asked(): string[] {
    return this.functions.evalRunQuestion.invoke.mock.calls.map(([input]) => input.questionId);
  }
}

export function pageProps(fake: FakeEval, over: Partial<PageProps> = {}): PageProps {
  return {
    client: fake.client, run, sections: [], results: [], signedIn: true, accountName: 'Test User', foundryReady: true, shellBusy: false,
    withToken: vi.fn(async (_needs: unknown, work: (userToken: string) => Promise<unknown>) => work(`test-token-${++fake.tokens}`)) as unknown as PageProps['withToken'],
    applyReviewState: vi.fn(), openFinding: vi.fn(), rerunItems: vi.fn(), goTo: vi.fn(), setBusy: vi.fn(),
    ...over,
  };
}

/** A promise that is settled from outside, for specs that must hold a call in flight. */
export function latch<T = void>() {
  let open!: (value: T) => void;
  let fail!: (reason: unknown) => void;
  const opened = new Promise<T>((resolve, reject) => { open = resolve; fail = reject; });
  return { opened, open, fail };
}
