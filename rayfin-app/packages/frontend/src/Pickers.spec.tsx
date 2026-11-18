import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { AuthContext, type AuthContextValue } from '@/hooks/auth.context';
import {
  account, api, authSettings, chooseModel, createUserAuth, finding, guid, loadChosenModel, pick, portal, resetHarness, resumeLastReview, sections, store, tokensBeyondLists, userAuth, workspaces,
} from '@/test/harness';

vi.mock('@/lib/rayfin-client', async () => ({ getRayfinClient: (await import('@/test/harness')).getClient }));
vi.mock('@/auth', async () => ({ createUserAuth: (await import('@/test/harness')).createUserAuth }));

const tokenPattern = expect.stringMatching(/^test-token-\d+$/);
const optionTexts = (list: HTMLElement) => within(list).getAllByRole('option').map((option) => option.textContent);

/** The Fabric session that Root provides once the user is signed in to the app; its e-mail is the hint for the Microsoft sign-in. */
const fabricSession = (email: string): AuthContextValue => ({
  session: { user: { id: 'fabric-user', email }, isAuthenticated: true, isAnonymous: false },
  isAuthenticated: true, isLoading: false, canSignIn: true, signIn: vi.fn(), isSigningIn: false, signInError: null,
  config: { kind: 'ready' }, error: null,
});
const renderSignedInToFabric = (email = account.username) => render(<AuthContext.Provider value={fabricSession(email)}><App /></AuthContext.Provider>);

beforeEach(() => {
  resetHarness();
  api.getHostedState.invoke.mockImplementation(async () => ({ sections, run: null, owner: 'owner', auth: authSettings }));
});

describe('Microsoft sign-in', () => {
  it('explains when sign-in is not configured and disables loading and running without blocking the rest', async () => {
    store.saved.results = [finding('i01')];
    api.getHostedState.invoke.mockImplementation(async () => ({ sections, run: store.saved.run, owner: 'owner', auth: null }));
    render(<App />);
    expect(await screen.findByText('Microsoft sign-in is not configured for this deployment. Redeploy with the sign-in registration (see README).')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Sign in/ })).toBeNull();
    expect(screen.queryByText('Finish the Microsoft sign-in above to choose a workspace and a semantic model.')).toBeNull();
    await resumeLastReview();
    expect(await screen.findByText('Finding for i01')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Open full report' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Re-run' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Change model' }));
    expect(screen.getByRole('button', { name: 'Load model' })).toBeDisabled();
    expect(createUserAuth).not.toHaveBeenCalled();
    expect(api.listWorkspaces.invoke).not.toHaveBeenCalled();
  });

  it('does not claim the sign-in is missing, or offer a button, while the app is still reading its configuration', async () => {
    let answer!: (value: unknown) => void;
    api.getHostedState.invoke.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    renderSignedInToFabric();
    expect(await screen.findByText('Signing you in with your Microsoft account...')).toBeVisible();
    expect(screen.queryByText(/sign-in is not configured/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Sign in with Microsoft|Try again/ })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open the app in its own tab' })).toBeNull();
    await act(async () => answer({ sections, run: null, owner: 'owner', auth: authSettings }));
    expect(await screen.findByRole('listbox', { name: 'Workspace' })).toBeVisible();
    expect(screen.queryByText(/sign-in is not configured/)).toBeNull();
    expect(screen.queryByText('Signing you in with your Microsoft account...')).toBeNull();
  });

  it('shows no sign-in message at all when the app could not read its configuration, leaving the error to explain', async () => {
    api.getHostedState.invoke.mockRejectedValueOnce(new Error('Data service unavailable'));
    renderSignedInToFabric();
    expect(await screen.findByRole('alert')).toHaveTextContent('Data service unavailable');
    expect(screen.queryByText(/sign-in is not configured/)).toBeNull();
    expect(screen.queryByText('Signing you in with your Microsoft account...')).toBeNull();
    expect(screen.queryByRole('button', { name: /Sign in with Microsoft|Try again/ })).toBeNull();
  });

  it('offers a Microsoft sign-in only when there is no Fabric account to sign in, and sends the page to Microsoft when it is used', async () => {
    store.user = undefined;
    render(<App />);
    const signIn = await screen.findByRole('button', { name: 'Sign in with Microsoft' });
    expect(screen.queryByRole('listbox', { name: 'Workspace' })).toBeNull();
    expect(screen.getByText('Finish the Microsoft sign-in above to choose a workspace and a semantic model.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Load model' })).toBeDisabled();
    expect(api.listWorkspaces.invoke).not.toHaveBeenCalled();
    fireEvent.click(signIn);
    expect(await screen.findByText('Taking you to Microsoft to finish signing in...')).toBeVisible();
    expect(userAuth.signIn).toHaveBeenCalledTimes(1);
    expect(userAuth.signIn).toHaveBeenCalledWith(undefined);
    expect(screen.queryByRole('button', { name: 'Sign in with Microsoft' })).toBeNull();
  });

  it('starts from an empty choice when another account is signed in, and never offers a sign-out', async () => {
    const view = renderSignedInToFabric();
    await chooseModel(guid(1), guid(11));
    expect(screen.getByRole('button', { name: 'Load model' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
    userAuth.restore.mockImplementation(async () => ({ ...account, id: 'another-account', name: 'Other User', username: 'other.user@example.com' }));
    view.rerender(<AuthContext.Provider value={fabricSession('other.user@example.com')}><App /></AuthContext.Provider>);
    expect(await screen.findByText('Other User')).toBeVisible();
    expect(await screen.findByRole('listbox', { name: 'Workspace' })).toBeVisible();
    expect(userAuth.restore).toHaveBeenLastCalledWith('other.user@example.com');
    expect(screen.queryByText(/^Selected:/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Load model' })).toBeDisabled();
  });

  it('keeps the sign-in button and shows the reason when the page could not go to Microsoft', async () => {
    store.user = undefined;
    userAuth.signIn.mockRejectedValueOnce(new Error('The browser did not go to Microsoft sign-in. Try again, or open this app in its own browser tab.'));
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with Microsoft' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The browser did not go to Microsoft sign-in.');
    expect(screen.getByRole('button', { name: 'Sign in with Microsoft' })).toBeEnabled();
    expect(screen.queryByRole('listbox', { name: 'Workspace' })).toBeNull();
  });

  it('signs in with the Fabric account that is already signed in, without asking for an account or a click', async () => {
    renderSignedInToFabric();
    expect(await screen.findByRole('listbox', { name: 'Workspace' })).toBeVisible();
    expect(userAuth.restore).toHaveBeenCalledWith(account.username);
    expect(userAuth.signIn).not.toHaveBeenCalled();
    expect(screen.getByText('Test User')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Sign in with Microsoft|Try again|Sign out/ })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open the app in its own tab' })).toBeNull();
    expect(api.listWorkspaces.invoke).toHaveBeenCalledWith({ userToken: tokenPattern }, expect.anything());
  });

  it('says it is signing in, rather than offering a button, while the automatic sign-in is still answering', async () => {
    let answer!: (value: typeof account) => void;
    userAuth.restore.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    renderSignedInToFabric();
    expect(await screen.findByText('Signing you in with your Microsoft account...')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Sign in with Microsoft|Try again/ })).toBeNull();
    expect(screen.getByText('Your workspaces and semantic models appear here as soon as you are signed in.')).toBeVisible();
    expect(api.listWorkspaces.invoke).not.toHaveBeenCalled();
    await act(async () => answer(account));
    expect(await screen.findByRole('listbox', { name: 'Workspace' })).toBeVisible();
    expect(screen.queryByText('Signing you in with your Microsoft account...')).toBeNull();
  });

  it('offers to try again, naming no account to pick, when the automatic sign-in could not finish', async () => {
    store.user = undefined;
    renderSignedInToFabric();
    const again = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.queryByRole('listbox', { name: 'Workspace' })).toBeNull();
    fireEvent.click(again);
    expect(await screen.findByText('Taking you to Microsoft to finish signing in...')).toBeVisible();
    expect(userAuth.signIn).toHaveBeenCalledWith(account.username);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('shows why Microsoft refused, and offers to try again', async () => {
    userAuth.restore.mockRejectedValueOnce(new Error('The permissions this app needs were declined. Try again and approve them, or ask your Microsoft Entra administrator to grant them.'));
    renderSignedInToFabric();
    expect(await screen.findByRole('alert')).toHaveTextContent('The permissions this app needs were declined.');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(screen.queryByRole('listbox', { name: 'Workspace' })).toBeNull();
  });

  it('points to the app\'s own tab, instead of a button, when Microsoft needs a page inside the Fabric frame, and only then', async () => {
    store.user = undefined;
    const alone = renderSignedInToFabric();
    await screen.findByRole('button', { name: 'Try again' });
    expect(screen.queryByRole('link', { name: 'Open the app in its own tab' })).toBeNull();
    alone.unmount();
    vi.stubGlobal('top', {});
    try {
      renderSignedInToFabric();
      const link = await screen.findByRole('link', { name: 'Open the app in its own tab' });
      expect(screen.getByText(/one-time approval that cannot be shown inside Fabric/)).toBeVisible();
      expect(link).toHaveAttribute('href', `${window.location.origin}/`);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
      expect(screen.queryByRole('button', { name: /Try again|Sign in with Microsoft/ })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('asks the user to sign in again when the server rejects the token, and refreshes the next token', async () => {
    api.prepareReview.invoke.mockRejectedValueOnce(new Error('Function invocation failed: Sign in again: your Microsoft sign-in is missing, expired or not valid for this app.'));
    render(<App />);
    await chooseModel(guid(1), guid(11));
    fireEvent.click(screen.getByRole('button', { name: 'Load model' }));
    expect(await screen.findByText(/Your Microsoft sign-in expired or is no longer valid/)).toBeVisible();
    expect(screen.getAllByRole('alert')[0]).toHaveTextContent('Sign in again');
    expect(screen.getByRole('button', { name: 'Sign in again' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Load model' }));
    await screen.findByText('Loaded model');
    expect(userAuth.getToken).toHaveBeenLastCalledWith(authSettings.scopes, { forceRefresh: true });
    expect(screen.queryByText(/Your Microsoft sign-in expired/)).toBeNull();
  });

  it('sends the page to Microsoft when the user chooses to sign in again after an expired sign-in', async () => {
    api.listWorkspaces.invoke.mockRejectedValueOnce(new Error('Sign in again: your Microsoft sign-in is missing, expired or not valid for this app.'));
    renderSignedInToFabric();
    expect(await screen.findByText(/Your Microsoft sign-in expired/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    await waitFor(() => expect(userAuth.signIn).toHaveBeenCalledTimes(1));
    expect(userAuth.signIn).toHaveBeenCalledWith(account.username);
    expect(screen.getByRole('button', { name: 'Sign in again' })).toBeDisabled();
  });

  it('points to the app\'s own tab instead of offering to sign in again from inside the Fabric frame', async () => {
    api.listWorkspaces.invoke.mockRejectedValueOnce(new Error('Sign in again: your Microsoft sign-in is missing, expired or not valid for this app.'));
    vi.stubGlobal('top', {});
    try {
      renderSignedInToFabric();
      expect(await screen.findByText(/Your Microsoft sign-in expired/)).toBeVisible();
      expect(screen.getByRole('link', { name: 'Open the app in its own tab' })).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Sign in again' })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('user-scoped pickers', () => {
  it('lists workspaces, then the semantic models of the chosen workspace, then optional Data Agents, each with a user token', async () => {
    render(<App />);
    const workspaceList = await screen.findByRole('listbox', { name: 'Workspace' });
    expect(optionTexts(workspaceList)).toEqual(['Finance', 'Marketing', 'Operations']);
    expect(api.listWorkspaces.invoke).toHaveBeenCalledWith({ userToken: tokenPattern }, expect.anything());
    expect(userAuth.getToken).toHaveBeenCalledWith(authSettings.scopes, undefined);
    expect(screen.queryByRole('listbox', { name: 'Semantic model' })).toBeNull();
    expect(screen.getByText('Choose a workspace to see its semantic models.')).toBeVisible();
    expect(screen.queryByRole('combobox', { name: 'Data Agent (optional)' })).toBeNull();

    pick(workspaceList, guid(1));
    const modelList = await screen.findByRole('listbox', { name: 'Semantic model' });
    expect(optionTexts(modelList)).toEqual(['Sales model', 'Budget model']);
    expect(api.listSemanticModels.invoke).toHaveBeenCalledWith({ workspaceId: guid(1), userToken: tokenPattern }, expect.anything());
    expect(api.listDataAgents.invoke).not.toHaveBeenCalled();

    pick(modelList, guid(11));
    const agentSelect = await screen.findByRole('combobox', { name: 'Data Agent (optional)' });
    await waitFor(() => expect(agentSelect).toBeEnabled());
    expect(agentSelect).toHaveValue('');
    expect(optionTexts(agentSelect)).toEqual(['No Data Agent', 'Sales agent']);
    expect(screen.getByRole('combobox', { name: 'Data Agent workspace' })).toHaveValue(guid(1));
    expect(api.listDataAgents.invoke).toHaveBeenCalledWith({ workspaceId: guid(1), userToken: tokenPattern }, expect.anything());
    expect(userAuth.getToken).not.toHaveBeenCalledWith(expect.arrayContaining(authSettings.dataAgentScopes), expect.anything());
    expect(new Set(api.listWorkspaces.invoke.mock.calls.concat(api.listSemanticModels.invoke.mock.calls, api.listDataAgents.invoke.mock.calls)
      .map(([args]) => args.userToken)).size).toBe(3);

    fireEvent.change(agentSelect, { target: { value: guid(21) } });
    fireEvent.click(screen.getByRole('button', { name: 'Load model' }));
    await waitFor(() => expect(api.prepareReview.invoke).toHaveBeenCalledWith({
      modelUrl: portal(guid(1), 'semanticmodels', guid(11)), dataAgentUrl: portal(guid(1), 'dataagents', guid(21)), userToken: tokenPattern,
    }, { timeoutMs: 240_000 }));
    expect(userAuth.getToken).toHaveBeenLastCalledWith([...authSettings.scopes, ...authSettings.dataAgentScopes], undefined);
  });

  it('filters long lists by search text and says when only the first part of a list was loaded', async () => {
    const many = Array.from({ length: 30 }, (_, index) => ({ id: guid(100 + index), name: `Workspace ${String(index).padStart(2, '0')}` }));
    api.listWorkspaces.invoke.mockResolvedValue({ items: many, truncated: true });
    render(<App />);
    const list = await screen.findByRole('listbox', { name: 'Workspace' });
    expect(within(list).getAllByRole('option')).toHaveLength(30);
    expect(screen.getByText('Showing the first 30 workspaces – refine with search')).toBeVisible();
    const search = screen.getByRole('searchbox', { name: 'Search workspaces' });
    fireEvent.change(search, { target: { value: 'WORKSPACE 07' } });
    expect(optionTexts(list)).toEqual(['Workspace 07']);
    fireEvent.change(search, { target: { value: 'nothing like this' } });
    expect(screen.getByText('No workspaces match "nothing like this"')).toBeVisible();
    expect(screen.queryByRole('listbox', { name: 'Workspace' })).toBeNull();
  });

  it('does not show a truncation notice for a complete list', async () => {
    render(<App />);
    await screen.findByRole('listbox', { name: 'Workspace' });
    expect(screen.queryByText(/refine with search/)).toBeNull();
  });

  it('moves through a list with the keyboard, and only Enter or Space chooses', async () => {
    const highlighted = (list: HTMLElement) => document.getElementById(list.getAttribute('aria-activedescendant') ?? '')?.textContent;
    render(<App />);
    const workspaceList = await screen.findByRole('listbox', { name: 'Workspace' });
    expect(highlighted(workspaceList)).toBe('Finance');
    fireEvent.keyDown(workspaceList, { key: 'ArrowDown' });
    expect(highlighted(workspaceList)).toBe('Marketing');
    fireEvent.keyDown(workspaceList, { key: 'End' });
    expect(highlighted(workspaceList)).toBe('Operations');
    fireEvent.keyDown(workspaceList, { key: 'ArrowDown' });
    expect(highlighted(workspaceList)).toBe('Operations');
    fireEvent.keyDown(workspaceList, { key: 'Home' });
    expect(highlighted(workspaceList)).toBe('Finance');
    fireEvent.keyDown(workspaceList, { key: 'ArrowUp' });
    expect(highlighted(workspaceList)).toBe('Finance');
    fireEvent.keyDown(workspaceList, { key: 'PageDown' });
    expect(highlighted(workspaceList)).toBe('Operations');
    fireEvent.keyDown(workspaceList, { key: 'PageUp' });
    expect(highlighted(workspaceList)).toBe('Finance');
    expect(api.listSemanticModels.invoke).not.toHaveBeenCalled();
    expect(within(workspaceList).getAllByRole('option').filter((option) => option.getAttribute('aria-selected') === 'true')).toHaveLength(0);

    fireEvent.keyDown(workspaceList, { key: 'ArrowDown' });
    fireEvent.keyDown(workspaceList, { key: 'Enter' });
    const modelList = await screen.findByRole('listbox', { name: 'Semantic model' });
    expect(api.listSemanticModels.invoke).toHaveBeenCalledWith({ workspaceId: guid(2), userToken: tokenPattern }, expect.anything());
    expect(within(screen.getByRole('listbox', { name: 'Workspace' })).getByRole('option', { name: 'Marketing' })).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(modelList, { key: ' ' });
    expect(within(modelList).getByRole('option', { name: 'Campaign model' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(modelList, { key: 'a' });
    expect(within(modelList).getByRole('option', { name: 'Campaign model' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('combobox', { name: 'Data Agent (optional)' })).toBeVisible();
  });

  it('keeps the highlighted row inside the filtered rows and ignores the keyboard while the lists are locked', async () => {
    const highlighted = (list: HTMLElement) => document.getElementById(list.getAttribute('aria-activedescendant') ?? '')?.textContent;
    api.getHostedState.invoke.mockResolvedValue({ sections, run: null, auth: authSettings });
    render(<App />);
    const workspaceList = await screen.findByRole('listbox', { name: 'Workspace' });
    fireEvent.keyDown(workspaceList, { key: 'End' });
    expect(highlighted(workspaceList)).toBe('Operations');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search workspaces' }), { target: { value: 'fin' } });
    expect(highlighted(screen.getByRole('listbox', { name: 'Workspace' }))).toBe('Finance');

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search workspaces' }), { target: { value: '' } });
    await loadChosenModel(guid(1), guid(11));
    api.runReviewItems.invoke.mockReturnValueOnce(new Promise(() => undefined));
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    const locked = screen.getByRole('listbox', { name: 'Workspace' });
    expect(locked).toHaveAttribute('aria-disabled', 'true');
    api.listSemanticModels.invoke.mockClear();
    fireEvent.keyDown(locked, { key: 'ArrowDown' });
    fireEvent.keyDown(locked, { key: 'Enter' });
    pick(locked, guid(2));
    expect(api.listSemanticModels.invoke).not.toHaveBeenCalled();
    expect(within(locked).getByRole('option', { name: 'Finance' })).toHaveAttribute('aria-selected', 'true');
  });

  it('clears the model and the Data Agent when the workspace changes', async () => {
    render(<App />);
    await chooseModel(guid(1), guid(11));
    const agentSelect = await screen.findByRole('combobox', { name: 'Data Agent (optional)' });
    await waitFor(() => expect(agentSelect).toBeEnabled());
    fireEvent.change(agentSelect, { target: { value: guid(21) } });
    expect(screen.getByRole('button', { name: 'Load model' })).toBeEnabled();

    pick(screen.getByRole('listbox', { name: 'Workspace' }), guid(2));
    expect(screen.getByRole('button', { name: 'Load model' })).toBeDisabled();
    expect(screen.queryByRole('combobox', { name: 'Data Agent (optional)' })).toBeNull();
    expect(screen.queryByText('Sales model')).toBeNull();
    expect(optionTexts(await screen.findByRole('listbox', { name: 'Semantic model' }))).toEqual(['Campaign model']);
    pick(screen.getByRole('listbox', { name: 'Semantic model' }), guid(13));
    const nextAgents = await screen.findByRole('combobox', { name: 'Data Agent (optional)' });
    await waitFor(() => expect(nextAgents).toBeEnabled());
    expect(nextAgents).toHaveValue('');
  });

  it('chooses a Data Agent from a different workspace than the model, and clears the agent when that workspace changes', async () => {
    render(<App />);
    await chooseModel(guid(1), guid(11));
    const agentSelect = await screen.findByRole('combobox', { name: 'Data Agent (optional)' });
    await waitFor(() => expect(agentSelect).toBeEnabled());
    fireEvent.change(agentSelect, { target: { value: guid(21) } });
    expect(agentSelect).toHaveValue(guid(21));

    fireEvent.change(screen.getByRole('combobox', { name: 'Data Agent workspace' }), { target: { value: guid(3) } });
    await waitFor(() => expect(api.listDataAgents.invoke).toHaveBeenCalledWith({ workspaceId: guid(3), userToken: tokenPattern }, expect.anything()));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Data Agent (optional)' })).toBeEnabled());
    expect(screen.getByRole('combobox', { name: 'Data Agent (optional)' })).toHaveValue('');
    expect(optionTexts(screen.getByRole('combobox', { name: 'Data Agent (optional)' }))).toEqual(['No Data Agent', 'Operations agent']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Data Agent (optional)' }), { target: { value: guid(23) } });
    fireEvent.click(screen.getByRole('button', { name: 'Load model' }));
    await waitFor(() => expect(api.prepareReview.invoke).toHaveBeenCalledWith({
      modelUrl: portal(guid(1), 'semanticmodels', guid(11)), dataAgentUrl: portal(guid(3), 'dataagents', guid(23)), userToken: tokenPattern,
    }, { timeoutMs: 240_000 }));
  });

  it('shows loading and empty states', async () => {
    let release!: (value: unknown) => void;
    api.listWorkspaces.invoke.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    render(<App />);
    expect(await screen.findByText('Loading workspaces...')).toBeVisible();
    expect(screen.queryByRole('listbox', { name: 'Workspace' })).toBeNull();
    await act(async () => release({ items: workspaces, truncated: false }));
    pick(await screen.findByRole('listbox', { name: 'Workspace' }), guid(3));
    expect(await screen.findByText('No semantic models you can access in this workspace')).toBeVisible();
    expect(screen.queryByRole('listbox', { name: 'Semantic model' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Load model' })).toBeDisabled();
  });

  it('shows an empty state when the user can access no workspace and when a workspace has no Data Agents', async () => {
    api.listWorkspaces.invoke.mockResolvedValueOnce({ items: [], truncated: false });
    const first = render(<App />);
    expect(await screen.findByText('No workspaces you can access')).toBeVisible();
    first.unmount();
    render(<App />);
    await chooseModel(guid(2), guid(13));
    expect(await screen.findByText('No Data Agents you can access in this workspace')).toBeVisible();
    expect(screen.getByRole('combobox', { name: 'Data Agent (optional)' })).toHaveValue('');
  });

  it('shows an error with a retry for each list', async () => {
    api.listWorkspaces.invoke.mockRejectedValueOnce(new Error('Fabric could not list workspaces (HTTP 500).'));
    api.listSemanticModels.invoke.mockRejectedValueOnce(new Error('Fabric is throttling requests. Wait a moment and try again.'));
    render(<App />);
    let alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Fabric could not list workspaces (HTTP 500).');
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    pick(await screen.findByRole('listbox', { name: 'Workspace' }), guid(2));
    alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Fabric is throttling requests');
    expect(screen.queryByRole('listbox', { name: 'Semantic model' })).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('option', { name: 'Campaign model' })).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.listSemanticModels.invoke).toHaveBeenCalledTimes(2);
  });

  it('drops a load error about the earlier choice as soon as the user picks something else', async () => {
    api.prepareReview.invoke.mockRejectedValueOnce(new Error('The Fabric capacity that hosts this model is paused or not reachable.'));
    render(<App />);
    await chooseModel(guid(1), guid(11));
    fireEvent.click(screen.getByRole('button', { name: 'Load model' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('capacity that hosts this model is paused');
    pick(screen.getByRole('listbox', { name: 'Semantic model' }), guid(12));
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Load model' }));
    await waitFor(() => expect(api.prepareReview.invoke).toHaveBeenCalledTimes(2));
  });

  it('lets the user carry on without a Data Agent when the agent list fails', async () => {
    api.listDataAgents.invoke.mockRejectedValueOnce(new Error('Your account does not have access to Data Agents in this workspace.'));
    render(<App />);
    await chooseModel(guid(1), guid(11));
    expect(await screen.findByRole('alert')).toHaveTextContent('does not have access to Data Agents');
    expect(screen.getByRole('button', { name: 'Load model' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Load model' }));
    await waitFor(() => expect(api.prepareReview.invoke).toHaveBeenCalledWith({
      modelUrl: portal(guid(1), 'semanticmodels', guid(11)), dataAgentUrl: '', userToken: tokenPattern,
    }, { timeoutMs: 240_000 }));
  });
});

describe('user tokens', () => {
  it('asks for a fresh token for every runReviewItems batch', async () => {
    store.saved.sections = [{ ...sections[0], items: Array.from({ length: 7 }, (_, index) => ({ id: `i0${index + 1}`, text: `Check ${index + 1}`, critical: false })) }];
    api.getHostedState.invoke.mockImplementation(async () => ({ sections: store.saved.sections, run: store.saved.run, owner: 'owner', auth: authSettings }));
    render(<App />);
    await resumeLastReview();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    await screen.findByText('Done. Open a finding or the full report.');
    const tokens = api.runReviewItems.invoke.mock.calls.map(([args]) => args.userToken);
    expect(tokens).toHaveLength(3);
    expect(tokens.every((token) => /^test-token-\d+$/.test(token))).toBe(true);
    expect(new Set(tokens).size).toBe(3);
    // One more for the question to the capacity that is asked before the checks.
    expect(tokensBeyondLists()).toBe(4);
    expect(userAuth.getToken.mock.calls.every(([scopes]) => scopes.length === authSettings.scopes.length)).toBe(true);
  });

  it('adds the Data Agent scopes when the review includes a Data Agent', async () => {
    store.saved.run.dataAgentUrl = portal(guid(1), 'dataagents', guid(21));
    api.getHostedState.invoke.mockImplementation(async () => ({ sections, run: store.saved.run, owner: 'owner', auth: authSettings }));
    render(<App />);
    await resumeLastReview();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await screen.findByText('Finding for i01');
    expect(userAuth.getToken).toHaveBeenLastCalledWith([...authSettings.scopes, ...authSettings.dataAgentScopes], undefined);
  });

  it('refuses to run checks until the user is signed in, then runs with the signed-in user once Microsoft sends the page back', async () => {
    store.user = undefined;
    api.getHostedState.invoke.mockImplementation(async () => ({ sections, run: store.saved.run, owner: 'owner', auth: authSettings }));
    const leaving = render(<App />);
    await resumeLastReview();
    expect(await screen.findByText('Finish the Microsoft sign-in above to run checks with your own access.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Microsoft' }));
    expect(await screen.findByText('Taking you to Microsoft to finish signing in...')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeDisabled();
    // Signing in sends the whole page to Microsoft; it comes back signed in and starts again.
    leaving.unmount();
    store.user = account;
    render(<App />);
    await resumeLastReview();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run full checklist' })).toBeEnabled());
    expect(screen.queryByText('Finish the Microsoft sign-in above to run checks with your own access.')).toBeNull();
  });

  it('never renders, logs, stores or puts the token in the URL', async () => {
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    render(<App />);
    await loadChosenModel(guid(1), guid(11));
    fireEvent.click(screen.getByRole('button', { name: 'Run full checklist' }));
    await screen.findByText('Done. Open a finding or the full report.');
    expect(store.tokens).toBeGreaterThan(3);
    const everything = [
      document.body.innerHTML, window.location.href, JSON.stringify({ ...window.localStorage }), JSON.stringify({ ...window.sessionStorage }),
      JSON.stringify(consoleSpies.flatMap((spy) => spy.mock.calls)),
    ].join('\n');
    expect(everything).not.toContain('test-token');
  });
});
