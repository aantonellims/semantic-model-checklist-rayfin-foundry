import { ChevronDown, NotebookPen, Save, Sparkles } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { ContextSuggestionCard } from '@/context-suggestion';
import type { ContextSuggestion } from '@/eval-data';
import { MAX_BUSINESS_CHARS, type Consumption, type ImproveContext, type Stability } from '@/improve-data';
import { dropUnsavedDraft, keepUnsavedDraft, unsavedDraft } from '@/improve/context-draft';
import { ErrorCallout, NoteLine, StepCard } from '@/improve/parts';
import { button, field } from '@/ui';

const CONSUMPTION: { value: Consumption; label: string; hint: string }[] = [
  { value: 'reports', label: 'In reports and dashboards', hint: 'People open reports that use the model.' },
  { value: 'conversational', label: 'With conversational Copilot', hint: 'People ask questions in plain language.' },
  { value: 'both', label: 'Both', hint: 'Reports and plain-language questions.' },
];
const STABILITY: { value: Stability; label: string; hint: string }[] = [
  { value: 'stable', label: 'Stable', hint: 'Names and measures rarely change.' },
  { value: 'changing', label: 'Still changing', hint: 'The model is still being reshaped.' },
  { value: 'unknown', label: 'Not sure', hint: 'The agent stays careful with names.' },
];
const SAVED_AS = { consumption: Object.fromEntries(CONSUMPTION.map((entry) => [entry.value, entry.label.toLowerCase()])), stability: Object.fromEntries(STABILITY.map((entry) => [entry.value, entry.label.toLowerCase()])) };

type ChoiceProps<T extends string> = { legend: string; name: string; options: { value: T; label: string; hint: string }[]; value: T; onChange: (value: T) => void };

function Choice<T extends string>({ legend, name, options, value, onChange }: ChoiceProps<T>) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium text-slate-900">{legend}</legend>
      <div className="grid gap-2 sm:grid-cols-3">
        {options.map((option) => (
          <label key={option.value} className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm has-checked:border-primary/60 has-checked:bg-primary/5 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring">
            <input type="radio" name={name} value={option.value} checked={value === option.value} onChange={() => onChange(option.value)} className="mt-1 size-4 accent-primary" />
            <span><span className="block font-medium text-slate-900">{option.label}</span><span className="block text-xs text-slate-600">{option.hint}</span></span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

type Props = {
  context: ImproveContext; disabled: boolean; error?: string; note?: string; runId: string; onSave: (context: ImproveContext) => Promise<boolean>;
  /** The agent can be asked to suggest what the model is for: the person is signed in and the Foundry agents are ready. */
  canSuggest: boolean;
  /** Why it cannot, in words, when it cannot. */
  suggestBlock: string;
  /** The agent is reading the model for a suggestion right now. */
  suggesting: boolean;
  suggestion?: ContextSuggestion; suggestError?: string; suggestNote?: string;
  onSuggest: () => void;
  /** The suggestion went into the text of the form, so it is not offered any more. */
  onSuggestionUsed: () => void;
};

/**
 * Step 1, optional: what the model is for, so that the agent proposes what matters. It is a form that is saved with a button, and it can be folded away.
 * The agent can also read the model and suggest what it is for; the suggestion goes into the text only when the person chooses it, and nothing is saved until Save answers.
 */
export function ContextForm({ context, disabled, error, note, runId, onSave, canSuggest, suggestBlock, suggesting, suggestion, suggestError, suggestNote, onSuggest, onSuggestionUsed }: Props) {
  const headingId = useId();
  const bodyId = useId();
  const businessId = useId();
  const hintId = useId();
  const countId = useId();
  const blockId = useId();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const suggestButton = useRef<HTMLButtonElement>(null);
  const wasSuggesting = useRef(false);
  // What was typed and not saved when the page was left comes back, with the form open so that it is seen.
  const [restored] = useState(() => unsavedDraft(runId));
  const [draft, setDraft] = useState(restored ?? context);
  const savedKey = `${context.consumption}|${context.stability}|${context.business}`;
  const [seenKey, setSeenKey] = useState(savedKey);
  const [open, setOpen] = useState(!!restored || !context.business.trim());
  // The saved answers are shown again whenever they change on the server, but unrelated updates never undo what is being typed.
  if (seenKey !== savedKey) {
    setSeenKey(savedKey);
    setDraft(context);
  }
  const dirty = draft.consumption !== context.consumption || draft.stability !== context.stability || draft.business !== context.business;
  // Unsaved typing is kept for a page that comes back; once it is saved, or the same as what was saved, there is nothing to keep.
  useEffect(() => {
    if (dirty) keepUnsavedDraft(runId, draft);
    else dropUnsavedDraft(runId);
  }, [dirty, draft, runId]);
  // The button the person pressed is off while the agent reads the model, so the focus comes back to it when the agent is done, unless the person has gone elsewhere.
  useEffect(() => {
    if (!suggesting && wasSuggesting.current && document.activeElement === document.body) suggestButton.current?.focus();
    wasSuggesting.current = suggesting;
  }, [suggesting]);
  // The card the person chose from goes away, so the focus goes to the text that was just filled in.
  function takeSuggestion(text: string) {
    setDraft((previous) => ({ ...previous, business: text }));
    onSuggestionUsed();
    textarea.current?.focus();
  }
  const saved = context.business.trim() ? ` Saved: ${SAVED_AS.consumption[context.consumption]}, ${SAVED_AS.stability[context.stability]}.` : '';
  return (
    <StepCard id={headingId} step={1} title="Tell the agent about your model" body={{ id: bodyId, hidden: !open }}
      note={`A few details help the agent decide what is worth proposing. You can skip this step.${open ? '' : saved}`}
      aside={(
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600 ring-1 ring-inset ring-slate-200">Optional</span>
          <button type="button" className={button} aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((value) => !value)}>
            <NotebookPen className="size-4" aria-hidden />Edit answers<ChevronDown className={`size-4 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
          </button>
        </div>
      )}>
      <form className="space-y-5" onSubmit={(event) => { event.preventDefault(); if (dirty && !disabled) void onSave(draft); }}>
        <Choice legend="How will people use this model?" name={`${headingId}-consumption`} options={CONSUMPTION} value={draft.consumption} onChange={(consumption) => setDraft((previous) => ({ ...previous, consumption }))} />
        <Choice legend="How stable is the model?" name={`${headingId}-stability`} options={STABILITY} value={draft.stability} onChange={(stability) => setDraft((previous) => ({ ...previous, stability }))} />
        <div>
          <label htmlFor={businessId} className="text-sm font-medium text-slate-900">What is the model for? <span className="font-normal text-slate-500">(optional)</span></label>
          <p id={hintId} className="mt-0.5 text-xs leading-relaxed text-slate-600">
            For example: Sales and margin for our retail stores, used by finance and by store managers. &quot;Revenue&quot; always means net revenue without VAT.
          </p>
          <textarea id={businessId} ref={textarea} aria-describedby={`${hintId} ${countId}`} maxLength={MAX_BUSINESS_CHARS} value={draft.business} className={`${field} mt-2 min-h-28`}
            onChange={(event) => setDraft((previous) => ({ ...previous, business: event.target.value }))} />
          <p id={countId} className="mt-1 text-right text-xs tabular-nums text-slate-600">{draft.business.length} / {MAX_BUSINESS_CHARS.toLocaleString('en-US')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button ref={suggestButton} type="button" className={button} disabled={disabled || !canSuggest} aria-describedby={suggestBlock ? blockId : undefined} onClick={onSuggest}>
            <Sparkles className="size-4" aria-hidden />Suggest context from model
          </button>
          <button type="submit" className={button} disabled={disabled || !dirty}><Save className="size-4" aria-hidden />Save answers</button>
          {dirty && <p className="text-xs text-slate-600">You have changes that are not saved yet.</p>}
        </div>
        {!!suggestBlock && <p id={blockId} className="text-xs leading-relaxed text-slate-600">{suggestBlock}</p>}
        {/* The live region is there from the moment the agent starts, so that its note is announced when it appears; at other times it takes no room. */}
        {(suggesting || !!suggestNote) && <NoteLine note={suggestNote} />}
        <ErrorCallout error={suggestError} runId={runId} />
        {suggestion && <ContextSuggestionCard suggestion={suggestion} context={draft.business} limit={MAX_BUSINESS_CHARS} canUse={!disabled} onUse={takeSuggestion} />}
      </form>
      <NoteLine note={note} />
      <ErrorCallout error={error} runId={runId} />
    </StepCard>
  );
}
