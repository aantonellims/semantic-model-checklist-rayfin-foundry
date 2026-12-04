import { History, Play, RotateCw } from 'lucide-react';
import { ImpactChip } from '@/ImpactChip';
import { SignoffCell } from '@/Remediation';
import { ACTIONABLE, byImpact, checkTitle, keptAfterFailedRerun, tierOf, type CheckImpact, type Decision, type Finding, type Item, type Section, type Signoffs } from '@/review-data';
import { RouteBadge } from '@/RouteBadge';
import { ProgressChip } from '@/ProgressChip';
import { StatusBadge } from '@/status';
import { assessedIn, sectionAnchor } from '@/sections';
import { TierBadge } from '@/TierBadge';
import { button, card, compact } from '@/ui';

type Props = {
  section: Section; results: Finding[]; selected: ReadonlySet<string>; signoffs: Signoffs;
  /** Items marked done whose latest automated check still reports a problem. */
  unverified: ReadonlySet<string>;
  /** Items whose sign-off is still being saved. */
  pending: ReadonlySet<string>;
  busy: boolean; staleInputs: boolean; canRun: boolean;
  /** What each check weighs in the score (from the readiness): the rows are ordered by it and each finding says what it costs. Absent from an older server. */
  impact?: Readonly<Record<string, CheckImpact>>;
  onSelect: (itemId: string, on: boolean) => void; onOpen: (item: Item) => void; onRun: (itemIds: string[]) => void; onSignoff: (itemId: string, decision: Decision | 'none') => void;
};

/** One section of the checklist: its checks, from the one that costs the score most, their verdicts, and the controls to run them and to mark them done or keep them as they are. */
export function CheckSection({ section, results, selected, signoffs, unverified, pending, busy, staleInputs, canRun, impact, onSelect, onOpen, onRun, onSignoff }: Props) {
  const assessedHere = assessedIn(section, results);
  return (
    <section id={sectionAnchor(section)} className={`${card} rise overflow-hidden`}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 border-b border-slate-100 bg-slate-50/70 px-5 py-3.5">
        <div className="min-w-0 flex-1">
          <h2 tabIndex={-1} className="text-base font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{section.title}</h2>
          <div className="mt-1.5 flex items-center gap-3">
            <div className="h-1.5 w-28 overflow-hidden rounded-full bg-slate-200" aria-hidden>
              <div className={`h-full rounded-full transition-[width] duration-500 ${section.items.length && assessedHere === section.items.length ? 'bg-emerald-500' : 'bg-primary'}`} style={{ width: `${section.items.length ? (assessedHere / section.items.length) * 100 : 0}%` }} />
            </div>
            <p className="text-xs text-slate-500">{assessedHere} of {section.items.length} assessed{impact ? ' · ordered by what each check costs the score' : ''}</p>
          </div>
        </div>
        <button type="button" className={button} disabled={!canRun} onClick={() => onRun(section.items.map((item) => item.id))}><Play className="size-3.5" aria-hidden />Run section</button>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[46rem] text-sm">
          <thead>
            <tr className="text-left text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              <th className="w-16 px-4 py-2.5">Select</th>
              <th className="px-3 py-2.5">Check</th>
              <th className="px-3 py-2.5">Finding</th>
              <th className="w-36 px-3 py-2.5">Done / keep</th>
              <th className="w-28 px-3 py-2.5">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {byImpact(section.items, impact).map((item) => {
              const finding = results.find((result) => result.itemId === item.id);
              const weighs = impact?.[item.id];
              return (
                <tr key={item.id} data-status={finding?.status} className={`align-top transition-colors ${selected.has(item.id) ? 'bg-primary/5' : 'hover:bg-slate-50/80'}`}>
                  <td className="px-4 py-3.5">
                    <input type="checkbox" className="size-4 cursor-pointer accent-primary disabled:cursor-not-allowed" aria-label={`Select ${item.id}`} checked={selected.has(item.id)} disabled={busy}
                      onChange={(event) => onSelect(item.id, event.target.checked)} />
                  </td>
                  <td className="w-[45%] px-3 py-3.5">
                    <button type="button" className="text-left leading-snug text-slate-800 enabled:hover:text-primary enabled:hover:underline" disabled={!finding || busy} onClick={() => onOpen(item)}>
                      <TierBadge tier={tierOf(item)} recommended={!!item.recommended} className="mr-2" />
                      {checkTitle(item.text)}
                    </button>
                  </td>
                  <td className="px-3 py-3.5">
                    {finding
                      ? (
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <StatusBadge status={finding.status} />
                            {finding.progress && (finding.status === 'warn' || finding.status === 'fail') && <ProgressChip progress={finding.progress} />}
                            {weighs && ACTIONABLE.includes(finding.status) && (
                              <ImpactChip impact={weighs} decided={signoffs[item.id]?.done === true} failingShowstopper={tierOf(item) === 'showstopper' && finding.status === 'fail'} />
                            )}
                            {finding.route && ACTIONABLE.includes(finding.status) && <RouteBadge route={finding.route} />}
                            {keptAfterFailedRerun(finding) && (
                              <span title="The latest run of this check did not finish, so this is the result of an earlier run on this model. Re-run it to refresh the result."
                                className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-900 ring-1 ring-inset ring-amber-300">
                                <History className="size-3.5 shrink-0" aria-hidden />Re-run did not finish
                              </span>
                            )}
                          </div>
                          <p className="leading-snug text-slate-600">{finding.headline}</p>
                        </div>
                      )
                      : <span className="text-slate-400">Not run</span>}
                  </td>
                  <td className="px-3 py-3.5">
                    <SignoffCell itemId={item.id} status={finding?.status} decision={signoffs[item.id]?.done ? signoffs[item.id].decision : undefined} unverified={unverified.has(item.id)}
                      pending={pending.has(item.id)} disabled={busy || staleInputs} onChange={(decision) => onSignoff(item.id, decision)} />
                  </td>
                  <td className="px-3 py-3.5">
                    <button type="button" className={`${button} ${compact}`} disabled={!canRun} onClick={() => onRun([item.id])}>
                      {finding ? <RotateCw className="size-3.5" aria-hidden /> : <Play className="size-3.5" aria-hidden />}
                      {finding ? 'Re-run' : 'Run'}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
