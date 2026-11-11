import { ArrowRight, ChevronDown, ChevronRight } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { isModelFix, percent, VERDICT_ORDER, type EvalQuestion, type EvalResult, type Verdict } from '@/eval-data';
import { RouteTag, TagChip, VerdictBadge } from '@/evaluate/chips';
import { domId } from '@/evaluate/format';
import { ASSISTANT_STATUS_LABEL } from '@/evaluate/labels';
import { RowsTable } from '@/evaluate/RowsTable';
import { button } from '@/ui';

type Filter = 'all' | Verdict;
const FILTERS: { key: Filter; label: string }[] = [
  { key: 'all', label: 'All' }, { key: 'pass', label: 'Passed' }, { key: 'partial', label: 'Partial' },
  { key: 'fail', label: 'Failed' }, { key: 'error', label: 'Errors' }, { key: 'abstained', label: 'Abstained' },
];
const RAIL: Record<Verdict, string> = {
  pass: 'border-l-emerald-500', partial: 'border-l-amber-400', fail: 'border-l-rose-500', error: 'border-l-rose-700', abstained: 'border-l-sky-500',
};

const focusRing = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{title}</h4>
      {children}
    </div>
  );
}

function Query({ label, text }: { label: string; text: string }) {
  return (
    <details className="text-sm">
      <summary className={`w-fit cursor-pointer rounded font-medium text-primary ${focusRing}`}>{label}</summary>
      <pre role="region" aria-label={label} tabIndex={0} className="mt-2 max-h-56 overflow-auto rounded-lg bg-slate-100 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{text}</pre>
    </details>
  );
}

function Details({ result, question, onImprove }: { result: EvalResult; question?: EvalQuestion; onImprove: () => void }) {
  const unanswerable = question?.kind === 'unanswerable';
  const seconds = Math.round(result.durationMs / 1000);
  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2">
        <Section title="Expected">
          {result.expected
            ? <RowsTable caption={`Expected result of ${result.questionId}`} columns={result.expected.columns} rows={result.expected.rows} rowCount={result.expected.rowCount} truncated={result.expected.truncated} />
            : <p className="text-sm text-slate-600">{unanswerable ? 'No answer is expected: the model cannot answer this question.' : 'No expected result was kept for this question.'}</p>}
        </Section>
        <Section title="What the assistant returned">
          {result.actual
            ? <RowsTable caption={`Result the assistant returned for ${result.questionId}`} columns={result.actual.columns} rows={result.actual.rows} rowCount={result.actual.rowCount} truncated={result.actual.truncated} />
            : <p className="text-sm text-slate-600">The assistant returned no data.</p>}
        </Section>
      </div>
      <Section title="What the assistant said">
        <p className="text-sm text-slate-600">{ASSISTANT_STATUS_LABEL[result.evaluatorStatus]}.</p>
        {result.answer && <blockquote className="border-l-2 border-slate-300 pl-3 text-sm break-words whitespace-pre-wrap text-slate-800">{result.answer}</blockquote>}
        {result.assumptions && <p className="text-sm break-words text-slate-600"><span className="font-medium text-slate-800">Assumptions: </span>{result.assumptions}</p>}
      </Section>
      {(result.evaluatorDax || question?.referenceDax) && (
        <div className="space-y-2">
          {result.evaluatorDax && <Query label="Query the assistant ran" text={result.evaluatorDax} />}
          {question?.referenceDax && <Query label="Reference query" text={question.referenceDax} />}
        </div>
      )}
      {result.fix.length > 0 && (
        <Section title="Suggested fixes">
          <ul className="space-y-2.5">
            {result.fix.map((fix, index) => (
              <li key={`${index}-${fix.text}`} className="flex flex-col items-start gap-1.5 text-sm sm:flex-row sm:gap-3">
                <span className="shrink-0 sm:w-56"><RouteTag route={fix.route} /></span>
                <span className="min-w-0 flex-1 text-slate-800">{fix.text}</span>
              </li>
            ))}
          </ul>
          {result.fix.some(isModelFix) && <button type="button" className={button} onClick={onImprove}>Open Improve<ArrowRight className="size-4" aria-hidden /></button>}
        </Section>
      )}
      {seconds > 0 && <p className="text-xs text-slate-500">{`Answered in ${seconds} s.`}</p>}
    </div>
  );
}

function Row({ result, question, open, onToggle, onImprove }: { result: EvalResult; question?: EvalQuestion; open: boolean; onToggle: () => void; onImprove: () => void }) {
  const panelId = domId('result-details', result.questionId);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <li className={`rounded-xl border border-l-4 border-slate-200 bg-white ${RAIL[result.verdict]}`}>
      <button type="button" aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={onToggle}
        className={`flex w-full items-start gap-3 rounded-xl px-4 py-3 text-left hover:bg-slate-50/80 ${focusRing}`}>
        <Chevron className="mt-1 size-4 shrink-0 text-slate-500" aria-hidden />
        <span className="min-w-0 flex-1 space-y-1">
          <span className="flex flex-wrap items-center gap-2">
            <VerdictBadge verdict={result.verdict} />
            <span className="text-xs tabular-nums text-slate-500">Score {percent(result.score)}</span>
            <span className="font-mono text-xs text-slate-500">{result.questionId}</span>
          </span>
          <span className="block text-sm font-medium leading-snug break-words text-slate-900">{question?.text ?? 'This question was deleted after the run.'}</span>
        </span>
      </button>
      {result.verdict !== 'pass' && (result.hint || result.tags.length > 0) && (
        <div className="space-y-2 px-4 pb-3 pl-11">
          {result.hint && <p className="text-sm leading-relaxed break-words text-slate-700">{result.hint}</p>}
          {result.tags.length > 0 && <ul aria-label="Why it lost points" className="flex flex-wrap gap-1.5">{result.tags.map((tag) => <li key={tag}><TagChip tag={tag} /></li>)}</ul>}
        </div>
      )}
      {open && <div id={panelId} className="border-t border-slate-100 px-4 py-4 pl-11"><Details result={result} question={question} onImprove={onImprove} /></div>}
    </li>
  );
}

type Props = { results: EvalResult[]; questions: EvalQuestion[]; onImprove: () => void };

/** Every question's result, the worst first, each opening to why it lost points and what would help. */
export function ResultList({ results, questions, onImprove }: Props) {
  const [filter, setFilter] = useState<Filter>('all');
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const count = (verdict: Verdict) => results.filter((result) => result.verdict === verdict).length;
  const effective = filter === 'all' || count(filter) > 0 ? filter : 'all';
  const text = new Map(questions.map((question) => [question.id, question]));
  const visible = results
    .filter((result) => effective === 'all' || result.verdict === effective)
    .sort((a, b) => VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict] || a.questionId.localeCompare(b.questionId, undefined, { numeric: true }));
  const toggle = (id: string) => setOpen((previous) => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return (
    <div className="space-y-3">
      <div role="group" aria-label="Show results" className="flex flex-wrap gap-2">
        {FILTERS.map(({ key, label }) => {
          const total = key === 'all' ? results.length : count(key);
          const active = effective === key;
          return (
            <button key={key} type="button" aria-pressed={active} disabled={key !== 'all' && total === 0} onClick={() => setFilter(key)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${focusRing} ${active
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-slate-200 bg-white text-slate-700 enabled:hover:border-primary/50 enabled:hover:bg-primary/5 enabled:hover:text-primary'}`}>
              {label} ({total})
            </button>
          );
        })}
      </div>
      <p role="status" className="text-xs text-slate-500">{`Showing ${visible.length} of ${results.length} results, the ones that need attention first.`}</p>
      <ul aria-label="Results by question" className="space-y-2.5">
        {visible.map((result) => (
          <Row key={result.questionId} result={result} question={text.get(result.questionId)} open={open.has(result.questionId)} onToggle={() => toggle(result.questionId)} onImprove={onImprove} />
        ))}
      </ul>
    </div>
  );
}
