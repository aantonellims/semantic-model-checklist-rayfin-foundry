import type { Route } from '@/review-data';
import { ROUTE_TONES } from '@/status-tones';

/**
 * Who can make the change a finding asks for. The words are the name of the badge; the longer explanation is its tooltip, and the finding
 * details show it as text, so it never depends on hovering.
 */
export function RouteBadge({ route }: { route: Route }) {
  const tone = ROUTE_TONES[route];
  const Icon = tone.icon;
  return (
    <span title={tone.hint} className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${tone.badge}`}>
      <Icon className="size-3.5 shrink-0" aria-hidden />
      {tone.label}
    </span>
  );
}
