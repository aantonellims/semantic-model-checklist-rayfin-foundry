import { RefreshCw } from 'lucide-react';
import { useId } from 'react';
import type { Matched } from '@/improve-data';
import { ErrorCallout, StepCard } from '@/improve/parts';
import type { Reloaded } from '@/improve/use-improve';
import type { Page } from '@/page-contracts';
import { button, callout, primary } from '@/ui';

type Props = {
  disabled: boolean; signedIn: boolean; result?: Reloaded; error?: string; runId: string;
  /** The checks of the review whose result is out of date now (a change from this page, or the reload itself, made them so). */
  outOfDate: readonly string[];
  onReload: () => void; onGoTo: (page: Page) => void;
  /** Runs the checks that the reload made out of date, on the Review page. */
  onRerun: (itemIds: string[]) => void;
};

const LOOK: Record<Matched, { tone: keyof typeof callout; title: string; help: string }> = {
  expected: { tone: 'success', title: 'The live model matches what you exported.', help: 'The findings on the Review page were refreshed. Run the checks again there, then test the model with questions.' },
  prep: {
    tone: 'success', title: 'The review now reads what you saved in Prep data for AI.',
    help: 'The checks that read those settings no longer describe the model: run them again, then test the model with questions.',
  },
  different: {
    tone: 'warn', title: 'The live model is different from the one that was reviewed.',
    help: 'Someone may have changed it in another way, or the pipeline applied something else. The checks no longer describe it: load the model again on the Review page to start a new review.',
  },
  unchanged: { tone: 'info', title: 'The live model has not changed yet.', help: 'A pipeline may not have run, or it is still running, or the setting was not saved in Power BI yet. Reload again when it is done.' },
};

/** After a change made outside this page (a pipeline applied an export, or a setting was saved in Prep data for AI): reads the live model again and says what changed. */
export function ReloadCard({ disabled, signedIn, result, error, runId, outOfDate, onReload, onGoTo, onRerun }: Props) {
  const headingId = useId();
  const look = result && LOOK[result.matched];
  // Every check that is out of date runs again, those of an apply made before the reload included, so that one run brings the whole review up to date.
  const rerun = result && (result.matched === 'expected' || result.matched === 'prep') ? [...new Set([...result.items, ...outOfDate])] : [];
  return (
    <StepCard id={headingId} title="After a change outside this page" icon={RefreshCw}
      note="When your pipeline has applied the changes you exported, or you have saved a draft in Prep data for AI, read the live model again. The app says what changed and which checks to run again.">
      <div>
        <button type="button" className={button} disabled={disabled || !signedIn} onClick={onReload}><RefreshCw className="size-4" aria-hidden />Reload the model</button>
      </div>
      {!signedIn && <p className={callout.info}>Finish the Microsoft sign-in above to read the live model.</p>}
      {result && look && (
        <div role="status" className={`${callout[look.tone]} flex-col`}>
          <p className="font-semibold">{look.title}</p>
          {result.message && <p>{result.message}</p>}
          <p>{look.help}</p>
          <div className="flex flex-wrap gap-2 pt-1">
            {rerun.length
              ? <button type="button" className={primary} disabled={disabled} onClick={() => onRerun(rerun)}>Re-run the affected checks</button>
              : <button type="button" className={button} onClick={() => onGoTo('review')}>Open the Review page</button>}
            {(result.matched === 'expected' || result.matched === 'prep') && <button type="button" className={button} onClick={() => onGoTo('evaluate')}>Test the model with questions</button>}
          </div>
        </div>
      )}
      <ErrorCallout error={error} runId={runId} />
    </StepCard>
  );
}
