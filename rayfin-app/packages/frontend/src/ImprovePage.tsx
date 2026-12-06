import { LoaderCircle, RotateCw } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import {
  affectedChecks, afterApply, checksToRunAgain, choiceKey, groupProposalsBySection, isOutOfDateCheck, isSelected, keptChoices, plural, proposalAnchor, reportsCaution, RISK_TEXT, selectedProposals, settingsUrlOf, type BackupInfo, type Choices, type Proposal,
} from '@/improve-data';
import { ApplyBar } from '@/improve/ApplyBar';
import { BackupsCard } from '@/improve/BackupsCard';
import { ChangeLog } from '@/improve/ChangeLog';
import { ConfirmDialog } from '@/improve/ConfirmDialog';
import { ContextForm } from '@/improve/ContextForm';
import { ImproveHeader } from '@/improve/Header';
import { CheckGroup, ErrorCallout, NoteLine, RiskBadge, StepCard } from '@/improve/parts';
import { PlanList } from '@/improve/PlanList';
import { ProposalCard } from '@/improve/ProposalCard';
import { ReloadCard } from '@/improve/ReloadCard';
import { ReportsCard } from '@/improve/ReportsCard';
import { useImprove } from '@/improve/use-improve';
import { lookingForText } from '@/improve/in-flight';
import type { PageProps } from '@/page-contracts';
import { checkTitle } from '@/review-data';
import { button, card } from '@/ui';

type DialogRequest = { kind: 'apply'; proposals: Proposal[] } | { kind: 'restore'; backup: BackupInfo };

const NOT_READY = 'The Foundry agents are not ready yet, so the agent cannot propose changes. The status at the top of the page says why.';
const NOT_READY_TO_SUGGEST = 'The Foundry agents are not ready yet, so the agent cannot suggest context. The status at the top of the page says why.';
const SIGN_IN_TO_SUGGEST = 'Finish the Microsoft sign-in above to ask the agent to suggest context.';

function reducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

/** Scrolls a proposal's card into view and puts the focus on its title, which names the card, whatever level of heading it is. */
function bringIntoView(proposalId: string) {
  const element = document.getElementById(proposalAnchor(proposalId));
  element?.scrollIntoView?.({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
  const titleId = element?.getAttribute('aria-labelledby');
  (titleId ? document.getElementById(titleId) : null)?.focus({ preventScroll: true });
}

/** What the shell hands to the Improve page besides what every page gets. */
export type ImprovePageProps = PageProps & {
  /** A proposal to bring into view once the page has loaded: the one that a fix preview on the Review page sent the person to apply or export. */
  focusProposal?: string;
};

/** The Improve page: the agent proposes changes to a copy of the model, the user reviews them, and approved ones go to a pipeline or, when allowed, straight to the model after a backup. */
export default function ImprovePage(props: ImprovePageProps) {
  // A page belongs to one review: another model starts from nothing, so nothing of the previous one can leak into it.
  return <ImproveContent key={props.run.id} {...props} />;
}

function ImproveContent(props: ImprovePageProps) {
  const { run, results, signedIn, foundryReady, shellBusy, focusProposal } = props;
  const improve = useImprove(props);
  const { state } = improve;
  const barId = useId();
  const proposalsId = useId();
  const opener = useRef<HTMLElement | null>(null);
  const [choices, setChoices] = useState<Choices>({});
  const [dialog, setDialog] = useState<DialogRequest>();
  const [focusBar, setFocusBar] = useState(0);
  const focused = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (focusBar) document.getElementById(barId)?.focus();
  }, [focusBar, barId]);
  // The proposal the page was opened for is brought into view once, as soon as the page has its proposals; one that is gone meanwhile is not looked for again.
  useEffect(() => {
    if (!focusProposal || !state || focused.current === focusProposal) return;
    focused.current = focusProposal;
    if (state.proposals.some((proposal) => proposal.id === focusProposal)) bringIntoView(focusProposal);
  }, [focusProposal, state]);

  if (improve.loading) {
    return (
      <div className="space-y-5">
        <ImproveHeader />
        <div role="status" className="space-y-4">
          <p className="flex items-center gap-2 text-sm text-slate-600"><LoaderCircle className="size-4 animate-spin text-primary" aria-hidden />Loading the improvement plan...</p>
          {!!improve.notes.load && <p className="text-sm text-slate-600">{improve.notes.load}</p>}
          {[0, 1, 2].map((row) => <div key={row} aria-hidden className={`${card} skeleton h-28`} />)}
        </div>
      </div>
    );
  }
  if (!state) {
    return (
      <div className="space-y-5">
        <ImproveHeader />
        <div className="space-y-3">
          <ErrorCallout error={`The improvement plan could not be loaded. ${improve.errors.load ?? ''}`.trim()} runId={run.id} />
          <button type="button" className={button} onClick={improve.retryLoad}><RotateCw className="size-4" aria-hidden />Try again</button>
        </div>
      </div>
    );
  }

  const operation = state.operation;
  const pendingOperation = !!operation && !operation.done;
  // While the page looks for a proposal that was being prepared when it was left, it is as busy as when it asked for it: nothing else may start.
  const working = !!improve.busy || !!improve.recovering || shellBusy;
  // A choice that belongs to a proposal that is gone is dropped at once, so that nothing of it can reach another proposal.
  const kept = keptChoices(choices, state.proposals);
  if (kept !== choices) setChoices(kept);
  const selected = selectedProposals(state.proposals, kept);
  const safe = selected.filter((proposal) => proposal.risk === 'safe').length;
  const canUseIdentity = signedIn && !working;
  const canApply = canUseIdentity && state.writes.enabled && !pendingOperation;
  const settingsUrl = settingsUrlOf(run.modelUrl);
  const showBar = selected.length > 0 || pendingOperation || !!improve.finished || !!improve.exported || !!improve.errors.apply;
  const titleOf = (proposalId: string) => state.proposals.find((proposal) => proposal.id === proposalId)?.title ?? proposalId;
  const blockReason = !signedIn ? 'Finish the Microsoft sign-in above to export or apply changes.' : shellBusy && !improve.busy ? 'The Review page is busy right now. These actions are available again when it finishes.' : '';
  const reportsBlock = !signedIn ? 'Finish the Microsoft sign-in above to read the reports of this workspace.' : blockReason;
  const suggestBlock = !signedIn ? SIGN_IN_TO_SUGGEST : !foundryReady ? NOT_READY_TO_SUGGEST : '';

  function closeDialog(returnFocus: boolean) {
    setDialog(undefined);
    if (!returnFocus) return;
    // The button that opened the dialog can be gone by then (a refused apply read the list again, and nothing is selected any more): the focus goes to the proposals.
    if (opener.current?.isConnected) opener.current.focus();
    else document.getElementById(proposalsId)?.focus();
  }
  function ask(request: DialogRequest, trigger: HTMLElement) {
    opener.current = trigger;
    setDialog(request);
  }
  function view(proposal: Proposal) {
    bringIntoView(proposal.id);
  }

  const dialogItems = dialog?.kind === 'apply' ? affectedChecks(dialog.proposals, results) : [];
  const proposalGroups = groupProposalsBySection(state.proposals, props.sections);

  return (
    <div className="space-y-5">
      <ImproveHeader writes={state.writes} git={state.git} />
      <div role="status" aria-live="polite" className="-mt-3 mb-2 flex min-h-5 items-center gap-2 px-1 text-sm text-slate-600">
        {working && <LoaderCircle className="size-4 shrink-0 animate-spin text-primary" aria-hidden />}
        {improve.busy || (improve.recovering ? lookingForText(improve.recovering) : shellBusy ? 'The Review page is busy. Actions here are paused until it finishes.' : '')}
      </div>
      <ContextForm context={state.context} disabled={working || pendingOperation} error={improve.errors.context} note={improve.notes.context} runId={run.id} onSave={improve.saveContext}
        canSuggest={signedIn && foundryReady} suggestBlock={suggestBlock} suggesting={improve.suggesting}
        suggestion={improve.contextSuggestion} suggestError={improve.errors.suggest} suggestNote={improve.notes.suggest}
        onSuggest={() => void improve.suggestContext()} onSuggestionUsed={improve.clearSuggestion} />
      <PlanList plan={state.plan} proposals={state.proposals} sections={props.sections} checked={results.length > 0} rerun={checksToRunAgain(results)} working={improve.working} progress={improve.progress} stopping={improve.stopping} lanes={improve.lanes}
        disabled={working || pendingOperation} canPropose={foundryReady} proposeBlock={foundryReady ? '' : NOT_READY} error={improve.errors.plan} note={improve.notes.plan} runId={run.id}
        onPropose={(item) => void improve.propose(item.itemId, checkTitle(item.title))}
        onProposeAll={(items) => void improve.proposeAll(items.map((item) => ({ itemId: item.itemId, title: checkTitle(item.title) })))}
        onStop={improve.stopProposing} onView={view} onOpenFinding={props.openFinding} onGoToReview={() => props.goTo('review')} />
      <StepCard id={proposalsId} step={3} title="Review the proposals"
        note="Nothing here has been applied. Safe changes are selected for you. Changes that need review stay unselected until you choose them.">
        <ul aria-label="What the labels mean" className="grid gap-2 sm:grid-cols-3">
          {(['safe', 'review', 'blocked'] as const).map((risk) => (
            <li key={risk} className="space-y-1 rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2.5 text-xs leading-relaxed text-slate-600"><RiskBadge risk={risk} /><span className="block">{RISK_TEXT[risk].note}</span></li>
          ))}
        </ul>
        {state.proposals.length ? (
          <div className="space-y-6">
            {(state.proposals.some((proposal) => proposal.risk === 'review') || !!state.reports) && (
              <ReportsCard summary={state.reports} canCheck={canUseIdentity} checking={improve.checking} blockReason={reportsBlock} error={improve.errors.reports} note={improve.notes.reports} runId={run.id} onCheck={() => void improve.checkReports()} />
            )}
            {proposalGroups.map(({ section, items }) => (
              <CheckGroup key={section.id} title={section.title} count={items.length}>
                <div className="space-y-4">
                  {items.map((proposal) => (
                    <ProposalCard key={choiceKey(proposal)} proposal={proposal} selected={isSelected(proposal, kept)} disabled={working || pendingOperation} locked={pendingOperation || improve.driving}
                      canPropose={foundryReady} settingsUrl={settingsUrl} dataAgentUrl={run.dataAgentUrl} reports={state.reports} canCheckReports={canUseIdentity} onSelect={(on) => setChoices((previous) => ({ ...previous, [choiceKey(proposal)]: on }))}
                      onDiscard={() => void improve.discard(proposal.id).then((done) => { if (done) document.getElementById(proposalsId)?.focus(); })} onProposeAgain={() => void improve.propose(proposal.itemId, proposal.title)}
                      onCheckReports={() => void improve.checkReports()} onOpenFinding={() => props.openFinding(proposal.itemId)} />
                  ))}
                </div>
              </CheckGroup>
            ))}
          </div>
        ) : <p className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 px-4 py-8 text-center text-sm text-slate-600">No proposals yet. Choose Propose on an item above to ask the agent for one.</p>}
        {!!state.proposals.length && !showBar && <p className="text-sm text-slate-600">Select the changes you want to export or apply, and the Apply bar appears.</p>}
        <NoteLine note={improve.notes.proposals} />
        <ErrorCallout error={improve.errors.proposals} runId={run.id} />
        {showBar && (
          <ApplyBar headingId={barId} total={selected.length} safe={safe} review={selected.length - safe} writes={state.writes} operation={operation} driving={improve.driving}
            finished={improve.finished} exported={improve.exported} titleOf={titleOf} canExport={canUseIdentity} canApply={canApply} blockReason={blockReason}
            error={improve.errors.apply} note={improve.notes.apply} runId={run.id}
            onExport={() => void improve.exportChanges(selected)} onApply={(trigger) => ask({ kind: 'apply', proposals: selected }, trigger)}
            onContinue={improve.continueOperation} onDismiss={improve.dismissResult} onRerun={props.rerunItems} onGoTo={props.goTo} />
        )}
      </StepCard>
      <BackupsCard backups={state.backups} writesEnabled={state.writes.enabled} disabled={working || pendingOperation} signedIn={signedIn} error={improve.errors.backups} note={improve.notes.backups}
        runId={run.id} onCreate={() => void improve.createBackup()} onDownload={(backup) => void improve.downloadBackup(backup.id, backup.label)}
        onRestore={(backup, trigger) => ask({ kind: 'restore', backup }, trigger)} />
      <ReloadCard disabled={working || pendingOperation} signedIn={signedIn} result={improve.reloaded} error={improve.errors.reload} runId={run.id} outOfDate={results.filter(isOutOfDateCheck).map((result) => result.itemId)}
        onReload={() => void improve.reloadModel()} onGoTo={props.goTo} onRerun={props.rerunItems} />
      <ChangeLog changes={state.changes} />
      {dialog?.kind === 'apply' && (
        <ConfirmDialog runId={run.id} expected={run.displayName} title={`Back up and apply ${plural(dialog.proposals.length, 'change')} to “${run.displayName}”?`}
          lead="This writes to the live model. Take a moment to check what will happen."
          steps={[
            'The app saves a backup of the live model first and checks that the backup is complete.',
            `It writes your ${plural(dialog.proposals.length, 'change')} to the model.`,
            'It reads the model back and compares every file with what was expected.',
            'If anything differs, it puts the backup back by itself and tells you.',
            ...afterApply(state.proposals, dialog.proposals),
          ]}
          items={dialog.proposals.map((proposal) => ({ label: proposal.title, risk: proposal.risk }))} itemsLabel="Changes that will be applied"
          caution={dialog.proposals.some((proposal) => proposal.risk === 'review')
            ? `Some of these can change numbers or break reports that use these names. You agreed to this when you selected them. ${reportsCaution(dialog.proposals, state.reports)} A backup holds the definition only, not the data, permissions, role members or refresh schedules.`
            : 'A backup holds the definition of the model only, not the data, permissions, role members or refresh schedules.'}
          confirmLabel={`Back up and apply ${plural(dialog.proposals.length, 'change')}`}
          onConfirm={async () => { await improve.beginApply(dialog.proposals, dialogItems, run.displayName); closeDialog(false); setFocusBar((tick) => tick + 1); }}
          onCancel={() => closeDialog(true)} />
      )}
      {dialog?.kind === 'restore' && (
        <ConfirmDialog runId={run.id} expected={run.displayName} title={`Restore the backup “${dialog.backup.label}” to “${run.displayName}”?`}
          lead="This replaces the definition of the live model with the one in this backup."
          steps={[
            'The app saves a backup of the model as it is now, so that you can undo this.',
            'It writes the old version back to the model.',
            'It reads the model back and compares every file with the backup.',
            'If anything differs, it puts the model back as it was and tells you.',
          ]}
          caution="Changes made to the model after this backup, by you or by others, are replaced. A backup holds the definition only, not the data, permissions, role members or refresh schedules."
          confirmLabel="Restore this backup"
          onConfirm={async () => { await improve.beginRestore(dialog.backup.id, run.displayName); closeDialog(false); setFocusBar((tick) => tick + 1); }}
          onCancel={() => closeDialog(true)} />
      )}
    </div>
  );
}
