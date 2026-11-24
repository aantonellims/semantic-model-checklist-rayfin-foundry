// The Improve phase of the journey (scripts/e2e/journey.mjs): the plan the Review leads to, the context the agent is told, the proposals it makes, the export for a pipeline,
// and, for a model you own and named with --apply, the apply with its backup, the check against Fabric, the re-run of the affected checks, and the restore.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, judgeRerun, sleep, waitFor } from './ui.mjs';

const require = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'rayfin-app', 'packages', 'functions', 'package.json'));

async function openImprove({ page, view }) {
  await view.tab('Improve').click();
  await waitFor(async () => /Improve the model/.test(await view.bodyText()), { timeout: 60_000, label: 'the Improve page' });
  await waitFor(async () => !/Loading the improvement plan/.test(await view.bodyText()), { timeout: 180_000, every: 2_000, label: 'the improvement plan to load' });
  await page.getByRole('heading', { name: 'Plan', exact: true }).waitFor({ timeout: 30_000 });
}

export async function improvePhase(world) {
  const { page, view, report, step, target, options, state, truth } = world;
  report.startPhase('3. Improve: plan, context, proposals, export' + (target.writable ? ', apply and restore' : ''));
  // The statuses before any change, for the comparison after the apply (the Review phase keeps them when it ran; otherwise the resumed review is read now).
  state.reviewRows ??= await view.reviewRows();
  // The proposals of "Propose all quick wins" follow the steps at the same time of the Review page, which the browser keeps: --parallel sets them here too (a journey that starts from the Improve page has not been through the Review page).
  if (options.parallel) await page.evaluate((steps) => localStorage.setItem('smc.review.parallel', String(steps)), options.parallel);

  await step('The Improve page opens with a plan, grouped by the sections of the Review', async (entry) => {
    await openImprove(world);
    const text = await view.bodyText();
    const reviewSections = await page.locator('main section').filter({ has: page.locator('tbody tr') }).evaluateAll((sections) => sections.map((section) => section.querySelector('h2')?.textContent?.trim() ?? ''));
    const groups = await page.getByRole('heading', { level: 3 }).evaluateAll((heads) => heads.map((head) => head.textContent?.replace(/\s*·\s*\d+\s*$/, '').trim() ?? ''));
    const planGroups = groups.filter((title) => reviewSections.some((section) => section && title.startsWith(section.replace(/\s*\(.*$/, ''))));
    const proposable = await page.getByRole('button', { name: /^(Propose|Propose again): / }).evaluateAll((list) => list.filter((button) => !button.disabled).length);
    // A review whose findings already have proposals (an earlier journey made them and nothing was applied since) offers to view them instead of asking for them.
    const proposed = await page.getByRole('button', { name: /^View the proposal for / }).count();
    state.improve = { proposable, planGroups: [...new Set(planGroups)] };
    entry.detail = `${proposable} findings the agent can work on${proposed ? `, ${proposed} with a proposal already` : ''}, in ${state.improve.planGroups.length} Review sections`;
    expect(/Plan/.test(text), 'the Plan step is shown');
    expect(proposable + proposed > 0, 'the plan has at least one finding the agent can propose a change for');
    expect(state.improve.planGroups.length > 0, 'the plan names the Review sections its findings belong to');
    entry.screenshot = await view.fullShot('05-improve-plan');
  }, { fatal: true });

  await step('"Suggest context from model": the agent reads the model and suggests what it is for, with evidence', async (entry) => {
    const open = page.getByRole('button', { name: /^Edit answers/ });
    if ((await open.getAttribute('aria-expanded')) === 'false') await open.click();
    // From nothing, so that the suggestion is offered as the draft and the text is the same on every run.
    await page.getByLabel(/What is the model for\?/).fill('');
    await page.getByRole('button', { name: /^Suggest context from model/ }).click();
    const card = page.getByRole('region', { name: 'Suggested business context' });
    await card.waitFor({ timeout: 6 * 60_000 });
    const text = await card.innerText();
    expect(/Model evidence/.test(text), 'the suggestion shows the evidence it rests on');
    const quotes = await card.locator('q').count();
    expect(quotes >= 1, `at least one quotation from the model (${quotes} shown)`);
    state.suggestedContext = (await card.locator('p.whitespace-pre-wrap').first().innerText()).trim();
    expect(state.suggestedContext.length >= 60, `a real description of the model (${state.suggestedContext.length} characters)`);
    entry.detail = `${state.suggestedContext.length} characters, ${quotes} quotations from the model`;
    entry.screenshot = await view.shot('06-context-suggested');
    await card.getByRole('button', { name: /^(Use suggestion as draft|Add suggestion to my context)/ }).click();
    const box = page.getByLabel(/What is the model for\?/);
    expect((await box.inputValue()).includes(state.suggestedContext.slice(0, 40)), 'the suggestion went into the text box');
    await page.getByRole('button', { name: 'Save answers' }).click();
    await waitFor(async () => (await page.getByRole('button', { name: 'Save answers' }).isDisabled()) && !(await page.getByRole('alert').count()), { timeout: 60_000, every: 500, label: 'the answers to be saved' });
  });

  await step('The saved context comes back from the server after leaving the page', async () => {
    await view.tab('Review').click();
    await view.tab('Improve').click();
    await waitFor(async () => /Tell the agent about your model/.test(await view.bodyText()), { timeout: 60_000, label: 'the form again' });
    const open = page.getByRole('button', { name: /^Edit answers/ });
    if ((await open.getAttribute('aria-expanded')) === 'false') await open.click();
    expect((await page.getByLabel(/What is the model for\?/).inputValue()).includes(state.suggestedContext.slice(0, 40)), 'the saved text is still there');
  });

  // The findings the agent is asked about: one for each Review section that has one, so that the kinds of fix differ.
  const asked = [];
  const classify = (cardText) => ({
    kind: /No change to the model was proposed/.test(cardText) ? 'no automatic fix' : /Draft/.test(cardText.slice(0, 80)) ? 'draft to paste' : /What this proposal changes/.test(cardText) ? 'change' : 'unknown',
    risk: (cardText.match(/\b(Safe|Needs review|Blocked)\b/) ?? [''])[0],
    grounded: /How this answers the check/.test(cardText),
  });
  if (options.quickWins) {
    await step('The agent works through all the quick wins, and every one ends with a proposal or the reason for none', async (entry) => {
      const began = Date.now();
      const all = page.getByRole('button', { name: /^Propose all quick wins/ });
      // A review that already has its proposals (an earlier journey made them and nothing was applied since) has none left to ask for: they are used as they are.
      if ((await all.count()) && await all.isEnabled()) {
        // The line above the button says how many proposals are prepared at the same time: "... 3 at a time ..." or "... one after another ...".
        const note = await page.getByText(/The agent can work through/).first().innerText();
        report.metric('Improve: proposals at the same time', /(\d+) at a time/.exec(note)?.[1] ?? '1');
        await all.click();
        const stop = page.getByRole('button', { name: /^Stop after (this one|the current ones)/ });
        await stop.waitFor({ timeout: 60_000 });
        await waitFor(async () => (await stop.count()) === 0, { timeout: options.quickWinsMinutes * 60_000, every: 10_000, label: 'the quick wins to be proposed' });
      } else {
        report.note('"Propose all quick wins" had nothing left to ask for: the proposals that were already made on this model were used.');
      }
      const cards = page.locator('article').filter({ has: page.getByRole('heading', { level: 4 }) });
      const count = await cards.count();
      for (let index = 0; index < count; index += 1) {
        const card = cards.nth(index);
        const title = (await card.getByRole('heading', { level: 4 }).first().innerText()).trim();
        const cardText = (await card.innerText()).replace(/\s+/g, ' ');
        asked.push({ title, group: '', seconds: 0, ...classify(cardText) });
      }
      const kinds = asked.reduce((total, proposal) => ({ ...total, [proposal.kind]: (total[proposal.kind] ?? 0) + 1 }), {});
      state.proposals = asked;
      entry.detail = `${asked.length} proposals in ${Math.round((Date.now() - began) / 60_000)} min: ${Object.entries(kinds).map(([kind, n]) => `${n} ${kind}`).join(', ')}`;
      report.metric('Improve: quick wins', entry.detail);
      expect(asked.length > 0, 'the quick wins produced proposals');
      expect(!asked.some((proposal) => proposal.kind === 'unknown'), `every proposal says what it changes or why nothing is proposed (unclear: ${asked.filter((proposal) => proposal.kind === 'unknown').map((proposal) => proposal.title.slice(0, 40)).join(' | ')})`);
      entry.screenshot = await view.fullShot('07-improve-quick-wins');
    });
  } else {
  await step(`The agent proposes a change for ${options.proposals} findings`, async (entry) => {
    const buttons = await page.getByRole('button', { name: /^Propose: / }).evaluateAll((list) => list.filter((button) => !button.disabled).map((button) => ({ label: button.getAttribute('aria-label') ?? '', group: button.closest('section')?.querySelector('h3')?.textContent?.replace(/\s*·\s*\d+\s*$/, '').trim() ?? '' })));
    const chosen = [];
    for (const button of buttons) if (chosen.length < options.proposals && !chosen.some((other) => other.group === button.group)) chosen.push(button);
    for (const button of buttons) if (chosen.length < options.proposals && !chosen.includes(button)) chosen.push(button);
    expect(chosen.length > 0, 'findings to ask about');
    const lines = [];
    for (const { label, group } of chosen) {
      const title = label.replace(/^Propose: /, '');
      const began = Date.now();
      await page.getByRole('button', { name: label, exact: true }).click();
      await page.getByRole('button', { name: `View the proposal for ${title}`, exact: true }).waitFor({ timeout: 8 * 60_000 });
      const seconds = Math.round((Date.now() - began) / 1000);
      const card = page.locator('article').filter({ has: page.getByRole('heading', { level: 4, name: title }) }).first();
      const cardText = (await card.innerText()).replace(/\s+/g, ' ');
      const { kind, risk, grounded } = classify(cardText);
      asked.push({ title, group, kind, risk, seconds, grounded });
      lines.push(`${title.slice(0, 48)}… (${group.replace(/\s*\(.*$/, '')}): ${kind}${risk ? `, ${risk}` : ''}, ${seconds} s`);
      expect(kind !== 'unknown', `the proposal for "${title.slice(0, 50)}" says what it changes, or why nothing is proposed (it says: ${cardText.slice(0, 160)})`);
    }
    state.proposals = asked;
    report.metric('Improve: proposals', asked.map((entry) => `${entry.kind}${entry.risk ? ` (${entry.risk})` : ''} ${entry.seconds}s`).join('; '));
    entry.detail = lines.join(' · ');
    entry.screenshot = await view.fullShot('07-improve-proposals');
  });
  }

  await step('Every proposal that changes the model shows the exact changes and how they answer the check', async (entry) => {
    const changing = asked.filter((proposal) => proposal.kind === 'change');
    if (!asked.length) { entry.status = 'skip'; entry.detail = 'no proposal was made'; return; }
    entry.detail = `${changing.length} proposals change the model, ${asked.length - changing.length} do not`;
    for (const proposal of changing) {
      const card = page.locator('article').filter({ has: page.getByRole('heading', { level: 4, name: proposal.title }) }).first();
      const toggle = card.getByRole('button', { name: /the exact changes/ });
      if (await toggle.count() && (await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
      expect(await card.getByRole('list', { name: 'Changes' }).count() === 1, `"${proposal.title.slice(0, 50)}" lists what it changes`);
      expect(proposal.grounded || /How this answers the check/.test(await card.innerText()), `"${proposal.title.slice(0, 50)}" says how it answers the check`);
    }
  });

  await step('Reports that use the model: the page reads them with your sign-in, lists the connected ones, and tells every change that needs review which of them it reaches', async (entry) => {
    const card = page.getByRole('region', { name: 'Reports that use this model' });
    if (!(await card.count())) {
      entry.status = 'skip';
      entry.detail = 'no proposal needs review, so the page does not ask about reports';
      return;
    }
    expect(/Reports that may be affected:/.test(await page.locator('article').filter({ hasText: 'Needs review' }).first().innerText()), 'a change that needs review says whether the reports were looked at');
    await card.getByRole('button', { name: /^(Check which reports use this model|Check the reports again)$/ }).click();
    await waitFor(async () => /\bRead [^\n]*: (no report in this workspace|\d+ reports? in this workspace)/.test(await card.innerText()) || (await card.getByRole('alert').count()) > 0, { timeout: 5 * 60_000, every: 2_000, label: 'the reports to be read' });
    const text = await card.innerText();
    expect(!(await card.getByRole('alert').count()), `the reports could be read (the page says: ${(await card.getByRole('alert').allInnerTexts()).join(' ').replace(/\s+/g, ' ').slice(0, 240)})`);
    expect(/What this does not see/.test(text), 'the card says what the reading does not see');
    const connected = Number((text.match(/: (\d+) reports? in this workspace/) ?? [])[1] ?? 0);
    const cards = page.locator('article').filter({ hasText: 'Needs review' });
    const reached = [];
    for (let index = 0, count = await cards.count(); index < count; index++) {
      const own = (await cards.nth(index).innerText()).replace(/\s+/g, ' ');
      const said = (own.match(/Reports that may be affected: (none found|the app cannot tell|\d+ reports? of \d+ connected reports?)/) ?? [])[1];
      expect(!!said, `a change that needs review says which reports it reaches (it says: ${own.slice(0, 160)})`);
      reached.push(said);
    }
    entry.detail = `${connected} report${connected === 1 ? '' : 's'} connected to the model; ${reached.length} change${reached.length === 1 ? '' : 's'} that need${reached.length === 1 ? 's' : ''} review: ${reached.join('; ')}`;
    report.metric('Improve: reports that use the model', `${connected} connected; ${reached.join('; ')}`);
    entry.screenshot = await view.shot('07b-improve-reports');
  });

  await step('Nothing was written to the model by proposing', async () => {
    if (!state.before) return;
    expect(truth.fingerprint(await truth.parts(target.workspaceId, target.modelId)) === state.beforeFingerprint, 'the model is byte-identical to what it was');
  });

  await step('Export for CI/CD: a ZIP with the proposed model folder, a patch and the scripts; the model is not written', async (entry) => {
    const selectedText = await page.getByText(/changes? selected:/).first().innerText().catch(() => '');
    if (!(await page.getByRole('button', { name: /Export for CI\/CD/ }).count()) || !/^[1-9]/.test(selectedText.trim())) {
      entry.status = 'skip';
      entry.detail = 'nothing is selected to export (no proposal was a safe change)';
      report.note('The proposals made on this model are all drafts, reviews or "no automatic fix": none is selected by itself, so there was nothing to export.');
      return;
    }
    const file = await view.saveDownload(() => page.getByRole('button', { name: /Export for CI\/CD/ }).click(), { timeout: 120_000 });
    const { unzipSync } = require('fflate');
    const files = unzipSync(new Uint8Array(file.bytes));
    const names = Object.keys(files);
    entry.detail = `${file.name}: ${names.length} files (${(file.bytes.length / 1024).toFixed(0)} KB)`;
    for (const wanted of ['change-set.json', 'README.md']) expect(names.some((name) => name.endsWith(wanted)), `the bundle has ${wanted}`);
    // The apply that follows takes the same selection, so the checks of these proposals are the ones the change is meant to improve (see judgeRerun).
    const changeSet = names.find((name) => name.endsWith('change-set.json'));
    try { state.targetedItems = JSON.parse(new TextDecoder().decode(files[changeSet])).changes.map((change) => change.itemId).filter(Boolean); } catch { state.targetedItems = undefined; }
    expect(names.some((name) => /\.SemanticModel\/definition\//.test(name)), 'the bundle has the proposed model folder');
    expect(names.some((name) => /apply-bundle\.(ps1|sh)$/.test(name)), 'the bundle has the apply scripts');
    await waitFor(async () => /Your export was downloaded/.test(await view.bodyText()), { timeout: 30_000, label: 'the page to say the export was downloaded' });
    entry.screenshot = await view.shot('08-exported');
  });

  if (!target.writable) {
    await step('The journey does not write to the model unless it was asked to (--apply)', async (entry) => {
      const offered = (await page.getByRole('button', { name: /^Back up and apply/ }).count()) > 0;
      if (offered) {
        // The app itself may write (its administrator turned that on, or this is a rig started with model writes): the journey simply does not use it.
        entry.status = 'skip';
        entry.detail = 'this app is allowed to write to models; the journey did not use it';
        return;
      }
      entry.detail = 'the page offers no "Back up and apply"';
      // Said in the Apply bar when a change is selected, and always in the disclosure that explains how a change is protected (closed until it is opened).
      const toggle = page.getByRole('button', { name: 'How your changes are protected' });
      if (await toggle.count() && (await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
      expect(/Only when your administrator turned it on|switched off for this deployment/i.test(await view.bodyText()), 'the page says that applying directly needs the administrator');
    });
    return;
  }
  await applyAndRestore(world, asked);
}

// ------------------------------------------------------------------------------------------------------------------------------ apply and restore
async function applyAndRestore(world, asked) {
  const { page, view, report, step, target, state, truth, options } = world;
  report.startPhase(options.keepApplied ? '4. Apply, check against Fabric, re-run (the changes are kept)' : '4. Apply, check against Fabric, re-run, restore');
  const selectedText = await page.getByText(/changes? selected:/).first().innerText().catch(() => '');
  if (!/^[1-9]/.test(selectedText.trim())) {
    report.skip('Back up and apply the safe changes', 'no proposal was a safe change, so none is selected');
    report.note('No safe change was proposed on this model, so the apply and the restore could not be tried here. Run the journey on a model whose findings have safe fixes (for example one without descriptions).');
    return;
  }
  const expectedChanges = Number((selectedText.match(/^(\d+)/) ?? [])[1] ?? 0);

  await step('The apply asks first: the model’s name must be typed, and nothing else confirms it', async () => {
    await page.getByRole('button', { name: /^Back up and apply/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ timeout: 15_000 });
    const confirm = dialog.getByRole('button', { name: /^Back up and apply/ });
    expect(await confirm.isDisabled(), 'the confirm button starts disabled');
    await page.keyboard.press('Enter');
    expect((await page.getByRole('dialog').count()) === 1 && (await confirm.isDisabled()), 'Enter does nothing');
    await dialog.getByRole('textbox').fill(target.modelName.toLowerCase() === target.modelName ? `${target.modelName}x` : target.modelName.toLowerCase());
    expect(await confirm.isDisabled(), 'a name that is not exact does not confirm');
    await dialog.getByRole('textbox').fill(target.modelName);
    await waitFor(async () => confirm.isEnabled(), { timeout: 10_000, label: 'the confirm button after the exact name' });
  });

  await step('Back up and apply: a backup is saved, the changes are written, and the model is read back and compared', async (entry) => {
    const began = Date.now();
    await page.getByRole('dialog').getByRole('button', { name: /^Back up and apply/ }).click();
    await waitFor(async () => (await page.getByRole('dialog').count()) === 0, { timeout: 60_000, label: 'the dialog to close' });
    await waitFor(async () => /The model was updated and checked|The changes were not applied|needs your attention|Checked: /.test(await view.bodyText()), { timeout: 10 * 60_000, every: 3_000, label: 'the end of the apply' });
    const text = await view.bodyText();
    entry.detail = (text.match(/Checked: [^\n]*/) ?? [''])[0].slice(0, 200) || (text.match(/The changes were not applied[^\n]*/) ?? [''])[0];
    entry.screenshot = await view.fullShot('09-applied');
    expect(/The model was updated and checked|The changes were applied and checked/.test(text), `the apply succeeded (the page says: ${(text.match(/This needs your attention[^\n]*|The changes were not applied[^\n]*/) ?? ['nothing recognisable'])[0]})`);
    expect(/Checked: \d+ changed file/.test(text), 'the page says what was checked');
    report.metric('Improve: apply', `${Math.round((Date.now() - began) / 1000)} s; ${entry.detail}`);
    state.applied = true;
  }, { fatal: true });

  await step('Fabric agrees: only what the proposals changed was changed, and the version of the model is new', async (entry) => {
    if (!state.before) { entry.detail = 'not compared: the definition could not be read before'; return; }
    const after = await truth.parts(target.workspaceId, target.modelId);
    const changed = truth.changedPaths(state.before, after);
    state.changedByApply = changed;
    entry.detail = `${changed.length} files changed: ${changed.slice(0, 6).join(', ')}`;
    expect(changed.length > 0, 'the model changed');
    expect(truth.fingerprint(after) !== state.beforeFingerprint, 'the version of the model is new');
    expect(changed.every((file) => /^definition\/|^Copilot\//.test(file)), `only model files changed (${changed.join(', ')})`);
    expect(changed.length <= expectedChanges * 6, `the number of changed files is in proportion to the ${expectedChanges} changes`);
  });

  await step('Backups: the model as it was is kept, marked as the first backup, and the change log has the apply', async (entry) => {
    const text = await view.bodyText();
    expect(/First backup/.test(text), 'a "First backup" mark');
    expect(/Before applying \d+ proposal/.test(text), 'the backup is named after the apply');
    expect(/Applied \d+ proposal/.test(text), 'the change log has the apply');
    entry.detail = (text.match(/Before applying[^\n]*/) ?? [''])[0].slice(0, 120);
  });

  await step('Re-run the affected checks: the verdicts after the change are not worse than before', async (entry) => {
    const before = Object.fromEntries(state.reviewRows.map((row) => [row.id, row.status]));
    await page.getByRole('button', { name: /Re-run the affected checks/ }).click();
    await waitFor(async () => (await view.tab('Review').getAttribute('aria-selected')) === 'true' || (await page.getByRole('button', { name: /^Run full checklist/ }).count()) > 0, { timeout: 30_000, label: 'the Review page' }).catch(() => undefined);
    await view.tab('Review').click();
    await sleep(5_000);
    await waitFor(async () => {
      const numbers = await view.reviewNumbers();
      return !numbers.running && await page.getByRole('button', { name: /^Run full checklist/ }).isEnabled();
    }, { timeout: 20 * 60_000, every: 10_000, label: 'the re-run to finish' });
    const after = await view.reviewRows();
    const numbersAfter = await view.reviewNumbers();
    const judged = judgeRerun({ before, after, targeted: state.targetedItems });
    const say = (moves) => moves.map((entry) => `${entry.id} ${entry.from}→${entry.to}`);
    state.rerun = { changed: say(judged.changed), worse: judged.worse.map((entry) => entry.id), better: judged.better.map((entry) => entry.id), drifted: judged.drifted.map((entry) => entry.id) };
    entry.detail = `all ${numbersAfter.assessed} of ${numbersAfter.total} checks are assessed again; ${judged.changed.length} verdicts changed (${judged.better.length} better, ${judged.worse.length} worse)${judged.changed.length ? `: ${say(judged.changed).slice(0, 8).join(', ')}` : ''}`;
    report.metric('Improve: verdicts after the change', `${judged.better.length} better, ${judged.worse.length} worse${judged.drifted.length ? ` (${judged.drifted.length} of them not targeted by the change)` : ''}, ${judged.changed.length - judged.better.length - judged.worse.length} other`);
    if (judged.drifted.length) report.note(`The re-run also ran checks that the change did not target, and ${judged.drifted.length} of them moved one step the other way (${say(judged.drifted).join(', ')}): borderline checks do that between two runs of a model that was not touched, so it is not counted against the change. The targets were ${state.targetedItems.join(', ')}.`);
    state.reviewRows = after;
    expect(numbersAfter.assessed === numbersAfter.total, `every check is assessed again after the re-run (${numbersAfter.assessed} of ${numbersAfter.total})`);
    expect(numbersAfter.error === 0, `no check ended in an execution error in the re-run (${numbersAfter.error} did)`);
    expect(!judged.regressed.length, `no check got worse that the change was meant to improve, and none fell two steps (worse: ${say(judged.regressed).join(', ')})`);
    entry.screenshot = await view.fullShot('10-review-after-apply');
  });

  if (options.keepApplied) {
    report.skip('Restore the first backup', 'the journey was asked to keep the applied changes (--keep-applied)');
    report.note('THE APPLIED CHANGES WERE KEPT (--keep-applied): the model is the improved one. The first backup is in the app (Improve page, Backups) and restores it.');
    state.kept = true;
    return;
  }

  await step('Restore the first backup: the name is typed, the model is put back, read back and compared', async (entry) => {
    await view.tab('Improve').click();
    await waitFor(async () => /Backups/.test(await view.bodyText()), { timeout: 60_000, label: 'the Improve page' });
    await page.getByRole('button', { name: /^Dismiss/ }).first().click().catch(() => undefined);
    const first = page.getByRole('button', { name: /^Restore this backup: / });
    await first.last().click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ timeout: 15_000 });
    await dialog.getByRole('textbox').fill(target.modelName);
    await dialog.getByRole('button', { name: 'Restore this backup' }).click();
    await waitFor(async () => /The model was restored from the backup and checked|The restore did not finish|needs your attention|The backup was restored and checked/.test(await view.bodyText()), { timeout: 10 * 60_000, every: 3_000, label: 'the end of the restore' });
    expect(/The model was restored from the backup and checked|The backup was restored and checked/.test(await view.bodyText()), 'the restore succeeded');
    entry.screenshot = await view.shot('11-restored');
    if (state.before) {
      const after = await truth.parts(target.workspaceId, target.modelId);
      expect(truth.fingerprint(after) === state.beforeFingerprint, 'the model equals the original again, byte for byte');
      entry.detail = 'byte-identical to the original';
    }
    state.restored = true;
  });
}
