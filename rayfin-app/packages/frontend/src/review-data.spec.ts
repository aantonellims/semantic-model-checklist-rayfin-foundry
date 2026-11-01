import { describe, expect, it } from 'vitest';
import { approvalFrom, authSettingsFrom, checkTitle, dataAgentUrlOf, functionOutput, listingFrom, message, modelUrlOf, planBatches, sectionsFrom, signoffsFrom } from '@/review-data';

const setting = (state = 'not_requested', extra: Record<string, unknown> = {}) => ({ state, ...extra });
const approval = (overrides: Record<string, unknown> = {}) => ({
  ready: true, reasons: [], actionable: 2, done: 2, pendingItems: [], unverified: [{ itemId: 'i01', status: 'warn' }],
  settingsUrl: 'https://app.fabric.microsoft.com/groups/ws/datasets/model/details?experience=power-bi',
  settings: { approvedForCopilot: setting(), copilotMcpAccess: setting('requested', { method: 'api', at: '2026-10-31T12:00:00.000Z', message: 'Accepted.' }) },
  ...overrides,
});
const auth = (overrides: Record<string, unknown> = {}) => ({
  clientId: 'client', tenantId: 'tenant', authority: 'https://login.microsoftonline.com/tenant',
  scopes: ['https://analysis.windows.net/powerbi/api/Workspace.Read.All'], dataAgentScopes: [], approvalScopes: [], ...overrides,
});

describe('server data decoding', () => {
  it('decodes decoded and JSON-encoded function outputs alike', () => {
    expect(functionOutput({ a: 1 })).toEqual({ a: 1 });
    expect(functionOutput('{"a":1}')).toEqual({ a: 1 });
  });

  it('decodes the approval contract, keeping optional setting fields only when present', () => {
    expect(approvalFrom(approval())).toEqual({
      ready: true, reasons: [], actionable: 2, done: 2, pendingItems: [], unverified: [{ itemId: 'i01', status: 'warn' }],
      settingsUrl: 'https://app.fabric.microsoft.com/groups/ws/datasets/model/details?experience=power-bi',
      settings: {
        approvedForCopilot: { state: 'not_requested' },
        copilotMcpAccess: { state: 'requested', method: 'api', at: '2026-10-31T12:00:00.000Z', message: 'Accepted.' },
      },
    });
  });

  it('rejects an approval that does not follow the contract', () => {
    expect(() => approvalFrom(approval({ settings: { approvedForCopilot: setting('verified'), copilotMcpAccess: setting() } }))).toThrow(/invalid approval state/);
    expect(() => approvalFrom(approval({ done: -1 }))).toThrow(/invalid count/);
    expect(() => approvalFrom(approval({ actionable: 1.5 }))).toThrow(/invalid count/);
    expect(() => approvalFrom(approval({ settings: {} }))).toThrow(/invalid response/);
    expect(() => approvalFrom(approval({ reasons: 'none' }))).toThrow(/invalid collection/);
    expect(() => approvalFrom(null)).toThrow(/invalid response/);
  });

  it.each(['javascript:alert(1)', 'http://app.fabric.microsoft.com/groups', 'data:text/html,hi', 'not a url', '', 42])(
    'never keeps %s as the model settings link', (value) => {
      expect(approvalFrom(approval({ settingsUrl: value })).settingsUrl).toBe('');
    },
  );

  it('decodes sign-offs and treats a missing map as empty', () => {
    expect(signoffsFrom(undefined)).toEqual({});
    expect(signoffsFrom(null)).toEqual({});
    expect(signoffsFrom({ i01: { done: true, updatedAt: '2026-10-31T12:00:00.000Z' }, i02: { done: 'yes' } }))
      .toEqual({ i01: { done: true, updatedAt: '2026-10-31T12:00:00.000Z' }, i02: { done: false, updatedAt: '' } });
    expect(() => signoffsFrom({ i01: 'done' })).toThrow(/invalid response/);
  });

  it('decodes picker lists and rejects malformed ones', () => {
    expect(listingFrom({ items: [{ id: 'a', name: 'Alpha' }], truncated: true })).toEqual({ items: [{ id: 'a', name: 'Alpha' }], truncated: true });
    expect(listingFrom({ items: [] })).toEqual({ items: [], truncated: false });
    expect(() => listingFrom({ items: [{ id: 'a' }] })).toThrow(/invalid text field/);
    expect(() => listingFrom({})).toThrow(/invalid collection/);
  });

  it('treats a missing sign-in registration as not configured and rejects an incomplete one', () => {
    expect(authSettingsFrom(null)).toBeNull();
    expect(authSettingsFrom(undefined)).toBeNull();
    expect(authSettingsFrom(auth())).toEqual(auth());
    expect(() => authSettingsFrom(auth({ scopes: [] }))).toThrow(/incomplete Microsoft sign-in configuration/);
    expect(() => authSettingsFrom(auth({ clientId: ' ' }))).toThrow(/incomplete Microsoft sign-in configuration/);
    expect(() => authSettingsFrom(auth({ authority: 'http://login.example.com/tenant' }))).toThrow(/incomplete Microsoft sign-in configuration/);
    expect(() => authSettingsFrom(auth({ scopes: 'all' }))).toThrow(/invalid collection/);
  });

  it('builds canonical portal URLs from the pickers and uses the model workspace for a Data Agent by default', () => {
    const workspace = { id: 'ws-1', name: 'Finance' };
    expect(modelUrlOf({})).toBe('');
    expect(modelUrlOf({ workspace })).toBe('');
    expect(modelUrlOf({ workspace, model: { id: 'm-1', name: 'Sales' } })).toBe('https://app.fabric.microsoft.com/groups/ws-1/semanticmodels/m-1');
    expect(dataAgentUrlOf({ workspace })).toBe('');
    expect(dataAgentUrlOf({ workspace, agent: { id: 'a-1', name: 'Agent' } })).toBe('https://app.fabric.microsoft.com/groups/ws-1/dataagents/a-1');
    expect(dataAgentUrlOf({ workspace, agentWorkspace: { id: 'ws-2', name: 'Ops' }, agent: { id: 'a-1', name: 'Agent' } }))
      .toBe('https://app.fabric.microsoft.com/groups/ws-2/dataagents/a-1');
    expect(modelUrlOf({ workspace: { id: 'a/b', name: 'x' }, model: { id: '?c', name: 'y' } })).toBe('https://app.fabric.microsoft.com/groups/a%2Fb/semanticmodels/%3Fc');
  });

  it('drops the plumbing prefix of an error message, and nothing else', () => {
    expect(message(new Error('UserThrown: The Fabric capacity that hosts this model is paused.'))).toBe('The Fabric capacity that hosts this model is paused.');
    expect(message(new Error('UserThrown:Sign in again: expired.'))).toBe('Sign in again: expired.');
    expect(message(new Error('Function invocation failed: UserThrown: kept as is'))).toBe('Function invocation failed: UserThrown: kept as is');
    expect(message(new Error('A plain failure'))).toBe('A plain failure');
    expect(message('not an error')).toBe('Unexpected operation failure.');
  });

  it('says in plain words that the session ended instead of showing the bare HTTP error', () => {
    expect(message(new Error('HTTP Error 401'))).toBe('Your Fabric session ended, so the app could not continue.');
    expect(message(Object.assign(new Error('Authentication required'), { status: 401 }))).toBe('Your Fabric session ended, so the app could not continue.');
    expect(message(new Error('HTTP Error 500'))).toBe('HTTP Error 500');
  });

  it('keeps the heavy flag of a check only when the server set it', () => {
    const [section] = sectionsFrom([{ id: 's1', title: 'Model', scope: 'model', items: [
      { id: 'i01', text: 'Light', critical: false }, { id: 'i02', text: 'Heavy', critical: true, heavy: true }, { id: 'i03', text: 'Not really', critical: false, heavy: 'yes' },
    ] }]);
    expect(section.items).toEqual([
      { id: 'i01', text: 'Light', critical: false }, { id: 'i02', text: 'Heavy', critical: true, heavy: true }, { id: 'i03', text: 'Not really', critical: false },
    ]);
  });

  it('plans cheap checks first in shared groups, then each heavy check on its own, keeping the checklist order within each kind', () => {
    const item = (id: string, heavy = false) => ({ id, text: id, critical: false, ...(heavy ? { heavy: true } : {}) });
    const ids = (batches: { id: string }[][]) => batches.map((batch) => batch.map((entry) => entry.id));
    expect(ids(planBatches([item('i01'), item('i02', true), item('i03'), item('i04'), item('i05', true), item('i06'), item('i07')], 3)))
      .toEqual([['i01', 'i03', 'i04'], ['i06', 'i07'], ['i02'], ['i05']]);
    expect(ids(planBatches([item('i01'), item('i02'), item('i03')], 1))).toEqual([['i01'], ['i02'], ['i03']]);
    expect(ids(planBatches([item('i01', true), item('i02', true)], 3))).toEqual([['i01'], ['i02']]);
    expect(planBatches([], 3)).toEqual([]);
  });

  it('drops the warning sign the checklist source puts in front of a critical check, and nothing else', () => {
    expect(checkTitle('\u26A0\uFE0F Is the model a star schema?')).toBe('Is the model a star schema?');
    expect(checkTitle('\u26A0 Are relationships defined?')).toBe('Are relationships defined?');
    expect(checkTitle('  \u26A0\uFE0F  \u26A0\uFE0F Spaced out')).toBe('Spaced out');
    expect(checkTitle('Is a \u26A0\uFE0F inside kept?')).toBe('Is a \u26A0\uFE0F inside kept?');
    expect(checkTitle('A plain check')).toBe('A plain check');
  });
});
