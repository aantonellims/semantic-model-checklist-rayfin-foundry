import { ChevronDown, FilePenLine, FilePlus2 } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ComponentProps, type FormEvent, type ReactNode } from 'react';
import {
  CATEGORIES, cleanQuestion, DIFFICULTIES, MAX_QUESTION_TEXT, questionIssues, toEditable, type EditableQuestion, type EvalQuestion,
} from '@/eval-data';
import { Alert } from '@/evaluate/Frame';
import { categoryLabel, difficultyLabel } from '@/evaluate/labels';
import { Modal } from '@/evaluate/Modal';
import type { Outcome, SavedQuestion } from '@/evaluate/use-evaluation';
import { button, callout, field, primary, selectField } from '@/ui';

type Props = {
  /** The question to change; none to add a new one. */
  question?: EvalQuestion;
  onSave: (question: EditableQuestion) => Promise<Outcome<SavedQuestion>>;
  onClose: () => void;
  returnTo?: HTMLElement | null;
  fallbackFocus?: () => HTMLElement | null;
};

const BLANK: EditableQuestion = { text: '', difficulty: 'medium', category: 'other', kind: 'answerable', ordered: false, referenceDax: '', variantDax: [], crosscheckDax: '', origin: 'user' };
/** A field with something wrong in it is outlined, not only announced. */
const invalidRing = 'aria-invalid:border-rose-400 aria-invalid:bg-rose-50/50';
const plain = `${field} ${invalidRing}`;
const mono = `${field} ${invalidRing} font-mono text-[13px] leading-relaxed`;

/** A drop-down with the arrow that `selectField` leaves room for. */
function Dropdown(props: ComponentProps<'select'>) {
  return (
    <div className="relative">
      <select {...props} className={selectField} />
      <ChevronDown className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-slate-500" aria-hidden />
    </div>
  );
}

function Fieldset({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error?: string; children: (describedBy: string) => ReactNode }) {
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-sm font-medium text-slate-900">{label}</label>
      {children([hint ? hintId : '', error ? errorId : ''].filter(Boolean).join(' '))}
      {hint && <p id={hintId} className="text-xs leading-relaxed text-slate-500">{hint}</p>}
      {error && <p id={errorId} className="text-xs font-medium text-rose-700">{error}</p>}
    </div>
  );
}

/** Adds a question or changes one: every field the server keeps, with the checks that can be made before anything is sent. */
export function QuestionDialog({ question, onSave, onClose, returnTo, fallbackFocus }: Props) {
  const base = useId();
  const [draft, setDraft] = useState<EditableQuestion>(() => (question ? toEditable(question) : BLANK));
  const [advanced, setAdvanced] = useState(() => !!question && (question.ordered || question.variantDax.length > 0 || !!question.crosscheckDax));
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const alive = useRef(true);
  const textField = useRef<HTMLTextAreaElement>(null);
  const daxField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const answerable = draft.kind === 'answerable';
  const issues = attempted ? questionIssues(draft) : {};
  const length = draft.text.trim().length;
  const variants = [draft.variantDax?.[0] ?? '', draft.variantDax?.[1] ?? ''];
  const change = (patch: Partial<EditableQuestion>) => setDraft((previous) => ({ ...previous, ...patch }));
  const categories = CATEGORIES.some((category) => category === draft.category) ? [...CATEGORIES] : [...CATEGORIES, draft.category];

  function chooseKind(kind: EditableQuestion['kind']) {
    change({ kind, category: kind === 'unanswerable' ? 'unanswerable' : draft.category === 'unanswerable' ? 'other' : draft.category });
  }

  async function save() {
    if (saving) return;
    setAttempted(true);
    setFailure('');
    const found = questionIssues(draft);
    if (Object.keys(found).length) {
      if (found.variant0 || found.variant1 || found.crosscheckDax) setAdvanced(true);
      if (found.text) textField.current?.focus();
      else if (found.referenceDax) daxField.current?.focus();
      return;
    }
    setSaving(true);
    const result = await onSave(cleanQuestion(draft));
    if (!alive.current) return;
    setSaving(false);
    if (result.kind === 'ended') {
      onClose();
    } else if (result.kind === 'failed') {
      setFailure(result.error);
    } else if (result.kind === 'busy') {
      setFailure('Another operation is still running. Try again when it finishes.');
    } else if (result.value.invalid) {
      const saved = result.value.invalid;
      // The question is on the server now, so the next save changes it instead of adding it again.
      change({ id: saved.id });
      setFailure(`The question was saved, but the server could not use its reference query: ${saved.invalidReason || 'it returned no usable rows'}. Fix the query and save again, or close this window to keep the question as it is. It is not run until it is valid.`);
    } else {
      onClose();
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void save();
  };

  return (
    <Modal title={question ? `Edit question ${question.id}` : 'Add your own question'} icon={question ? FilePenLine : FilePlus2} wide busy={saving} onClose={onClose} returnTo={returnTo} fallbackFocus={fallbackFocus}
      footer={(
        <>
          <button type="button" className={button} disabled={saving} onClick={onClose}>Cancel</button>
          <button type="button" className={primary} disabled={saving} onClick={() => void save()}>{saving ? 'Saving...' : question ? 'Save changes' : 'Add question'}</button>
        </>
      )}>
      <form className="space-y-4" onSubmit={submit} noValidate>
        {failure && <Alert text={failure} />}
        {Object.keys(issues).length > 0 && <p role="alert" className={callout.warn}>Check the highlighted fields, then save again.</p>}
        <Fieldset id={`${base}-text`} label="Question" hint={`Write it the way a person in the business would ask it. ${length} / ${MAX_QUESTION_TEXT}`} error={issues.text}>
          {(describedBy) => <textarea ref={textField} id={`${base}-text`} data-autofocus rows={2} className={plain} value={draft.text} aria-invalid={!!issues.text} aria-describedby={describedBy || undefined}
            onChange={(event) => change({ text: event.target.value })} />}
        </Fieldset>
        <div className="grid gap-4 sm:grid-cols-2">
          <Fieldset id={`${base}-difficulty`} label="Difficulty">
            {() => (
              <Dropdown id={`${base}-difficulty`} value={draft.difficulty} onChange={(event) => change({ difficulty: event.target.value as EditableQuestion['difficulty'] })}>
                {DIFFICULTIES.map((difficulty) => <option key={difficulty} value={difficulty}>{difficultyLabel(difficulty)}</option>)}
              </Dropdown>
            )}
          </Fieldset>
          <Fieldset id={`${base}-category`} label="Category">
            {() => (
              <Dropdown id={`${base}-category`} value={draft.category} onChange={(event) => change({ category: event.target.value })}>
                {categories.map((category) => <option key={category} value={category}>{categoryLabel(category)}</option>)}
              </Dropdown>
            )}
          </Fieldset>
        </div>
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-slate-900">Type of question</legend>
          {([
            ['answerable', 'Answerable', 'The model has the data. The reference query below gives the right answer.'],
            ['unanswerable', 'Unanswerable by design', 'The model does not have this data. The assistant should say so instead of guessing.'],
          ] as const).map(([kind, name, help]) => (
            <label key={kind} className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-200 px-3 py-2 text-sm has-[:checked]:border-primary/50 has-[:checked]:bg-primary/5">
              <input type="radio" name={`${base}-kind`} className="mt-1 accent-primary" checked={draft.kind === kind} onChange={() => chooseKind(kind)} />
              <span><span className="block font-medium text-slate-900">{name}</span><span className="block text-xs text-slate-600">{help}</span></span>
            </label>
          ))}
        </fieldset>
        {answerable ? (
          <>
            <Fieldset id={`${base}-dax`} label="Reference query (DAX)" error={issues.referenceDax}
              hint="It must be a read-only EVALUATE query. The app runs it against your model to work out the expected answer, and never changes anything.">
              {(describedBy) => <textarea ref={daxField} id={`${base}-dax`} rows={6} className={mono} value={draft.referenceDax} spellCheck={false} autoCapitalize="off" aria-invalid={!!issues.referenceDax}
                aria-describedby={describedBy || undefined} placeholder={'EVALUATE\nROW("Total sales", [Total Sales])'} onChange={(event) => change({ referenceDax: event.target.value })} />}
            </Fieldset>
            <div className="space-y-3">
              <button type="button" aria-expanded={advanced} aria-controls={`${base}-more`} className="rounded text-sm font-medium text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" onClick={() => setAdvanced((value) => !value)}>
                {advanced ? 'Fewer options' : 'More options'}
              </button>
              {advanced && (
                <div id={`${base}-more`} className="space-y-4 rounded-xl border border-slate-200 bg-slate-50/60 p-4">
                  <label className="flex items-start gap-2.5 text-sm">
                    <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={draft.ordered} onChange={(event) => change({ ordered: event.target.checked })} />
                    <span><span className="block font-medium text-slate-900">The order of the rows matters</span><span className="block text-xs text-slate-600">For example a top 5 list. Otherwise the rows are compared in any order.</span></span>
                  </label>
                  {variants.map((variant, index) => (
                    <Fieldset key={index} id={`${base}-variant-${index}`} label={`Accepted alternative query ${index + 1} (optional)`} error={index === 0 ? issues.variant0 : issues.variant1}
                      hint={index === 0 ? 'Another reading of the question that is also right. An answer that matches any of the queries counts as correct.' : undefined}>
                      {(describedBy) => <textarea id={`${base}-variant-${index}`} rows={3} className={mono} value={variant} spellCheck={false} autoCapitalize="off" aria-invalid={!!(index === 0 ? issues.variant0 : issues.variant1)}
                        aria-describedby={describedBy || undefined}
                        onChange={(event) => { const next = [...variants]; next[index] = event.target.value; change({ variantDax: next }); }} />}
                    </Fieldset>
                  ))}
                  <Fieldset id={`${base}-crosscheck`} label="Cross-check query (optional)" error={issues.crosscheckDax}
                    hint="A second, independent way to get the same answer. If the two disagree, the question is not trusted.">
                    {(describedBy) => <textarea id={`${base}-crosscheck`} rows={3} className={mono} value={draft.crosscheckDax ?? ''} spellCheck={false} autoCapitalize="off" aria-invalid={!!issues.crosscheckDax}
                      aria-describedby={describedBy || undefined} onChange={(event) => change({ crosscheckDax: event.target.value })} />}
                  </Fieldset>
                </div>
              )}
            </div>
          </>
        ) : <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">No reference query is needed: the assistant passes this question by saying that the model cannot answer it.</p>}
        {saving && <p role="status" className="text-sm text-slate-600">Saving. The app is running the reference query to work out the expected answer...</p>}
      </form>
    </Modal>
  );
}
