import test from 'node:test';
import assert from 'node:assert/strict';
import { loadChecklist } from '../src/checklist.js';
import { parseModelUrl } from '../src/fabric.js';

test('checklist parses sections, items and critical flags', () => {
  const s = loadChecklist();
  assert.ok(s.length >= 6);
  const items = s.flatMap((x) => x.items);
  assert.ok(items.length > 50);
  assert.ok(items.some((i) => i.critical));
  assert.equal(new Set(items.map((i) => i.id)).size, items.length);
  assert.ok(!items.some((i) => i.text.includes('](')));
});

test('every checklist item has item-specific guidance', async () => {
  const { ITEM_GUIDANCE } = await import('../src/prompts.js');
  const ids = loadChecklist().flatMap((s) => s.items.map((i) => i.id));
  assert.deepEqual(ids.filter((id) => !ITEM_GUIDANCE[id]), []);
  assert.deepEqual(Object.keys(ITEM_GUIDANCE).filter((id) => !ids.includes(id)), []);
});

test('bundled skills include every local Markdown reference', async () => {
  const { existsSync, readFileSync, readdirSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const path = await import('node:path');
  const root = fileURLToPath(new URL('../skills/', import.meta.url));
  function check(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) check(file);
      else if (entry.name.endsWith('.md')) {
        for (const [, link] of readFileSync(file, 'utf8').matchAll(/\[[^\]]*\]\(([^)\s]+\.md)(?:#[^)]*)?\)/g)) {
          if (/^https?:\/\//i.test(link)) continue;
          assert.ok(existsSync(path.resolve(directory, decodeURIComponent(link))), `Missing reference ${link} in ${file}`);
        }
      }
    }
  }
  check(root);
});

test('permission guard allows read-only MCP operations and blocks mutations', async () => {
  const { permissionHandler } = await import('../src/agent.js');
  const mcp = (operation, readOnly = false, serverName = 'powerbi-modeling', toolName = 'dax_query_operations') => ({ kind: 'mcp', readOnly, serverName, toolName, args: { request: { operation } } });
  assert.equal(permissionHandler(mcp('List', false, 'msxi-snap')).kind, 'reject');
  for (const op of ['Help', 'List', 'Get', 'Execute', 'ConnectFabric', 'ExportTMDL']) assert.equal(permissionHandler(mcp(op)).kind, 'approve-once', op);
  for (const op of ['Create', 'Update', 'Delete', 'Refresh', 'Rename', 'RefreshWithAPI', 'ExecuteXmla', 'ExecuteXMLA', 'ExecuteMutation']) assert.equal(permissionHandler(mcp(op, true)).kind, 'reject', op);
  assert.equal(permissionHandler(mcp('Execute', true, 'powerbi-modeling', 'database_operations')).kind, 'reject');
  assert.equal(permissionHandler(mcp('Execute', true, 'powerbi-modeling', 'powerbi-modeling-dax_query_operations')).kind, 'approve-once');
  assert.equal(permissionHandler({ kind: 'mcp', serverName: 'powerbi-modeling', readOnly: true,   args: { request: { operation: 'Execute' } } }).kind, 'reject');  assert.equal(permissionHandler({ kind: 'mcp', serverName: 'powerbi-modeling', readOnly: false, args: { request: JSON.stringify({ operation: 'Delete' }) } }).kind, 'reject');
  assert.equal(permissionHandler({ kind: 'shell' }).kind, 'reject');
});

test('html report renders markdown and neutralizes raw HTML', async () => {
  const { renderReportHtml } = await import('../src/reportHtml.js');
  const sections = [{ id: 's1', title: 'S', notes: [], items: [{ id: 'i01', text: 'Item', critical: true }] }];
  const results = { i01: { itemId: 'i01', status: 'fail', headline: 'H <b>x</b>', evidence: '- **a**\n<script>alert(1)</script>', recommendation: '```dax\nEVALUATE 1\n```' } };
  const html = renderReportHtml({ sections, results, info: { displayName: 'M' }, summary: '### Sum' });
  assert.ok(!html.includes('<script>alert'));
  assert.ok(html.includes('<strong>a</strong>') && html.includes('<pre>') && html.includes('<h3>Sum</h3>'));
});

test('reports show one warning sign, followed by a space, on critical checks', async () => {
  const { renderReportHtml } = await import('../src/reportHtml.js');
  const { renderReport } = await import('../src/reportMarkdown.js');
  const sections = [{ id: 's1', title: 'S', notes: [], items: [
    { id: 'i01', text: '⚠️Critical check', critical: true },
    { id: 'i02', text: 'Plain check', critical: false },
    { id: 'i03', text: '⚠️Critical check not run', critical: true },
    { id: 'i04', text: '🚫DO NOT critical', critical: true },
  ] }];
  const results = {
    i01: { itemId: 'i01', status: 'pass', headline: 'H' },
    i02: { itemId: 'i02', status: 'pass', headline: 'H' },
    i04: { itemId: 'i04', status: 'warn', headline: 'H' },
  };
  const html = renderReportHtml({ sections, results, info: { displayName: 'M' }, summary: '' });
  assert.ok(html.includes('<b>⚠️ Critical check</b>'));
  assert.ok(html.includes('<b>Plain check</b>'));
  assert.ok(html.includes('<b>⏳ ⚠️ Critical check not run</b>'));
  assert.ok(html.includes('<b>⚠️ 🚫DO NOT critical</b>'));
  assert.equal(html.match(/\u26A0/g).length, 3);
  const markdown = renderReport({ sections, results, info: { displayName: 'M' }, summary: '' });
  assert.ok(markdown.includes('#### ✅ ⚠️ Critical check\n'));
  assert.ok(markdown.includes('#### ✅ Plain check\n'));
  assert.ok(markdown.includes('#### ⚠️ Critical check not run\n'));
  assert.ok(markdown.includes('#### 🟡 ⚠️ 🚫DO NOT critical\n'));
  assert.equal(markdown.match(/\u26A0/g).length, 3);
});

test('finding markdown rejects executable links and remote image loads', async () => {
  const { md } = await import('../src/reportHtml.js');
  const rendered = md('[bad](javascript:alert%281%29) [also bad](data:text/html,hi) ![tracking](https://example.com/image) [Learn](https://learn.microsoft.com/)');
  assert.ok(!rendered.includes('href="javascript:'));
  assert.ok(!rendered.includes('href="data:'));
  assert.ok(!rendered.includes('<img'));
  assert.ok(rendered.includes('href="https://learn.microsoft.com/"'));
});

test('ModelCopy edits a copy, rejects ambiguous edits and produces a diff/patch/zip', async () => {
  const { ModelCopy, fileDiff, toPatch, toZip, renderDiffHtml } = await import('../src/fixes.js');
  const files = new Map([
    ['definition/tables/A.tmdl', 'table A\n\tcolumn X\n\t\tsummarizeBy: sum\n\tcolumn Y\n\t\tsummarizeBy: sum\n'],
    ['definition/tables/B.tmdl', 'table B\n'],
    ['definition/database.tmdl', 'database\n'],
  ]);
  const copy = new ModelCopy(files);
  assert.throws(() => copy.replace('definition/tables/A.tmdl', 'summarizeBy: sum', 'summarizeBy: none'), /matches 2 times/);
  assert.throws(() => copy.replace('definition/tables/A.tmdl', 'nope', 'x'), /not found/);
  copy.replace('definition/tables/A.tmdl', '\tcolumn X\n\t\tsummarizeBy: sum', '\tcolumn X\n\t\tsummarizeBy: none');
  copy.remove('definition/tables/B.tmdl');
  assert.throws(() => copy.remove('definition/database.tmdl'));
  assert.equal(files.get('definition/tables/A.tmdl').includes('none'), false);
  const changes = copy.changes();
  assert.equal(changes.length, 2);
  const d = fileDiff(changes[0]);
  assert.deepEqual([d.added, d.removed], [1, 1]);
  assert.ok(toPatch(changes).includes('+\t\tsummarizeBy: none'));
  assert.ok(toPatch(changes).includes('+++ /dev/null'));
  assert.ok(renderDiffHtml(changes).includes('class="add"') && renderDiffHtml(changes).includes('file deleted'));
  assert.ok(toZip(copy.files).length > 20);
  assert.throws(() => toZip(new Map([['../outside.tmdl', 'table A']])), /unsafe file path/);
  assert.throws(() => new ModelCopy(new Map([['C:\\outside.tmdl', 'table A']])), /unsafe file path/);
});

test('data agent sections are scoped out unless a Data Agent URL is given', async () => {
  const { parseDataAgentUrl } = await import('../src/fabric.js');
  const s = loadChecklist();
  assert.deepEqual(s.filter((x) => x.scope === 'dataagent').map((x) => x.title), ['Data Agent Configuration', 'Testing and Validation']);
  assert.equal(s.filter((x) => x.scope === 'model').length, 6);
  const dax = s[1];
  assert.equal(dax.title, 'DAX Best Practices');
  assert.equal(dax.items.length, 13);
  assert.ok(dax.items.some((i) => i.critical));
  const q = s[2];
  assert.equal(q.title, 'Question-to-DAX Validation (run by the agent)');
  assert.equal(q.items.length, 6);
  assert.equal(new Set(s.flatMap((x) => x.items.map((i) => i.id))).size, 75);
  const ws = '11111111-1111-1111-1111-111111111111';
  const id = '33333333-3333-3333-3333-333333333333';
  assert.deepEqual(parseDataAgentUrl(`https://app.fabric.microsoft.com/groups/${ws}/aiskills/${id}?experience=fabric-developer`), { workspaceId: ws, itemId: id, url: `https://app.fabric.microsoft.com/groups/${ws}/aiskills/${id}?experience=fabric-developer` });
  assert.throws(() => parseDataAgentUrl('https://example.com/x'));
  assert.throws(() => parseDataAgentUrl('https://app.fabric.microsoft.com/home'));
  assert.throws(() => parseDataAgentUrl(`https://app.fabric.microsoft.com/groups/${ws}/reports/${id}`));
  assert.throws(() => parseDataAgentUrl(`http://app.fabric.microsoft.com/groups/${ws}/aiskills/${id}`));
});

test('copilot config: local, github-token and BYOK modes with isolation', async () => {
  const { copilotConfig } = await import('../src/copilotEnv.js');
  const local = copilotConfig({});
  assert.equal(local.mode, 'local');
  assert.deepEqual(local.clientOptions, {});
  assert.equal(local.baseDirectory, undefined);
  assert.equal(local.provider('x'), undefined);

  const tok = copilotConfig({ COPILOT_GITHUB_TOKEN: 'abc', COPILOT_MODEL: 'm1' });
  assert.equal(tok.mode, 'github-token');
  assert.equal(tok.clientOptions.gitHubToken, 'abc');
  assert.equal(tok.clientOptions.useLoggedInUser, false);
  assert.ok(tok.baseDirectory?.endsWith('.copilot-home'));
  assert.equal(tok.defaultModel, 'm1');

  const byok = copilotConfig({ COPILOT_PROVIDER_TYPE: 'azure', COPILOT_PROVIDER_BASE_URL: 'https://x.openai.azure.com', COPILOT_PROVIDER_API_KEY: 'k', COPILOT_BYOK_MODELS: 'gpt-a, gpt-b' });
  assert.equal(byok.mode, 'byok');
  assert.deepEqual(byok.clientOptions.onListModels().map((m) => m.id), ['gpt-a', 'gpt-b']);
  const p = byok.provider('gpt-b');
  assert.deepEqual([p.type, p.baseUrl, p.apiKey, p.wireModel], ['azure', 'https://x.openai.azure.com', 'k', 'gpt-b']);
  assert.equal(byok.defaultModel, 'gpt-a');
  assert.equal(copilotConfig({ COPILOT_PROVIDER_TYPE: 'azure', COPILOT_PROVIDER_BASE_URL: 'https://x', COPILOT_PROVIDER_AUTH: 'managed-identity' }).provider('m').bearerTokenProvider.constructor.name, 'AsyncFunction');
});

test('github-user mode uses the signed-in GitHub token and isolates the runtime', async () => {
  const { copilotConfig } = await import('../src/copilotEnv.js');
  const c = copilotConfig({}, 'gho_user');
  assert.equal(c.mode, 'github-user');
  assert.equal(c.clientOptions.gitHubToken, 'gho_user');
  assert.equal(c.clientOptions.useLoggedInUser, false);
  assert.ok(c.baseDirectory?.endsWith('.copilot-home'));
  // an explicit service token still wins over the interactive sign-in
  assert.equal(copilotConfig({ COPILOT_GITHUB_TOKEN: 'svc' }, 'gho_user').mode, 'github-token');
  const other = copilotConfig({}, 'gho_other_user');
  assert.equal(other.clientOptions.gitHubToken, 'gho_other_user');
  assert.notEqual(other.clientOptions.gitHubToken, c.clientOptions.gitHubToken);
});

test('GitHub device flow signs in with a mocked GitHub', async () => {
  const gh = await import('../src/githubAuth.js');
  process.env.GITHUB_CLIENT_ID = 'test-client';
  let polls = 0;
  const mock = async (url) => {
    const json = (o, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => o });
    if (url.endsWith('/login/device/code')) return json({ device_code: 'dc', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', interval: 0.01, expires_in: 60 });
    if (url.endsWith('/login/oauth/access_token')) return json(++polls < 2 ? { error: 'authorization_pending' } : { access_token: 'gho_abc' });
    if (url.endsWith('/user')) return json({ login: 'octo', name: 'Octo' });
    throw new Error(`unexpected ${url}`);
  };
  const start = await gh.startGithubLogin(mock);
  assert.equal(start.userCode, 'ABCD-1234');
  for (let i = 0; i < 100 && !gh.githubStatus().signedIn; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(gh.githubStatus().signedIn, true);
  assert.equal(gh.githubToken(), 'gho_abc');
  assert.equal(gh.githubStatus().user.login, 'octo');
  gh.githubLogout();
  assert.equal(gh.githubToken(), null);
  delete process.env.GITHUB_CLIENT_ID;
});

test('CLI device-code sign-in (no OAuth App needed) with a fake Copilot CLI', async () => {
  const { mkdtempSync, writeFileSync, existsSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cli-login-'));
  const fake = path.join(dir, 'fake-copilot.js');
  writeFileSync(fake, `
    const [cmd] = process.argv.slice(2);
    if (cmd === 'login') {
      console.log('To authenticate, visit https://github.com/login/device and enter code ABCD-1234');
      console.log('Waiting for authorization...');
      setTimeout(() => process.exit(0), 300);
    } else process.exit(0);
  `);
  process.env.COPILOT_CLI_PATH = fake;
  process.env.COPILOT_APP_HOME = path.join(dir, 'home');
  delete process.env.GITHUB_CLIENT_ID;
  process.env.GH_TOKEN = 'must-not-leak-to-cli';
  const gh = await import('../src/githubAuth.js');
  const { copilotConfig } = await import('../src/copilotEnv.js');

  assert.equal(gh.githubAvailableMethod(), 'cli');
  assert.equal(gh.githubStatus().signedIn, false);
  const start = await gh.startGithubLogin();
  assert.deepEqual([start.userCode, start.verificationUri, start.method], ['ABCD-1234', 'https://github.com/login/device', 'cli']);
  for (let i = 0; i < 100 && !gh.githubStatus().signedIn; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(gh.githubStatus().signedIn, true);
  assert.ok(existsSync(path.join(dir, 'home', '.cli-login')));

  const c = copilotConfig({ COPILOT_APP_HOME: process.env.COPILOT_APP_HOME }, { cli: true });
  assert.equal(c.mode, 'github-user');
  assert.equal(c.clientOptions.gitHubToken, undefined);
  assert.equal(c.clientOptions.baseDirectory, process.env.COPILOT_APP_HOME);

  gh.githubLogout();
  assert.equal(gh.githubStatus().signedIn, false);
  delete process.env.COPILOT_CLI_PATH;
  delete process.env.COPILOT_APP_HOME;
  delete process.env.GH_TOKEN;
});

test('CLI browser sign-in (web flow) is chosen for local use and parsed from the CLI output', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cli-web-'));
  const fake = path.join(dir, 'fake-copilot.js');
  writeFileSync(fake, `
    const args = process.argv.slice(2);
    if (args.includes('--web-flow')) {
      console.log('Opening your browser to authenticate...');
      console.log("If it doesn't open automatically, visit:");
      console.log('https://github.com/login/oauth/authorize?client_id=x&state=y');
      console.log('Waiting for authorization...');
      setTimeout(() => process.exit(0), 300);
    } else process.exit(0);
  `);
  process.env.COPILOT_CLI_PATH = fake;
  process.env.COPILOT_APP_HOME = path.join(dir, 'home');
  delete process.env.GITHUB_CLIENT_ID;
  const gh = await import('../src/githubAuth.js');
  const start = await gh.startGithubLogin(fetch, { web: true });
  assert.equal(start.method, 'cli-web');
  assert.ok(start.verificationUri.startsWith('https://github.com/login/oauth/authorize'));
  for (let i = 0; i < 100 && !gh.githubStatus().signedIn; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(gh.githubStatus().signedIn, true);
  gh.githubLogout();
  delete process.env.COPILOT_CLI_PATH;
  delete process.env.COPILOT_APP_HOME;
});

test('CORS only for allowed origins, including private-network preflight', async () => {
  const { spawn } = await import('node:child_process');
  const port = 3951;
  const env = { ...process.env, PORT: String(port), AUTH_MODE: 'az', ALLOWED_ORIGINS: 'https://app.example.com,*.fabric.example.net', COPILOT_APP_HOME: '', };
  const proc = spawn(process.execPath, ['src/server.js'], { env, stdio: 'ignore' });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 60; i++) { try { await fetch(`${base}/api/me`); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
    const pre = await fetch(`${base}/api/runs`, { method: 'OPTIONS', headers: { Origin: 'https://app.example.com', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Private-Network': 'true' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://app.example.com');
    assert.equal(pre.headers.get('access-control-allow-private-network'), 'true');
    const sfx = await fetch(`${base}/api/me`, { headers: { Origin: 'https://x.fabric.example.net' } });
    assert.equal(sfx.headers.get('access-control-allow-origin'), 'https://x.fabric.example.net');
    const bad = await fetch(`${base}/api/runs`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example.org' } });
    assert.equal(bad.status, 403);
    const evilGet = await fetch(`${base}/api/me`, { headers: { Origin: 'https://evil.example.org' } });
    assert.equal(evilGet.headers.get('access-control-allow-origin'), null);
  } finally {
    proc.kill();
  }
});

test('parseModelUrl handles datasets and semanticmodels URLs', () => {
  const ws = '11111111-1111-1111-1111-111111111111';
  const id = '22222222-2222-2222-2222-222222222222';
  for (const p of ['datasets', 'semanticmodels', 'modeling']) {
    const r = parseModelUrl(`https://app.powerbi.com/groups/${ws}/${p}/${id}/details?experience=power-bi`);
    assert.deepEqual(r, { workspaceId: ws, modelId: id });
  }
  assert.throws(() => parseModelUrl('https://example.com/groups/x'));
  assert.throws(() => parseModelUrl('https://app.powerbi.com/home'));
});
