// The journey of scripts/e2e.mjs: a person opens the app, loads a semantic model, has it checked (Review), improves it (Improve), tests it with questions (Evaluate) and approves it for Copilot (Approve),
// each step in the roles and labels of the pages, with the model in Fabric (and its settings in the portal) as the witness of what really happened.
import fs from 'node:fs';
import path from 'node:path';
import { createReport } from './report.mjs';
import { expect, groupBy, readScore, sleep, ui, waitFor } from './ui.mjs';
import { improvePhase } from './journey-improve.mjs';
import { evaluatePhase } from './journey-evaluate.mjs';
import { approvalPhase } from './journey-approval.mjs';
import { modelTruth } from './fabric.mjs';

export const slug = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
export const modelUrl = (target) => `https://app.powerbi.com/groups/${target.workspaceId}/modeling/${target.modelId}`;
// What the page says when Fabric refuses to read a model because of its capacity, and what it has to tell the person to do about it.
export const REFUSALS = [
  { cause: 'its capacity is over its limits', says: /Fabric capacity is over its limits/i, advice: [/recovers by itself/i, /scale it up|capacity of its own/i] },
  { cause: 'its capacity is paused', says: /capacity that hosts this model is paused/i, advice: [/Resume the capacity/i, /active capacity/i] },
];
export const refusalIn = (text) => REFUSALS.find((refusal) => refusal.says.test(text));

/** Every call the page makes to the app's functions, with how long it took and why it failed, and what the browser itself complained about. */
export function watchPage(page) {
  const started = new WeakMap();
  const calls = [];
  const problems = [];
  page.on('request', (request) => {
    const match = /\/functions\/([A-Za-z0-9_]+)\/invoke/.exec(request.url());
    if (match) started.set(request, { name: match[1], at: Date.now() });
  });
  page.on('response', async (response) => {
    const info = started.get(response.request());
    if (!info) return;
    const entry = { name: info.name, http: response.status(), ms: Date.now() - info.at };
    if (response.status() >= 400) entry.error = await response.json().then((body) => String(body?.errors?.[0]?.message ?? '').slice(0, 300), () => '');
    calls.push(entry);
  });
  page.on('pageerror', (error) => problems.push({ kind: 'uncaught error', text: String(error?.message ?? error).slice(0, 300) }));
  page.on('console', (message) => { if (message.type() === 'error') problems.push({ kind: 'console error', text: message.text().slice(0, 300) }); });
  return { calls, problems };
}

/** A step that failed with a dialog still open must not leave it in the way of the next one: a person would close it. */
async function dismissDialogs(page) {
  for (let attempt = 0; attempt < 3 && await page.getByRole('dialog').count().catch(() => 0); attempt += 1) {
    await page.keyboard.press('Escape').catch(() => undefined);
    await sleep(500);
  }
}

export async function runJourney({ page, rig, report, target, options, appUrl, out }) {
  const view = ui(page, { shotDir: path.join(out, 'screenshots'), downloadDir: path.join(out, 'downloads') });
  const { calls, problems } = watchPage(page);
  const step = (name, work, flags) => report.step(name, work, { onFail: async (title) => { const shot = await view.shot(`fail-${slug(title)}`); await dismissDialogs(page); return shot; }, ...flags });
  const truth = await modelTruth();
  const world = { page, view, report, step, target, options, truth, rig, calls, problems, appUrl, out, state: {} };
  try {
    await journeySteps(world);
  } finally {
    // Whatever stopped the journey, the report says what the model is now.
    await endOfJourney(world);
  }
}

/** A way back if the journey stops between the apply and the restore: the model as it was, part by part, next to the report. */
function saveBeforeImage(parts, folder) {
  for (const part of parts) {
    if (/^[\\/]|(^|[\\/])\.\.([\\/]|$)|:/.test(part.path)) continue;
    const file = path.join(folder, ...part.path.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(part.payload, 'base64'));
  }
}

async function journeySteps(world) {
  const { page, view, report, step, target, options, truth, rig, appUrl, out } = world;
  const phases = new Set(options.phases);

  // ---------------------------------------------------------------------------------------------------------------- 0. before the journey
  report.startPhase('0. Before the journey');
  await step('Fabric: the model is read before the journey (what it is, to compare with afterwards)', async (entry) => {
    try {
      world.state.before = await truth.parts(target.workspaceId, target.modelId);
      world.state.beforeFingerprint = truth.fingerprint(world.state.before);
      entry.detail = `${world.state.before.length} parts, version ${world.state.beforeFingerprint.slice(0, 12)}`;
      if (target.writable) {
        world.state.beforeFolder = path.join(out, 'model-before');
        saveBeforeImage(world.state.before, world.state.beforeFolder);
        entry.detail += `; kept in ${world.state.beforeFolder}, as a way back if the journey stops before the restore`;
      }
    } catch (error) {
      report.notVerified(`The definition of the model could not be read before the journey (${String(error?.message ?? error).slice(0, 160)}), so what the model is after it could not be compared.`);
      entry.detail = 'could not be read: see Not verified';
    }
  });

  if (rig) {
    // The app's own probe: one query that reads nothing, with the person's token.
    const probe = async () => {
      const response = await fetch(`${rig.origin}/functions/capacityCheck/invoke`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ modelUrl: modelUrl(target), userToken: rig.token() }),
      });
      return JSON.parse(JSON.parse(await response.text()).output || '{}');
    };
    await step('The capacity answers a query that reads nothing (the app’s own probe)', async (entry) => {
      const answer = await probe();
      world.state.capacity = answer.state;
      report.metric('Capacity probe', `${answer.state}${answer.ms ? ` in ${answer.ms} ms` : ''}`);
      entry.detail = `${answer.state}${answer.reason ? `: ${answer.reason}` : ''}`;
    });
    if (options.wait && world.state.capacity !== 'ok') {
      await step(`Wait for the capacity to answer (up to ${options.wait} minutes)`, async (entry) => {
        const began = Date.now();
        while (world.state.capacity !== 'ok') {
          if (Date.now() - began >= options.wait * 60_000) throw Object.assign(new Error(`the capacity did not answer within ${options.wait} minutes (it said ${world.state.capacity})`), { blocked: true });
          await sleep(60_000);
          world.state.capacity = (await probe()).state;
        }
        entry.detail = `answered after ${Math.round((Date.now() - began) / 60_000)} minutes`;
        report.metric('Capacity probe', `ok after waiting ${Math.round((Date.now() - began) / 60_000)} min`);
      }, { fatal: true });
    }
  }

  // ---------------------------------------------------------------------------------------------------------------- the app and the model
  report.startPhase('1. Open the app and load the model');
  await step('The app opens, signed in, with its Foundry agents ready', async (entry) => {
    await page.goto(appUrl, { waitUntil: 'load' });
    // A browser that is not signed in to the deployed app only gets its sign-in page: that is for the person to do in that browser, not something the app got wrong.
    let askedSince;
    await waitFor(async () => {
      const text = await view.bodyText();
      if (/agents ready/i.test(text) || /agents are not ready/i.test(text)) return true;
      if (/Sign in to continue/i.test(text)) {
        askedSince ??= Date.now();
        if (Date.now() - askedSince > 20_000) throw Object.assign(new Error('the browser is not signed in to the app: the page asks "Sign in to continue". Sign in to the app in that browser (a session lasts about an hour, and a redeployment ends it), then run the journey again'), { blocked: true });
      } else askedSince = undefined;
      return false;
    }, { timeout: 150_000, every: 1_500, label: 'the agent status' });
    const text = await view.bodyText();
    const agents = Number((text.match(/(\d+) agents/) ?? [])[1] ?? 0);
    expect(/Microsoft Foundry agents ready/i.test(text), `the Foundry agents are ready (the page says: ${(text.match(/Microsoft Foundry agents[^\n]*/) ?? [''])[0]})`);
    expect(agents >= 8, `at least 8 agents (the page says ${agents})`);
    entry.detail = `${agents} agents`;
    report.metric('Foundry agents', agents);
    entry.screenshot = await view.shot('01-app-ready');
  }, { fatal: true });

  let loaded = false;
  try {
    await step('The model is chosen from the lists and loaded', async (entry) => {
      // Without the Review phase the journey needs the checks of an earlier review: the last one is resumed when it is of this model, otherwise the newest review of this model
      // that the page lists among the reviews of other models. The page offers them once it has read them from the server, a moment after the agents are ready, so the buttons are waited for.
      const named = target.modelName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const resume = page.getByRole('button', { name: /^Resume last review/ });
      const resumeEarlier = page.getByRole('button', { name: new RegExp(`^Resume the review of ${named}(?: · started|$)`) });
      if (!phases.has('review')) await waitFor(async () => (await resume.count()) > 0 || (await resumeEarlier.count()) > 0, { timeout: 30_000, every: 500, label: 'the buttons that resume a review' }).catch(() => undefined);
      const lastIsOfThisModel = (await resume.count()) > 0 && new RegExp(`Last review: ${named}(?: · started|\\s|$)`).test(await view.bodyText());
      if (!phases.has('review') && (lastIsOfThisModel || (await resumeEarlier.count()) > 0)) {
        await (lastIsOfThisModel ? resume : resumeEarlier.first()).click();
        await waitFor(async () => /Loaded:/.test(await view.bodyText()), { timeout: 150_000, every: 2_000, label: 'the last review to come back' });
        const numbers = await view.reviewNumbers();
        expect(numbers.assessed > 0, 'the last review of this model has results to improve on');
        entry.detail = `resumed the last review: ${numbers.assessed} of ${numbers.total} checks assessed`;
        entry.screenshot = await view.shot('02-review-resumed');
        loaded = true;
        return;
      }
      const result = await view.loadModel(target.workspaceName, target.modelName);
      if (!result.loaded) {
        const text = result.alerts.join(' | ');
        entry.screenshot = await view.shot('02-load-refused');
        const refusal = refusalIn(text);
        if (refusal) {
          world.state.refusal = refusal;
          throw Object.assign(new Error(`Fabric refused to read the model because ${refusal.cause}. The app said so: "${text.slice(0, 220)}"`), { blocked: true });
        }
        throw new Error(`The model did not load: ${text.slice(0, 260)}`);
      }
      const rows = await view.reviewRows();
      const sections = await page.locator('main section').filter({ has: page.locator('tbody tr') }).count();
      expect(rows.length === 61, `61 checks are listed without a Data Agent (found ${rows.length})`);
      entry.detail = `${rows.length} checks in ${sections} sections`;
      entry.screenshot = await view.shot('02-model-loaded');
      loaded = true;
    }, { fatal: true });
  } catch (error) {
    if (world.state.refusal) await capacityRefusedPath(world);
    throw error;
  }

  if (loaded && phases.has('review')) await reviewPhase(world);
  if (loaded && phases.has('improve')) await improvePhase(world);
  if (loaded && phases.has('evaluate')) await evaluatePhase(world);
  if (loaded && phases.has('approve')) await approvalPhase(world);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- the end
async function endOfJourney(world) {
  const { report, step, target, options, truth, calls, problems } = world;
  report.startPhase('9. The end');
  await step('The model in Fabric is what the journey left it as', async (entry) => {
    if (!world.state.before) { entry.detail = 'not compared: it could not be read before'; return; }
    const after = await truth.parts(target.workspaceId, target.modelId);
    const changed = truth.changedPaths(world.state.before, after);
    entry.detail = changed.length ? `${changed.length} parts differ: ${changed.slice(0, 4).join(', ')}` : 'byte-identical to what it was before';
    // An apply that was not restored leaves a model of someone's changed: the report says so first, and where the way back is.
    const left = target.writable && world.state.applied === true && world.state.restored !== true && world.state.kept !== true;
    if (left) report.note(`THE MODEL WAS LEFT CHANGED: the journey applied changes and stopped before the restore. ${world.state.beforeFolder ? `Its definition before the journey is kept in ${world.state.beforeFolder}. ` : ''}The app's own backup is in the memory of the rig, and goes when the rig stops.`);
    expect(!left, 'the changes of the apply were put back (the journey stopped before the restore, so the model is left as the apply made it)');
    if (world.state.kept) {
      expect(changed.length > 0, 'the model keeps the changes of the apply, as it was asked to (--keep-applied)');
      return;
    }
    expect(changed.length === 0, target.writable ? `the model equals the original again after the restore (these differ: ${changed.join(', ')})` : `a read-only journey left the model unchanged (these parts differ: ${changed.join(', ')})`);
  });
  await step('The browser had nothing uncaught to complain about', async (entry) => {
    const uncaught = problems.filter((problem) => problem.kind === 'uncaught error');
    entry.detail = `${problems.length} console messages, ${uncaught.length} uncaught`;
    expect(uncaught.length === 0, `no uncaught error in the page (${uncaught.map((problem) => problem.text).slice(0, 2).join(' | ')})`);
  });

  const byName = new Map();
  for (const call of calls) {
    const entry = byName.get(call.name) ?? { name: call.name, n: 0, failed: 0, ms: 0, slowest: 0 };
    entry.n += 1; entry.ms += call.ms; entry.slowest = Math.max(entry.slowest, call.ms); if (call.http >= 400) entry.failed += 1;
    byName.set(call.name, entry);
  }
  report.metric('Calls to the app', `${calls.length} (${calls.filter((call) => call.http >= 400).length} refused)`);
  const failedCalls = calls.filter((call) => call.http >= 400);
  for (const [name, group] of Object.entries(groupBy(failedCalls, (call) => `${call.name}: ${call.error || `HTTP ${call.http}`}`))) report.note(`${group.length} × ${name}`);
  report.note(`Calls by function: ${[...byName.values()].sort((a, b) => b.n - a.n).map((entry) => `${entry.name} ${entry.n}× (slowest ${Math.round(entry.slowest / 1000)} s${entry.failed ? `, ${entry.failed} refused` : ''})`).join('; ')}`);
  if (!options.deployed) report.notVerified('Run on the local rig, the journey does not cover the Rayfin host, the Fabric SQL database that keeps the results, the Microsoft sign-in page or the 250 s limit of the Functions host; run it with --url against the deployed app for those.');
}

// What the page does when Fabric refuses the model because of its capacity: it says so, and what to do. The refusal is a state of the environment and the
// page's answer to it is what is checked, so the Review, Improve and Evaluate steps that could not be run are not counted as failures of the app.
async function capacityRefusedPath(world) {
  const { page, view, report, step } = world;
  const { refusal } = world.state;
  report.startPhase('1b. Fabric refuses the model because of its capacity');
  await step(`The app says that ${refusal.cause}, and what to do about it, and offers nothing that would be refused again`, async (entry) => {
    const alerts = (await view.texts('[role="alert"]')).join(' | ');
    expect(refusal.says.test(alerts), `the alert says that ${refusal.cause}`);
    for (const advice of refusal.advice) expect(advice.test(alerts), `the alert says what to do (${advice})`);
    expect(await page.getByRole('button', { name: /^Run full checklist/ }).isDisabled(), '"Run full checklist" is off: no model was loaded');
    expect(!/timed out/i.test(await view.bodyText()), 'the page does not talk of a timeout');
    entry.detail = alerts.slice(0, 200);
    entry.screenshot = await view.shot('03-capacity-refused');
  });
  report.note(`The model could not be loaded because ${refusal.cause}: the Review, Improve and Evaluate steps were not run. Run the journey again when the capacity answers (--wait <minutes> waits for it), or on a copy of the model in a workspace on another Fabric capacity.`);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- Review
export async function reviewPhase(world) {
  const { page, view, report, step, target, options, state, out } = world;
  report.startPhase('2. Review: the checks');

  // What a person may choose before the checks run, when the journey is asked to: which kinds of check to leave out, how many steps to run at the same time, and whether the quick checks go on in one conversation.
  if (options.skip?.length || options.parallel || options.reuse !== undefined) {
    const wanted = [options.skip?.length ? `without the ${options.skip.join(' and ')} checks` : '', options.parallel ? `${options.parallel} steps at the same time` : '', options.reuse === undefined ? '' : options.reuse ? 'reusing conversations' : 'not reusing conversations'].filter(Boolean).join(', ');
    await step(`Choose what to run: ${wanted}`, async (entry) => {
      const before = (await view.reviewNumbers()).total;
      for (const kind of options.skip ?? []) {
        const box = page.getByRole('checkbox', { name: kind === 'nice' ? /^Nice to have/ : /^Important/ });
        await box.click();
        await waitFor(async () => !(await box.isChecked()) && await box.isEnabled(), { timeout: 60_000, label: `the ${kind} checks to be left out` });
      }
      if (options.parallel) {
        const choice = page.getByRole('combobox', { name: 'Steps at the same time' });
        await choice.selectOption(String(options.parallel));
        expect((await choice.inputValue()) === String(options.parallel), `the page runs ${options.parallel} steps at the same time`);
      }
      if (options.reuse !== undefined) {
        const box = page.getByRole('checkbox', { name: /^Reuse conversations/ });
        if ((await box.isChecked()) !== options.reuse) await box.click();
        expect((await box.isChecked()) === options.reuse, `the box "Reuse conversations" is ${options.reuse ? 'on' : 'off'}`);
      }
      const after = (await view.reviewNumbers()).total;
      entry.detail = `${before} checks before, ${after} to run${options.parallel ? `, ${options.parallel} steps at the same time` : ''}${options.reuse === undefined ? '' : options.reuse ? ', reusing conversations' : ', not reusing conversations'}`;
      expect(!options.skip?.length || after < before, `the checks that were left out are no longer part of the review (${before} before, ${after} now)`);
      report.metric('Review: checks to run', `${after} of ${before}`);
    }, { fatal: true });
  }

  await step('Run the whole checklist: the agents assess every check', async (entry) => {
    const started = Date.now();
    await page.getByRole('button', { name: /^Run full checklist/ }).click();
    const deadline = started + options.reviewMinutes * 60_000;
    let last = '';
    let changedAt = Date.now();
    let retries = 0;
    for (;;) {
      await sleep(15_000);
      // A read that fails because the browser was busy for a moment is tried again at the next turn; a wait that lasts an hour does not end on it.
      const numbers = await view.reviewNumbers().catch(() => undefined);
      if (!numbers) {
        expect(Date.now() - changedAt < 20 * 60_000, `progress: the page could not be read for 20 minutes (last state: ${last})`);
        continue;
      }
      const line = `${numbers.assessed}/${numbers.total} pass ${numbers.pass} warn ${numbers.warn} fail ${numbers.fail} n/a ${numbers.na} error ${numbers.error}`;
      if (line !== last) { last = line; changedAt = Date.now(); console.log(`    [${Math.round((Date.now() - started) / 1000)} s] ${line} — ${numbers.status.slice(0, 110)}`); }
      const idle = !numbers.running && await page.getByRole('button', { name: /^Run full checklist/ }).isEnabled({ timeout: 15_000 }).catch(() => false);
      if (idle && Date.now() - started > 20_000) {
        const retry = page.getByRole('button', { name: /^Retry failed checks/ });
        if (numbers.error > 0 && await retry.count() && retries < 2) {
          retries += 1;
          report.note(`${numbers.error} checks ended in an execution error; "Retry failed checks" was chosen (attempt ${retries}), as a person would.`);
          await retry.click();
          continue;
        }
        break;
      }
      expect(Date.now() < deadline, `the review to finish within ${options.reviewMinutes} minutes (last state: ${line})`);
      expect(Date.now() - changedAt < 20 * 60_000, `progress: nothing changed for 20 minutes (last state: ${line})`);
    }
    const numbers = await view.reviewNumbers();
    state.review = numbers;
    state.reviewRows = await view.reviewRows();
    // The verdict of every check, next to the report: two runs of the same model are compared check by check from these files.
    fs.writeFileSync(path.join(out, 'verdicts.json'), JSON.stringify(state.reviewRows.map((row) => ({ id: row.id, status: row.status, critical: Boolean(row.critical), headline: row.headline })), null, 1));
    entry.detail = `${numbers.assessed}/${numbers.total} assessed in ${Math.round((Date.now() - started) / 60000)} min: pass ${numbers.pass}, warn ${numbers.warn}, fail ${numbers.fail}, n/a ${numbers.na}, error ${numbers.error}${retries ? `, ${retries} retry` : ''}`;
    for (const [key, value] of Object.entries({ 'Review: checks assessed': `${numbers.assessed} of ${numbers.total}`, 'Review: pass / warn / fail / n/a / error': `${numbers.pass} / ${numbers.warn} / ${numbers.fail} / ${numbers.na} / ${numbers.error}`, 'Review: duration': `${Math.round((Date.now() - started) / 60000)} min`, 'Review: retries': retries })) report.metric(key, value);
    const atOnce = await page.getByRole('combobox', { name: 'Steps at the same time' }).inputValue().catch(() => undefined);
    if (atOnce) report.metric('Review: steps at the same time', atOnce);
    const reusing = await page.getByRole('checkbox', { name: /^Reuse conversations/ }).isChecked().catch(() => undefined);
    if (reusing !== undefined) report.metric('Review: reusing conversations', reusing ? 'yes' : 'no');
    report.metric('Review: duration in seconds', `${Math.round((Date.now() - started) / 1000)}`);
    // What the model deployment counted for the run, as the page says it under the status line (it adds the steps up): the one figure that compares two runs of the kit.
    const used = await page.getByText(/^The model deployment counted /).first().innerText({ timeout: 5_000 }).catch(() => undefined);
    if (used) {
      report.metric('Review: model deployment usage', used.replace(/^The model deployment counted /, '').replace(/ for this run\.$/, ''));
      const input = /([\d.]+)([KMB]?) input tokens/.exec(used);
      const times = { '': 1, K: 1_000, M: 1_000_000, B: 1_000_000_000 };
      if (input) report.metric('Review: input tokens (rounded)', `${Math.round(Number(input[1]) * times[input[2]])}`);
    }
    entry.screenshot = await view.fullShot('04-review-done');
    expect(numbers.assessed === numbers.total, `all ${numbers.total} checks are assessed (${numbers.assessed} are)`);
    expect(numbers.error === 0, `no check ended in an execution error (${numbers.error} did: ${state.reviewRows.filter((row) => row.status === 'error').map((row) => row.id).join(', ')})`);
  }, { fatal: true });

  await step('Every verdict says what it found', async (entry) => {
    const rows = state.reviewRows.filter((row) => ['pass', 'warn', 'fail', 'not_applicable'].includes(row.status));
    const silent = rows.filter((row) => !row.headline);
    entry.detail = `${rows.length} verdicts, ${silent.length} without a headline`;
    expect(rows.length === state.reviewRows.length, `every check has a verdict (${state.reviewRows.length - rows.length} have none)`);
    expect(silent.length === 0, `every verdict has a headline (missing: ${silent.map((row) => row.id).join(', ')})`);
  });

  // The server works the readiness out from the same findings the table shows, so the two have to agree: a showstopper that fails (and that nobody has marked done yet) is "Not ready yet", or "Almost ready" when the evaluation is good, and the score is then held at 79.
  await step('The readiness card agrees with the table: the showstoppers it lists, its verdict and its score', async (entry) => {
    const card = page.getByRole('region', { name: /^(Ready to enable|Can be enabled, with caveats|Almost ready|Not ready yet|Finish the review)$/ });
    expect((await card.count()) === 1, 'the Review page shows the readiness card once the checks have run');
    const title = (await card.getByRole('heading', { level: 2 }).innerText()).trim();
    const score = readScore(await card.getByText('Readiness score:').locator('xpath=..').innerText());
    expect(score, 'the card shows its score ("74 %", or "37 of 50" before an evaluation counts)');
    const listed = await card.getByRole('list', { name: 'Showstoppers' }).locator('li').evaluateAll((items) => items.map((item) => ({ id: item.getAttribute('data-item'), state: item.getAttribute('data-state') })));
    const showstoppers = state.reviewRows.filter((row) => row.critical && row.status !== 'not_applicable');
    expect(JSON.stringify(listed.map((item) => item.id).sort()) === JSON.stringify(showstoppers.map((row) => row.id).sort()), `the card lists the showstoppers of the table that apply (the table has ${showstoppers.map((row) => row.id).join(', ')}; the card lists ${listed.map((item) => item.id).join(', ')})`);
    const failing = showstoppers.filter((row) => row.status === 'fail').map((row) => row.id);
    const band = /\b(High|Medium|Low) confidence\b/.exec(await card.innerText())?.[1];
    if (failing.length) {
      expect(['Not ready yet', 'Almost ready'].includes(title) && score.points <= 79, `a showstopper fails (${failing.join(', ')}), so the card says "Not ready yet" or "Almost ready" with a score of 79 or less (it says "${title}", ${score.text})`);
      expect(band !== 'High', `a showstopper fails (${failing.join(', ')}), so the card does not call the score "High" (it says "${band}")`);
      expect(listed.filter((item) => item.state === 'failing').map((item) => item.id).sort().join() === failing.sort().join(), `the card marks the showstoppers that fail (${failing.join(', ')})`);
    } else {
      expect(!['Not ready yet', 'Almost ready'].includes(title), `no showstopper fails, so the card does not say "Not ready yet" or "Almost ready" (it says "${title}", ${score.text})`);
    }
    state.readiness = { title, score: score.points, failing };
    report.metric('Readiness after the review: verdict and score', `${title}, ${score.text}`);
    entry.detail = `${title}, ${score.text}; ${showstoppers.length} showstoppers apply, ${failing.length} fail${failing.length ? ` (${failing.join(', ')})` : ''}`;
  });
}
