import { TIER_LABELS, type Tier } from '@/review-data';

const LOOK: Partial<Record<Tier, string>> = {
  showstopper: 'bg-rose-50 text-rose-700 ring-rose-200',
  nice: 'bg-slate-100 text-slate-600 ring-slate-200',
};

const HINTS: Record<Tier, string> = {
  showstopper: 'Worth fixing before the model goes to Copilot users: it has the most effect on how reliable the answers are. It never stops you from enabling the model.',
  important: 'Improves how accurate, fast and trustworthy the answers are. It never stops the final approval.',
  nice: 'Raises the quality of the answers a little, and a model works without it. It never stops the final approval.',
};

/** An important check that is worth doing early, in a calm colour of its own: it is never required, and the evaluation shows whether the model needs it. */
export const RECOMMENDED_LABEL = 'Strongly recommended';
const RECOMMENDED_LOOK = 'bg-sky-50 text-sky-800 ring-sky-200';
const RECOMMENDED_HINT = 'Strongly recommended, never required: it does not stop the final approval, and many models answer well without it. The evaluation shows whether yours does.';

/**
 * The kind of a check: a showstopper is marked in red, a strongly recommended check in blue and a nice-to-have in grey; an important check, the usual kind,
 * carries no badge.
 */
export function TierBadge({ tier, recommended = false, className = '' }: { tier: Tier; recommended?: boolean; className?: string }) {
  const stronglyRecommended = tier === 'important' && recommended;
  const look = stronglyRecommended ? RECOMMENDED_LOOK : LOOK[tier];
  if (!look) return null;
  return (
    <strong title={stronglyRecommended ? RECOMMENDED_HINT : HINTS[tier]} className={`inline-flex items-center rounded-md px-1.5 py-0.5 align-[1px] text-[11px] font-semibold uppercase tracking-wide ring-1 ring-inset ${look} ${className}`}>
      {stronglyRecommended ? RECOMMENDED_LABEL : TIER_LABELS[tier]}<span className="sr-only">: </span>
    </strong>
  );
}
