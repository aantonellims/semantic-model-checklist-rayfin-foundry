import { Bot, Box, Building2, Check, ChevronDown, CircleAlert, ExternalLink, Info, LoaderCircle, Search, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ComponentProps, type KeyboardEvent } from 'react';
import type { UserAccount } from '@/auth';
import { inFrame } from '@/frame';
import { message, type Choice, type Listing, type Selection } from '@/review-data';
import { button, callout, field, iconTile, primary, selectField } from '@/ui';
import { SIGN_IN_NOT_CONFIGURED } from '@/use-user-session';

type SignInProps = {
  /** False when the deployment has no sign-in registration; undefined while the app has not read its configuration yet, or could not. */
  configured: boolean | undefined;
  account?: UserAccount; restoring: boolean; signingIn: boolean; problem: string; expired: boolean; disabled: boolean;
  /** The Fabric account already signed in to the app; Microsoft signs that same person in, so nothing has to be typed or chosen. */
  hint?: string;
  onSignIn: () => void;
};

const initials = (name: string) => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters = parts.length > 1 ? `${parts[0][0]}${parts[parts.length - 1][0]}` : (parts[0] ?? '?').slice(0, 2);
  return letters.toLocaleUpperCase();
};

/** Inside Fabric, Microsoft cannot show a page (a one-time approval, or a browser that blocks its hidden request); the app's own tab can. */
function OwnTab() {
  return (
    <p className={`${callout.warn} max-w-md`}>
      <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>
        Microsoft needs a one-time approval that cannot be shown inside Fabric.{' '}
        <a className="inline-flex items-center gap-1 font-semibold underline underline-offset-2" href={`${window.location.origin}/`} target="_blank" rel="noopener noreferrer">Open the app in its own tab<ExternalLink className="size-3.5" aria-hidden /></a>{' '}
        to finish; after that it signs in by itself.
      </span>
    </p>
  );
}

// The sign-in is automatic, so this bar only reports it. A person is asked to act only when Microsoft refused or needs a page of its own.
export function SignInBar({ configured, account, restoring, signingIn, problem, expired, disabled, hint, onSignIn }: SignInProps) {
  // Until the configuration is known the sign-in is neither missing nor ready; if it could not be read at all, the page already says why.
  if (configured === undefined && !restoring) return null;
  if (configured === false) {
    return (
      <p role="status" className={`${callout.warn} max-w-md`}>
        <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
        {SIGN_IN_NOT_CONFIGURED}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2 sm:items-end">
      {account ? (
        <p className="inline-flex items-center gap-2 rounded-full border border-emerald-200 bg-emerald-50 py-1 pl-1 pr-3.5 text-sm text-emerald-950">
          <span className="grid size-6 place-items-center rounded-full bg-emerald-600 text-[10px] font-semibold text-white" aria-hidden>{initials(account.name)}</span>
          <span>Signed in as <strong className="font-semibold">{account.name}</strong></span>
        </p>
      ) : restoring || signingIn ? (
        <p role="status" className="inline-flex items-center gap-2 rounded-full border border-sky-200 bg-sky-50 px-3.5 py-1.5 text-sm text-sky-950">
          <LoaderCircle className="size-4 animate-spin" aria-hidden />
          {signingIn ? 'Taking you to Microsoft to finish signing in...' : 'Signing you in with your Microsoft account...'}
        </p>
      ) : inFrame() ? (
        <OwnTab />
      ) : (
        <div className="flex flex-wrap items-center gap-3 sm:justify-end">
          <p className="text-sm text-slate-600">The app needs your own Microsoft access to list workspaces, read the model and run the checks.</p>
          <button type="button" className={primary} disabled={disabled} onClick={onSignIn}>{hint ? 'Try again' : 'Sign in with Microsoft'}</button>
        </div>
      )}
      {account && expired && (
        <div className={`${callout.warn} flex-wrap items-center`}>
          <p>Your Microsoft sign-in expired or is no longer valid for this app.</p>
          {inFrame() ? <OwnTab /> : <button type="button" className={primary} disabled={disabled || signingIn} onClick={onSignIn}>Sign in again</button>}
        </div>
      )}
      {problem && (
        <p role="alert" className={`${callout.error} max-w-md`}>
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          {problem}
        </p>
      )}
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
    <div role="alert" className={`${callout.error} flex-col`}>
      <p id={errorId} className="whitespace-pre-wrap">{list.error}</p>
      <button type="button" className={`${button} mt-1`} disabled={disabled} aria-describedby={errorId} onClick={list.retry}>Retry</button>
    </div>
  );
}

const panel = 'flex min-w-0 flex-col rounded-2xl border border-slate-200 bg-slate-50/70 p-3.5';
const countPill = 'ml-auto rounded-full bg-white px-2 py-0.5 text-xs font-medium text-slate-500 ring-1 ring-inset ring-slate-200';

function PanelHeader({ icon: Icon, title, id, aside }: { icon: LucideIcon; title: string; id?: string; aside?: string }) {
  return (
    <div className="mb-3 flex items-center gap-2.5">
      <span className={iconTile}><Icon className="size-[18px]" aria-hidden /></span>
      <p id={id} className="text-sm font-semibold text-slate-900">{title}</p>
      {aside && <span className={countPill}>{aside}</span>}
    </div>
  );
}

type ChoiceListProps = {
  label: string; noun: string; list: ListState; value?: Choice; disabled: boolean; emptyText: string; icon: LucideIcon; onSelect: (choice: Choice) => void;
};

// A searchable list with the keyboard behaviour of a listbox: arrows move, Enter or Space chooses. Choosing is explicit (not on every arrow),
// because choosing a workspace loads its models.
function ChoiceList({ label, noun, list, value, disabled, emptyText, icon: Icon, onSelect }: ChoiceListProps) {
  const [filter, setFilter] = useState('');
  const [active, setActive] = useState<string>();
  const filterId = useId();
  const labelId = useId();
  const listId = useId();
  const scroller = useRef<HTMLUListElement>(null);
  const needle = filter.trim().toLocaleLowerCase();
  const shown = needle ? list.items.filter((item) => item.name.toLocaleLowerCase().includes(needle)) : list.items;
  const current = shown.find((item) => item.id === active) ?? shown.find((item) => item.id === value?.id) ?? shown[0];
  const optionId = (id: string) => `${listId}-${id}`;

  // Keeps the highlighted row inside the pane by scrolling the pane only, never the page.
  useEffect(() => {
    const box = scroller.current;
    const row = box?.querySelector<HTMLElement>('[data-active="true"]');
    if (!box || !row) return;
    if (row.offsetTop < box.scrollTop) box.scrollTop = row.offsetTop - 4;
    else if (row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = row.offsetTop + row.offsetHeight - box.clientHeight + 4;
  }, [current?.id]);

  function onKeyDown(event: KeyboardEvent<HTMLUListElement>) {
    if (disabled || !shown.length) return;
    const index = Math.max(0, shown.findIndex((item) => item.id === current?.id));
    const move = (next: number) => {
      event.preventDefault();
      setActive(shown[Math.min(shown.length - 1, Math.max(0, next))].id);
    };
    switch (event.key) {
      case 'ArrowDown': move(index + 1); break;
      case 'ArrowUp': move(index - 1); break;
      case 'PageDown': move(index + 6); break;
      case 'PageUp': move(index - 6); break;
      case 'Home': move(0); break;
      case 'End': move(shown.length - 1); break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (current) onSelect(current);
        break;
      default:
    }
  }

  return (
    <div className={panel}>
      <PanelHeader icon={Icon} title={label} id={labelId} aside={list.status === 'ready' ? String(list.items.length) : undefined} />
      <label htmlFor={filterId} className="sr-only">Search {noun}</label>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" aria-hidden />
        <input id={filterId} type="search" autoComplete="off" spellCheck={false} placeholder={`Search ${noun}`} className={`${field} pl-9`} value={filter} disabled={disabled} onChange={(event) => setFilter(event.target.value)} />
      </div>
      <div className="mt-3 flex-1 space-y-2">
        {list.status === 'loading' && (
          <>
            <p role="status" className="flex items-center gap-2 text-xs text-slate-500"><LoaderCircle className="size-3.5 animate-spin" aria-hidden />Loading {noun}...</p>
            <div className="space-y-1.5" aria-hidden>
              {[0, 1, 2, 3, 4].map((row) => <div key={row} className="skeleton h-10 rounded-lg" />)}
            </div>
          </>
        )}
        {list.status === 'error' && <ListFailure list={list} disabled={disabled} />}
        {list.status === 'ready' && !list.items.length && <p className="rounded-lg border border-dashed border-slate-300 bg-white px-3 py-6 text-center text-sm text-slate-500">{emptyText}</p>}
        {list.status === 'ready' && !!list.items.length && (shown.length
          ? (
            <ul ref={scroller} id={listId} role="listbox" aria-labelledby={labelId} aria-disabled={disabled || undefined} aria-activedescendant={current ? optionId(current.id) : undefined}
              tabIndex={disabled ? -1 : 0} onKeyDown={onKeyDown}
              className={`listbox relative max-h-72 space-y-0.5 overflow-y-auto rounded-xl border border-slate-200 bg-white p-1 ${disabled ? 'opacity-60' : ''}`}>
              {shown.map((item) => {
                const chosen = item.id === value?.id;
                return (
                  <li key={item.id} id={optionId(item.id)} role="option" aria-selected={chosen} data-value={item.id} data-active={item.id === current?.id || undefined}
                    onClick={() => { if (disabled) return; setActive(item.id); onSelect(item); }}
                    className={`flex items-center gap-3 rounded-lg px-2.5 py-2 text-sm transition-colors ${disabled ? 'cursor-not-allowed' : 'cursor-pointer'} ${chosen ? 'bg-primary/10 font-medium text-primary' : 'text-slate-700 hover:bg-slate-100'}`}>
                    <span className={`grid size-7 shrink-0 place-items-center rounded-lg ${chosen ? 'bg-primary text-primary-foreground' : 'bg-slate-100 text-slate-500'}`}><Icon className="size-4" aria-hidden /></span>
                    <span className="min-w-0 flex-1 truncate" title={item.name}>{item.name}</span>
                    {chosen && <Check className="size-4 shrink-0" aria-hidden />}
                  </li>
                );
              })}
            </ul>
          )
          : <p className="rounded-lg border border-dashed border-slate-300 bg-white px-3 py-6 text-center text-sm text-slate-500">No {noun} match &quot;{filter.trim()}&quot;</p>)}
        {list.truncated && <p className="text-xs text-slate-600">Showing the first {list.items.length} {noun} – refine with search</p>}
        {value && <p className="flex items-center gap-1.5 text-xs text-slate-600"><Check className="size-3.5 text-emerald-600" aria-hidden />Selected: <strong className="font-semibold text-slate-900">{value.name}</strong></p>}
      </div>
    </div>
  );
}

function Select({ children, ...props }: ComponentProps<'select'>) {
  return (
    <div className="relative mt-1">
      <select {...props} className={selectField}>{children}</select>
      <ChevronDown className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-slate-500" aria-hidden />
    </div>
  );
}

type DataAgentProps = { selection: Selection; workspaces: ListState; agents: ListState; disabled: boolean; onChange: (selection: Selection) => void };

function DataAgentPicker({ selection, workspaces, agents, disabled, onChange }: DataAgentProps) {
  const workspaceId = useId();
  const agentId = useId();
  const agentWorkspace = selection.agentWorkspace ?? selection.workspace;
  return (
    <div className={panel}>
      <PanelHeader icon={Bot} title="Data Agent" aside="Optional" />
      <div className="space-y-4">
        <div>
          <label htmlFor={workspaceId} className="block text-xs font-medium text-slate-600">Data Agent workspace</label>
          <Select id={workspaceId} value={agentWorkspace?.id ?? ''} disabled={disabled || workspaces.status !== 'ready'} onChange={(event) => {
            const choice = workspaces.items.find((item) => item.id === event.target.value);
            if (choice && choice.id !== agentWorkspace?.id) onChange({ ...selection, agentWorkspace: choice.id === selection.workspace?.id ? undefined : choice, agent: undefined });
          }}>
            {workspaces.items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </Select>
        </div>
        <div className="space-y-2">
          <label htmlFor={agentId} className="block text-xs font-medium text-slate-600">Data Agent (optional)</label>
          <Select id={agentId} value={selection.agent?.id ?? ''} disabled={disabled || agents.status !== 'ready'} onChange={(event) => {
            onChange({ ...selection, agent: agents.items.find((item) => item.id === event.target.value) });
          }}>
            <option value="">No Data Agent</option>
            {agents.items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </Select>
          {agents.status === 'loading' && <p role="status" className="flex items-center gap-2 text-xs text-slate-500"><LoaderCircle className="size-3.5 animate-spin" aria-hidden />Loading Data Agents...</p>}
          {agents.status === 'error' && <ListFailure list={agents} disabled={disabled} />}
          {agents.status === 'ready' && !agents.items.length && <p className="text-xs text-slate-500">No Data Agents you can access in this workspace</p>}
          {agents.truncated && <p className="text-xs text-slate-600">Showing the first {agents.items.length} Data Agents</p>}
        </div>
      </div>
    </div>
  );
}

function Waiting({ children, spinning = false }: { children: string; spinning?: boolean }) {
  return (
    <p role={spinning ? 'status' : undefined} className="flex items-center justify-center gap-2.5 rounded-2xl border border-dashed border-slate-300 bg-slate-50/70 px-4 py-10 text-center text-sm text-slate-500 lg:col-span-full">
      {spinning && <LoaderCircle className="size-4 animate-spin" aria-hidden />}
      {children}
    </p>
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
      ? <Waiting spinning>Your workspaces and semantic models appear here as soon as you are signed in.</Waiting>
      : <Waiting>Finish the Microsoft sign-in above to choose a workspace and a semantic model.</Waiting>;
  }
  const hint = 'flex items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-slate-50/70 px-4 py-10 text-center text-sm text-slate-500';
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,0.8fr)]">
      <ChoiceList label="Workspace" noun="workspaces" icon={Building2} list={workspaces} value={selection.workspace} disabled={disabled} emptyText="No workspaces you can access"
        onSelect={(workspace) => { if (workspace.id !== workspaceId) onChange({ workspace }); }} />
      {selection.workspace
        ? <ChoiceList key={selection.workspace.id} label="Semantic model" noun="semantic models" icon={Box} list={models} value={selection.model} disabled={disabled}
          emptyText="No semantic models you can access in this workspace" onSelect={(model) => onChange({ ...selection, model })} />
        : <p className={hint}>Choose a workspace to see its semantic models.</p>}
      {selection.model
        ? <DataAgentPicker selection={selection} workspaces={workspaces} agents={agents} disabled={disabled} onChange={onChange} />
        : <p className={hint}>Choose a semantic model to optionally add a Data Agent.</p>}
    </div>
  );
}
