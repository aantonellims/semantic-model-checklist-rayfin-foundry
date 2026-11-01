import { BadgeCheck, CircleAlert, CircleCheckBig, CircleDashed, ExternalLink, Info, ShieldCheck, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { message, type Approval, type SettingKey, type SettingState } from '@/review-data';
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
};

export function ApprovalPanel({ approval, modelName, userName, extraPermissions, signedIn, disabled, itemText, onApply }: Props) {
  const headingId = useId();
  const gateId = useId();
  const unverifiedKey = approval.unverified.map((entry) => `${entry.itemId}:${entry.status}`).join('|');
  // Acknowledging is tied to the exact items shown, so a re-run that changes them asks again.
  const [acknowledgedKey, setAcknowledgedKey] = useState<string>();
  const [request, setRequest] = useState<ApprovalRequest>();
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState('');
  const opener = useRef<HTMLElement | null>(null);
  const needsAcknowledgement = approval.ready && approval.unverified.length > 0;
  const acknowledged = acknowledgedKey === unverifiedKey;
  const canAct = approval.ready && (!needsAcknowledgement || acknowledged) && signedIn && !disabled;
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

  const settingsLink = (text: string) => approval.settingsUrl
    ? <a href={approval.settingsUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-sm font-medium text-primary underline underline-offset-2 hover:brightness-90">{text}<ExternalLink className="size-3.5" aria-hidden /></a>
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
            ? <p className={callout.success}><CircleCheckBig className="mt-0.5 size-4 shrink-0 text-emerald-600" aria-hidden />Every check has a result and every item that needs action is marked done.</p>
            : (
              <div className={`${callout.warn} flex-col`}>
                <p className="font-medium">Final approval is not available yet:</p>
                <ul className="list-disc space-y-0.5 pl-5">{approval.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
              </div>
            )}
          {needsAcknowledgement && (
            <div className={`${callout.warn} flex-col`}>
              <p className="flex items-start gap-2 font-medium"><TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />These items are marked done, but their latest automated check still reports a problem:</p>
              <ul className="list-disc space-y-0.5 pl-5">
                {approval.unverified.map((entry) => <li key={entry.itemId}>{entry.itemId}: {itemText(entry.itemId)} ({entry.status})</li>)}
              </ul>
              <label className="flex items-start gap-2">
                <input type="checkbox" className="mt-0.5 size-4 accent-amber-600" checked={acknowledged} onChange={(event) => setAcknowledgedKey(event.target.checked ? unverifiedKey : undefined)} />
                <span>I understand these items were not re-verified and I still want to continue.</span>
              </label>
            </div>
          )}
          {approval.ready && !signedIn && <p className={callout.info}><Info className="mt-0.5 size-4 shrink-0" aria-hidden />Finish the Microsoft sign-in above to record an approval.</p>}
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <SettingCard title={LABELS.approvedForCopilot} who={who} setting={approval.settings.approvedForCopilot} icon={BadgeCheck}
            description="Marks the model as approved for Copilot. Power BI has no API for this setting, so you change it in the model settings and confirm it here.">
            {settingsLink('Open model settings')}
            <p className="rounded-lg bg-white px-3 py-2 text-xs text-slate-600 ring-1 ring-inset ring-slate-200">Steps: Settings → Approved for Copilot → tick the box → Apply</p>
            <div>{actionButton('approvedForCopilot', 'attest', 'I enabled this setting', 'primary')}</div>
          </SettingCard>
          <SettingCard title={LABELS.copilotMcpAccess} who={who} setting={approval.settings.copilotMcpAccess} icon={ShieldCheck}
            description="Lets users with read-only access use this model with Copilot and Microsoft's MCP tools.">
            <p className="rounded-lg bg-white px-3 py-2 text-xs leading-relaxed text-slate-600 ring-1 ring-inset ring-slate-200">
              Experimental: this uses an undocumented Power BI endpoint with your Microsoft sign-in. Power BI cannot confirm the result,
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
