import { BadgeCheck, Eye, ListChecks, LoaderCircle, ShieldCheck } from 'lucide-react';
import { useId } from 'react';
import { versionLine, type FoundryHealth } from '@/review-data';

type Props = { health?: FoundryHealth; ready: boolean; total: number };

const TRUST = [
  { icon: ShieldCheck, text: 'Runs with your own access' },
  { icon: Eye, text: 'Read-only checks' },
  { icon: BadgeCheck, text: 'You confirm the final step' },
];

// Decorative: a fact table linked to its dimensions, the shape the checklist asks every model to have.
function StarSchema() {
  const id = useId();
  const dims = [[58, 58], [302, 46], [40, 186], [318, 190], [182, 20], [182, 238]] as const;
  return (
    <svg viewBox="0 0 360 260" fill="none" aria-hidden="true" className="pointer-events-none absolute right-6 top-3 hidden h-40 w-auto opacity-70 xl:block">
      <defs>
        <linearGradient id={`${id}-fact`} x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="#67e8f9" stopOpacity=".9" />
          <stop offset="1" stopColor="#3b82f6" stopOpacity=".9" />
        </linearGradient>
      </defs>
      <g stroke="rgb(186 230 253 / .35)" strokeWidth="1.2">
        {dims.map(([x, y]) => <path key={`${x}-${y}`} d={`M180 130 L${x} ${y}`} />)}
      </g>
      {dims.map(([x, y]) => (
        <g key={`${x}-${y}-t`} transform={`translate(${x - 27} ${y - 17})`}>
          <rect width="54" height="34" rx="7" fill="rgb(255 255 255 / .1)" stroke="rgb(255 255 255 / .3)" />
          <rect width="54" height="9" rx="4" fill="rgb(255 255 255 / .28)" />
          <path d="M8 18h38M8 25h26" stroke="rgb(255 255 255 / .35)" strokeLinecap="round" />
        </g>
      ))}
      <rect x="146" y="106" width="68" height="48" rx="10" fill={`url(#${id}-fact)`} stroke="rgb(255 255 255 / .55)" />
      <path d="M158 124h44M158 136h30" stroke="rgb(255 255 255 / .85)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

/** The page header: what the app does, and whether the Foundry agents behind it are ready. */
export function Hero({ health, ready, total }: Props) {
  return (
    <header className="hero">
      <div className="relative mx-auto grid max-w-7xl gap-8 px-5 pb-28 pt-9 sm:px-8 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] lg:items-end">
        <StarSchema />
        <div>
          <div className="flex items-center gap-3">
            <span className="grid size-11 place-items-center rounded-2xl bg-gradient-to-br from-cyan-300 via-sky-400 to-blue-600 text-white shadow-lg shadow-cyan-950/40 ring-1 ring-white/40">
              <ListChecks className="size-6" aria-hidden />
            </span>
            <p className="text-xs font-semibold uppercase tracking-[0.2em] text-sky-200">Microsoft Fabric · Model readiness</p>
          </div>
          <h1 className="mt-5 text-3xl font-semibold tracking-tight sm:text-[2.5rem] sm:leading-[1.1]">Semantic Model Checklist Agent</h1>
          <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-sky-100/90">
            Find out whether a semantic model is ready for Copilot and AI, then improve it and test it with real questions. Foundry agents run {total ? `${total} checks` : 'the checks'} with your own Microsoft sign-in,
            right here in Fabric, and nothing changes until you confirm it.
          </p>
          <ul className="mt-6 flex flex-wrap gap-2">
            {TRUST.map(({ icon: Icon, text }) => (
              <li key={text} className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3 py-1 text-xs font-medium text-sky-50 backdrop-blur-sm">
                <Icon className="size-3.5 text-cyan-200" aria-hidden />
                {text}
              </li>
            ))}
          </ul>
        </div>
        <section aria-label="Microsoft Foundry agents" className="glass relative z-10 rounded-2xl p-4">
          {ready ? (
            <p className="flex items-center gap-2.5 text-sm font-medium text-balance">
              <span className="relative flex size-2.5 shrink-0" aria-hidden>
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-300 opacity-70" />
                <span className="relative inline-flex size-2.5 rounded-full bg-emerald-400" />
              </span>
              Microsoft Foundry agents ready{health?.model ? ` · model ${health.model}` : ''} · {health?.agents.length} agents.
            </p>
          ) : (
            <p role={health ? 'alert' : 'status'} className={`flex items-start gap-2.5 text-sm font-medium ${health ? 'text-rose-100' : 'text-sky-50'}`}>
              {health ? <span className="mt-1 size-2.5 shrink-0 rounded-full bg-rose-400" aria-hidden /> : <LoaderCircle className="mt-0.5 size-4 shrink-0 animate-spin" aria-hidden />}
              {health ? `Microsoft Foundry agents are not ready. ${health.message}` : 'Checking Microsoft Foundry agents...'}
            </p>
          )}
          <p className="mt-2.5 text-xs leading-relaxed text-sky-100/80">No GitHub account or Copilot subscription is needed. The agents, model, and skills are provisioned by the deployment.</p>
          <p className="mt-1.5 font-mono text-[11px] text-sky-100/70" title={`Page built ${__APP_BUILD__.time}${health?.build ? `, functions built ${health.build.time}` : ''}`}>{versionLine(__APP_BUILD__, health?.build)}</p>
        </section>
      </div>
    </header>
  );
}
