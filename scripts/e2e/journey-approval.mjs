// The Approve phase of the journey (scripts/e2e/journey.mjs): "Final approval – Copilot readiness", the last section of the Review page. It starts from the findings of the Review, reads the readiness card, checks that nothing locks the approval
// (a showstopper that fails, a check without a result and an evaluation that is missing, old or low are advice next to it, never a lock), and then does what the page asks of a person. The real Fabric portal (scripts/e2e/portal.mjs) is where the settings
// are turned on and the witness of whether Power BI did what the app asked, since the app cannot read them back. The settings are read before and put back at the end: nothing is left approved.
import path from 'node:path';
import { expect, readScore, sleep, waitFor } from './ui.mjs';
import { openSettings, settingsPageUrl, waitForSettingsPage, SETTING_KEYS } from './portal.mjs';

const APPROVED = 'Approved for Copilot';
const MCP = "Copilot and Microsoft's MCP tools";
const REQUESTED = 'Requested via API – verify in model settings';
const LABELS = { approvedForCopilot: APPROVED, copilotMcpAccess: MCP };
const describe = (settings) => SETTING_KEYS.map((key) => `${LABELS[key]} ${settings[key] ? 'on' : 'off'}`).join(', ');
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const VERDICTS = ['Ready to enable', 'Can be enabled, with caveats', 'Almost ready', 'Not ready yet', 'Finish the review'];
/** What the panel says when there is nothing to warn about: every check has a result and no showstopper fails (or the person marked it done). */
const READY_TEXT = 'Every check has a result and no showstopper fails.';
/** What the panel says instead when something is worth knowing: it lists it and says at once that it stops nothing. */
const ADVICE_TEXT = 'Worth knowing before you approve (none of this stops you; enabling the model is your decision):';

/** The Final approval panel of the Review page and its parts, in the roles and names a person sees. */
function approvalParts(page) {
  const panel = page.getByRole('region', { name: /^Final approval/ });
  const card = (title) => panel.getByRole('region', { name: title, exact: true });
  return {
    panel, card,
    buttons: {
      approved: card(APPROVED).getByRole('button', { name: 'I enabled this setting' }),
      apply: card(MCP).getByRole('button', { name: 'Apply automatically (experimental)' }),
      mcpAttest: card(MCP).getByRole('button', { name: 'I enabled this setting' }),
    },
  };
}

/** The readiness card of the Review page: its verdict, its score and the showstoppers with what each one is doing, in the words a person reads. */
async function readiness(page) {
  const card = page.getByRole('region', { name: new RegExp(`^(${VERDICTS.join('|')})$`) });
  if (!(await card.count())) return undefined;
  const title = (await card.getByRole('heading', { level: 2 }).innerText()).trim();
  const shown = readScore(await card.getByText('Readiness score:').locator('xpath=..').innerText());
  const score = shown?.points ?? NaN;
  const scoreText = shown?.text ?? 'no score';
  const showstoppers = await card.getByRole('list', { name: 'Showstoppers' }).locator('li').evaluateAll((items) => items.map((item) => ({
    state: item.getAttribute('data-state'), id: item.getAttribute('data-item') ?? '', text: item.innerText.replace(/\s+/g, ' ').trim(),
  }))).catch(() => []);
  return { card, title, score, scoreText, showstoppers, failing: showstoppers.filter((entry) => entry.state === 'failing').map((entry) => entry.id) };
}

/** "Remediation: 3 of 40 actionable items marked done", as numbers. */
async function remediation(page) {
  const text = await page.getByRole('region', { name: 'Remediation', exact: true }).innerText().catch(() => '');
  const match = /Remediation: (\d+) of (\d+) actionable items marked done/.exec(text);
  return match ? { done: Number(match[1]), actionable: Number(match[2]) } : undefined;
}

/** The boxes "Mark <id> done" that can still be ticked, and how many are waiting to be saved. */
const unsigned = (page) => page.evaluate(() => [...document.querySelectorAll('input[type="checkbox"][aria-label^="Mark "][aria-label$=" done"]')]
  .filter((box) => !box.disabled && !box.checked).map((box) => box.getAttribute('aria-label').slice(5, -5)));
const saving = (page) => page.locator('input[type="checkbox"][aria-label^="Mark "][aria-busy="true"]').count();

export async function approvalPhase(world) {
  const { page, view, report, step, target, options, state, out, appUrl } = world;
  report.startPhase('6. Approve: the final approval for Copilot');
  const { panel, card, buttons } = approvalParts(page);
  const allOn = async () => (await Promise.all(Object.values(buttons).map((button) => button.isEnabled()))).every(Boolean);
  const portal = !!options.cdp;
  const shotsDir = path.join(out, 'screenshots');

  // The portal opens in a tab of the same browser; the app's own tab is brought back when the visit is over, so that it never runs in the background for long.
  const inPortal = async (work) => {
    const settings = await openSettings(page.context(), target, { account: options.account });
    try {
      return await work(settings, (name) => settings.shot(path.join(shotsDir, `${name}.png`)).then((taken) => (taken ? `screenshots/${name}.png` : undefined)));
    } finally {
      await settings.close();
      await page.bringToFront().catch(() => undefined);
    }
  };

  /** Chooses a button, reads what the dialog says, and either confirms (waiting for the answer) or cancels. Resolves with what the dialog said. */
  const decide = async (button, title, { confirm = true, timeout = 60_000 } = {}) => {
    await button.click();
    const dialog = page.getByRole('dialog', { name: title, exact: true });
    await dialog.waitFor({ timeout: 15_000 });
    const said = await dialog.innerText();
    if (!confirm) {
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await waitFor(async () => (await page.getByRole('dialog').count()) === 0, { timeout: 15_000, every: 300, label: 'the dialog to close' });
      return said;
    }
    await dialog.getByRole('button', { name: 'Confirm' }).click();
    await waitFor(async () => (await page.getByRole('dialog').count()) === 0 || (await dialog.getByRole('alert').count()) > 0, { timeout, every: 500, label: 'the answer to the confirmation' });
    if (await dialog.getByRole('alert').count()) {
      const refusal = (await dialog.getByRole('alert').innerText()).replace(/\s+/g, ' ');
      await dialog.getByRole('button', { name: 'Cancel' }).click().catch(() => undefined);
      throw new Error(`the app answered: "${refusal.slice(0, 260)}"`);
    }
    return said;
  };

  try {
    // ------------------------------------------------------------------------------------------------------------------------------------------- the readiness and the gates
    await step('The readiness card says whether the model can be enabled: its verdict, its score and each showstopper', async (entry) => {
      await view.tab('Review').click();
      await panel.waitFor({ timeout: 60_000 });
      const found = await readiness(page);
      expect(found, `the Review page shows the readiness card (${VERDICTS.join(', ')})`);
      expect(Number.isFinite(found.score) && found.score >= 0 && found.score <= 100, `the card shows a score ("74.3 %", or "37.5 of 50" before an evaluation counts; it shows ${found.scoreText})`);
      expect(found.showstoppers.length > 0, 'the card lists the showstoppers, each with what it is doing');
      expect(!['Not ready yet', 'Almost ready'].includes(found.title) || found.score <= 79, `a score is held at 79 or less while a showstopper stops the approval (the card says ${found.scoreText} with "${found.title}")`);
      await found.card.scrollIntoViewIfNeeded();
      report.metric('Readiness: verdict and score', `${found.title}, ${found.scoreText}`);
      report.metric('Readiness: showstoppers', found.showstoppers.map((item) => `${item.id} ${item.state}`).join(', '));
      entry.detail = `${found.title}, ${found.scoreText}; showstoppers: ${found.showstoppers.map((item) => `${item.id} ${item.state}`).join(', ')}`;
      entry.screenshot = await view.shot('59-readiness');
    }, { fatal: true });

    // Enabling a model for Copilot is the owner's decision: what is open is advice, never a lock, so the three buttons are on as soon as the person is signed in.
    await step('Final approval is never locked: a showstopper that fails or a check without a result is advice next to it, and the three buttons are on', async (entry) => {
      await panel.scrollIntoViewIfNeeded();
      const counts = await remediation(page);
      const found = await readiness(page);
      expect(counts && counts.actionable > 0, 'the Review has items that need action (the Remediation summary says how many)');
      await waitFor(allOn, { timeout: 30_000, every: 500, label: 'the three buttons to be on' });
      const text = (await panel.innerText()).replace(/\s+/g, ' ');
      if (text.includes(READY_TEXT)) {
        expect(!found.failing.length, `the panel says that no showstopper fails, and the card agrees (it lists ${found.failing.join(', ') || 'none'})`);
        entry.detail = `nothing to warn about (${found.title}, ${found.scoreText}), whatever the ${counts.actionable - counts.done} items that are not marked done; the three buttons are on`;
        entry.screenshot = await view.shot('60-approval-open');
        return;
      }
      expect(text.includes(ADVICE_TEXT), `the panel lists what is worth knowing and says that none of it stops the approval (it says: ${text.slice(0, 260)})`);
      for (const id of found.failing) expect(text.includes(id), `the panel names the showstopper that fails, ${id} (it says: ${text.slice(0, 260)})`);
      if (found.failing.length) expect(new RegExp(`${found.failing.length} showstoppers? still fails?`).test(text), `the panel counts the ${found.failing.length} showstoppers that fail (it says: ${text.slice(0, 260)})`);
      entry.detail = `${found.failing.length} showstoppers fail (${found.failing.join(', ') || 'none'}); the panel says what is worth knowing and the three buttons are on`;
      entry.screenshot = await view.shot('60-approval-open');
    }, { fatal: true });

    // A restore puts the model back and, with it, leaves the checks that the change was about to be run again: the panel says "must be re-run" and a person chooses Retry failed checks.
    await step('A check that must be run again (the restore leaves it so) is run again with Retry failed checks, as the panel says', async (entry) => {
      // The page counts a check that a change made out of date apart from one that could not run ("to run again"): Retry failed checks runs both.
      const waiting = (numbers) => (numbers.error || 0) + (numbers.again || 0);
      const before = await view.reviewNumbers();
      if (!waiting(before)) { entry.detail = 'no check is waiting for a re-run'; return; }
      expect(/must be re-run|could not finish: run (it|them) again|run again/.test(await panel.innerText()), 'the panel says that the checks must be run again');
      const began = Date.now();
      await page.getByRole('button', { name: /^Retry failed checks/ }).click();
      let numbers = before;
      await waitFor(async () => {
        numbers = await view.reviewNumbers();
        if (waiting(numbers) === 0 && !numbers.running) return true;
        expect(numbers.running || Date.now() - began < 60_000, `the re-run left ${waiting(numbers)} checks without a result (the page says: ${(numbers.alerts || numbers.status).slice(0, 200)})`);
        return false;
      }, { timeout: 15 * 60_000, every: 5_000, label: 'the re-run to finish' });
      expect(numbers.assessed === numbers.total, `all ${numbers.total} checks have a result again (${numbers.assessed} have)`);
      entry.detail = `${waiting(before)} check${waiting(before) === 1 ? '' : 's'} re-run in ${Math.round((Date.now() - began) / 1000)} s: ${numbers.assessed}/${numbers.total} assessed, pass ${numbers.pass}, warn ${numbers.warn}, fail ${numbers.fail}, n/a ${numbers.na}`;
      report.metric('Approval: checks re-run before the approval', waiting(before));
    });

    // The approval does not wait for 100 %, nor for anything else: marking the showstoppers that fail as done is the reviewer's own record that clears the advice about them, and every other item that needs action can stay open.
    await step('Marking the showstoppers that fail as done records the sign-off and clears the advice about them: the other items that need action stay open', async (entry) => {
      const before = await readiness(page);
      const countsBefore = await remediation(page);
      const began = Date.now();
      for (const id of before.failing) {
        await page.getByLabel(`Mark ${id} done`, { exact: true }).click();
        await sleep(120);
      }
      await waitFor(async () => (await saving(page)) === 0, { timeout: 4 * 60_000, every: 1_000, label: 'the sign-offs to be saved' });
      await waitFor(async () => !/showstoppers? still fails?/.test(await panel.innerText()), { timeout: 60_000, every: 500, label: 'the panel to stop listing a showstopper that fails' });
      const after = await remediation(page);
      const found = await readiness(page);
      expect(after.done === countsBefore.done + before.failing.length, `only the ${before.failing.length} showstoppers were marked done (the summary says ${countsBefore.done} then ${after.done} of ${after.actionable})`);
      if (after.actionable > after.done) expect(await panel.getByRole('heading', { name: 'Final approval – Copilot readiness' }).count() === 1, 'the panel is open although other items still need action');
      expect(['Can be enabled, with caveats', 'Ready to enable'].includes(found.title), `the card says that the model can be enabled (it says "${found.title}")`);
      expect(!found.failing.length, 'the card lists no showstopper that fails any more');
      state.signoffs = after;
      report.metric('Approval: items marked done, of those that need action', `${after.done} of ${after.actionable} (only showstoppers: ${before.failing.join(', ') || 'none had to be'})`);
      report.metric('Readiness after the showstoppers were cleared', `${found.title}, ${found.scoreText}`);
      entry.detail = `${before.failing.length} showstoppers marked done in ${Math.round((Date.now() - began) / 1000)} s; ${after.done} of ${after.actionable} items are done and the panel is open; the card says "${found.title}", ${found.scoreText}`;
      await panel.scrollIntoViewIfNeeded();
      entry.screenshot = await view.shot('61-approval-open');
    }, { fatal: true });

    await step('A showstopper that still fails and was marked done is listed as a caution, and the approval stays open', async (entry) => {
      const caution = panel.getByText(/marked done, but their latest automated check still reports a problem/);
      if (!(await caution.count())) { entry.detail = 'no showstopper that is marked done still shows a problem'; return; }
      const listed = await panel.locator('li').filter({ hasText: /\((warn|fail|manual)\)/ }).count();
      expect(/this does not stop you/.test(await caution.first().innerText()), 'the caution says that it does not stop the approval');
      expect(await allOn(), 'the buttons stay on: the caution is advice');
      entry.detail = `${listed} showstoppers listed with the caution that their latest check still reports a problem`;
    });

    await step('The evaluation of the model is shown next to the approval as advice, never as a gate: the approval stays open when it is missing, old or low', async (entry) => {
      const gate = panel.locator('[data-evaluation]');
      expect(await gate.count() === 1, 'the panel shows the evaluation of the model');
      const kind = await gate.getAttribute('data-evaluation');
      const said = (await gate.innerText()).replace(/\s+/g, ' ');
      report.metric('Approval: evaluation gate', `${kind} — ${said.slice(0, 120)}`);
      if (kind === 'ok') {
        expect(await gate.getByRole('button', { name: 'I accept this evaluation result' }).count() === 0, 'a good evaluation asks for no acceptance');
        entry.detail = `ok: ${said.slice(0, 140)}`;
      } else if (/You accepted this evaluation result\./.test(said) && !(await gate.getByRole('button', { name: 'I accept this evaluation result' }).count())) {
        // A review that an earlier run of the journey already took to the approval keeps that acceptance (the records are append-only): there is nothing left to accept.
        entry.detail = `${kind}: already accepted by an earlier run on this review (${said.slice(0, 120)})`;
      } else if (!(await gate.getByRole('button', { name: 'I accept this evaluation result' }).count())) {
        // The server no longer asks for an acceptance (the approval never waits for the evaluation): the evaluation is advice, there is nothing to accept and nothing locked.
        expect(await allOn(), `the buttons are on although the evaluation is ${kind}: the evaluation is advice`);
        if (/accept this result/i.test(said)) report.note(`The evaluation panel says "${said.match(/[^.]*accept this result[^.]*\./i)?.[0].trim()}" but offers nothing to accept: the approval never waits for the evaluation, so the sentence has no button to go with.`);
        entry.detail = `${kind}: shown as advice, nothing to accept, the buttons are on (${said.slice(0, 120)})`;
      } else {
        expect(await allOn(), `the buttons are on although the evaluation is ${kind}: accepting it is a record, not a key`);
        await gate.getByRole('button', { name: 'I accept this evaluation result' }).click();
        await waitFor(async () => /You accepted this evaluation result\./.test(await gate.innerText()), { timeout: 60_000, every: 500, label: 'the acceptance to be recorded' });
        entry.detail = `${kind}: accepted (${said.slice(0, 120)})`;
      }
      await waitFor(allOn, { timeout: 30_000, every: 500, label: 'the three buttons to be on' });
    }, { fatal: true });

    await step('Cancelling the confirmation records nothing', async (entry) => {
      const before = (await card(APPROVED).innerText()).replace(/\s+/g, ' ');
      const said = await decide(buttons.approved, `Confirm: ${APPROVED}`, { confirm: false });
      expect(/does not change the setting and cannot check it/.test(said), `the dialog says the app only records what the person did (it says: ${said.replace(/\s+/g, ' ').slice(0, 200)})`);
      expect(new RegExp(`in the settings of "${escapeRegExp(target.modelName)}"`).test(said), 'the dialog names the model');
      expect((await card(APPROVED).innerText()).replace(/\s+/g, ' ') === before, `after Cancel the card is as it was (it said: ${before.slice(-120)})`);
      entry.detail = `the dialog named the model and said that the app cannot check the setting; Cancel left the card as it was ("${before.match(/Not requested yet|Confirmed manually by[^S]*/)?.[0].trim() ?? before.slice(-40)}")`;
    });

    // ------------------------------------------------------------------------------------------------------------------------------------------- the settings
    if (!portal) {
      report.skip('Apply automatically, and I enabled this setting', 'needs --cdp: the settings can only be read, changed and put back in the portal, in a browser signed in to it');
      report.notVerified('The two Copilot settings were not touched: this run has no browser signed in to the Fabric portal (--cdp), the only place to read them back and put them back.');
      return;
    }

    state.copilotBefore = undefined;
    await step('The portal shows the two settings of the model as they are before the approval', async (entry) => {
      await inPortal(async (settings, shot) => {
        state.copilotBefore = await settings.read();
        entry.screenshot = await shot('62-portal-settings-before');
      });
      entry.detail = describe(state.copilotBefore);
      report.metric('Copilot settings in the portal, before', describe(state.copilotBefore));
    }, { fatal: true });

    await step(`"${MCP}" is turned off in the portal, so that the request of the app has something to change`, async (entry) => {
      const after = await inPortal((settings) => settings.set('copilotMcpAccess', false));
      expect(after.copilotMcpAccess === false, `the portal shows "${MCP}" off after Apply (it shows ${describe(after)})`);
      entry.detail = describe(after);
    }, { fatal: true });

    // The automatic request is the app's own claim about Power BI, so the portal decides whether it was true. Power BI accepts it from some sign-ins and refuses it from others (an app's own sign-in, HTTP 401):
    // either answer is fine for the app as long as it says what happened and nothing more, and the setting in the portal is what it said.
    await step('Apply automatically asks Power BI, and the app says what happened: "requested" (not "verified"), or why it failed', async (entry) => {
      await page.bringToFront();
      const said = await decide(buttons.apply, 'Confirm: Apply automatically (experimental)', { timeout: 180_000 });
      expect(/undocumented Power BI endpoint/.test(said) && /not verified/.test(said), 'the dialog warns that the endpoint is undocumented and that the result is recorded as requested, not verified');
      const text = (await card(MCP).innerText()).replace(/\s+/g, ' ');
      if (text.includes(REQUESTED)) {
        expect(/State: requested · Method: API/.test(text), `the card shows the state and the method (${text.slice(-120)})`);
        state.mcpRoute = 'requested';
        entry.detail = 'requested via API';
      } else {
        expect(/State: failed · Method: API/.test(text), `the card says "${REQUESTED}" or that the request failed (it says: ${text.slice(-240)})`);
        expect(/manual/i.test(text), `the card says what to do instead (${text.slice(-240)})`);
        // A 401 on the write is the app's sign-in being refused, not the person lacking permissions: the text must not send them to ask for any.
        if (/\(HTTP 401\)/.test(text)) expect(/does not accept this request from the app/.test(text) && !/needs write access to the model and consent/.test(text), `a 401 is explained as the app's sign-in being refused, not as missing permissions (the card says: ${text.slice(-300)})`);
        state.mcpRoute = 'failed';
        const why = (text.split('Open model settings to verify')[1] ?? text).split(' State:')[0].trim().slice(0, 260);
        entry.detail = `failed, and the card says so: ${why}`;
        report.note(`"Apply automatically" for "${MCP}" was refused by Power BI, and the app recorded it as failed and pointed to the manual steps (${why}). The portal showed the setting unchanged, as the next step checks; the manual route was used for that setting.`);
        report.notVerified(`That "Apply automatically" turns "${MCP}" on was not verified: Power BI refused the request of the app. It is an undocumented endpoint that the portal's own sign-in is allowed to call; replaying it with the Azure CLI's token turned the setting on, with the token of the app's registration it answered 401.`);
      }
      entry.screenshot = await view.shot('63-approval-automatic-request');
    });

    await step(`The portal agrees with the app about the automatic request: "${MCP}" is on if it was requested, and still off if it failed`, async (entry) => {
      const after = await inPortal(async (settings, shot) => {
        const now = await settings.read();
        entry.screenshot = await shot('64-portal-after-request');
        return now;
      });
      if (state.mcpRoute === 'requested') expect(after.copilotMcpAccess === true, `the app said it asked Power BI to turn "${MCP}" on; the portal still shows it off (${describe(after)})`);
      else expect(after.copilotMcpAccess === false, `the app said that the request failed; the portal shows "${MCP}" on (${describe(after)})`);
      entry.detail = describe(after);
    });

    await step(`When the automatic request failed, the manual steps work: "${MCP}" is turned on in the portal and "I enabled this setting" records it`, async (entry) => {
      if (state.mcpRoute !== 'failed') { entry.detail = 'not needed: the automatic request was accepted'; return; }
      const after = await inPortal((settings) => settings.set('copilotMcpAccess', true));
      expect(after.copilotMcpAccess === true, `the portal shows "${MCP}" on after Apply (it shows ${describe(after)})`);
      await decide(buttons.mcpAttest, `Confirm: ${MCP}`);
      const text = (await card(MCP).innerText()).replace(/\s+/g, ' ');
      expect(/Confirmed manually by \S/.test(text) && /State: attested · Method: Manual/.test(text), `the card says who confirmed it (${text.slice(-200)})`);
      entry.detail = `${describe(after)}; ${(text.match(/Confirmed manually by .*?(?= State:|$)/) ?? [''])[0].trim()}`;
    });

    await step('"Open model settings" opens the settings page of this model, where the steps say to go', async (entry) => {
      const link = card(APPROVED).getByRole('link', { name: 'Open model settings' });
      const href = await link.getAttribute('href');
      expect(href === settingsPageUrl(target), `the link goes to ${settingsPageUrl(target)} (it goes to ${href})`);
      const opened = page.context().waitForEvent('page', { timeout: 15_000 });
      await link.click();
      const tab = await opened;
      try {
        const landed = await waitForSettingsPage(tab, { account: options.account });
        entry.detail = `landed on ${landed.split('?')[0].replace(/^https:\/\//, '')}`;
      } finally {
        await tab.close().catch(() => undefined);
        await page.bringToFront().catch(() => undefined);
      }
    });

    await step(`"${APPROVED}" is turned on in the portal, the way the steps of the app say`, async (entry) => {
      const after = await inPortal(async (settings, shot) => {
        const now = await settings.set('approvedForCopilot', true);
        entry.screenshot = await shot('65-portal-approved');
        return now;
      });
      expect(after.approvedForCopilot === true, `the portal shows "${APPROVED}" on after Apply (it shows ${describe(after)})`);
      entry.detail = describe(after);
    });

    await step(`"I enabled this setting" records who confirmed "${APPROVED}"`, async (entry) => {
      await decide(buttons.approved, `Confirm: ${APPROVED}`);
      const text = (await card(APPROVED).innerText()).replace(/\s+/g, ' ');
      expect(/Confirmed manually by \S/.test(text), `the card says who confirmed it (${text.slice(-160)})`);
      expect(/State: attested · Method: Manual/.test(text), `the card shows the state and the method (${text.slice(-120)})`);
      entry.detail = (text.match(/Confirmed manually by .*?(?= State:|$)/) ?? [text.slice(-100)])[0].trim();
      entry.screenshot = await view.shot('66-approval-confirmed');
    });

    await step('The full report says what was signed off, requested and confirmed', async (entry) => {
      await page.getByRole('button', { name: 'Open full report' }).click();
      await page.getByRole('dialog', { name: 'Full readiness report' }).waitFor({ timeout: 120_000 });
      const file = await view.saveDownload(() => page.getByRole('button', { name: 'Download Markdown' }).click());
      const markdown = file.bytes.toString('utf8');
      expect(/## Remediation sign-off/.test(markdown), 'the report has the "Remediation sign-off" section');
      expect(new RegExp(`${state.signoffs.done} of ${state.signoffs.actionable} actionable items marked done by the reviewer`).test(markdown), `the report says that ${state.signoffs.done} of ${state.signoffs.actionable} items are marked done`);
      expect(/## Copilot readiness/.test(markdown), 'the report has the "Copilot readiness" section');
      expect(new RegExp(`\\*\\*(${VERDICTS.join('|')}): (\\d+(?:\\.\\d+)? %|\\d+(?:\\.\\d+)? of \\d+ from the checks alone) \\((high|medium|low)\\)\\.`).test(markdown), 'the report states the verdict and the score, in the points the card shows');
      expect(/\| Showstopper \| Status \| State \|/.test(markdown), 'the report lists every showstopper with its state');
      expect(/## Final Copilot approval/.test(markdown), 'the report has the "Final Copilot approval" section');
      expect(new RegExp(`- ${APPROVED}: attested \\(manual\\)`).test(markdown), `the report says "${APPROVED}" was attested manually`);
      const mcpLine = state.mcpRoute === 'requested' ? 'requested \\(api\\)' : 'attested \\(manual\\)';
      expect(new RegExp(`- ${MCP}: ${mcpLine}`).test(markdown), `the report says "${MCP}" was ${state.mcpRoute === 'requested' ? 'requested through the API' : 'confirmed manually (the last word on it, after the automatic request failed)'}`);
      expect(/- Evaluation of the model with a simulated AI assistant: /.test(markdown), 'the report says how the evaluation stands');
      expect(/neither is an independent verification/.test(markdown), 'the report says that neither is a verification');
      entry.detail = `${file.name}, ${file.bytes.length} bytes`;
      await page.getByRole('button', { name: 'Close report' }).click();
    });

    await step('After a reload, "Resume last review" brings the approval back as it was', async (entry) => {
      await page.goto(appUrl, { waitUntil: 'load' });
      await waitFor(async () => /agents ready/i.test(await view.bodyText()), { timeout: 150_000, every: 1_500, label: 'the agent status' });
      await page.getByRole('button', { name: /^Resume last review/ }).click();
      await waitFor(async () => /Loaded:/.test(await view.bodyText()) && (await panel.count()) > 0, { timeout: 150_000, every: 2_000, label: 'the last review to come back' });
      await panel.scrollIntoViewIfNeeded();
      const counts = await remediation(page);
      expect(counts?.done === state.signoffs.done && counts.actionable === state.signoffs.actionable, `the sign-offs came back (${counts?.done} of ${counts?.actionable}, there were ${state.signoffs.done} of ${state.signoffs.actionable})`);
      expect((await card(APPROVED).innerText()).includes('Confirmed manually by'), `"${APPROVED}" is still confirmed`);
      const mcpText = await card(MCP).innerText();
      expect(state.mcpRoute === 'requested' ? mcpText.includes(REQUESTED) : mcpText.includes('Confirmed manually by'), `"${MCP}" is still ${state.mcpRoute === 'requested' ? 'requested' : 'confirmed'} (the card says: ${mcpText.replace(/\s+/g, ' ').slice(-200)})`);
      entry.detail = `${counts.done} of ${counts.actionable} marked done; both settings as they were`;
      entry.screenshot = await view.shot('67-approval-resumed');
    });
  } finally {
    // Whatever happened above, the model is not left approved: the settings go back to what the portal showed before.
    if (portal && state.copilotBefore) {
      const restored = await step('The two settings are put back in the portal as they were before the approval', async (entry) => {
        const after = await inPortal(async (settings, shot) => {
          for (const key of SETTING_KEYS) await settings.set(key, state.copilotBefore[key]);
          const now = await settings.read();
          entry.screenshot = await shot('68-portal-settings-restored');
          return now;
        });
        report.metric('Copilot settings in the portal, after the restore', describe(after));
        for (const key of SETTING_KEYS) expect(after[key] === state.copilotBefore[key], `"${LABELS[key]}" is back to ${state.copilotBefore[key] ? 'on' : 'off'} (the portal shows ${after[key] ? 'on' : 'off'})`);
        entry.detail = describe(after);
        return true;
      });
      if (!restored) report.note(`THE COPILOT SETTINGS MAY BE LEFT CHANGED: before the approval the portal showed ${describe(state.copilotBefore)}. Put them back in the settings of the model (${settingsPageUrl(target)}).`);
    }
    report.notVerified('That Microsoft 365 Copilot, Copilot in Power BI or the MCP tools then really use the model was not tested: the journey checks the two settings where Power BI keeps them (the settings page in the portal), not a Copilot conversation.');
  }
}
