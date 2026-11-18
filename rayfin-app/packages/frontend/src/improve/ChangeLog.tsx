import { ScrollText } from 'lucide-react';
import { useId } from 'react';
import { CHANGE_KIND_TEXT, CHANGE_OUTCOME_TEXT, formatWhen, plainDetail, type ChangeLogEntry, type ChangeOutcome } from '@/improve-data';
import { StepCard } from '@/improve/parts';

const OUTCOME_LOOK: Record<ChangeOutcome, string> = {
  succeeded: 'bg-emerald-50 text-emerald-800 ring-emerald-200', failed: 'bg-rose-50 text-rose-800 ring-rose-200',
  rolled_back: 'bg-amber-50 text-amber-900 ring-amber-300', info: 'bg-slate-100 text-slate-700 ring-slate-200',
};

const time = (entry: ChangeLogEntry) => {
  const value = Date.parse(entry.at);
  return Number.isNaN(value) ? 0 : value;
};

/** What happened to the model through this page, newest first. */
export function ChangeLog({ changes }: { changes: ChangeLogEntry[] }) {
  const headingId = useId();
  const newestFirst = [...changes].sort((a, b) => time(b) - time(a));
  return (
    <StepCard id={headingId} title="Change log" icon={ScrollText} note="Every export, backup, apply, restore and reload, with who did it and how it ended.">
      {newestFirst.length ? (
        <ol className="divide-y divide-slate-100">
          {newestFirst.map((entry) => (
            <li key={entry.id} className="space-y-1 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-700 ring-1 ring-inset ring-slate-200">{CHANGE_KIND_TEXT[entry.kind]}</span>
                <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ring-inset ${OUTCOME_LOOK[entry.outcome]}`}>{CHANGE_OUTCOME_TEXT[entry.outcome]}</span>
                <p className="min-w-0 flex-1 text-sm font-medium text-slate-900">{entry.summary}</p>
              </div>
              <p className="text-xs text-slate-600">{formatWhen(entry.at)}{entry.actor ? ` · ${entry.actor}` : ''}</p>
              {entry.detail && plainDetail(entry.detail) && <p className="text-sm leading-relaxed text-slate-700">{plainDetail(entry.detail)}</p>}
            </li>
          ))}
        </ol>
      ) : <p className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 px-4 py-6 text-center text-sm text-slate-600">Nothing has happened yet. Exports, backups and applied changes will be listed here.</p>}
    </StepCard>
  );
}
