import { Ban, CircleAlert, CircleCheck, CircleX, MessageCircleQuestion, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import type { ConfidenceLabel, Difficulty, Route, Verdict } from '@/eval-data';
import { difficultyLabel, ROUTE_LABEL, tagLabel, TAG_INFO, VERDICT_HELP, VERDICT_LABEL } from '@/evaluate/labels';

const TONES = {
  slate: 'bg-slate-100 text-slate-700 ring-slate-200',
  sky: 'bg-sky-50 text-sky-900 ring-sky-200',
  indigo: 'bg-indigo-50 text-indigo-900 ring-indigo-200',
  violet: 'bg-violet-50 text-violet-900 ring-violet-200',
  fuchsia: 'bg-fuchsia-50 text-fuchsia-900 ring-fuchsia-200',
  emerald: 'bg-emerald-50 text-emerald-800 ring-emerald-200',
  amber: 'bg-amber-50 text-amber-900 ring-amber-300',
  rose: 'bg-rose-50 text-rose-800 ring-rose-200',
  crimson: 'bg-rose-100 text-rose-900 ring-rose-300',
} as const;
export type ChipTone = keyof typeof TONES;

/** A small pill. Its words always carry the meaning, so colour is never the only signal. */
export function Chip({ tone = 'slate', icon: Icon, title, children }: { tone?: ChipTone; icon?: LucideIcon; title?: string; children: ReactNode }) {
  return (
    <span title={title} className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ring-inset ${TONES[tone]}`}>
      {Icon && <Icon className="size-3.5 shrink-0" aria-hidden />}
      {children}
    </span>
  );
}

const DIFFICULTY_TONE: Record<Difficulty, ChipTone> = { simple: 'sky', medium: 'indigo', complex: 'violet', 'very-complex': 'violet' };
export const DifficultyChip = ({ difficulty }: { difficulty: Difficulty }) => <Chip tone={DIFFICULTY_TONE[difficulty]}>{difficultyLabel(difficulty)}</Chip>;

/** Marks a question the model should refuse to answer: it passes only when the assistant says so. */
export const KindBadge = () => (
  <Chip tone="amber" icon={Ban} title="The model has no data for this question. The assistant passes only by saying it cannot answer, instead of guessing.">
    Unanswerable by design
  </Chip>
);

const VERDICT_LOOK: Record<Verdict, { tone: ChipTone; icon: LucideIcon }> = {
  pass: { tone: 'emerald', icon: CircleCheck },
  partial: { tone: 'amber', icon: TriangleAlert },
  fail: { tone: 'rose', icon: CircleX },
  error: { tone: 'crimson', icon: CircleAlert },
  abstained: { tone: 'sky', icon: MessageCircleQuestion },
};
export function VerdictBadge({ verdict }: { verdict: Verdict }) {
  const { tone, icon } = VERDICT_LOOK[verdict];
  return <Chip tone={tone} icon={icon} title={VERDICT_HELP[verdict]}>{VERDICT_LABEL[verdict]}</Chip>;
}

const LABEL_LOOK: Record<ConfidenceLabel, { tone: ChipTone; icon: LucideIcon; text: string }> = {
  high: { tone: 'emerald', icon: CircleCheck, text: 'High' },
  medium: { tone: 'amber', icon: TriangleAlert, text: 'Medium' },
  low: { tone: 'rose', icon: CircleX, text: 'Low' },
};
export function LabelChip({ label }: { label: ConfidenceLabel }) {
  const { tone, icon, text } = LABEL_LOOK[label];
  return <Chip tone={tone} icon={icon}>{text}{' '}<span className="sr-only">confidence</span></Chip>;
}

const ROUTE_TONE: Record<Route, ChipTone> = { 'agent-editable': 'emerald', 'user-config': 'sky', 'desktop-config': 'fuchsia', 'data-agent': 'violet', 'service-only': 'slate', process: 'amber' };
/** Who can make a suggested fix: the app, or the person in another place. */
export const RouteTag = ({ route }: { route: Route }) => <Chip tone={ROUTE_TONE[route]}>{ROUTE_LABEL[route]}</Chip>;

/** The reason a question lost points, in words; an unknown tag is shown as it came. */
export const TagChip = ({ tag }: { tag: string }) => <Chip tone="slate" title={TAG_INFO[tag]?.help}>{tagLabel(tag)}</Chip>;
