import { Lightbulb } from 'lucide-react';
import { RISK_ACTION, RISK_TEXT, type ProposalRisk } from '@/improve-data';
import { RiskBadge } from '@/improve/parts';
import { callout } from '@/ui';

/**
 * What the Improve page does and what a person does with it, said in the order they do it. The same routine is in the usage guide: the page and the guide
 * tell one story, and what each label asks of a person comes from the one place that the cards read it from.
 */

const STEPS = [
  { title: 'Choose what to fix', text: 'The Plan lists the findings that need action. Ask the agent for a proposal for one (one to three minutes), or for all the quick wins.' },
  { title: 'Read each proposal', text: 'It says what it changes, how that answers the check, and shows the exact changes. The agent works on a copy: nothing is written to your model yet.' },
  { title: 'Apply it your way', text: 'Export it for your pipeline, or back it up and apply it from here if your administrator allows it. You always confirm first.' },
  { title: 'Check afterwards', text: 'Re-run the checks that were about what changed, test the model with questions on the Evaluate page, then give the final approval on the Review page.' },
] as const;

const LABELS: ProposalRisk[] = ['safe', 'review', 'blocked'];

/** The four steps of the page, always in view, and the advice that keeps a change from breaking something. */
export function ImproveGuide() {
  return (
    <div className="space-y-4">
      <ol aria-label="How this page works" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {STEPS.map((step, index) => (
          <li key={step.title} className="flex gap-3 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-3">
            <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full bg-primary/10 text-xs font-semibold text-primary">{index + 1}</span>
            <div className="min-w-0 space-y-0.5">
              <p className="text-sm font-semibold text-slate-900">{step.title}</p>
              <p className="text-xs leading-relaxed text-slate-600">{step.text}</p>
            </div>
          </li>
        ))}
      </ol>
      <div className={`${callout.info} flex-col`}>
        <p className="flex items-start gap-2 font-semibold"><Lightbulb className="mt-0.5 size-4 shrink-0" aria-hidden />Go in small steps</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>Apply the safe changes first: they only describe, hide or format things, so reports keep working.</li>
          <li>Then take the changes that need review one at a time. Read the exact changes, look at which reports use the names, and try the change on a copy of the model in a test workspace first (your pipeline can do that).</li>
          <li>Improve never edits a report. After a rename, the reports that use the old name have to be edited to use the new one.</li>
          <li>Each proposal is made on the model as it is now, so after you apply or export one, propose the others again when they touch the same objects. The page says which ones are out of date.</li>
        </ul>
      </div>
    </div>
  );
}

/** What each label on a proposal means, and what a person does about it. */
export function LabelGuide() {
  const row = 'grid gap-x-4 gap-y-1 sm:grid-cols-[9rem_1fr]';
  return (
    <ul aria-label="What each label means and what you do" className="space-y-2.5">
      {LABELS.map((risk) => (
        <li key={risk} className={row}>
          <span><RiskBadge risk={risk} /></span>
          <span className="space-y-0.5">
            <span className="block text-slate-700">{RISK_TEXT[risk].note}</span>
            <span className="block text-slate-900"><strong className="font-semibold">What you do:</strong> {RISK_ACTION[risk]}</span>
          </span>
        </li>
      ))}
      <li className={row}>
        <span><RiskBadge risk="none" label="Draft" /></span>
        <span className="space-y-0.5">
          <span className="block text-slate-700">Text for a setting that only you can configure: AI instructions, the AI data schema, verified answers. The app never writes these settings.</span>
          <span className="block text-slate-900"><strong className="font-semibold">What you do:</strong> follow the steps on the card: open Prep data for AI and paste the text.</span>
        </span>
      </li>
      <li className={row}>
        <span className="inline-flex h-fit w-fit items-center rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-700 ring-1 ring-inset ring-slate-200">No automatic fix</span>
        <span className="space-y-0.5">
          <span className="block text-slate-700">The agent looked and found no change of the kind the check asks for, for instance because the fix needs Power Query or the source.</span>
          <span className="block text-slate-900"><strong className="font-semibold">What you do:</strong> open the finding: it says what only you can do.</span>
        </span>
      </li>
    </ul>
  );
}
