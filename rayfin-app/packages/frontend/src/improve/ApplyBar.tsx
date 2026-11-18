import { Check, CircleAlert, CircleCheck, Download, Info, LoaderCircle, Rocket, TriangleAlert } from 'lucide-react';
import { plural, progressSteps, type ImproveOperation, type OperationState, type StepMark, type Verification } from '@/improve-data';
import { ErrorCallout, NoteLine } from '@/improve/parts';
import type { Exported, Finished } from '@/improve/use-improve';
import type { Page } from '@/page-contracts';
import { button, callout, iconTile, primary, quiet } from '@/ui';

type Props = {
  headingId: string;
  /** What is selected: how many changes, and how many of them are safe or need review. */
  total: number; safe: number; review: number;
  writes: { enabled: boolean; reason: string };
  operation?: ImproveOperation; driving: boolean; finished?: Finished; exported?: Exported;
  titleOf: (proposalId: string) => string;
  canExport: boolean; canApply: boolean;
  /** Why export and apply are off when it is not simply that something is running. */
  blockReason: string;
  error?: string; note?: string; runId: string;
  onExport: () => void; onApply: (trigger: HTMLElement) => void; onContinue: () => void; onDismiss: () => void;
  onRerun: (itemIds: string[]) => void; onGoTo: (page: Page) => void;
};

const SAID: Record<StepMark, string> = { done: 'Done: ', current: 'Current step: ', todo: 'Not started: ', problem: 'Problem found: ' };
const DOT: Record<StepMark, string> = {
  done: 'bg-emerald-500 text-white', current: 'bg-primary text-primary-foreground', todo: 'bg-slate-100 text-slate-500 ring-1 ring-inset ring-slate-200',
  problem: 'bg-amber-500 text-white',
};
const WORKING: Record<OperationState, string> = {
  new: 'Starting...', backup: 'Saving a backup of the live model and checking it...', updating: 'Writing the changes to the model...',
  verifying: 'Reading the model back and comparing it with what was expected...', recovering: 'Something did not match. Putting the backup back...',
  done: 'Finished.', failed: 'Stopped.',
};

/** The steps of an apply or a restore as a row of marks, with the one that is under way spinning while the page carries it on. */
function StepList({ steps, label, driving }: { steps: { label: string; mark: StepMark }[]; label: string; driving: boolean }) {
  return (
    <ol aria-label={label} className={`grid gap-2 ${steps.length > 4 ? 'sm:grid-cols-5' : 'sm:grid-cols-4'}`}>
      {steps.map((step, index) => (
        <li key={`${index}-${step.label}`} aria-current={step.mark === 'current' ? 'step' : undefined}
          className={`flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm ${step.mark === 'current' ? 'bg-primary/8 ring-1 ring-inset ring-primary/30' : step.mark === 'problem' ? 'bg-amber-50 ring-1 ring-inset ring-amber-300' : ''}`}>
          <span className={`grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold ${DOT[step.mark]}`} aria-hidden>
            {step.mark === 'done' ? <Check className="size-3.5" strokeWidth={3} /> : step.mark === 'problem' ? <TriangleAlert className="size-3.5" /> : step.mark === 'current' && driving ? <LoaderCircle className="size-3.5 animate-spin" /> : index + 1}
          </span>
          <span className={step.mark === 'todo' ? 'text-slate-500' : 'font-medium text-slate-900'}><span className="sr-only">{SAID[step.mark]}</span>{step.label}</span>
        </li>
      ))}
    </ol>
  );
}

function Progress({ operation, driving, onContinue, disabled }: { operation: ImproveOperation; driving: boolean; onContinue: () => void; disabled: boolean }) {
  return (
    <div className="space-y-3">
      <StepList steps={progressSteps(operation)} label={operation.kind === 'apply' ? 'Progress of the apply' : 'Progress of the restore'} driving={driving} />
      <p role="status" aria-live="polite" className="text-sm leading-relaxed text-slate-800">{operation.message || WORKING[operation.state]}</p>
      {driving
        ? <p className="text-xs leading-relaxed text-slate-600">Keep this page open until it finishes. If you leave, nothing is lost: come back here and choose Continue.</p>
        : (
          <div className={`${callout.warn} items-center`}>
            <TriangleAlert className="size-4 shrink-0" aria-hidden />
            <p className="min-w-0 flex-1">This {operation.kind === 'apply' ? 'apply' : 'restore'} is not finished, and nothing is carrying it on right now. Continue to finish it and check the result: if the check fails, the backup is put back.</p>
            <button type="button" className={primary} disabled={disabled} onClick={onContinue}>Continue</button>
          </div>
        )}
    </div>
  );
}

function VerificationLine({ verification }: { verification: Verification }) {
  return (
    <>
      <p>
        {verification.ok
          ? `Checked: ${plural(verification.changedPaths.length, 'changed file')} match${verification.changedPaths.length === 1 ? 'es' : ''} what was expected, and ${plural(verification.unchangedChecked, 'other file')} ${verification.unchangedChecked === 1 ? 'was' : 'were'} read back and found unchanged.`
          : 'The check found differences:'}
      </p>
      {!verification.ok && !!verification.problems.length && (
        <ul className="list-disc space-y-0.5 pl-5">{verification.problems.slice(0, 8).map((problem, index) => <li key={`${index}-${problem}`}>{problem}</li>)}</ul>
      )}
    </>
  );
}

function Result({ finished, onRerun, onGoTo, onDismiss, disabled }: { finished: Finished; onRerun: (itemIds: string[]) => void; onGoTo: (page: Page) => void; onDismiss: () => void; disabled: boolean }) {
  const apply = finished.kind === 'apply';
  const stopped = `${apply ? 'The changes were not applied.' : 'The restore did not finish.'}${finished.rolledBack ? ' The model was put back as it was.' : ''}`;
  return (
    <div className="space-y-3">
      {finished.ok && <StepList steps={progressSteps({ kind: finished.kind, state: 'done' })} label={apply ? 'Steps of the apply' : 'Steps of the restore'} driving={false} />}
      {finished.ok ? (
        <div role="status" className={`${callout.success} flex-col`}>
          <p className="flex items-start gap-2 font-semibold">
            <CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-600" aria-hidden />
            {finished.message || (apply ? 'The changes were applied and checked.' : 'The backup was restored and checked.')}
          </p>
          {finished.verification && <VerificationLine verification={finished.verification} />}
          <p>The model as it was before is saved under Backups.</p>
        </div>
      ) : (
        <div role="alert" className={`${callout.error} flex-col`}>
          {finished.needsAttention
            ? <p className="flex items-start gap-2 font-semibold"><TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />This needs your attention. The model may not be in a good state.</p>
            : <p className="flex items-start gap-2 font-semibold"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{stopped}</p>}
          {finished.message && <p>{finished.message}</p>}
          {finished.verification && !finished.verification.ok && <VerificationLine verification={finished.verification} />}
          {finished.needsAttention && <p className="font-semibold">Do not use the model until it has been checked in Fabric.</p>}
          {finished.backupId && (finished.needsAttention
            ? <p>The backup saved before this attempt is listed under Backups.</p>
            : <p>Your backup is listed under Backups. You can download it or restore it from there.</p>)}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {finished.ok && apply && !!finished.itemIds.length && <button type="button" className={primary} disabled={disabled} onClick={() => onRerun(finished.itemIds)}>Re-run the affected checks</button>}
        {finished.ok && (!apply || !finished.itemIds.length) && <button type="button" className={apply ? button : primary} onClick={() => onGoTo('review')}>Open the Review page</button>}
        <button type="button" className={quiet} onClick={onDismiss}>{finished.needsAttention ? 'I have read this' : 'Dismiss'}</button>
      </div>
    </div>
  );
}

function ExportResult({ exported, titleOf, onDismiss }: { exported: Exported; titleOf: (proposalId: string) => string; onDismiss: () => void }) {
  return (
    <div role="status" className={`${callout.success} flex-col`}>
      <p className="flex items-start gap-2 font-semibold"><CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-600" aria-hidden />Your export was downloaded: {exported.filename}</p>
      <p>{plural(exported.included.length, 'change')} in {plural(exported.files, 'file')}.{exported.summary ? ` ${exported.summary}` : ''}</p>
      {!!exported.skipped.length && (
        <div>
          <p className="font-medium">Left out:</p>
          <ul className="list-disc space-y-0.5 pl-5">{exported.skipped.map((entry) => <li key={entry.proposalId}>{titleOf(entry.proposalId)}: {entry.reason}</li>)}</ul>
        </div>
      )}
      <ol className="list-decimal space-y-0.5 pl-5">
        <li>Unzip the file. It holds the proposed model folder, the model as it is now, a patch, and a script (apply-bundle.ps1 or apply-bundle.sh) that opens a pull request.</li>
        <li>Review and merge the pull request. Your pipeline then applies the change and keeps its own backup.</li>
        <li>When the pipeline has finished, come back and choose Reload the model, below.</li>
      </ol>
      <div className="flex flex-wrap items-center gap-3">
        {exported.baseFingerprint && <p className="text-xs opacity-80">Built on version {exported.baseFingerprint.slice(0, 12)} of the model.</p>}
        <button type="button" className={quiet} onClick={onDismiss}>Dismiss</button>
      </div>
    </div>
  );
}

/** Step 4: what to do with the selected changes. It sticks to the bottom of the screen while there is a selection, and shows the progress and the result of an apply or a restore. */
export function ApplyBar(props: Props) {
  const { headingId, total, safe, review, writes, operation, driving, finished, exported, canExport, canApply, blockReason, error, note, runId } = props;
  const pending = !!operation && !operation.done;
  const idle = !pending && !finished;
  return (
    <section aria-labelledby={headingId} className="sticky bottom-3 z-20 max-h-[calc(100dvh-1.5rem)] overflow-y-auto rounded-2xl border border-primary/30 bg-white shadow-[0_10px_40px_-12px_rgb(15_23_42/0.35)] ring-1 ring-primary/10">
      <div className="space-y-3.5 px-5 py-4 sm:px-6">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <span className={iconTile}><Rocket className="size-[18px]" aria-hidden /></span>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Step 4</p>
            <h2 id={headingId} tabIndex={-1} className="text-base font-semibold text-slate-900 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">Apply</h2>
            <p className="text-sm text-slate-600">
              {pending ? (operation.kind === 'apply' ? 'Applying your changes to the model.' : 'Restoring a backup.')
                : finished ? (finished.ok ? 'Finished.' : finished.needsAttention ? 'Needs your attention.' : 'Not completed.')
                  : total ? `${plural(total, 'change')} selected: ${safe} safe${review ? `, ${review} ${review === 1 ? 'needs' : 'need'} review` : ''}.` : 'Nothing is selected.'}
            </p>
          </div>
          {idle && (
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={button} disabled={!canExport || !total} onClick={props.onExport}><Download className="size-4" aria-hidden />Export for CI/CD</button>
              {writes.enabled && (
                <button type="button" className={primary} disabled={!canApply || !total} onClick={(event) => props.onApply(event.currentTarget)}>
                  Back up and apply {plural(total, 'change')}
                </button>
              )}
            </div>
          )}
        </div>
        <ErrorCallout error={error} runId={runId} />
        {pending && <Progress operation={operation} driving={driving} onContinue={props.onContinue} disabled={!canExport} />}
        {!pending && finished && <Result finished={finished} onRerun={props.onRerun} onGoTo={props.onGoTo} onDismiss={props.onDismiss} disabled={!canExport} />}
        {idle && (
          <>
            <div className="grid gap-x-6 gap-y-2 text-xs leading-relaxed text-slate-600 sm:grid-cols-2">
              <p><strong className="font-semibold text-slate-900">Export for CI/CD.</strong> Downloads a ZIP with the proposed model folder, a patch and scripts that open a pull request. Your pipeline applies it, so this app does not write to the model.</p>
              {writes.enabled && <p><strong className="font-semibold text-slate-900">Back up and apply.</strong> Saves a backup, writes the changes, checks the result and puts the backup back by itself if anything differs. You confirm first.</p>}
            </div>
            {!writes.enabled && (
              <p className={callout.info}><Info className="mt-0.5 size-4 shrink-0" aria-hidden />
                <span>{writes.reason || 'Applying straight to the model is turned off for this deployment. Export for CI/CD instead: your pipeline applies the changes.'}</span>
              </p>
            )}
            {!!blockReason && <p className={callout.info}><Info className="mt-0.5 size-4 shrink-0" aria-hidden />{blockReason}</p>}
            {exported && <ExportResult exported={exported} titleOf={props.titleOf} onDismiss={props.onDismiss} />}
          </>
        )}
        <NoteLine note={note} />
      </div>
    </section>
  );
}
