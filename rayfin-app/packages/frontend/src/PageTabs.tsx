import { CircleAlert, FlaskConical, ListChecks, LoaderCircle, RotateCw, WandSparkles, type LucideIcon } from 'lucide-react';
import type { KeyboardEvent, ReactNode, Ref } from 'react';
import type { Page } from '@/page-contracts';
import { evaluationChip, type EvaluationGate } from '@/review-data';
import { SESSION_ENDED } from '@/session-recovery';
import { EVALUATION_CHIPS } from '@/status-tones';
import { button, callout, card, compact } from '@/ui';

const focusRing = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';

const TABS: readonly { page: Page; label: string; icon: LucideIcon }[] = [
  { page: 'review', label: 'Review', icon: ListChecks },
  { page: 'improve', label: 'Improve', icon: WandSparkles },
  { page: 'evaluate', label: 'Evaluate', icon: FlaskConical },
];

const tabId = (base: string, page: Page) => `${base}-tab-${page}`;
const panelId = (base: string, page: Page) => `${base}-panel-${page}`;
const noteId = (base: string, page: Page) => `${base}-note-${page}`;
const workId = (base: string, page: Page) => `${base}-work-${page}`;

type Chip = { text: string; note: string; tone?: string };

type TabsProps = {
  /** Prefix of the ids that tie each tab to its panel; the panels are given the same one. */
  base: string;
  page: Page;
  onSelect: (page: Page) => void;
  assessed: number;
  total: number;
  evaluation?: EvaluationGate;
  /** How many proposals are waiting on the Improve page, when that is known. */
  improveCount?: number;
  /** What the page that is open is busy with, if anything: its tab says "Working…", and a screen reader is told once, politely. */
  working?: { page: Page; reason: string };
  modelName?: string;
  /** Receives the selected tab, so that the page can put the keyboard focus on it after it switched pages. */
  selectedRef?: Ref<HTMLButtonElement>;
};

function chipsOf({ assessed, total, evaluation, improveCount }: Pick<TabsProps, 'assessed' | 'total' | 'evaluation' | 'improveCount'>): Partial<Record<Page, Chip>> {
  const latest = evaluationChip(evaluation);
  return {
    ...(total > 0 ? { review: { text: `${assessed}/${total}`, note: `${assessed} of ${total} checks assessed.` } } : {}),
    ...(improveCount !== undefined && improveCount > 0
      ? { improve: { text: String(improveCount), note: `${improveCount} ${improveCount === 1 ? 'proposal is' : 'proposals are'} waiting for your review.` } } : {}),
    ...(latest ? { evaluate: { text: latest.text, note: latest.description, tone: EVALUATION_CHIPS[latest.tone] } } : {}),
  };
}

/**
 * The pages of a loaded review. The tab you choose is shown; the arrow keys, Home and End only move the focus (the pages ask the server for
 * their state when they open, so passing over a tab must not open it), and Enter or Space opens the tab that has the focus.
 */
export function PageTabs({ base, page, onSelect, assessed, total, evaluation, improveCount, working, modelName, selectedRef }: TabsProps) {
  const chips = chipsOf({ assessed, total, evaluation, improveCount });
  const tabs = TABS.map((tab) => ({ ...tab, chip: chips[tab.page] }));
  const workingLabel = working && TABS.find((tab) => tab.page === working.page)?.label;

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    const stops = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
    const at = stops.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    const to = event.key === 'Home' ? 0 : event.key === 'End' ? stops.length - 1 : (at + (event.key === 'ArrowRight' ? 1 : -1) + stops.length) % stops.length;
    event.preventDefault();
    stops[to].focus();
  }

  return (
    <div className={`${card} rise flex flex-wrap items-center gap-x-4 gap-y-1 p-1.5`}>
      <div role="tablist" aria-label="Pages" className="flex flex-wrap gap-1" onKeyDown={onKeyDown}>
        {tabs.map(({ page: tab, label, icon: Icon, chip }) => {
          const selected = tab === page;
          const busy = working?.page === tab;
          const describedBy = [chip ? noteId(base, tab) : undefined, busy ? workId(base, tab) : undefined].filter(Boolean).join(' ');
          return (
            <button key={tab} ref={selected ? selectedRef : undefined} type="button" role="tab" id={tabId(base, tab)} aria-selected={selected} aria-controls={panelId(base, tab)}
              aria-describedby={describedBy || undefined} tabIndex={selected ? 0 : -1} onClick={() => onSelect(tab)}
              className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors ${focusRing} ${selected
                ? 'bg-primary text-primary-foreground shadow-sm'
                : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'}`}>
              <Icon className="size-4" aria-hidden />
              {label}
              {chip && (
                <span aria-hidden className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ring-1 ring-inset ${chip.tone ?? (selected
                  ? 'bg-white text-primary ring-white'
                  : 'bg-slate-100 text-slate-700 ring-slate-200')}`}>{chip.text}</span>
              )}
              {busy && (
                <span aria-hidden className={`inline-flex items-center gap-1 text-[11px] font-semibold ${selected ? 'text-primary-foreground' : 'text-primary'}`}>
                  <LoaderCircle className="size-3 motion-safe:animate-spin" />Working…
                </span>
              )}
            </button>
          );
        })}
      </div>
      {tabs.map(({ page: tab, chip }) => chip && <span key={tab} hidden id={noteId(base, tab)}>{chip.note}</span>)}
      {working && <span hidden id={workId(base, working.page)}>{`Working. ${working.reason}`}</span>}
      <div aria-live="polite" aria-atomic="true" className="sr-only">{working ? `${workingLabel} is working. ${working.reason}` : ''}</div>
      {modelName && <p title={modelName} className="ml-auto min-w-0 max-w-full truncate px-3 text-xs text-slate-500">{`Model: ${modelName}`}</p>}
    </div>
  );
}

type PanelProps = {
  base: string;
  page: Page;
  /** Whether this is the page being shown. */
  active: boolean;
  /** False while there are no tabs (no model is loaded yet): the content is then plain page content. */
  tabbed?: boolean;
  className?: string;
  children?: ReactNode;
};

/** The content of one tab. A page that is not shown is hidden, not removed: the Review page stays mounted that way, so it keeps what it holds (its pickers' lists, what is ticked, where it is scrolled). */
export function PageTabPanel({ base, page, active, tabbed = true, className, children }: PanelProps) {
  return (
    <div {...(tabbed ? { role: 'tabpanel', id: panelId(base, page), 'aria-labelledby': tabId(base, page) } : {})} hidden={tabbed && !active} className={className}>
      {children}
    </div>
  );
}

type NoticeProps = {
  /** What the Review page is busy with, if anything. */
  busy: string;
  /** The error the Review page is showing, if any. */
  error: string;
  /** The Microsoft sign-in bar, only when the person has to act on it. */
  signIn?: ReactNode;
  onShowReview: () => void;
  onReconnect: () => void;
};

/**
 * What the checks on the Review page are doing, shown on the other pages so that a long run is not out of sight, and the way back
 * when it needs the person: a sign-in that ended, or an error. The details stay on the Review page.
 */
export function PageNotices({ busy, error, signIn, onShowReview, onReconnect }: NoticeProps) {
  if (!busy && !error && !signIn) return null;
  const ended = error.includes(SESSION_ENDED);
  return (
    <div className="space-y-3">
      {!!signIn && <div className="flex justify-end">{signIn}</div>}
      {!!busy && (
        <div role="status" className={`${card} flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-sm text-slate-700`}>
          <LoaderCircle className="size-4 shrink-0 animate-spin text-primary" aria-hidden />
          <span className="min-w-0 flex-1"><span className="font-medium text-slate-900">On the Review page:</span> {busy}</span>
          <button type="button" className={`${button} ${compact}`} onClick={onShowReview}>Open the Review page</button>
        </div>
      )}
      {!busy && !!error && (
        <div role="alert" className={`${callout.error} flex-wrap items-center`}>
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 whitespace-pre-wrap">{ended ? error : 'The last operation on the Review page did not complete.'}</span>
          {ended
            ? <button type="button" className={button} onClick={onReconnect}><RotateCw className="size-4" aria-hidden />Reconnect and resume</button>
            : <button type="button" className={button} onClick={onShowReview}>Open the Review page</button>}
        </div>
      )}
    </div>
  );
}
