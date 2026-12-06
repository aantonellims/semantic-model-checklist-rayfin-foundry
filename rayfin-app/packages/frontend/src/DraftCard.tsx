import { Check, Copy, ExternalLink, FileText, Info, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { httpsLink, type Draft } from '@/review-data';
import { button, callout, field, iconTile } from '@/ui';

/** How long "Copied" stays on screen. */
const CONFIRMATION_MS = 3_000;
/** The fields of the Data Agent itself: they are pasted in the Data Agent, and the model does not have to be read again. */
const DATA_AGENT_TARGETS: ReadonlySet<string> = new Set(['Data Agent instructions', 'Data Agent publishing description']);
/** Typed in Power BI Desktop (the Synonyms box of the Properties pane): Prep data for AI and the service have no synonyms editor, so there is nothing to open from here. */
const DESKTOP_TARGETS: ReadonlySet<string> = new Set(['Synonyms']);

type Outcome = 'idle' | 'copied' | 'failed';

/**
 * The Clipboard API is missing in some browsers and blocked in some frames (the app runs inside Fabric's), so when it does not work the text
 * is selected and the browser is asked to copy the selection. When that fails too, the text stays selected for the user to copy by hand.
 */
async function copyText(text: string, source: HTMLTextAreaElement | null): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Not allowed here: fall back to copying the selected text.
  }
  if (!source) return false;
  source.focus();
  source.select();
  if (typeof document.execCommand !== 'function') return false;
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  }
}

/** Where the person pastes the draft: the Data Agent for its own instructions, Prep data for AI for everything else. */
function destination(target: string, settingsUrl: string, dataAgentUrl: string): { href: string; text: string } | undefined {
  if (DATA_AGENT_TARGETS.has(target)) {
    const href = httpsLink(dataAgentUrl);
    return href ? { href, text: 'Open the Data Agent' } : undefined;
  }
  const href = httpsLink(settingsUrl);
  return href ? { href, text: 'Open Prep data for AI' } : undefined;
}

type Props = {
  draft: Draft;
  /** The model's settings page, where Prep data for AI is opened. */
  settingsUrl: string;
  /** The Data Agent of the review, for a draft of the agent's own instructions. */
  dataAgentUrl?: string;
  /** The level of the draft's title (and the one below it, for the steps) in the page that shows it: 3 under a page heading, 5 inside a card that has a title of its own. */
  headingLevel?: 3 | 5;
};

const HEADINGS = { 3: ['h3', 'h4'], 5: ['h5', 'h6'] } as const;

/** The last step of every draft that is pasted in Prep data for AI: the review reads the model as it was loaded, so it has to read it again to see the setting. */
const RELOAD_STEP = 'Back in this app, choose Reload the model on the Improve page: the review reads what you saved, and you can run the checks it lists again.';

/** Paste-ready text for a setting the user configures. It has no diff and nothing to download: the app never changes these settings. */
export function DraftCard({ draft, settingsUrl, dataAgentUrl = '', headingLevel = 3 }: Props) {
  const headingId = useId();
  const textId = useId();
  const [Title, Steps] = HEADINGS[headingLevel];
  const [outcome, setOutcome] = useState<Outcome>('idle');
  const area = useRef<HTMLTextAreaElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const link = DESKTOP_TARGETS.has(draft.target) ? undefined : destination(draft.target, settingsUrl, dataAgentUrl);
  const steps = DATA_AGENT_TARGETS.has(draft.target) ? draft.steps : [...draft.steps, RELOAD_STEP];

  async function copy() {
    clearTimeout(timer.current);
    const copied = await copyText(draft.text, area.current);
    setOutcome(copied ? 'copied' : 'failed');
    if (copied) timer.current = setTimeout(() => setOutcome('idle'), CONFIRMATION_MS);
  }

  return (
    <section aria-labelledby={headingId} className="space-y-4 rounded-2xl border border-violet-200 bg-violet-50/40 p-4">
      <div className="flex flex-wrap items-start gap-3">
        <span className={iconTile}><FileText className="size-[18px]" aria-hidden /></span>
        <div className="min-w-0 flex-1">
          <Title id={headingId} className="font-semibold text-slate-900">{draft.title}</Title>
          <p className="mt-0.5 text-sm text-slate-600">A draft for you to paste. The app does not change the model or any setting.</p>
        </div>
        <span className="inline-flex items-center rounded-full bg-white px-2.5 py-1 text-xs font-medium text-violet-900 ring-1 ring-inset ring-violet-200">
          <span className="sr-only">Where to paste it: </span>{draft.target}
        </span>
      </div>
      <div className="space-y-2">
        <label htmlFor={textId} className="text-sm font-medium text-slate-700">Text to paste</label>
        <textarea id={textId} ref={area} readOnly value={draft.text} rows={Math.min(14, Math.max(5, draft.text.split('\n').length + 1))}
          className={`${field} resize-y font-mono text-[13px] leading-relaxed`} />
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className={button} onClick={() => void copy()}><Copy className="size-4" aria-hidden />Copy</button>
          <span role="status" aria-live="polite" className="inline-flex items-center gap-1.5 text-sm">
            {outcome === 'copied' && <span className="inline-flex items-center gap-1.5 font-medium text-emerald-800"><Check className="size-4" aria-hidden /><span>Copied</span><span className="sr-only"> to the clipboard</span></span>}
            {outcome === 'failed' && <span className="inline-flex items-start gap-1.5 text-amber-900"><Info className="mt-0.5 size-4 shrink-0" aria-hidden />Copying is not allowed here. The text is selected: press Ctrl+C to copy it.</span>}
          </span>
        </div>
      </div>
      <div className="space-y-1.5">
        <Steps className="text-sm font-semibold text-slate-900">Steps</Steps>
        <ol className="list-decimal space-y-1 pl-5 text-sm leading-relaxed text-slate-700">
          {steps.map((step, index) => <li key={`${index}:${step}`}>{step}</li>)}
        </ol>
      </div>
      {!!draft.warnings.length && (
        <div className={`${callout.warn} flex-col`}>
          <p className="flex items-start gap-2 font-medium"><TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />Before you paste it</p>
          <ul className="list-disc space-y-0.5 pl-5">{draft.warnings.map((warning, index) => <li key={`${index}:${warning}`}>{warning}</li>)}</ul>
        </div>
      )}
      {link
        ? <a href={link.href} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-sm font-medium text-primary underline underline-offset-2 hover:brightness-90">{link.text}<ExternalLink className="size-3.5" aria-hidden /></a>
        : DESKTOP_TARGETS.has(draft.target)
          ? <p className="text-sm text-slate-600">Add them in Power BI Desktop: in Model view, the Synonyms box of the Properties pane. Prep data for AI has no synonyms editor.</p>
          : <p className="text-sm text-slate-600">The link to the settings page is not available.</p>}
    </section>
  );
}
