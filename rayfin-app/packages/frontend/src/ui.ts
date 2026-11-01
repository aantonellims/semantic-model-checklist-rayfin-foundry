// Shared look of the hosted checklist: buttons, form fields and surfaces. Colours come from the Fabric tokens in global.css.
const focusRing = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';
const buttonBase = `inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg px-3.5 py-2 text-sm font-medium transition duration-150 ${focusRing} disabled:cursor-not-allowed disabled:opacity-45`;

/** Secondary action. */
export const button = `${buttonBase} border border-slate-300 bg-white text-slate-700 shadow-xs enabled:hover:border-primary/50 enabled:hover:bg-primary/5 enabled:hover:text-primary`;
/** The one main action of a block. */
export const primary = `${buttonBase} border border-primary bg-primary text-primary-foreground shadow-sm enabled:hover:brightness-110 enabled:active:brightness-95`;
/** Low-emphasis action that sits beside the others. */
export const quiet = `${buttonBase} border border-transparent text-slate-600 enabled:hover:bg-slate-100 enabled:hover:text-slate-900`;
/** Interrupts a running review. */
export const stop = `${buttonBase} border border-rose-300 bg-rose-50 text-rose-800 enabled:hover:bg-rose-100`;
/** Smaller variant for table rows. */
export const compact = 'px-2.5! py-1.5! text-xs!';

export const field = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 shadow-xs placeholder:text-slate-400 focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60';
export const selectField = `${field} appearance-none pr-9`;

/** White surface that every block of the page sits on. */
export const card = 'rounded-2xl border border-slate-200/80 bg-white shadow-[0_1px_2px_rgb(15_23_42/0.04),0_14px_34px_-18px_rgb(15_23_42/0.16)]';
/** Small tinted square that holds an icon. */
export const iconTile = 'grid size-9 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary';
/** Callout bars, by tone. */
export const callout = {
  info: 'flex items-start gap-2.5 rounded-xl border border-sky-200 bg-sky-50 px-3.5 py-2.5 text-sm text-sky-950',
  warn: 'flex items-start gap-2.5 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-sm text-amber-950',
  error: 'flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-900',
  success: 'flex items-start gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-950',
} as const;
