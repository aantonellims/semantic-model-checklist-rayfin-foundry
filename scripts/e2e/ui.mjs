// What a person does on the pages, in the roles and labels they see, for the end-to-end journey (scripts/e2e/journey.mjs).
import fs from 'node:fs';
import path from 'node:path';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The entries of a list by what `key` says of each (Object.groupBy needs Node.js 21; the repository supports 20). */
export function groupBy(list, key) {
  const groups = {};
  for (const entry of list) (groups[key(entry)] ??= []).push(entry);
  return groups;
}

export async function waitFor(check, { timeout = 60_000, every = 1_000, label = 'the condition' } = {}) {
  const started = Date.now();
  let transient = '';
  for (;;) {
    let value;
    try {
      value = await check();
    } catch (error) {
      // A browser that is busy for a moment (a call that times out, a page that is replaced) is not the end of a wait that may last an hour: the next turn asks again.
      if (!TRANSIENT.test(String(error?.message ?? error))) throw error;
      transient = String(error.message).split('\n')[0];
    }
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`Timed out after ${Math.round(timeout / 1000)} s waiting for ${label}.${transient ? ` The last read of the page failed with: ${transient}` : ''}`);
    await sleep(every);
  }
}

const TRANSIENT = /Timeout \d+ms exceeded|Execution context was destroyed|Target (page, context or browser has been )?closed|frame was detached|Navigation to .* interrupted/i;

/** Fails the step, with the reason, when the condition does not hold. */
export function expect(condition, message) {
  if (!condition) throw new Error(`Expected: ${message}`);
}

/**
 * The score of the readiness card as the card says it: "74.3 %" once an evaluation counts, and "37.5 of 50" before (the checks alone earn up to 50 of the 100 points;
 * the card gives one decimal, and a page built before that gave whole numbers).
 * `points` are the points on the scale of 100, which is what the cap ("held at 79 or less") and the bands are about: "37 of 50" is 37 points, not 74.
 * `percent` is the share of what the card can earn, to read how much of it is done.
 */
export function readScore(text) {
  const outOf = /(\d+(?:\.\d+)?)\s+of\s+(\d+)/.exec(String(text ?? ''));
  if (outOf && Number(outOf[2]) > 0) return { points: Number(outOf[1]), outOf: Number(outOf[2]), percent: Math.round((Number(outOf[1]) / Number(outOf[2])) * 100), text: `${outOf[1]} of ${outOf[2]}` };
  const percent = /(\d+(?:\.\d+)?)\s*%/.exec(String(text ?? ''));
  return percent ? { points: Number(percent[1]), outOf: 100, percent: Math.round(Number(percent[1])), text: `${percent[1]} %` } : undefined;
}

const RANK = { pass: 3, not_applicable: 3, warn: 2, fail: 1, error: 0, '': 0 };

/**
 * What the re-run after a change says about the change. `before` maps each check to its verdict before, `after` is the rows of the Review table, and `targeted` lists the
 * checks that the applied proposals were made for (the ones that are known to be in the change), when they are known.
 * A check that the change targeted must not get worse, and nothing may fall two steps (pass to fail): an unchanged model does not do that between two runs.
 * A check that the change did not target and that moved one step (pass to warn, warn to fail) is `drifted`: the re-run also runs the checks that share an agent's step with a
 * targeted one, and borderline checks flip like that between two runs of a model that was not touched (docs/readiness.md, "How steady the score is between two runs").
 * Without `targeted`, every drop counts, as it did before the targets were known.
 */
export function judgeRerun({ before, after, targeted }) {
  const rank = (status) => RANK[status] ?? 0;
  const known = after.filter((row) => before[row.id] !== undefined && before[row.id] !== row.status);
  const move = (row) => ({ id: row.id, from: before[row.id], to: row.status });
  const better = known.filter((row) => rank(row.status) > rank(before[row.id])).map(move);
  const worse = known.filter((row) => rank(row.status) < rank(before[row.id])).map(move);
  const wanted = targeted ? new Set(targeted) : undefined;
  const regressed = worse.filter((entry) => !wanted || wanted.has(entry.id) || rank(entry.from) - rank(entry.to) >= 2);
  return { changed: known.map(move), better, worse, regressed, drifted: worse.filter((entry) => !regressed.includes(entry)) };
}

const squash = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

export function ui(page, { shotDir, downloadDir }) {
  fs.mkdirSync(shotDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });
  const bodyText = (max = 120_000) => page.evaluate(() => document.body?.innerText ?? '').then((text) => text.slice(0, max));
  const tab = (name) => page.getByRole('tab', { name: new RegExp(`^${name}`) });
  const panelText = async () => {
    for (const panel of await page.getByRole('tabpanel').all()) if (await panel.isVisible()) return panel.innerText();
    return '';
  };
  const texts = (selector) => page.locator(selector).allInnerTexts().then((list) => list.map(squash).filter(Boolean));
  const rowOf = (id) => page.locator('tr', { has: page.getByLabel(`Select ${id}`, { exact: true }) });
  const statusOf = async (id) => (await rowOf(id).getAttribute('data-status').catch(() => null)) ?? '';

  /** The Review page in numbers: how many checks are assessed, the pills, the status line and the alerts. */
  const reviewNumbers = async () => {
    const text = await bodyText();
    const pill = (name) => Number((text.match(new RegExp(`${name}: (\\d+)`)) ?? [])[1] ?? NaN);
    const assessed = text.match(/(\d+) \/ (\d+) checks assessed/);
    return {
      assessed: assessed ? Number(assessed[1]) : NaN, total: assessed ? Number(assessed[2]) : NaN,
      pass: pill('pass'), warn: pill('warn'), fail: pill('fail'), na: pill('n/a'), error: pill('error'), again: pill('to run again'),
      status: (await texts('[role="status"]')).join(' | '), alerts: (await texts('[role="alert"]')).join(' | '),
      running: (await page.getByRole('button', { name: /^Stop after current batch/ }).count()) > 0,
    };
  };

  /** Every row of the checklist: id, status, whether it is a showstopper (a check that must be right), and the headline of its finding. */
  const reviewRows = () => page.evaluate(() => {
    const text = (element) => (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
    return [...document.querySelectorAll('tbody tr')].flatMap((row) => {
      const id = row.querySelector('input[aria-label^="Select "]')?.getAttribute('aria-label')?.replace('Select ', '');
      if (!id) return [];
      const cells = row.querySelectorAll('td');
      return [{ id, status: row.dataset.status ?? '', critical: /Showstopper/.test(text(cells[1]?.querySelector('strong'))), title: text(cells[1]?.querySelector('button')).replace(/^(Showstopper|Strongly recommended|Nice to have):?\s*/, ''), headline: row.dataset.status ? text(cells[2]?.querySelector('p')) : '' }];
    });
  });

  // A screenshot is evidence, not a step: a page that cannot be captured for a moment (a window that does not render) must not fail the journey, so it gives none.
  const capture = async (name, options) => {
    const file = path.join(shotDir, `${name}.png`);
    try {
      await page.screenshot({ path: file, timeout: 20_000, ...options });
    } catch {
      return undefined;
    }
    return path.relative(path.dirname(shotDir), file).replaceAll('\\', '/');
  };
  const shot = (name) => capture(name);
  const fullShot = (name) => capture(name, { fullPage: true });

  /**
   * Starts a download with `trigger` and keeps the file; returns its name, path and bytes. A browser that Playwright is attached to over CDP sometimes loses the file it wrote before it is copied (ENOENT),
   * so the page's own Blob is kept as well (the app downloads from a Blob URL) and stands in for the lost file; any other failure still fails the step.
   */
  const saveDownload = async (trigger, { timeout = 120_000 } = {}) => {
    await page.evaluate(() => {
      const kept = window.__e2eBlobs;
      if (kept) { kept.length = 0; return; }
      window.__e2eBlobs = [];
      const create = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (object) => { if (object instanceof Blob) window.__e2eBlobs.push(object); return create(object); };
    });
    const [download] = await Promise.all([page.waitForEvent('download', { timeout }), trigger()]);
    const name = download.suggestedFilename();
    const file = path.join(downloadDir, name);
    try {
      await download.saveAs(file);
    } catch (error) {
      if (!/ENOENT/.test(String(error?.message))) throw error;
      const base64 = await page.evaluate(async () => {
        const blob = window.__e2eBlobs?.at(-1);
        if (!blob) return undefined;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let text = '';
        for (let index = 0; index < bytes.length; index += 0x8000) text += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
        return btoa(text);
      });
      if (base64 === undefined) throw error;
      fs.writeFileSync(file, Buffer.from(base64, 'base64'));
    }
    return { name, file, bytes: fs.readFileSync(file) };
  };

  /** Chooses a workspace and a semantic model by name and loads it; resolves when the checklist is ready (or says why it is not). */
  const loadModel = async (workspaceName, modelName, { timeout = 240_000 } = {}) => {
    await waitFor(async () => /agents ready/i.test(await bodyText()), { timeout: 120_000, every: 1_500, label: 'the Foundry agents to be ready' });
    const change = page.getByRole('button', { name: /^Change model/ });
    if (await change.count()) await change.click();
    const workspaces = page.getByRole('listbox', { name: 'Workspace' });
    await workspaces.waitFor({ timeout: 120_000 });
    await workspaces.getByRole('option', { name: workspaceName, exact: true }).click();
    const models = page.getByRole('listbox', { name: 'Semantic model' });
    await models.waitFor({ timeout: 120_000 });
    await models.getByRole('option', { name: modelName, exact: true }).click();
    const load = page.getByRole('button', { name: /^Load model/ });
    await waitFor(async () => load.isEnabled(), { timeout: 60_000, label: 'Load model to be enabled' });
    await load.click();
    return waitFor(async () => {
      const text = await bodyText();
      if (/Loaded:/.test(text) && !(await page.getByText(/Reading the model/i).count())) return { loaded: true };
      const alerts = await texts('[role="alert"]');
      return alerts.length ? { loaded: false, alerts } : null;
    }, { timeout, every: 2_000, label: 'the model to load' });
  };

  return { bodyText, panelText, tab, texts, rowOf, statusOf, reviewNumbers, reviewRows, shot, fullShot, saveDownload, loadModel, squash };
}
