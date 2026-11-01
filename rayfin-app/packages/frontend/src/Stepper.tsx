import { Check } from 'lucide-react';
import { card } from '@/ui';

export type StepState = 'done' | 'current' | 'todo';
export type Step = { title: string; caption: string; state: StepState };

const TILE: Record<StepState, string> = {
  done: 'bg-emerald-50/70 text-emerald-950',
  current: 'bg-primary/8 text-slate-900 ring-1 ring-inset ring-primary/30',
  todo: 'text-slate-500',
};
const DOT: Record<StepState, string> = {
  done: 'bg-emerald-500 text-white',
  current: 'bg-primary text-primary-foreground shadow-[0_0_0_4px_rgb(15_108_189/0.15)]',
  todo: 'bg-slate-100 text-slate-500 ring-1 ring-inset ring-slate-200',
};
const SAID: Record<StepState, string> = { done: 'Completed: ', current: 'Current step: ', todo: 'Not started: ' };

/** The four stages of a review and where this one stands. */
export function Stepper({ steps }: { steps: Step[] }) {
  return (
    <nav aria-label="Review progress" className={`${card} rise p-2`}>
      <ol className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-4">
        {steps.map((step, index) => (
          <li key={step.title} aria-current={step.state === 'current' ? 'step' : undefined} className={`flex items-center gap-3 rounded-xl px-4 py-3 transition-colors ${TILE[step.state]}`}>
            <span className={`grid size-8 shrink-0 place-items-center rounded-full text-sm font-semibold ${DOT[step.state]}`} aria-hidden>
              {step.state === 'done' ? <Check className="size-4" strokeWidth={3} /> : index + 1}
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold"><span className="sr-only">{SAID[step.state]}</span>{step.title}</span>
              <span className="block truncate text-xs opacity-80">{step.caption}</span>
            </span>
          </li>
        ))}
      </ol>
    </nav>
  );
}
