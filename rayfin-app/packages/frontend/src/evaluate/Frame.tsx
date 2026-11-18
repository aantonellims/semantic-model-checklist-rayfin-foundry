import { Check, CircleAlert, FlaskConical, Info, RotateCw } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import type { BackendInfo } from '@/eval-data';
import { stepAnchor } from '@/evaluate/dom';
import type { StepKey } from '@/evaluate/use-evaluation';
import { button, callout, card, iconTile } from '@/ui';

/** A failure, with a way back when the session is what ended. */
export function Alert({ text, onReconnect }: { text: string; onReconnect?: () => void }) {
  return (
    <div role="alert" className={`${callout.error} whitespace-pre-wrap`}>
      <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">{text}</span>
      {onReconnect && <button type="button" className={button} onClick={onReconnect}><RotateCw className="size-4" aria-hidden />Reconnect</button>}
    </div>
  );
}

type StepProps = { step: StepKey; number: number; title: string; subtitle: string; done?: boolean; children: ReactNode };

/** One of the four steps of the page: a card whose heading can take the keyboard focus, so that the flow indicator can jump to it. */
export function StepCard({ step, number, title, subtitle, done, children }: StepProps) {
  const headingId = useId();
  return (
    <section id={stepAnchor(step)} aria-labelledby={headingId} className={`${card} rise`}>
      <div className="flex items-start gap-3 rounded-t-2xl border-b border-slate-100 bg-slate-50/70 px-6 py-4">
        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-primary text-sm font-semibold text-primary-foreground" aria-hidden>{number}</span>
        <div className="min-w-0 flex-1">
          <h2 id={headingId} tabIndex={-1} className="text-base font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <span className="sr-only">Step {number}:</span>{' '}{title}
          </h2>
          <p className="mt-0.5 text-sm text-slate-500">{subtitle}</p>
        </div>
        {done && <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-800 ring-1 ring-inset ring-emerald-200"><Check className="size-3.5" aria-hidden />Done</span>}
      </div>
      <div className="space-y-4 px-6 py-5">{children}</div>
    </section>
  );
}

const HOW = [
  ['Write', 'An AI question writer drafts about 25 questions from your model, from simple totals to harder multi-step ones, and a few the model should not be able to answer. You can use reference DAX or supply and approve a fixed expected answer yourself.'],
  ['Review', 'You read the questions, fix or delete the ones that miss the point, and add your own.'],
  ['Run', 'A separate assistant, which never sees the expected answers, answers each question using only what Copilot can see of your model.'],
  ['Results', 'The answers are compared with the expected results by fixed rules (numbers within a tolerance, the right rows and columns), not by another AI. Each miss comes with a plain explanation and what to fix.'],
] as const;

/** What the page is for, and the one thing to remember about its score. */
export function Intro({ backend }: { backend: BackendInfo }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={`${card} rise`}>
      <div className="flex items-start gap-3 rounded-t-2xl border-b border-slate-100 bg-gradient-to-r from-primary/8 via-transparent to-transparent px-6 py-5">
        <span className={iconTile}><FlaskConical className="size-[18px]" aria-hidden /></span>
        <div className="min-w-0">
          <h2 id={headingId} className="text-lg font-semibold text-slate-900">Test the model with real questions</h2>
          <p className="mt-0.5 text-sm text-slate-500">
            Write about 25 business questions, let an assistant try to answer them from your model, and see which ones it gets right and why the others fail.
            Nothing in your model is changed: the test only runs read-only queries.
          </p>
        </div>
      </div>
      <div className="space-y-3 px-6 py-5">
        <div role="note" className={callout.info}>
          <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p>
            <strong className="font-semibold">A simulated assistant, not Copilot.</strong> It sees only what your model exposes to AI answers (the tables, columns and measures that are
            visible to AI, their descriptions and synonyms, and your AI instructions) and approximates how Copilot behaves. Use the score to find gaps in the model, not as a certificate.
          </p>
        </div>
        <details className="text-sm text-slate-700">
          <summary className="w-fit cursor-pointer rounded font-medium text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">How the test works</summary>
          <ol className="mt-3 list-decimal space-y-2 pl-5 leading-relaxed">
            {HOW.map(([name, text]) => <li key={name}><strong className="font-semibold text-slate-900">{name}.</strong> {text}</li>)}
          </ol>
          <p className="mt-3 text-xs text-slate-500">Assistant: {backend.label}.{backend.note ? ` ${backend.note}` : ''}</p>
        </details>
      </div>
    </section>
  );
}

export type FlowStep = { key: StepKey; title: string; caption: string; state: 'done' | 'current' | 'todo' };
const TILE: Record<FlowStep['state'], string> = {
  done: 'bg-emerald-50/70 text-emerald-950 hover:bg-emerald-50',
  current: 'bg-primary/8 text-slate-900 ring-1 ring-inset ring-primary/30 hover:bg-primary/10',
  todo: 'text-slate-600 hover:bg-slate-50',
};
const CAPTION: Record<FlowStep['state'], string> = { done: 'text-emerald-900', current: 'text-slate-700', todo: 'text-slate-600' };
const DOT: Record<FlowStep['state'], string> = {
  done: 'bg-emerald-500 text-white',
  current: 'bg-primary text-primary-foreground shadow-[0_0_0_4px_rgb(15_108_189/0.15)]',
  todo: 'bg-slate-100 text-slate-600 ring-1 ring-inset ring-slate-200',
};
const SAID: Record<FlowStep['state'], string> = { done: 'Completed:', current: 'Current step:', todo: 'Not started:' };

/** The four steps and where this evaluation stands; each one takes the reader to its card. */
export function FlowSteps({ steps, onJump }: { steps: FlowStep[]; onJump: (key: StepKey) => void }) {
  return (
    <nav aria-label="Evaluation steps" className={`${card} rise p-2`}>
      <ol className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-4">
        {steps.map((step, index) => (
          <li key={step.key} aria-current={step.state === 'current' ? 'step' : undefined}>
            <button type="button" onClick={() => onJump(step.key)}
              className={`flex w-full items-center gap-3 rounded-xl px-4 py-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${TILE[step.state]}`}>
              <span className={`grid size-8 shrink-0 place-items-center rounded-full text-sm font-semibold ${DOT[step.state]}`} aria-hidden>
                {step.state === 'done' ? <Check className="size-4" strokeWidth={3} /> : index + 1}
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-semibold"><span className="sr-only">{SAID[step.state]}</span>{' '}{step.title}</span>
                <span className={`block truncate text-xs ${CAPTION[step.state]}`}>{step.caption}</span>
              </span>
            </button>
          </li>
        ))}
      </ol>
    </nav>
  );
}
