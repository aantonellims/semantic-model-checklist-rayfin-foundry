import type { ContextSuggestion } from '@/eval-data';
import { button } from '@/ui';

type Props = {
  suggestion: ContextSuggestion;
  /** The text of the person, which the suggestion is added to. */
  context: string;
  /** The most characters that text can hold: a suggestion that would not fit is not offered. */
  limit: number;
  /** Using the suggestion changes the text, so it is off while the text cannot be changed. */
  canUse: boolean;
  /** Receives the whole new text: the suggestion alone for an empty text, and the text followed by the suggestion otherwise. */
  onUse: (context: string) => void;
};

/**
 * What the agent read in the model, to be reviewed before it is used. It goes into the text only when the person chooses it, and it is never saved
 * by itself: this card is shared by the Evaluate page and the Improve page, whose business context is the same saved text.
 */
export function ContextSuggestionCard({ suggestion, context, limit, canUse, onUse }: Props) {
  const merged = context.trim() ? `${context.trim()}\n\n${suggestion.context}` : suggestion.context;
  const tooLong = merged.length > limit;
  return (
    <section aria-label="Suggested business context" className="space-y-2 rounded-xl border border-sky-200 bg-sky-50/60 p-4 text-sm">
      <h3 className="font-semibold text-slate-900">Suggested context — review before using</h3>
      <p className="whitespace-pre-wrap">{suggestion.context}</p>
      <p className="font-medium">Model evidence</p>
      <ul className="space-y-1">{suggestion.evidence.map((entry, index) => <li key={`${entry.path}-${index}`}><code>{entry.path}</code>: <q>{entry.quote}</q></li>)}</ul>
      {suggestion.unknowns.length > 0 && <><p className="font-medium">Unknowns to confirm</p><ul className="list-disc pl-5">{suggestion.unknowns.map((entry, index) => <li key={index}>{entry}</li>)}</ul></>}
      <button type="button" className={button} disabled={!canUse || tooLong} onClick={() => onUse(merged)}>
        {context.trim() ? 'Add suggestion to my context' : 'Use suggestion as draft'}
      </button>
      {context.trim() && tooLong && <p className="text-xs text-rose-700">The suggestion will not fit alongside your text. Edit the context first.</p>}
    </section>
  );
}
