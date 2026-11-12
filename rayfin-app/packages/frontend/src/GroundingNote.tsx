import { useId } from 'react';
import type { Grounding } from '@/review-data';

/** How a proposal answers the check it was made for: why it counts as a fix, and what it does not do. The server sends it with a proposal that edits the model. */
export function GroundingNote({ grounding }: { grounding: Grounding }) {
  const labelId = useId();
  return (
    <section aria-labelledby={labelId} className="space-y-1 rounded-xl border border-sky-200 bg-sky-50/60 px-3.5 py-2.5 text-sm leading-relaxed text-slate-800">
      <p id={labelId} className="text-xs font-semibold text-slate-700">How this answers the check</p>
      {!!grounding.fixes.trim() && <p className="break-words">{grounding.fixes}</p>}
      {!!grounding.limit.trim() && <p className="break-words text-slate-600">{grounding.limit}</p>}
    </section>
  );
}
