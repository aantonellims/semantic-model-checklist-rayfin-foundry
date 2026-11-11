import { useMemo } from 'react';
import { DIFF_CSS, sanitizeDiffHtml } from '@/improve/diff';

/** The exact changes of a proposal, in a bordered box that scrolls and can be reached with the keyboard. */
export function DiffView({ html, label }: { html: string; label: string }) {
  const clean = useMemo(() => sanitizeDiffHtml(html), [html]);
  return (
    <div role="region" aria-label={label} tabIndex={0}
      className="smc-diff max-h-[28rem] overflow-auto rounded-xl border border-slate-200 bg-slate-50/60 p-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
      <style>{DIFF_CSS}</style>
      {clean ? <div dangerouslySetInnerHTML={{ __html: clean }} /> : <p className="text-sm text-slate-600">There are no file changes to show.</p>}
    </div>
  );
}
