import { ChevronDown, ChevronRight, CircleAlert, CircleCheck, Pencil, Trash2 } from 'lucide-react';
import { Fragment, useState } from 'react';
import type { EvalQuestion } from '@/eval-data';
import { Chip, DifficultyChip, KindBadge } from '@/evaluate/chips';
import { domId, formatWhen } from '@/evaluate/format';
import { categoryLabel } from '@/evaluate/labels';
import { RowsTable } from '@/evaluate/RowsTable';
import { button, compact } from '@/ui';

type Props = {
  questions: EvalQuestion[];
  disabled: boolean;
  onEdit: (question: EvalQuestion, opener: HTMLElement) => void;
  onDelete: (question: EvalQuestion, opener: HTMLElement) => void;
};

function Code({ label, text }: { label: string; text: string }) {
  return (
    <div className="space-y-1">
      <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</p>
      <pre role="region" aria-label={label} tabIndex={0} className="max-h-48 overflow-auto rounded-lg bg-slate-100 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{text}</pre>
    </div>
  );
}

function Details({ question }: { question: EvalQuestion }) {
  const { ground } = question;
  return (
    <div className="space-y-3">
      {question.status === 'invalid' && <p className="text-sm text-rose-800">{question.invalidReason || 'The server could not use this question.'} Edit it to fix this, or delete it. It is not run until it is valid.</p>}
      {question.kind === 'unanswerable'
        ? <p className="text-sm text-slate-700">The model has no data for this question. The assistant passes only by saying that it cannot answer, instead of guessing.</p>
        : question.referenceDax && <Code label="Reference query" text={question.referenceDax} />}
      {question.variantDax.map((variant, index) => <Code key={`${index}-${variant}`} label={`Accepted alternative ${index + 1}`} text={variant} />)}
      {question.crosscheckDax && <Code label="Cross-check query" text={question.crosscheckDax} />}
      {ground && (
        <div className="max-w-2xl space-y-1.5">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Expected result{ground.frozenAt ? ` (worked out ${formatWhen(ground.frozenAt)})` : ''}</p>
          <RowsTable caption={`Expected result of ${question.id}`} columns={ground.columns} rows={ground.sample} rowCount={ground.rowCount} truncated={ground.truncated} />
        </div>
      )}
      {question.ordered && <p className="text-xs text-slate-500">The order of the rows matters for this question.</p>}
    </div>
  );
}

/** What the question's expected result is, in one short phrase that also opens the details. */
function preview(question: EvalQuestion): string {
  if (question.kind === 'unanswerable') return 'No answer expected';
  if (question.status === 'invalid' || !question.ground) return 'Not available';
  const { rowCount } = question.ground;
  return `${rowCount} ${rowCount === 1 ? 'row' : 'rows'}`;
}

/** The test questions, one per row, with what each is for, whether it can run, and (on request) its reference query and expected result. */
export function QuestionTable({ questions, disabled, onEdit, onDelete }: Props) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) => setOpen((previous) => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return (
    <div className="overflow-x-auto rounded-xl border border-slate-200">
      <table className="w-full min-w-[56rem] text-sm">
        <caption className="sr-only">Test questions</caption>
        <thead>
          <tr className="bg-slate-50/70 text-left text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            <th scope="col" className="w-14 px-3 py-2.5">ID</th>
            <th scope="col" className="px-3 py-2.5">Question</th>
            <th scope="col" className="px-3 py-2.5">Difficulty</th>
            <th scope="col" className="px-3 py-2.5">Category</th>
            <th scope="col" className="px-3 py-2.5">Type</th>
            <th scope="col" className="px-3 py-2.5">Status</th>
            <th scope="col" className="px-3 py-2.5">Expected result</th>
            <th scope="col" className="w-44 px-3 py-2.5">Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {questions.map((question) => {
            const expanded = open.has(question.id);
            const panelId = domId('question-details', question.id);
            return (
              <Fragment key={question.id}>
                <tr className={`align-top ${question.status === 'invalid' ? 'bg-rose-50/40' : ''}`}>
                  <td className="px-3 py-3 font-mono text-xs text-slate-500">{question.id}</td>
                  <td className="max-w-md px-3 py-3 leading-snug break-words text-slate-900">{question.text}</td>
                  <td className="px-3 py-3"><DifficultyChip difficulty={question.difficulty} /></td>
                  <td className="px-3 py-3 text-slate-600">{categoryLabel(question.category)}</td>
                  <td className="px-3 py-3">{question.kind === 'unanswerable' ? <KindBadge /> : <span className="text-slate-500">Answerable</span>}</td>
                  <td className="px-3 py-3">
                    {question.status === 'ok'
                      ? <Chip tone="emerald" icon={CircleCheck}>Ready</Chip>
                      : <div className="space-y-1"><Chip tone="rose" icon={CircleAlert}>Invalid</Chip><p className="max-w-48 text-xs leading-snug text-rose-800">{question.invalidReason}</p></div>}
                  </td>
                  <td className="px-3 py-3">
                    <button type="button" aria-expanded={expanded} aria-controls={expanded ? panelId : undefined} aria-label={`${preview(question)}, ${expanded ? 'hide' : 'show'} details of ${question.id}`}
                      className="inline-flex items-center gap-1 rounded text-left text-slate-700 hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" onClick={() => toggle(question.id)}>
                      {expanded ? <ChevronDown className="size-4 shrink-0" aria-hidden /> : <ChevronRight className="size-4 shrink-0" aria-hidden />}
                      <span className="underline decoration-dotted underline-offset-2">{preview(question)}</span>
                    </button>
                  </td>
                  <td className="px-3 py-3">
                    <div className="flex flex-nowrap gap-1.5">
                      <button type="button" className={`${button} ${compact}`} disabled={disabled} aria-label={`Edit ${question.id}`} onClick={(event) => onEdit(question, event.currentTarget)}><Pencil className="size-3.5" aria-hidden />Edit</button>
                      <button type="button" className={`${button} ${compact}`} disabled={disabled} aria-label={`Delete ${question.id}`} onClick={(event) => onDelete(question, event.currentTarget)}><Trash2 className="size-3.5" aria-hidden />Delete</button>
                    </div>
                  </td>
                </tr>
                {expanded && (
                  <tr id={panelId} className="bg-slate-50/60">
                    <td colSpan={8} className="px-4 py-4"><Details question={question} /></td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
