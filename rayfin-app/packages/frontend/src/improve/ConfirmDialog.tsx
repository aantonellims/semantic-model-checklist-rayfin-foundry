import { Check, ShieldAlert } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { ProposalRisk } from '@/improve-data';
import { ErrorCallout, RiskBadge } from '@/improve/parts';
import { message } from '@/review-data';
import { button, callout, field, primary } from '@/ui';

type Props = {
  title: string; lead: string; steps: string[];
  /** What the action will touch, one line each. */
  items?: { label: string; risk: ProposalRisk }[]; itemsLabel?: string;
  caution?: string;
  /** The text the user must type before the action is allowed: the name of the model. */
  expected: string; confirmLabel: string; runId: string;
  /** Starts the action. A failure is shown in the dialog and leaves it open; success is for the page to close it. */
  onConfirm: () => Promise<void>; onCancel: () => void;
};

const FOCUSABLE = 'button, input, textarea, select, a[href], [tabindex]:not([tabindex="-1"])';
const stopsIn = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => !element.hasAttribute('disabled') && element.tabIndex >= 0);

/**
 * The confirmation before the app writes to a model. It is hard to click through by accident: nothing is focused but the name field, the model's
 * name has to be typed exactly, Enter does not confirm, a click outside does not close it, and the buttons stay off while the action starts.
 */
export function ConfirmDialog({ title, lead, steps, items, itemsLabel, caution, expected, confirmLabel, runId, onConfirm, onCancel }: Props) {
  const titleId = useId();
  const leadId = useId();
  const inputId = useId();
  const hintId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const [typed, setTyped] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState('');
  useEffect(() => {
    mounted.current = true;
    input.current?.focus();
    return () => { mounted.current = false; };
  }, []);

  const name = expected.trim();
  const matches = name !== '' && typed.trim() === name;

  async function confirm() {
    if (!matches || submitting) return;
    setSubmitting(true);
    setFailure('');
    try {
      await onConfirm();
    } catch (error) {
      if (mounted.current) setFailure(message(error));
    } finally {
      if (mounted.current) setSubmitting(false);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (!submitting) onCancel();
      return;
    }
    if (event.key !== 'Tab' || !panel.current) return;
    const stops = stopsIn(panel.current);
    const first = stops[0];
    const last = stops[stops.length - 1];
    const active = document.activeElement;
    if (!first) {
      event.preventDefault();
    } else if (!panel.current.contains(active)) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && (active === first || active === panel.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  // Rendered on the body, like the other dialogs: a card that animates would otherwise become the containing block of this full-screen layer.
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto overscroll-contain bg-slate-950/50 p-4 backdrop-blur-sm sm:items-center">
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={leadId} tabIndex={-1} onKeyDown={onKeyDown}
        className="rise my-auto w-full max-w-xl space-y-4 rounded-2xl bg-white p-6 shadow-2xl ring-1 ring-slate-900/10 outline-none">
        <div className="flex items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-amber-100 text-amber-800"><ShieldAlert className="size-[18px]" aria-hidden /></span>
          <h3 id={titleId} className="pt-1 text-lg font-semibold leading-snug text-slate-900">{title}</h3>
        </div>
        <div className="space-y-3 text-sm leading-relaxed text-slate-700">
          <p id={leadId}>{lead}</p>
          <ol className="list-decimal space-y-1 pl-5">{steps.map((step) => <li key={step}>{step}</li>)}</ol>
          {!!items?.length && (
            <ul aria-label={itemsLabel} tabIndex={0} className="max-h-40 space-y-1.5 overflow-auto overscroll-contain rounded-xl border border-slate-200 bg-slate-50 p-2.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
              {items.map((item, index) => <li key={`${index}-${item.label}`} className="flex flex-wrap items-center gap-2"><RiskBadge risk={item.risk} /><span className="min-w-0 flex-1">{item.label}</span></li>)}
            </ul>
          )}
          {caution && <p className={callout.warn}>{caution}</p>}
        </div>
        <div className="space-y-1.5">
          <label htmlFor={inputId} className="block text-sm font-medium text-slate-900">
            To go on, type the name of the model: <code className="break-words rounded bg-slate-100 px-1.5 py-0.5 font-semibold text-slate-900">{expected}</code>
          </label>
          <input id={inputId} ref={input} type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} value={typed} readOnly={submitting}
            aria-describedby={hintId} aria-invalid={typed !== '' && !matches} className={field} onChange={(event) => setTyped(event.target.value)} />
          <p id={hintId} aria-live="polite" className={`flex items-center gap-1.5 text-xs ${matches ? 'text-emerald-800' : 'text-slate-600'}`}>
            {matches
              ? <><Check className="size-3.5" aria-hidden />That matches.</>
              : !name ? 'This model has no name to type, so it cannot be confirmed.' : typed ? 'That does not match yet.' : 'Type the name exactly as shown, including capital letters.'}
          </p>
        </div>
        {submitting && <p role="status" className="text-sm text-slate-600">Starting...</p>}
        <ErrorCallout error={failure} runId={runId} />
        <div className="flex justify-end gap-3 pt-1">
          <button type="button" className={button} disabled={submitting} onClick={onCancel}>Cancel</button>
          <button type="button" className={primary} disabled={!matches || submitting} onClick={() => void confirm()}>{confirmLabel}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
