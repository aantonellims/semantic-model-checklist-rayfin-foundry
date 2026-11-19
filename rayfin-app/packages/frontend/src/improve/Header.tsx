import { ChevronDown, GitBranch, Wrench } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import type { ImproveState } from '@/improve-data';
import { ImproveGuide, LabelGuide } from '@/improve/Guide';
import { card, iconTile } from '@/ui';

type Props = { writes?: ImproveState['writes']; git?: ImproveState['git'] };

/** A heading that opens and closes its text, the way the rest of the page does it. */
function Disclosure({ title, children }: { title: string; children: ReactNode }) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((value) => !value)}
        className="inline-flex items-center gap-2 rounded-md text-sm font-medium text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
        <ChevronDown className={`size-4 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />{title}
      </button>
      <div id={panelId} hidden={!open} className="mt-4 space-y-4 text-sm leading-relaxed text-slate-700">{children}</div>
    </div>
  );
}

/** What this page does, in two sentences; how to work with it, in four steps; what each label asks of you; and how a change is kept safe. */
export function ImproveHeader({ writes, git }: Props) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={`${card} rise overflow-hidden`}>
      <div className="flex items-start gap-3 border-b border-slate-100 bg-gradient-to-r from-primary/8 via-transparent to-transparent px-6 py-5">
        <span className={iconTile}><Wrench className="size-[18px]" aria-hidden /></span>
        <div>
          <h2 id={headingId} className="text-lg font-semibold text-slate-900">Improve the model</h2>
          <p className="mt-0.5 text-sm leading-relaxed text-slate-600">
            The agent proposes changes on a copy of your model, and nothing is written to the model without your approval and a backup.
            Approved changes go to your pipeline (CI/CD) or, if your administrator enabled it, straight to the model.
          </p>
        </div>
      </div>
      <div className="space-y-4 px-6 py-4">
        <ImproveGuide />
        <Disclosure title="What each label means, and what you do">
          <LabelGuide />
        </Disclosure>
        <Disclosure title="How your changes are protected">
          <p className="font-medium text-slate-900">Three ways to apply a change. Whichever you use, you see the exact change first.</p>
          <ol className="list-decimal space-y-3 pl-5">
            <li>
              <strong className="font-semibold text-slate-900">Your pipeline (CI/CD), recommended.</strong> Export a ZIP with the proposed model folder, a patch and scripts that
              open a pull request. Your own pipeline applies it, with its own service principal and its own backup. This app stays read-only.
            </li>
            <li>
              <strong className="font-semibold text-slate-900">Directly from this app.</strong> Only when your administrator turned it on. Before it writes anything, the app saves a
              backup of the live model and checks that the backup is complete. Afterwards it reads the model back, compares it with what was expected, and restores the backup
              by itself if anything differs.
              {writes && <span className="mt-1 block text-slate-600">{writes.enabled ? 'Right now this is turned on.' : writes.reason || 'Right now this is turned off.'}</span>}
            </li>
            <li>
              <strong className="font-semibold text-slate-900">Fabric Git sync.</strong> If the workspace is connected to Git, commit the exported model folder and choose Update from Git
              in Fabric. Git history is your backup.
              {git?.connected && (
                <span className="mt-1 flex items-start gap-1.5 text-slate-600">
                  <GitBranch className="mt-0.5 size-4 shrink-0" aria-hidden />
                  This workspace is connected to Git{git.label ? ` (${git.label})` : ''}. Commit or discard pending changes in Fabric before you export, so that Git holds the model as it is now.
                </span>
              )}
            </li>
          </ol>
          <div>
            <p className="font-medium text-slate-900">Where the backup is kept</p>
            <p className="mt-1">
              A backup is a copy of the model&apos;s definition: tables, columns, measures, relationships, descriptions and AI settings. It is kept in this app&apos;s database, and
              you can download each one as a ZIP under Backups. The first backup of this review is marked and always kept: it is your way back to the model as it was before this app
              changed anything. Besides that one, only the most recent backups are kept, so download any you want to keep for good. A backup does not contain the data,
              permissions, role members or refresh schedules.
            </p>
          </div>
        </Disclosure>
      </div>
    </section>
  );
}
