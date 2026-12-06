import { describeProgress, earnsReason, type Progress } from '@/review-data';

/**
 * How far along a warning or a failure is, when its check counted what is already in place. It sits next to the verdict, and what was counted and what
 * it earns are in its tooltip and in the details of the finding.
 */
export function ProgressChip({ progress }: { progress: Progress }) {
  return (
    <span title={`In place: ${describeProgress(progress)}. This check earns ${progress.earns} % of its points${earnsReason(progress)}.`}
      className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-slate-50 px-2 py-0.5 text-xs font-medium tabular-nums text-slate-700 ring-1 ring-inset ring-slate-300">
      {progress.percent} % in place
    </span>
  );
}
