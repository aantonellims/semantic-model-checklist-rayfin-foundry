import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { message, type Approval, type SettingKey, type SettingState } from '@/review-data';
import { button, primary } from '@/ui';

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

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={bodyId} tabIndex={-1} onKeyDown={onKeyDown}
        className="w-full max-w-lg space-y-3 rounded bg-white p-6 shadow-2xl">
        <h3 id={titleId} className="text-lg font-semibold">{title}</h3>
        <div id={bodyId} className="space-y-2 text-sm">{paragraphs.map((text) => <p key={text}>{text}</p>)}</div>
        {submitting && <p role="status" className="text-sm">Recording...</p>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex justify-end gap-3">
          <button type="button" className={button} disabled={submitting} onClick={onCancel}>Cancel</button>
          <button type="button" className={primary} disabled={submitting} onClick={onConfirm}>Confirm</button>
        </div>
      </div>
    </div>
  );
}

function SettingCard({ title, description, setting, who, children }: { title: string; description: string; setting: SettingState; who: string; children: ReactNode }) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="space-y-3 rounded border p-3">
      <h3 id={titleId} className="font-medium">{title}</h3>
      <p className="text-sm text-slate-600">{description}</p>
      {children}
      <div aria-live="polite" className="text-sm">
        <p>{statusText(setting, who)}</p>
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
    ? <a href={approval.settingsUrl} target="_blank" rel="noopener noreferrer" className="text-sm text-primary underline">{text}</a>
    : <p className="text-sm text-slate-600">The model settings link is not available.</p>;
  const actionButton = (setting: SettingKey, method: ApprovalMethod, text: string) => (
    <button type="button" className={button} disabled={!canAct} aria-describedby={canAct ? undefined : gateId}
      onClick={(event) => ask(setting, method, event.currentTarget)}>{text}</button>
  );
  const dialog = request && describeRequest(request, modelName, who, extraPermissions);

  return (
    <section aria-labelledby={headingId} className="space-y-4 rounded border bg-white p-4">
      <h2 id={headingId} className="font-semibold">Final approval – Copilot readiness</h2>
      <div id={gateId} className="space-y-2 text-sm">
        {approval.ready
          ? <p>Every check has a result and every item that needs action is marked done.</p>
          : (
            <>
              <p>Final approval is not available yet:</p>
              <ul className="list-disc pl-6">{approval.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
            </>
          )}
        {needsAcknowledgement && (
          <div className="space-y-2 rounded border border-amber-500 bg-amber-50 p-3">
            <p>These items are marked done, but their latest automated check still reports a problem:</p>
            <ul className="list-disc pl-6">
              {approval.unverified.map((entry) => <li key={entry.itemId}>{entry.itemId}: {itemText(entry.itemId)} ({entry.status})</li>)}
            </ul>
            <label className="flex items-start gap-2">
              <input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledgedKey(event.target.checked ? unverifiedKey : undefined)} />
              <span>I understand these items were not re-verified and I still want to continue.</span>
            </label>
          </div>
        )}
        {approval.ready && !signedIn && <p>Finish the Microsoft sign-in above to record an approval.</p>}
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <SettingCard title={LABELS.approvedForCopilot} who={who} setting={approval.settings.approvedForCopilot}
          description="Marks the model as approved for Copilot. Power BI has no API for this setting, so you change it in the model settings and confirm it here.">
          {settingsLink('Open model settings')}
          <p className="text-sm">Steps: Settings → Approved for Copilot → tick the box → Apply</p>
          {actionButton('approvedForCopilot', 'attest', 'I enabled this setting')}
        </SettingCard>
        <SettingCard title={LABELS.copilotMcpAccess} who={who} setting={approval.settings.copilotMcpAccess}
          description="Lets users with read-only access use this model with Copilot and Microsoft's MCP tools.">
          <p className="text-sm">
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
      <p className="text-xs text-slate-600">
        This app cannot read these settings back from Power BI. &quot;Requested&quot; means Power BI accepted a request and &quot;Confirmed manually&quot;
        means you said you applied the setting. Neither is a verification, so check the model settings.
      </p>
      {request && dialog && <ConfirmDialog title={dialog.title} paragraphs={dialog.paragraphs} error={failure} submitting={submitting} onConfirm={() => void confirm()} onCancel={close} />}
    </section>
  );
}
