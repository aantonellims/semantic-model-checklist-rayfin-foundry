import { BadgeCheck, CircleAlert, CircleCheckBig, CircleDashed, ExternalLink, FlaskConical, Info, RotateCw, ShieldCheck, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { evaluationStatus, message, percentText, READINESS_TITLES, type Approval, type EvaluationGate, type SettingKey, type SettingState } from '@/review-data';
import { SESSION_ENDED } from '@/session-recovery';
import { button, callout, card, iconTile, primary } from '@/ui';

export type ApprovalMethod = 'api' | 'attest';
type ApprovalRequest = { setting: SettingKey; method: ApprovalMethod };

const LABELS: Record<SettingKey, string> = {
  approvedForCopilot: 'Approved for Copilot',
  copilotMcpAccess: "Copilot and Microsoft's MCP tools",
};

function formatTime(value: string) {
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? value : time.toLocaleString();
}

// Wording never claims a setting was verified: Power BI cannot be read back, so these only say what was done.
function statusText(setting: SettingState, who: string): string {
  switch (setting.state) {
    case 'requested': return 'Requested via API – verify in model settings';
    case 'attested': return `Confirmed manually by ${who}`;
    case 'failed': {
      const reason = setting.message || 'The request did not succeed.';
      return /manual/i.test(reason) ? reason : `${reason} Use the manual route instead.`;
    }
    default: return 'Not requested yet';
  }
}

function describeRequest({ setting, method }: ApprovalRequest, modelName: string, who: string, permissions: string[]) {
  const label = LABELS[setting];
  if (method === 'attest') {
    return {
      title: `Confirm: ${label}`,
      paragraphs: [
        `This records that you turned on "${label}" in the settings of "${modelName}".`,
        'This app does not change the setting and cannot check it. Only confirm after you applied it in the model settings.',
        `The confirmation is recorded with your Microsoft identity (${who}) and the time, and appears in the report.`,
      ],
    };
  }
  return {
    title: 'Confirm: Apply automatically (experimental)',
    paragraphs: [
      `This asks Power BI to turn on "${label}" for "${modelName}", so users with read-only access can use the model with Copilot and Microsoft's MCP tools.`,
      `It uses your own Microsoft sign-in${permissions.length ? ` and may ask you to approve an extra permission (${permissions.join(', ')})` : ''}.`,
      'It calls an undocumented Power BI endpoint that can change or stop working. Power BI cannot confirm the result, so it is recorded as "requested", not verified. Check the model settings afterwards.',
      `The request and its outcome are recorded with your Microsoft identity (${who}) and the time.`,
    ],
  };
}

type DialogProps = { title: string; paragraphs: string[]; error: string; submitting: boolean; onConfirm: () => void; onCancel: () => void };

function ConfirmDialog({ title, paragraphs, error, submitting, onConfirm, onCancel }: DialogProps) {
  const titleId = useId();
  const bodyId = useId();
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => { panel.current?.focus(); }, []);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (!submitting) onCancel();
      return;
    }
    if (event.key !== 'Tab' || !panel.current) return;
    const stops = [...panel.current.querySelectorAll<HTMLElement>('button:not(:disabled)')];
    const first = stops[0];
    const last = stops[stops.length - 1];
    if (!first) event.preventDefault();
    else if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  // Rendered on the body: a card that animates or transforms would otherwise become the containing block of this full-screen layer.
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm">
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={bodyId} tabIndex={-1} onKeyDown={onKeyDown}
        className="rise w-full max-w-lg space-y-4 rounded-2xl bg-white p-6 shadow-2xl ring-1 ring-slate-900/10 outline-none">
        <div className="flex items-start gap-3">
          <span className={iconTile}><ShieldCheck className="size-[18px]" aria-hidden /></span>
          <h3 id={titleId} className="pt-1 text-lg font-semibold text-slate-900">{title}</h3>
        </div>
        <div id={bodyId} className="space-y-2.5 text-sm leading-relaxed text-slate-700">{paragraphs.map((text) => <p key={text}>{text}</p>)}</div>
        {submitting && <p role="status" className="text-sm text-slate-600">Recording...</p>}
        {error && <p role="alert" className={callout.error}><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{error}</p>}
        <div className="flex justify-end gap-3 pt-1">
          <button type="button" className={button} disabled={submitting} onClick={onCancel}>Cancel</button>
          <button type="button" className={primary} disabled={submitting} onClick={onConfirm}>Confirm</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

const STATE_LOOK: Record<SettingState['state'], { icon: LucideIcon; tone: string }> = {
  not_requested: { icon: CircleDashed, tone: 'bg-white text-slate-600 ring-slate-200' },
  requested: { icon: Info, tone: 'bg-sky-50 text-sky-900 ring-sky-200' },
  attested: { icon: BadgeCheck, tone: 'bg-emerald-50 text-emerald-900 ring-emerald-200' },
  failed: { icon: CircleAlert, tone: 'bg-rose-50 text-rose-900 ring-rose-200' },
};

function SettingCard({ title, description, setting, who, icon: Icon, children }: { title: string; description: string; setting: SettingState; who: string; icon: LucideIcon; children: ReactNode }) {
  const titleId = useId();
  const look = STATE_LOOK[setting.state];
  const StateIcon = look.icon;
  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-3.5 rounded-2xl border border-slate-200 bg-slate-50/60 p-4">
      <div className="flex items-start gap-3">
        <span className={iconTile}><Icon className="size-[18px]" aria-hidden /></span>
        <div className="min-w-0">
          <h3 id={titleId} className="font-semibold text-slate-900">{title}</h3>
          <p className="mt-0.5 text-sm leading-relaxed text-slate-600">{description}</p>
        </div>
      </div>
      {children}
      <div aria-live="polite" className="mt-auto space-y-1.5 border-t border-slate-200 pt-3 text-sm">
        <p className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${look.tone}`}><StateIcon className="size-3.5" aria-hidden />{statusText(setting, who)}</p>
        {setting.state !== 'not_requested' && (
          <p className="text-xs text-slate-600">
            State: {setting.state}{setting.method ? ` · Method: ${setting.method === 'api' ? 'API' : 'Manual'}` : ''}{setting.at ? ` · At: ${formatTime(setting.at)}` : ''}
          </p>
        )}
      </div>
    </section>
  );
}

function evaluationHelp(gate: EvaluationGate): string {
  switch (gate.state) {
    case 'none': return 'The model has not been tested with questions yet. A test shows how well an AI assistant answers real questions from it. To continue without one, accept this result.';
    case 'stale': return `${gate.score === undefined ? 'The last evaluation' : `The last evaluation, which scored ${percentText(gate.score)},`} was made before the model changed. Test it again, or accept this result to continue.`;
    case 'low': return 'The questions the assistant got wrong show where the model needs work. Improve it and test again, or accept this result to continue.';
    case 'ok': return '';
  }
}

type EvaluationRowProps = {
  gate: EvaluationGate; signedIn: boolean; disabled: boolean;
  onAcknowledge: () => Promise<void>; onOpenEvaluate: () => void; onReconnect: () => void;
};

/** The latest evaluation of the model, and, when it is missing, old or below the threshold, the person's acceptance of that. */
function EvaluationRow({ gate, signedIn, disabled, onAcknowledge, onOpenEvaluate, onReconnect }: EvaluationRowProps) {
  const [acknowledging, setAcknowledging] = useState(false);
  const [failure, setFailure] = useState('');
  const accepted = useRef<HTMLParagraphElement>(null);
  const refocus = useRef(false);
  const good = gate.state === 'ok';
  const needsAcceptance = !good && gate.ackRequired && !gate.acknowledged;
  const hasAccepted = !good && gate.ackRequired && gate.acknowledged;
  const help = hasAccepted ? '' : evaluationHelp(gate);
  const StateIcon = good ? CircleCheckBig : needsAcceptance ? TriangleAlert : Info;
  // The button leaves when the choice is recorded, so the keyboard focus goes to the line that says so.
  useEffect(() => {
    if (hasAccepted && refocus.current) {
      refocus.current = false;
      accepted.current?.focus();
    }
  }, [hasAccepted]);

  async function acknowledge() {
    if (acknowledging) return;
    refocus.current = true;
    setAcknowledging(true);
    setFailure('');
    try {
      await onAcknowledge();
    } catch (error) {
      refocus.current = false;
      setFailure(message(error));
    } finally {
      setAcknowledging(false);
    }
  }

  return (
    <div className={`${good ? callout.success : needsAcceptance ? callout.warn : callout.info} flex-col`} data-evaluation={gate.state}>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <StateIcon className="size-4 shrink-0" aria-hidden />
        <span className="font-medium">Evaluation:</span>{' '}
        <span>{evaluationStatus(gate)}</span>{' '}
        <button type="button" className="inline-flex items-center gap-1 rounded-sm font-medium text-primary underline underline-offset-2 hover:brightness-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" onClick={onOpenEvaluate}>
          <FlaskConical className="size-3.5" aria-hidden />Open the Evaluate tab
        </button>
      </p>
      {!!help && <p>{help}</p>}
      {needsAcceptance && (
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className={button} disabled={!signedIn || disabled || acknowledging} onClick={() => void acknowledge()}>
            <BadgeCheck className="size-4" aria-hidden />I accept this evaluation result
          </button>
          {acknowledging && <p role="status" className="text-sm text-slate-600">Recording...</p>}
        </div>
      )}
      {hasAccepted && (
        <p ref={accepted} tabIndex={-1} role="status" className="flex items-center gap-1.5 rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          <BadgeCheck className="size-4 shrink-0 text-emerald-700" aria-hidden />You accepted this evaluation result.
        </p>
      )}
      {!!failure && (
        <div role="alert" className={`${callout.error} flex-wrap items-center`}>
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">{failure}</span>
          {failure.includes(SESSION_ENDED) && <button type="button" className={button} onClick={onReconnect}><RotateCw className="size-4" aria-hidden />Reconnect and resume</button>}
        </div>
      )}
    </div>
  );
}

type Props = {
  approval: Approval; modelName: string;
  /** Display name of the signed-in user; empty when nobody is signed in. */
  userName: string;
  /** Short names of the extra Microsoft permissions the automatic route may ask for. */
  extraPermissions: string[];
  signedIn: boolean; disabled: boolean;
  itemText: (itemId: string) => string;
  /** Acquires the user's token and calls the function; rejects with a readable message on failure. */
  onApply: (setting: SettingKey, method: ApprovalMethod) => Promise<void>;
  /** Records the person's acceptance of the latest evaluation as it is, then refreshes the approval; rejects with a readable message on failure. */
  onAcknowledgeEvaluation: () => Promise<void>;
  /** Shows the Evaluate tab. */
  onOpenEvaluate: () => void;
  /** After a session that ended: reloads the app, which restores this review. */
  onReconnect: () => void;
};

export function ApprovalPanel({ approval, modelName, userName, extraPermissions, signedIn, disabled, itemText, onApply, onAcknowledgeEvaluation, onOpenEvaluate, onReconnect }: Props) {
  const headingId = useId();
  const gateId = useId();
  const { readiness } = approval;
  // With the readiness, only a showstopper that still fails and was marked done asks for an acknowledgement: the other items that were ticked decide nothing here.
  const unacknowledged = readiness ? approval.unverified.filter((entry) => readiness.confirmed.includes(entry.itemId)) : approval.unverified;
  const unverifiedKey = unacknowledged.map((entry) => `${entry.itemId}:${entry.status}`).join('|');
  // Acknowledging is tied to the exact items shown, so a re-run that changes them asks again.
  const [acknowledgedKey, setAcknowledgedKey] = useState<string>();
  const [request, setRequest] = useState<ApprovalRequest>();
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState('');
  const opener = useRef<HTMLElement | null>(null);
  const needsAcknowledgement = approval.ready && unacknowledged.length > 0;
  const acknowledged = acknowledgedKey === unverifiedKey;
  const { evaluation } = approval;
  // An evaluation that is missing, old or below the threshold is the person's call; it never blocks once they accepted it, nor when it is fine.
  const awaitingEvaluation = !!evaluation && evaluation.state !== 'ok' && evaluation.ackRequired && !evaluation.acknowledged;
  const canAct = approval.ready && (!needsAcknowledgement || acknowledged) && !awaitingEvaluation && signedIn && !disabled;
  const who = userName || 'your Microsoft account';

  function ask(setting: SettingKey, method: ApprovalMethod, trigger: HTMLElement) {
    opener.current = trigger;
    setFailure('');
    setRequest({ setting, method });
  }
  function close() {
    setRequest(undefined);
    opener.current?.focus();
  }
  async function confirm() {
    if (!request || submitting) return;
    setSubmitting(true);
    setFailure('');
    try {
      await onApply(request.setting, request.method);
      close();
    } catch (error) {
      setFailure(message(error));
    } finally {
      setSubmitting(false);
    }
  }

  const settingsLink = (text: string) => approval.copilotSettingsUrl
    ? <a href={approval.copilotSettingsUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-sm font-medium text-primary underline underline-offset-2 hover:brightness-90">{text}<ExternalLink className="size-3.5" aria-hidden /></a>
    : <p className="text-sm text-slate-600">The model settings link is not available.</p>;
  const actionButton = (setting: SettingKey, method: ApprovalMethod, text: string, tone: 'primary' | 'secondary' = 'secondary') => (
    <button type="button" className={tone === 'primary' ? primary : button} disabled={!canAct} aria-describedby={canAct ? undefined : gateId}
      onClick={(event) => ask(setting, method, event.currentTarget)}>{text}</button>
  );
  const dialog = request && describeRequest(request, modelName, who, extraPermissions);

  return (
    <section aria-labelledby={headingId} className={`${card} rise overflow-hidden`}>
      <div className="flex items-start gap-3 border-b border-slate-100 bg-gradient-to-r from-primary/8 via-transparent to-transparent px-6 py-5">
        <span className={iconTile}><ShieldCheck className="size-[18px]" aria-hidden /></span>
        <div>
          <h2 id={headingId} className="text-lg font-semibold text-slate-900">Final approval – Copilot readiness</h2>
          <p className="mt-0.5 text-sm text-slate-500">The last step: record that this model may be used with Copilot. Nothing changes until you confirm.</p>
        </div>
      </div>
      <div className="space-y-5 px-6 py-5">
        <div id={gateId} className="space-y-3 text-sm">
          {approval.ready
            ? (
              <p className={callout.success}>
                <CircleCheckBig className="mt-0.5 size-4 shrink-0 text-emerald-600" aria-hidden />
                <span>
                  {readiness ? 'Every check has a result and no showstopper stops the approval.' : 'Every check has a result and every item that needs action is marked done.'}
                  {readiness && <> Copilot readiness: <strong className="font-semibold">{readiness.score} % ({readiness.band}), {READINESS_TITLES[readiness.verdict].toLowerCase()}.</strong>{readiness.band === 'low' && ' The score is low, so read the caveats on the Review page before you continue.'} The other open items only lower the score; none of them stops you.</>}
                </span>
              </p>
            )
            : (
              <div className={`${callout.warn} flex-col`}>
                <p className="font-medium">Final approval is not available yet:</p>
                <ul className="list-disc space-y-0.5 pl-5">{approval.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
              </div>
            )}
          {needsAcknowledgement && (
            <div className={`${callout.warn} flex-col`}>
              <p className="flex items-start gap-2 font-medium"><TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{readiness ? 'These showstoppers are marked done, but their latest automated check still reports a problem:' : 'These items are marked done, but their latest automated check still reports a problem:'}</p>
              <ul className="list-disc space-y-0.5 pl-5">
                {unacknowledged.map((entry) => <li key={entry.itemId}>{entry.itemId}: {itemText(entry.itemId)} ({entry.status})</li>)}
              </ul>
              <label className="flex items-start gap-2">
                <input type="checkbox" className="mt-0.5 size-4 accent-amber-600" checked={acknowledged} onChange={(event) => setAcknowledgedKey(event.target.checked ? unverifiedKey : undefined)} />
                <span>I understand these items were not re-verified and I still want to continue.</span>
              </label>
            </div>
          )}
          {evaluation && (
            <EvaluationRow gate={evaluation} signedIn={signedIn} disabled={disabled} onAcknowledge={onAcknowledgeEvaluation} onOpenEvaluate={onOpenEvaluate} onReconnect={onReconnect} />
          )}
          {(approval.ready || awaitingEvaluation) && !signedIn && <p className={callout.info}><Info className="mt-0.5 size-4 shrink-0" aria-hidden />Finish the Microsoft sign-in above to record an approval.</p>}
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <SettingCard title={LABELS.approvedForCopilot} who={who} setting={approval.settings.approvedForCopilot} icon={BadgeCheck}
            description="Marks the model as approved for Copilot. Power BI has no API for this setting, so you change it in the model settings and confirm it here.">
            {settingsLink('Open model settings')}
            <p className="rounded-lg bg-white px-3 py-2 text-xs text-slate-600 ring-1 ring-inset ring-slate-200">Steps: open the Approved for Copilot section → tick the box → Apply</p>
            <div>{actionButton('approvedForCopilot', 'attest', 'I enabled this setting', 'primary')}</div>
          </SettingCard>
          <SettingCard title={LABELS.copilotMcpAccess} who={who} setting={approval.settings.copilotMcpAccess} icon={ShieldCheck}
            description="Lets users with read-only access use this model with Copilot and Microsoft's MCP tools.">
            <p className="rounded-lg bg-white px-3 py-2 text-xs leading-relaxed text-slate-600 ring-1 ring-inset ring-slate-200">
              Experimental: this uses an undocumented Power BI endpoint with your Microsoft sign-in, and Power BI may refuse it (HTTP 401): then turn the setting on in the model settings
              and confirm it here. Power BI cannot confirm the result,
              so check the model settings afterwards.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              {actionButton('copilotMcpAccess', 'api', 'Apply automatically (experimental)')}
              {actionButton('copilotMcpAccess', 'attest', 'I enabled this setting')}
            </div>
            {settingsLink('Open model settings to verify')}
          </SettingCard>
        </div>
        <p className="flex items-start gap-2 text-xs leading-relaxed text-slate-500">
          <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>
            This app cannot read these settings back from Power BI. &quot;Requested&quot; means Power BI accepted a request and &quot;Confirmed manually&quot;
            means you said you applied the setting. Neither is a verification, so check the model settings.
          </span>
        </p>
      </div>
      {request && dialog && <ConfirmDialog title={dialog.title} paragraphs={dialog.paragraphs} error={failure} submitting={submitting} onConfirm={() => void confirm()} onCancel={close} />}
    </section>
  );
}
