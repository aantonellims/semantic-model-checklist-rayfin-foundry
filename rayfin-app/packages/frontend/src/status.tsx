import { toneOf } from '@/status-tones';

/** The verdict of a check as a small pill; its text is the verdict itself. */
export function StatusBadge({ status }: { status: string }) {
  const tone = toneOf(status);
  const Icon = tone.icon;
  return (
    <strong className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold capitalize ring-1 ring-inset ${tone.badge}`}>
      <Icon className="size-3.5" aria-hidden />
      {tone.label}
    </strong>
  );
}
