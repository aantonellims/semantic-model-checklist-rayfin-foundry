import { DatabaseBackup, Download, RotateCcw } from 'lucide-react';
import { useId } from 'react';
import { BACKUP_REASON_TEXT, formatBytes, formatWhen, plural, type BackupInfo } from '@/improve-data';
import { ErrorCallout, NoteLine, StepCard } from '@/improve/parts';
import { button, callout, compact } from '@/ui';

type Props = {
  backups: BackupInfo[]; writesEnabled: boolean;
  /** Something is running, or an apply is not finished: nothing may start. */
  disabled: boolean; signedIn: boolean;
  error?: string; note?: string; runId: string;
  onCreate: () => void; onDownload: (backup: BackupInfo) => void; onRestore: (backup: BackupInfo, trigger: HTMLElement) => void;
};

const time = (backup: BackupInfo) => {
  const value = Date.parse(backup.createdAt);
  return Number.isNaN(value) ? 0 : value;
};

/** The copies of the model that were saved before a change, to download or, when the app may write, to put back. */
export function BackupsCard({ backups, writesEnabled, disabled, signedIn, error, note, runId, onCreate, onDownload, onRestore }: Props) {
  const headingId = useId();
  const newestFirst = [...backups].sort((a, b) => time(b) - time(a));
  return (
    <StepCard id={headingId} title="Backups" icon={DatabaseBackup} note="A copy of the model's definition, so that you can always go back."
      aside={<button type="button" className={button} disabled={disabled || !signedIn} onClick={onCreate}><DatabaseBackup className="size-4" aria-hidden />Create a backup now</button>}>
      <p className="text-xs leading-relaxed text-slate-600">
        A backup holds the definition of the model: tables, columns, measures, relationships, descriptions and AI settings. It does not hold the data, permissions, role members or refresh schedules.
        The first backup is always kept. Besides it, only the most recent ones are kept, so download any you want to keep for good.
      </p>
      {!signedIn && <p className={callout.info}>Finish the Microsoft sign-in above to save a backup.</p>}
      {newestFirst.length ? (
        <ul className="divide-y divide-slate-100">
          {newestFirst.map((backup) => (
            <li key={backup.id} className="flex flex-wrap items-start gap-x-4 gap-y-2.5 py-3.5">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="font-semibold text-slate-900">{backup.label}</strong>
                  <span className="inline-flex items-center rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-700 ring-1 ring-inset ring-slate-200">{BACKUP_REASON_TEXT[backup.reason]}</span>
                  {backup.pristine && <span className="inline-flex items-center rounded-md bg-emerald-50 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-800 ring-1 ring-inset ring-emerald-200">First backup</span>}
                </div>
                <p className="text-xs text-slate-600">
                  {formatWhen(backup.createdAt)} · {formatBytes(backup.bytes)} · {plural(backup.partCount, 'file')}{backup.fingerprint ? ` · version ${backup.fingerprint.slice(0, 12)}` : ''}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap gap-2">
                <button type="button" className={`${button} ${compact}`} aria-label={`Download ZIP: ${backup.label}`} disabled={disabled} onClick={() => onDownload(backup)}><Download className="size-3.5" aria-hidden />Download ZIP</button>
                {writesEnabled && (
                  <button type="button" className={`${button} ${compact}`} aria-label={`Restore this backup: ${backup.label}`} disabled={disabled || !signedIn} onClick={(event) => onRestore(backup, event.currentTarget)}>
                    <RotateCcw className="size-3.5" aria-hidden />Restore this backup
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      ) : <p className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 px-4 py-6 text-center text-sm text-slate-600">No backups yet. One is saved before every change, or you can create one now.</p>}
      {!writesEnabled && !!newestFirst.length && <p className="text-xs leading-relaxed text-slate-600">Restoring from this page is turned off. Download a backup and restore it through your pipeline.</p>}
      <NoteLine note={note} />
      <ErrorCallout error={error} runId={runId} />
    </StepCard>
  );
}
