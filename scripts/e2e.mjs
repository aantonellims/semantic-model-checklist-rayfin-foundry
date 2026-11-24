#!/usr/bin/env node
// End-to-end journey through the pages of the app, from the Review to Improve to Evaluate to the final approval for Copilot, on a semantic model you name, in a real browser:
//   node scripts/e2e.mjs --workspace "<workspace name>" --model "<semantic model name>"
// By default the app runs on this machine (scripts/e2e/rig.mjs): the real pages and functions, the real Foundry agents of a deployed environment, the real Fabric and
// Power BI services with your Azure CLI sign-in, and an in-memory database. It writes REPORT.md, report.json and screenshots to reports/e2e/<time>-<model>/, and exits 1
// when a step fails and 2 when the environment blocked the run (a capacity that refuses requests or is paused), which is not a failure of the app. Nothing is written to the model
// unless you also give --apply "<the model's exact name>" (then a backup is taken first and put back at the end; the approval phase changes the model's two Copilot settings and puts them back).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { exec, isMain, log, root, step } from './lib/cli.mjs';
import { createReport, clock } from './e2e/report.mjs';

export const USAGE = `Usage: node scripts/e2e.mjs --workspace "<workspace name>" --model "<semantic model name>" [options]

Where it runs
  (default)               the app on this machine: the real pages and functions, in-memory database, your Azure CLI sign-in
  --environment <name>    the deployment whose Foundry agents it uses (default: the only one recorded on this machine; with several, name one)
  --url <address>         an app that is already running instead: the deployed Rayfin app (needs --cdp), or a rig you started with node scripts/e2e/rig.mjs
  --cdp <address>         a running Edge or Chrome that is signed in to it, e.g. http://127.0.0.1:9333 (started with --remote-debugging-port=9333)
  --headed                show the browser while it runs (default: hidden)
  --no-build              do not build the functions and the pages first

What it does
  --phases <list>         review,improve,evaluate,approve (default: the first three). Improve works on the findings of a Review: without review it needs --url of a rig or an app that already holds one.
                          approve is the final approval for Copilot: it reads the readiness card, checks that nothing locks the approval (what is open is advice), turns the two Copilot settings on in the portal and puts them back, so it needs --apply
  --proposals <n>         findings the agent proposes a change for on the Improve page (default 3)
  --quick-wins            instead of --proposals: use the page's "Propose all quick wins" (the agent works through every quick win, as many at the same time as --parallel says, three at most); --quick-wins-minutes <n> limits the wait (default 90)
  --keep-questions        evaluate: run the questions that an earlier run left on this review instead of writing a new set (the same questions before and after a change to the model)
  --apply "<model name>"  also back up, apply, check, re-run and restore (Improve), and approve then put back the Copilot settings (Approve): writes to the model, so give its exact name (use a copy you own)
  --keep-applied          with --apply: leave the changes of the apply in the model instead of restoring the first backup (the backup stays in the app; use it on a copy you want to show improved)
  --account <user>        the account to choose when the Microsoft sign-in of the portal asks which one (Approve, with --cdp)
  --out <folder>          where the report goes (default reports/e2e/<time>-<model>)
  --review-minutes <n>    how long to wait for the Review (default 60); --evaluate-minutes <n> for Evaluate (default 45)
  --parallel <n>          review and improve: how many backend steps the page runs at the same time, 1 to 4 (default: what the browser kept); "Propose all quick wins" prepares that many proposals at the same time, three at most
  --skip <kinds>          review: leave these kinds of check out of the review before it runs: important, nice, or important,nice (the showstoppers always run)
  --reuse <on|off>        review: turn the "Reuse conversations" box on or off before the review runs (the quick checks of an agent go on in one conversation; steps that run at the same time each have a conversation of their own); default: what the browser kept
  --min-questions <n>     how many answerable questions the assistant must have written for Evaluate to count as working (default 20; a tiny model supports fewer)
  --wait <minutes>        start by waiting up to that long for the model's capacity to answer (local rig only; default: do not wait)

Exit code: 0 when every step passed, 1 when a step failed, 2 when the environment blocked the run (a capacity that refuses requests or is paused).
`;

const NUMBERS = { proposals: 3, 'review-minutes': 60, 'evaluate-minutes': 45, 'min-questions': 20, wait: 0, 'quick-wins-minutes': 90 };
const PHASES = ['review', 'improve', 'evaluate', 'approve'];
/** The kinds of check that a review can leave out: the showstoppers always run. */
const SKIPPABLE = ['important', 'nice'];
const DEFAULT_PHASES = ['review', 'improve', 'evaluate'];

export function parseE2eArgs(argv) {
  const options = { environment: undefined, phases: [...DEFAULT_PHASES], proposals: NUMBERS.proposals, reviewMinutes: NUMBERS['review-minutes'], evaluateMinutes: NUMBERS['evaluate-minutes'], minQuestions: NUMBERS['min-questions'], wait: NUMBERS.wait, quickWinsMinutes: NUMBERS['quick-wins-minutes'] };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag.startsWith('--')) throw new Error(`Unexpected argument "${flag}".\n${USAGE}`);
    const key = flag.slice(2);
    if (['headed', 'no-build', 'help', 'keep-applied', 'quick-wins', 'keep-questions'].includes(key)) { options[key.replace(/-(\w)/g, (_, letter) => letter.toUpperCase())] = true; continue; }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${key} needs a value.\n${USAGE}`);
    index += 1;
    if (key in NUMBERS) {
      const number = Number(value);
      if (!Number.isInteger(number) || number < 1) throw new Error(`--${key} must be a whole number of at least 1 (got "${value}").`);
      options[key.replace(/-(\w)/g, (_, letter) => letter.toUpperCase())] = number;
    } else if (key === 'parallel') {
      const number = Number(value);
      if (!Number.isInteger(number) || number < 1 || number > 4) throw new Error(`--parallel must be a whole number from 1 to 4 (got "${value}").`);
      options.parallel = number;
    } else if (key === 'reuse') {
      if (!['on', 'off'].includes(value)) throw new Error(`--reuse must be "on" or "off" (got "${value}").`);
      options.reuse = value === 'on';
    } else if (key === 'skip') {
      const kinds = value.split(',').map((entry) => entry.trim()).filter(Boolean);
      const unknown = kinds.filter((entry) => !SKIPPABLE.includes(entry));
      if (!kinds.length || unknown.length) throw new Error(`--skip takes a list of ${SKIPPABLE.join(', ')} (got "${value}"): the showstoppers always run.`);
      options.skip = SKIPPABLE.filter((kind) => kinds.includes(kind));
    } else if (key === 'phases') {
      const list = value.split(',').map((entry) => entry.trim()).filter(Boolean);
      const unknown = list.filter((entry) => !PHASES.includes(entry));
      if (!list.length || unknown.length) throw new Error(`--phases takes a list of ${PHASES.join(', ')} (got "${value}").`);
      options.phases = PHASES.filter((phase) => list.includes(phase));
    } else if (['workspace', 'model', 'environment', 'url', 'cdp', 'out', 'apply', 'account'].includes(key)) {
      options[key] = value;
    } else {
      throw new Error(`Unknown option --${key}.\n${USAGE}`);
    }
  }
  if (options.help) return options;
  if (!options.workspace || !options.model) throw new Error(`--workspace and --model are required.\n${USAGE}`);
  // A rig that was started by hand (node scripts/e2e/rig.mjs) has no sign-in to pass; only a deployed app needs a browser that is signed in to it.
  const local = options.url && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(options.url);
  if (options.url && !options.cdp && !local) throw new Error(`--url needs --cdp: the deployed app asks for a Microsoft sign-in that only a signed-in browser can pass.\n${USAGE}`);
  if (options.apply !== undefined && options.apply !== options.model) throw new Error(`--apply writes to the model, so it must repeat the model's exact name: --apply "${options.model}" (got "${options.apply}").`);
  if (options.apply !== undefined && !options.phases.includes('improve') && !options.phases.includes('approve')) throw new Error('--apply belongs to the improve and approve phases, which --phases leaves out.');
  if (options.keepApplied && (options.apply === undefined || !options.phases.includes('improve'))) throw new Error('--keep-applied belongs to the apply of the improve phase: it needs --apply "<the model\'s exact name>" and improve in --phases.');
  if (options.keepQuestions && !options.phases.includes('evaluate')) throw new Error('--keep-questions belongs to the evaluate phase, which --phases leaves out.');
  if ((options.skip !== undefined || options.reuse !== undefined) && !options.phases.includes('review')) throw new Error('--skip and --reuse belong to the review phase, which --phases leaves out.');
  if (options.parallel !== undefined && !options.phases.includes('review') && !options.phases.includes('improve')) throw new Error('--parallel belongs to the review and improve phases, which --phases leaves out.');
  // The approval turns the two Copilot settings of the model on and then puts them back: that is a write to the model, to be asked for as the apply of Improve is.
  if (options.phases.includes('approve') && options.apply === undefined) throw new Error(`--phases with approve needs --apply "${options.model}": the approval changes the model's two Copilot settings (and puts them back), so name the model again, and use a copy you own.`);
  // The plan of the Improve page and the sign-offs of the approval are made of the findings of a Review; a rig that starts with the journey has none to resume.
  if ((options.phases.includes('improve') || options.phases.includes('approve')) && !options.phases.includes('review') && !options.url) throw new Error('--phases with improve or approve and without review needs --url: they work on the findings of a Review, and the rig that starts with this command has none. Add review to --phases, or point --url at an app or a rig that already holds the Review of this model (node scripts/e2e/rig.mjs).');
  return options;
}

const slug = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'model';

function playwright() {
  const require = createRequire(path.join(root, 'package.json'));
  try {
    return require('playwright-core');
  } catch {
    throw new Error('The browser driver is not installed. Run: npm install --no-save playwright-core   (in the repository root; Microsoft Edge or Chrome must be installed)');
  }
}

async function main() {
  const options = parseE2eArgs(process.argv.slice(2));
  if (options.help) { console.log(USAGE); return; }
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
  const out = path.resolve(options.out ?? path.join(root, 'reports', 'e2e', `${stamp}-${slug(options.model)}`));
  fs.mkdirSync(out, { recursive: true });

  if (!options.url && !options.noBuild) {
    step('Building the functions and the pages');
    exec('npm', ['run', 'functions:build', '--prefix', 'rayfin-app'], { cwd: root });
    exec('npx', ['vite', 'build', '-c', 'vite.e2e.config.ts'], { cwd: path.join(root, 'rayfin-app', 'packages', 'frontend') });
  }

  const { startRig } = await import('./e2e/rig.mjs');
  const { resolveModel } = await import('./e2e/fabric.mjs');
  const { runJourney } = await import('./e2e/journey.mjs');
  const { workspaceId, modelId } = await resolveModel(options.workspace, options.model);
  const target = { workspaceName: options.workspace, modelName: options.model, workspaceId, modelId, writable: options.apply !== undefined };

  const rig = options.url ? undefined : await startRig({ environment: options.environment, modelWrites: target.writable ? 'enabled' : 'disabled' });
  const appUrl = options.url ?? rig.url;
  const { chromium } = playwright();
  let browser;
  let page;
  if (options.cdp) {
    browser = await chromium.connectOverCDP(options.cdp);
    const context = browser.contexts()[0] ?? await browser.newContext();
    page = context.pages().find((candidate) => candidate.url().startsWith(appUrl.replace(/\/$/, ''))) ?? await context.newPage();
    await page.setViewportSize({ width: 1536, height: 900 });
  } else {
    browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || 'msedge', headless: !options.headed });
    page = await (await browser.newContext({ viewport: { width: 1536, height: 900 }, acceptDownloads: true })).newPage();
  }

  const hosted = !!options.url && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(options.url);
  options.deployed = hosted;
  const report = createReport({
    title: `End-to-end journey: ${options.workspace} / ${options.model}`,
    onStep: (entry) => {
      if (entry.status === 'phase') log(`\n== ${entry.phase}`);
      else log(`  ${entry.status === 'pass' ? 'PASS' : entry.status === 'fail' ? 'FAIL' : entry.status === 'blocked' ? 'BLOCKED' : 'skip'}  ${entry.name} (${clock(entry.seconds)})${entry.status === 'fail' || entry.status === 'blocked' ? `\n        ${entry.error}` : entry.detail ? `\n        ${String(entry.detail).slice(0, 220)}` : ''}`);
    },
    target: `${options.workspace} / ${options.model} (${options.phases.join(', ')}${target.writable ? ', with apply and restore' : ', read-only'})`,
    mode: hosted ? `the deployed app at ${new URL(options.url).origin}` : options.url ? `a local rig that was already running at ${new URL(options.url).origin}` : `the local rig (${rig.environment} agents, in-memory database)`,
  });
  log(`Running the journey: ${report.target}\nReport: ${out}`);
  let crashed;
  try {
    await runJourney({ page, rig, report, target, options, appUrl, out });
  } catch (error) {
    if (!error?.reported) crashed = error;
    report.note(`The journey stopped early: ${error instanceof Error ? error.message : error}`);
  } finally {
    const totals = report.totals();
    fs.writeFileSync(path.join(out, 'REPORT.md'), report.toMarkdown());
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report.toJSON(), null, 2));
    const verdict = totals.failed ? `${totals.failed} of ${totals.total} steps FAILED${totals.blocked ? ` (and ${totals.blocked} blocked by the environment)` : ''}`
      : totals.blocked ? `Blocked by the environment, not failed (${totals.passed} steps passed before it)`
        : `All ${totals.passed} steps passed${totals.skipped ? ` (${totals.skipped} skipped)` : ''}`;
    log(`\n${verdict} in ${clock(totals.seconds)}. Report: ${path.join(out, 'REPORT.md')}`);
    await browser.close().catch(() => undefined);
    await rig?.close();
    process.exitCode = totals.failed || crashed ? 1 : totals.blocked ? 2 : 0;
  }
  if (crashed) throw crashed;
}

if (isMain(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
