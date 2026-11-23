import { useId } from 'react';
import { MAX_PARALLEL } from '@/review-schedule';
import { TIER_LABELS, TIERS, type ReviewScope, type Tier } from '@/review-data';
import { field } from '@/ui';

const ALWAYS: Tier = 'showstopper';

const HINTS: Record<Tier, string> = {
  showstopper: 'The checks that decide whether the model can be enabled for Copilot. They always run.',
  important: 'They improve how accurate and trustworthy the answers are. Skipping them leaves out 15 of the 100 points.',
  nice: 'Polish that a model works without. Skipping them leaves out 5 of the 100 points, and nothing about the approval changes.',
};

/**
 * What the person can choose before the checks run: which kinds of check to run (the showstoppers always do, and the score is read out of what ran), how many
 * backend steps to run at the same time (more is sooner, and needs more of the model quota), and whether the quick checks of one agent go on in one conversation.
 */
export function RunOptions({ scope, counts, parallel, reuse, disabled, onScope, onParallel, onReuse }: {
  scope: ReviewScope;
  /** How many checks there are of each kind, those that are left out included. */
  counts: Record<Tier, number>;
  parallel: number;
  reuse: boolean;
  disabled: boolean;
  onScope: (tiers: Tier[]) => void;
  onParallel: (steps: number) => void;
  onReuse: (on: boolean) => void;
}) {
  const parallelId = useId();
  const toggle = (tier: Tier, on: boolean) => onScope(TIERS.filter((kind) => kind === ALWAYS || (kind === tier ? on : scope.tiers.includes(kind))));
  return (
    <div className="flex flex-wrap items-center gap-x-8 gap-y-3 text-sm text-slate-700">
      <fieldset className="flex flex-wrap items-center gap-x-4 gap-y-2" disabled={disabled}>
        <legend className="sr-only">Checks to run</legend>
        <span aria-hidden className="font-medium text-slate-900">Checks to run</span>
        {TIERS.map((tier) => (
          <label key={tier} title={HINTS[tier]} className="inline-flex items-center gap-2">
            <input type="checkbox" className="size-4 accent-primary" checked={scope.tiers.includes(tier)} disabled={tier === ALWAYS} onChange={(event) => toggle(tier, event.target.checked)} />
            <span>{TIER_LABELS[tier]}{tier === 'showstopper' ? ' (always)' : ''}<span className="text-slate-500"> · {counts[tier]}</span></span>
          </label>
        ))}
      </fieldset>
      <div className="flex items-center gap-2">
        <label htmlFor={parallelId} title="Each step is one conversation with a Foundry agent. Three at the same time took 5.5 minutes for a review of 61 checks (the agents at the reasoning effort low, a model deployment of 600) where one at a time took 22 (the model's own effort), with the same verdicts. They ask the model deployment for about three times as many tokens a minute and Power BI for three times as many queries; a deployment that runs out of tokens makes the page run one step fewer, and Power BI blocks an account that asks too often, and then one step at a time is the safer choice. On the Improve page, Propose all quick wins prepares that many proposals at the same time (three at most). One step at a time is the order of the checklist.">Steps at the same time</label>
        <select id={parallelId} className={`${field} w-auto`} value={parallel} disabled={disabled} onChange={(event) => onParallel(Number(event.target.value))}>
          {Array.from({ length: MAX_PARALLEL }, (_, index) => index + 1).map((steps) => <option key={steps} value={steps}>{steps}</option>)}
        </select>
      </div>
      <label title="The quick checks of one agent go on in one conversation, one step after the other (steps that run at the same time each have their own), so the agent does not read its rules and the model again at every step. A chain of quick steps cost a fifth to two fifths less in tests with the deployed agents, but over a whole review with two steps at the same time it saved nothing that could be measured (3 % at most): most of the cost is in the checks that run live queries, which keep a conversation of their own." className="inline-flex items-center gap-2">
        <input type="checkbox" className="size-4 accent-primary" checked={reuse} disabled={disabled} onChange={(event) => onReuse(event.target.checked)} />
        <span>Reuse conversations</span>
      </label>
    </div>
  );
}
