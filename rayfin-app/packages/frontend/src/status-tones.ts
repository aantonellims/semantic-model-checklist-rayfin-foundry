import { Bot, CircleAlert, CircleCheck, CircleX, ClipboardList, Cloud, Hand, Minus, Monitor, SlidersHorizontal, TriangleAlert, WandSparkles, type LucideIcon } from 'lucide-react';
import type { EvaluationChip, Route } from '@/review-data';

export type Tone = { label: string; icon: LucideIcon; badge: string; dot: string; bar: string };

/** How each verdict looks. The word always accompanies the colour, so colour is never the only signal. */
export const TONES: Record<string, Tone> = {
  pass: { label: 'pass', icon: CircleCheck, badge: 'bg-emerald-50 text-emerald-800 ring-emerald-200', dot: 'bg-emerald-500', bar: 'bg-emerald-500' },
  warn: { label: 'warn', icon: TriangleAlert, badge: 'bg-amber-50 text-amber-900 ring-amber-300', dot: 'bg-amber-500', bar: 'bg-amber-400' },
  fail: { label: 'fail', icon: CircleX, badge: 'bg-rose-50 text-rose-800 ring-rose-200', dot: 'bg-rose-500', bar: 'bg-rose-500' },
  manual: { label: 'manual', icon: Hand, badge: 'bg-sky-50 text-sky-900 ring-sky-200', dot: 'bg-sky-500', bar: 'bg-sky-500' },
  not_applicable: { label: 'n/a', icon: Minus, badge: 'bg-slate-100 text-slate-600 ring-slate-200', dot: 'bg-slate-400', bar: 'bg-slate-300' },
  error: { label: 'error', icon: CircleAlert, badge: 'bg-rose-100 text-rose-900 ring-rose-300', dot: 'bg-rose-700', bar: 'bg-rose-700' },
};
export const toneOf = (status: string): Tone => TONES[status] ?? TONES.not_applicable;

export type RouteTone = { label: string; hint: string; icon: LucideIcon; badge: string };

/**
 * Who can make the change a finding asks for. The colours stay clear of the verdict colours above, and the word always comes with the icon.
 * The hint is the tooltip of the badge and the sentence shown with it in the finding details.
 */
export const ROUTE_TONES: Record<Route, RouteTone> = {
  'agent-editable': {
    label: 'App can fix', icon: WandSparkles, badge: 'bg-indigo-50 text-indigo-900 ring-indigo-200',
    hint: 'The app can prepare this change on a copy of the model: Preview fix shows it here, and the Improve page applies or exports it. Nothing is written without your approval.',
  },
  'user-config': {
    label: 'You configure in Prep data for AI', icon: SlidersHorizontal, badge: 'bg-violet-50 text-violet-900 ring-violet-200',
    hint: 'This is a setting you configure in Prep data for AI in Power BI. The app can draft the text for you to paste there.',
  },
  'desktop-config': {
    label: 'You configure in Power BI Desktop', icon: Monitor, badge: 'bg-fuchsia-50 text-fuchsia-900 ring-fuchsia-200',
    hint: 'Synonyms are typed in Power BI Desktop: in Model view, the Synonyms box of the Properties pane (Prep data for AI has no synonyms editor). The app can draft them for you to type there.',
  },
  'data-agent': {
    label: 'Data Agent setting', icon: Bot, badge: 'bg-cyan-50 text-cyan-900 ring-cyan-200',
    hint: 'This is a setting of the Data Agent. The app can draft the text for you to paste into the Data Agent.',
  },
  'service-only': {
    label: 'Power BI service only', icon: Cloud, badge: 'bg-slate-100 text-slate-700 ring-slate-300',
    hint: 'This can only be changed in the Power BI or Fabric service, or in a report. The model definition cannot apply it.',
  },
  process: {
    label: 'Process', icon: ClipboardList, badge: 'bg-white text-slate-700 ring-slate-300',
    hint: 'This is a step for your team to carry out, such as a review or a decision. The app cannot change it.',
  },
};

/** The chip of the Evaluate tab: the score is coloured by how good it is, and an old one is grey so that it is not read as current. */
export const EVALUATION_CHIPS: Record<EvaluationChip['tone'], string> = {
  good: 'bg-emerald-50 text-emerald-800 ring-emerald-200',
  fair: 'bg-amber-50 text-amber-900 ring-amber-300',
  poor: 'bg-rose-50 text-rose-800 ring-rose-200',
  old: 'bg-slate-100 text-slate-600 ring-slate-300',
  none: 'bg-slate-100 text-slate-600 ring-slate-200',
};
