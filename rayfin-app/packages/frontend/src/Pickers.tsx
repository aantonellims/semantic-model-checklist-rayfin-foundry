import { useEffect, useId, useRef, useState } from 'react';
import type { UserAccount } from '@/auth';
import { inFrame } from '@/frame';
import { message, type Choice, type Listing, type Selection } from '@/review-data';
import { button, field, primary } from '@/ui';
import { SIGN_IN_NOT_CONFIGURED } from '@/use-user-session';

type SignInProps = {
  configured: boolean; account?: UserAccount; restoring: boolean; signingIn: boolean; problem: string; expired: boolean; disabled: boolean;
  /** The Fabric account already signed in to the app; Microsoft signs that same person in, so nothing has to be typed or chosen. */
  hint?: string;
  onSignIn: () => void;
};

/** Inside Fabric, Microsoft cannot show a page (a one-time approval, or a browser that blocks its hidden request); the app's own tab can. */
function OwnTab() {
  return (
    <p className="text-sm">
      Microsoft needs a one-time approval that cannot be shown inside Fabric.{' '}
      <a className="font-medium underline" href={`${window.location.origin}/`} target="_blank" rel="noopener noreferrer">Open the app in its own tab</a>{' '}
      to finish; after that it signs in by itself.
    </p>
  );
}

// The sign-in is automatic, so this bar only reports it. A person is asked to act only when Microsoft refused or needs a page of its own.
export function SignInBar({ configured, account, restoring, signingIn, problem, expired, disabled, hint, onSignIn }: SignInProps) {
  if (!configured) {
    return <p role="status" className="rounded border border-amber-500 bg-amber-50 p-3 text-sm">{SIGN_IN_NOT_CONFIGURED}</p>;
  }
  return (
    <div className="space-y-2">
      {account ? (
        <p>Signed in as <strong>{account.name}</strong></p>
      ) : restoring || signingIn ? (
        <p role="status" className="text-sm text-slate-600">
          {signingIn ? 'Taking you to Microsoft to finish signing in...' : 'Signing you in with your Microsoft account...'}
        </p>
      ) : inFrame() ? (
        <OwnTab />
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className={primary} disabled={disabled} onClick={onSignIn}>{hint ? 'Try again' : 'Sign in with Microsoft'}</button>
          <p className="text-sm text-slate-600">The app needs your own Microsoft access to list workspaces, read the model and run the checks.</p>
        </div>
      )}
      {account && expired && (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <p>Your Microsoft sign-in expired or is no longer valid for this app.</p>
          {inFrame() ? <OwnTab /> : <button type="button" className={primary} disabled={disabled || signingIn} onClick={onSignIn}>Sign in again</button>}
        </div>
      )}
      {problem && <p role="alert" className="text-destructive">{problem}</p>}
    </div>
  );
}

export type ListLoaders = {
  workspaces: () => Promise<Listing>;
  models: (workspaceId: string) => Promise<Listing>;
  dataAgents: (workspaceId: string) => Promise<Listing>;
};

type ListState = { status: 'idle' | 'loading' | 'ready' | 'error'; items: Choice[]; truncated: boolean; error: string; retry: () => void };

// Loading is derived from the request key, so a changed key (new account, workspace or retry) never shows a stale list as current.
function useListing(key: string | undefined, load: () => Promise<Listing>): ListState {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; listing?: Listing; error?: string }>();
  const loadRef = useRef(load);
  useEffect(() => { loadRef.current = load; });
  const requestKey = key === undefined ? undefined : `${key}#${attempt}`;
  useEffect(() => {
    if (requestKey === undefined) return;
    let active = true;
    Promise.resolve().then(() => loadRef.current()).then(
      (listing) => { if (active) setResult({ key: requestKey, listing }); },
      (failure: unknown) => { if (active) setResult({ key: requestKey, error: message(failure) }); },
    );
    return () => { active = false; };
  }, [requestKey]);
  const settled = result && result.key === requestKey ? result : undefined;
  return {
    status: requestKey === undefined ? 'idle' : !settled ? 'loading' : settled.error === undefined ? 'ready' : 'error',
    items: settled?.listing?.items ?? [], truncated: settled?.listing?.truncated ?? false, error: settled?.error ?? '',
    retry: () => setAttempt((value) => value + 1),
  };
}

function ListFailure({ list, disabled }: { list: ListState; disabled: boolean }) {
  const errorId = useId();
  return (
    <div role="alert" className="rounded border border-destructive p-3 text-sm">
      <p id={errorId} className="whitespace-pre-wrap">{list.error}</p>
      <button type="button" className={`${button} mt-2`} disabled={disabled} aria-describedby={errorId} onClick={list.retry}>Retry</button>
    </div>
  );
}

type ChoiceListProps = {
  label: string; noun: string; list: ListState; value?: Choice; disabled: boolean; emptyText: string; onSelect: (choice: Choice) => void;
};

function ChoiceList({ label, noun, list, value, disabled, emptyText, onSelect }: ChoiceListProps) {
  const [filter, setFilter] = useState('');
  const filterId = useId();
  const labelId = useId();
  const needle = filter.trim().toLocaleLowerCase();
  const shown = needle ? list.items.filter((item) => item.name.toLocaleLowerCase().includes(needle)) : list.items;
  return (
    <div className="space-y-2">
      <label htmlFor={filterId} className="block text-sm">Search {noun}</label>
      <input id={filterId} type="search" className={field} value={filter} disabled={disabled} onChange={(event) => setFilter(event.target.value)} />
      <p id={labelId} className="text-sm font-medium">{label}</p>
      {list.status === 'loading' && <p role="status" className="text-sm text-slate-600">Loading {noun}...</p>}
      {list.status === 'error' && <ListFailure list={list} disabled={disabled} />}
      {list.status === 'ready' && !list.items.length && <p className="text-sm text-slate-600">{emptyText}</p>}
      {list.status === 'ready' && !!list.items.length && (shown.length
        ? (
          <select aria-labelledby={labelId} size={6} className={field} value={value?.id ?? ''} disabled={disabled} onChange={(event) => {
            const choice = list.items.find((item) => item.id === event.target.value);
            if (choice) onSelect(choice);
          }}>
            {/* Stands for "nothing chosen": without it React selects the first row, which could then never fire a change when clicked. */}
            <option value="" hidden disabled />
            {shown.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        )
        : <p className="text-sm text-slate-600">No {noun} match &quot;{filter.trim()}&quot;</p>)}
      {list.truncated && <p className="text-xs text-slate-600">Showing the first {list.items.length} {noun} – refine with search</p>}
      {value && <p className="text-xs">Selected: <strong>{value.name}</strong></p>}
    </div>
  );
}

type DataAgentProps = { selection: Selection; workspaces: ListState; agents: ListState; disabled: boolean; onChange: (selection: Selection) => void };

function DataAgentPicker({ selection, workspaces, agents, disabled, onChange }: DataAgentProps) {
  const workspaceId = useId();
  const agentId = useId();
  const agentWorkspace = selection.agentWorkspace ?? selection.workspace;
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <div>
        <label htmlFor={workspaceId} className="block text-sm font-medium">Data Agent workspace</label>
        <select id={workspaceId} className={field} value={agentWorkspace?.id ?? ''} disabled={disabled || workspaces.status !== 'ready'} onChange={(event) => {
          const choice = workspaces.items.find((item) => item.id === event.target.value);
          if (choice && choice.id !== agentWorkspace?.id) onChange({ ...selection, agentWorkspace: choice.id === selection.workspace?.id ? undefined : choice, agent: undefined });
        }}>
          {workspaces.items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </div>
      <div className="space-y-2">
        <label htmlFor={agentId} className="block text-sm font-medium">Data Agent (optional)</label>
        <select id={agentId} className={field} value={selection.agent?.id ?? ''} disabled={disabled || agents.status !== 'ready'} onChange={(event) => {
          onChange({ ...selection, agent: agents.items.find((item) => item.id === event.target.value) });
        }}>
          <option value="">No Data Agent</option>
          {agents.items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        {agents.status === 'loading' && <p role="status" className="text-sm text-slate-600">Loading Data Agents...</p>}
        {agents.status === 'error' && <ListFailure list={agents} disabled={disabled} />}
        {agents.status === 'ready' && !agents.items.length && <p className="text-sm text-slate-600">No Data Agents you can access in this workspace</p>}
        {agents.truncated && <p className="text-xs text-slate-600">Showing the first {agents.items.length} Data Agents</p>}
      </div>
    </div>
  );
}

type PickersProps = {
  /** Set while a user is signed in; lists belong to that account and are never shown for another. */
  accountId?: string; selection: Selection; disabled: boolean; loaders: ListLoaders; onChange: (selection: Selection) => void;
  /** The Microsoft sign-in is still in progress, so the lists are about to load. */
  pending?: boolean;
};

export function ModelPickers({ accountId, selection, disabled, loaders, onChange, pending = false }: PickersProps) {
  const workspaceId = selection.workspace?.id ?? '';
  const agentWorkspaceId = selection.agentWorkspace?.id ?? workspaceId;
  const workspaces = useListing(accountId ? `${accountId}:workspaces` : undefined, () => loaders.workspaces());
  const models = useListing(accountId && workspaceId ? `${accountId}:models:${workspaceId}` : undefined, () => loaders.models(workspaceId));
  const agents = useListing(accountId && selection.model && agentWorkspaceId ? `${accountId}:agents:${agentWorkspaceId}` : undefined, () => loaders.dataAgents(agentWorkspaceId));
  if (!accountId) {
    return pending
      ? <p role="status" className="text-sm text-slate-600">Your workspaces and semantic models appear here as soon as you are signed in.</p>
      : <p className="text-sm text-slate-600">Finish the Microsoft sign-in above to choose a workspace and a semantic model.</p>;
  }
  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2">
        <ChoiceList label="Workspace" noun="workspaces" list={workspaces} value={selection.workspace} disabled={disabled} emptyText="No workspaces you can access"
          onSelect={(workspace) => { if (workspace.id !== workspaceId) onChange({ workspace }); }} />
        {selection.workspace
          ? <ChoiceList key={selection.workspace.id} label="Semantic model" noun="semantic models" list={models} value={selection.model} disabled={disabled}
            emptyText="No semantic models you can access in this workspace" onSelect={(model) => onChange({ ...selection, model })} />
          : <p className="text-sm text-slate-600">Choose a workspace to see its semantic models.</p>}
      </div>
      {selection.model && <DataAgentPicker selection={selection} workspaces={workspaces} agents={agents} disabled={disabled} onChange={onChange} />}
    </div>
  );
}
