import { RefreshCw } from 'lucide-react';
import { useId } from 'react';
import type { Matched } from '@/improve-data';
import { ErrorCallout, StepCard } from '@/improve/parts';
import type { Reloaded } from '@/improve/use-improve';
import type { Page } from '@/page-contracts';
import { button, callout } from '@/ui';

type Props = {
  disabled: boolean; signedIn: boolean; result?: Reloaded; error?: string; runId: string;
  onReload: () => void; onGoTo: (page: Page) => void;
};

const LOOK: Record<Matched, { tone: keyof typeof callout; title: string; help: string }> = {
  expected: { tone: 'success', title: 'The live model matches what you exported.', help: 'The findings on the Review page were refreshed. Run the checks again there, then test the model with questions.' },
  different: {
    tone: 'warn', title: 'The live model is different from what you exported.',
    help: 'Someone may have changed it in another way, or the pipeline applied something else. The checks no longer describe it: load the model again on the Review page to start a new review.',
  },
  unchanged: { tone: 'info', title: 'The live model has not changed yet.', help: 'The pipeline may not have run, or it is still running. Reload again when it has finished.' },
};

/** After a pipeline has applied an export: reads the live model again and says whether it is what was expected. */
export function ReloadCard({ disabled, signedIn, result, error, runId, onReload, onGoTo }: Props) {
  const headingId = useId();
  const look = result && LOOK[result.matched];
  return (
    <StepCard id={headingId} title="After your pipeline has run" icon={RefreshCw}
      note="When your pipeline has applied the changes, read the live model again. The app tells you whether it matches what you exported and refreshes the findings.">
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
            <button type="button" className={button} onClick={() => onGoTo('review')}>Open the Review page</button>
            {result.matched === 'expected' && <button type="button" className={button} onClick={() => onGoTo('evaluate')}>Test the model with questions</button>}
          </div>
        </div>
      )}
      <ErrorCallout error={error} runId={runId} />
    </StepCard>
  );
}
