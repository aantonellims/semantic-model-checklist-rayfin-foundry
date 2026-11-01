import { CircleAlert, CircleCheck, CircleX, Hand, Minus, TriangleAlert, type LucideIcon } from 'lucide-react';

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
