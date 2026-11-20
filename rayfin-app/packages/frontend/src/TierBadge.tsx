import { TIER_LABELS, type Tier } from '@/review-data';

const LOOK: Partial<Record<Tier, string>> = {
  showstopper: 'bg-rose-50 text-rose-700 ring-rose-200',
  nice: 'bg-slate-100 text-slate-600 ring-slate-200',
};

const HINTS: Record<Tier, string> = {
  showstopper: 'While this fails, the final approval stays locked: fix it, or check it yourself and mark it done.',
  important: 'Improves how accurate, fast and trustworthy the answers are. It never stops the final approval.',
  nice: 'Raises the quality of the answers a little, and a model works without it. It never stops the final approval.',
};

/** The kind of a check: a showstopper is marked in red and a nice-to-have in grey; an important check, the usual kind, carries no badge. */
export function TierBadge({ tier, className = '' }: { tier: Tier; className?: string }) {
  const look = LOOK[tier];
  if (!look) return null;
  return (
    <strong title={HINTS[tier]} className={`inline-flex items-center rounded-md px-1.5 py-0.5 align-[1px] text-[11px] font-semibold uppercase tracking-wide ring-1 ring-inset ${look} ${className}`}>
      {TIER_LABELS[tier]}<span className="sr-only">: </span>
    </strong>
  );
}
