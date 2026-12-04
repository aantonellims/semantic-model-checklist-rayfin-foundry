import { CircleCheck } from 'lucide-react';
import { scoreText, type CheckImpact } from '@/review-data';

const chip = 'inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium tabular-nums ring-1 ring-inset';
const pts = (value: number) => `${scoreText(value)} ${value === 1 ? 'pt' : 'pts'}`;

/**
 * What a finding weighs in the score, next to its verdict: the points it still costs, or, once the person marked it done or kept it as it is, the points
 * that decision added. It sits on every warning, failure and check without a result, so that a person sees where the points are before deciding what to do.
 */
export function ImpactChip({ impact, decided, failingShowstopper }: { impact: CheckImpact; decided: boolean; failingShowstopper: boolean }) {
  const counted = Math.round((impact.cost - impact.gain) * 10) / 10;
  if (decided && counted > 0) {
    const rest = impact.gain > 0 ? ` ${pts(impact.gain)} more once a run confirms it: a showstopper that still fails earns half from a decision.` : '';
    return (
      <span title={`Your decision counts this check as handled: it added ${pts(counted)} to the score.${rest}`}
        className={`${chip} bg-emerald-50 text-emerald-800 ring-emerald-200`}>
        <CircleCheck className="size-3.5 shrink-0" aria-hidden />+{pts(counted)} counted
      </span>
    );
  }
  if (impact.cost <= 0) return null;
  const how = failingShowstopper
    ? 'Fixing it adds them all; marking it done or keeping it as it is adds half while it still fails, and the rest once a run confirms it.'
    : 'Fixing it, marking it done or keeping it as it is adds them.';
  return (
    <span title={`What this check costs the score now: ${pts(impact.cost)} of the ${pts(impact.weight)} it is worth. ${how}`}
      className={`${chip} bg-white text-slate-700 ring-slate-300`}>
      +{pts(impact.cost)}
    </span>
  );
}
