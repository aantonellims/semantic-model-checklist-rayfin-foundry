import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { copilotSettingsUrl, evaluateGate, requestCopilotMcpAccess, settingStates, settingsUrl } from '../dist/approval.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const guid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sections = [{ items: [{ id: 'i01', critical: true }, { id: 'i02' }, { id: 'i03' }, { id: 'i04' }] }];
const finding = (itemId, status) => ({ itemId, status });

test('the approval gate is never blocked: open checks and failing showstoppers are listed as advice', () => {
  const none = evaluateGate({ sections, findings: [], signoffs: [] });
  assert.equal(none.ready, true, 'nothing assessed is advice, not a lock');
  assert.match(none.reasons.join(' '), /4 checks have not been run/);

  const mixed = evaluateGate({
    sections,
    findings: [finding('i01', 'pass'), finding('i02', 'warn'), finding('i03', 'manual'), finding('i04', 'error')],
    signoffs: [{ itemId: 'i02', done: true }, { itemId: 'i03', done: false }],
  });
  assert.equal(mixed.ready, true);
  assert.equal(mixed.actionable, 2);
  assert.equal(mixed.done, 1);
  assert.deepEqual(mixed.pendingItems, ['i03']);
  assert.match(mixed.reasons.join(' '), /1 check could not finish/);
  assert.doesNotMatch(mixed.reasons.join(' '), /marked done/, 'an item that is not a showstopper never asks for a tick');

  const open = evaluateGate({ sections, findings: [finding('i01', 'fail'), finding('i02', 'warn'), finding('i03', 'pass'), finding('i04', 'pass')], signoffs: [] });
  assert.equal(open.ready, true, 'a failing showstopper is advice, not a lock');
  assert.deepEqual(open.readiness.blocking, ['i01']);
  assert.deepEqual(open.reasons, ['1 showstopper still fails (i01). Fixing it first makes Copilot\'s answers more reliable, but the decision is yours.']);

  const confirmed = evaluateGate({ sections, findings: [finding('i01', 'fail'), finding('i02', 'warn'), finding('i03', 'pass'), finding('i04', 'pass')], signoffs: [{ itemId: 'i01', done: true }] });
  assert.equal(confirmed.ready, true, 'a showstopper that the person marked done is ready as well');
  assert.deepEqual(confirmed.unverified, [{ itemId: 'i01', status: 'fail', decision: 'done' }]);
  assert.deepEqual(confirmed.readiness.confirmed, ['i01']);

  const others = evaluateGate({ sections, findings: [finding('i01', 'pass'), finding('i02', 'fail'), finding('i03', 'manual'), finding('i04', 'warn')], signoffs: [] });
  assert.equal(others.ready, true, 'important and nice-to-have items that need action are not a reason to wait');
  assert.deepEqual(others.reasons, []);
  assert.equal(others.actionable, 3);
  assert.equal(others.done, 0);
  assert.deepEqual(others.pendingItems, ['i02', 'i03', 'i04']);

  const warning = evaluateGate({ sections, findings: [finding('i01', 'warn'), finding('i02', 'pass'), finding('i03', 'pass'), finding('i04', 'pass')], signoffs: [] });
  assert.equal(warning.ready, true, 'a showstopper with a warning is a caveat, not a stop');
});

test('a review with nothing to remediate has no advice, an empty checklist is ready with a reason, and stale ticks on resolved items are ignored', () => {
  const clean = evaluateGate({
    sections, findings: sections[0].items.map((item) => finding(item.id, 'pass')),
    signoffs: [{ itemId: 'i01', done: true }],
  });
  assert.equal(clean.ready, true);
  assert.equal(clean.actionable, 0);
  assert.equal(clean.reasons.length, 0);
  const empty = evaluateGate({ sections: [], findings: [], signoffs: [] });
  assert.deepEqual([empty.ready, empty.reasons], [true, ['There are no checklist items for this review.']]);
});

test('only the latest outcome per setting is reported and unknown outcomes are ignored', () => {
  const rows = [
    { setting: 'copilotMcpAccess', outcome: 'failed', method: 'api', message: 'Rejected', createdAt: '2026-01-01T00:00:00Z' },
    { setting: 'copilotMcpAccess', outcome: 'requested', method: 'api', message: 'Accepted', createdAt: '2026-01-02T00:00:00Z' },
    { setting: 'approvedForCopilot', outcome: 'attested', method: 'manual', message: '', createdAt: new Date('2026-01-03T00:00:00Z') },
    { setting: 'approvedForCopilot', outcome: 'hacked', method: 'manual', message: 'x', createdAt: '2026-01-04T00:00:00Z' },
  ];
  const states = settingStates(rows);
  assert.deepEqual(states.copilotMcpAccess, { state: 'requested', method: 'api', at: '2026-01-02T00:00:00.000Z', message: 'Accepted' });
  assert.deepEqual(states.approvedForCopilot, { state: 'attested', method: 'manual', at: '2026-01-03T00:00:00.000Z' });
  assert.deepEqual(settingStates([]), { approvedForCopilot: { state: 'not_requested' }, copilotMcpAccess: { state: 'not_requested' } });
});

test('the portal links are built only from validated identifiers', () => {
  assert.equal(settingsUrl(guid(1), guid(2).toUpperCase()), `https://app.fabric.microsoft.com/groups/${guid(1)}/datasets/${guid(2)}/details?experience=power-bi`);
  assert.equal(copilotSettingsUrl(guid(1), guid(2).toUpperCase()), `https://app.fabric.microsoft.com/groups/${guid(1)}/settings/datasets/${guid(2)}?experience=power-bi`);
  for (const link of [settingsUrl, copilotSettingsUrl]) {
    assert.throws(() => link('x', guid(2)), /not a valid identifier/);
    assert.throws(() => link(guid(1), `${guid(2)}/../x`), /not a valid identifier/);
  }
});

function powerBi({ dataset = { status: 200, body: { '@odata.context': 'https://wabi-test-a-primary-redirect.analysis.windows.net/v1.0/myorg/groups/x/$metadata#datasets/$entity' } }, metadata = { status: 200, body: { model: { id: 5174368 } } }, write = { status: 204 } } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : undefined, auth: new Headers(init.headers).get('Authorization') });
    const respond = ({ status, body }) => new Response(body === undefined ? null : JSON.stringify(body), { status });
    if (String(url).includes('api.powerbi.com')) return respond(dataset);
    if (init.method === 'POST') return respond(write);
    return respond(metadata);
  };
  return calls;
}

test('the MCP-access request uses the model internal id and the caller token, and reports acceptance honestly', async () => {
  const calls = powerBi();
  const result = await requestCopilotMcpAccess('user-token', guid(1), guid(2));
  assert.equal(result.ok, true);
  assert.match(result.message, /cannot confirm the value/);
  assert.deepEqual(calls.map((call) => [call.method, call.url]), [
    ['GET', `https://api.powerbi.com/v1.0/myorg/groups/${guid(1)}/datasets/${guid(2)}`],
    ['GET', `https://wabi-test-a-primary-redirect.analysis.windows.net/metadata/models/${guid(2)}`],
    ['POST', 'https://wabi-test-a-primary-redirect.analysis.windows.net/metadata/models/5174368/settings'],
  ]);
  assert.deepEqual(calls[2].body, { restrictCopilotForReaders: false });
  assert.ok(calls.every((call) => call.auth === 'Bearer user-token'));
});

test('a rejected, unavailable or suspicious Power BI response is a failure with a manual fallback and sends nothing further', async () => {
  for (const [options, pattern, expectedCalls] of [
    [{ dataset: { status: 403 } }, /rejected the request \(HTTP 403\)/, 1],
    [{ dataset: { status: 404 } }, /does not expose this setting API/, 1],
    [{ metadata: { status: 401 } }, /rejected the request \(HTTP 401\)/, 2],
    [{ metadata: { status: 200, body: { model: { id: 'abc' } } } }, /internal identifier/, 2],
    [{ metadata: { status: 200, body: { model: { id: -4 } } } }, /internal identifier/, 2],
    [{ write: { status: 401 } }, /does not accept this request from the app \(HTTP 401\)/, 3],
    [{ write: { status: 403 } }, /rejected the request \(HTTP 403\)/, 3],
    [{ write: { status: 404 } }, /does not expose this setting API/, 3],
    [{ write: { status: 500 } }, /could not apply the setting \(HTTP 500\)/, 3],
    [{ dataset: { status: 200, body: { '@odata.context': 'https://evil.example.com/v1.0/myorg' } } }, /unexpected regional endpoint/, 1],
    [{ dataset: { status: 200, body: { '@odata.context': 'http://x.analysis.windows.net/v1.0/myorg' } } }, /unexpected regional endpoint/, 1],
    [{ dataset: { status: 200, body: { '@odata.context': 'https://x.analysis.windows.net.evil.test/v1.0/myorg' } } }, /unexpected regional endpoint/, 1],
    [{ dataset: { status: 200, body: {} } }, /regional endpoint/, 1],
  ]) {
    const calls = powerBi(options);
    const result = await requestCopilotMcpAccess('user-token', guid(1), guid(2));
    assert.equal(result.ok, false);
    assert.match(result.message, pattern);
    assert.match(result.message, /manual steps/);
    assert.equal(calls.length, expectedCalls, JSON.stringify(options));
    assert.equal(result.message.includes('user-token'), false);
  }
  await assert.rejects(requestCopilotMcpAccess('t', 'bad', guid(2)), /not a valid identifier/);
});
