import { ArrowRight, FlaskConical, Footprints, WandSparkles } from 'lucide-react';
import { useId } from 'react';
import { button, card, iconTile, primary } from '@/ui';

type Props = { onImprove: () => void; onEvaluate: () => void };

/** Shown once every check has a result: the review says what is wrong, and these are the two ways on from there. */
export function NextSteps({ onImprove, onEvaluate }: Props) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={`${card} rise flex flex-wrap items-center gap-x-6 gap-y-4 px-6 py-5`}>
      <span className={iconTile}><Footprints className="size-[18px]" aria-hidden /></span>
      <div className="min-w-0 flex-1 basis-80">
        <p className="text-xs font-semibold uppercase tracking-wider text-primary">Next steps</p>
        <h2 id={headingId} className="mt-0.5 text-lg font-semibold text-slate-900">Improve the model, then test it with questions</h2>
        <p className="mt-1 text-sm leading-relaxed text-slate-600">
          Improve proposes changes to a copy of the model and drafts the settings you configure yourself; nothing is written without your approval.
          Evaluate asks a simulated AI assistant real business questions about the model, so you can see where its answers go wrong.
        </p>
      </div>
      <div className="flex flex-wrap gap-2.5">
        <button type="button" className={primary} onClick={onImprove}><WandSparkles className="size-4" aria-hidden />Open Improve<ArrowRight className="size-4" aria-hidden /></button>
        <button type="button" className={button} onClick={onEvaluate}><FlaskConical className="size-4" aria-hidden />Open Evaluate</button>
      </div>
    </section>
  );
}
