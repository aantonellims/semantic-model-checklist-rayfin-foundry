// The Approve phase of the journey (scripts/e2e/journey.mjs): "Final approval – Copilot readiness", the last section of the Review page. It starts from the findings of the Review, signs off what needs action,
// meets the gates the page puts in front of the two Copilot settings, and then does what the page asks of a person. The real Fabric portal (scripts/e2e/portal.mjs) is where the settings are turned on and
// the witness of whether Power BI did what the app asked, since the app cannot read them back. The settings are read before and put back at the end: nothing is left approved.
import path from 'node:path';
import { expect, sleep, waitFor } from './ui.mjs';
import { openSettings, settingsPageUrl, waitForSettingsPage, SETTING_KEYS } from './portal.mjs';

const APPROVED = 'Approved for Copilot';
const MCP = "Copilot and Microsoft's MCP tools";
const REQUESTED = 'Requested via API – verify in model settings';
const LABELS = { approvedForCopilot: APPROVED, copilotMcpAccess: MCP };
const describe = (settings) => SETTING_KEYS.map((key) => `${LABELS[key]} ${settings[key] ? 'on' : 'off'}`).join(', ');
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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
  const allOff = async () => (await Promise.all(Object.values(buttons).map((button) => button.isDisabled()))).every(Boolean);
  const allOn = async () => (await Promise.all(Object.values(buttons).map((button) => button.isEnabled()))).every(Boolean);
  const portal = !!options.cdp;
  const shotsDir = path.join(out, 'screenshots');

  // The portal opens in a tab of the same browser; the app's own tab is brought back when the visit is over, so that it never runs in the background for long.
  const inPortal = async (work) => {
    const settings = await openSettings(page.context(), target, { account: options.account });
    try {
      return await work(settings, (name) => settings.shot(path.join(shotsDir, `${name}.png`)).then(() => `screenshots/${name}.png`));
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
    // ------------------------------------------------------------------------------------------------------------------------------------------- the gates
    await step('Final approval is locked while items that need action are not marked done, and says why', async (entry) => {
      await view.tab('Review').click();
      await panel.waitFor({ timeout: 60_000 });
      await panel.scrollIntoViewIfNeeded();
      const counts = await remediation(page);
      expect(counts && counts.actionable > 0, 'the Review has items that need action (the Remediation summary says how many)');
      state.actionable = counts.actionable;
      const text = await panel.innerText();
      report.metric('Approval: items that need action', counts.actionable);
      if (counts.done === counts.actionable) { entry.detail = `every one of the ${counts.actionable} items is already marked done`; return; }
      expect(text.includes('Final approval is not available yet:'), `the panel says that final approval is not available yet (it says: ${text.replace(/\s+/g, ' ').slice(0, 160)})`);
      expect(await allOff(), 'the three buttons that record an approval are off while the panel is locked');
      entry.detail = `${counts.done} of ${counts.actionable} marked done; the panel says why and the three buttons are off`;
      entry.screenshot = await view.shot('60-approval-locked');
    }, { fatal: true });

    await step('One item marked done is counted at once, and the panel stays locked while others wait', async (entry) => {
      const before = await remediation(page);
      const [first] = await unsigned(page);
      if (!first) { entry.detail = 'nothing is left to mark done'; return; }
      await page.getByLabel(`Mark ${first} done`, { exact: true }).click();
      await waitFor(async () => (await remediation(page))?.done === before.done + 1 && (await saving(page)) === 0, { timeout: 90_000, every: 500, label: `${first} to be counted as done` });
      if (before.done + 1 < before.actionable) expect(await allOff(), 'the buttons stay off while other items still need action');
      entry.detail = `${first}: ${before.done} → ${before.done + 1} of ${before.actionable}`;
    });

    await step('Every item that needs action is marked done, and the panel says it is ready', async (entry) => {
      const began = Date.now();
      let ids = await unsigned(page);
      for (let round = 0; round < 3 && ids.length; round += 1) {
        for (const id of ids) {
          await page.getByLabel(`Mark ${id} done`, { exact: true }).click();
          await sleep(120);
        }
        await waitFor(async () => (await saving(page)) === 0, { timeout: 8 * 60_000, every: 1_000, label: 'the sign-offs to be saved' });
        ids = await unsigned(page);
        if (ids.length) report.note(`${ids.length} sign-offs did not stay (${ids.slice(0, 6).join(', ')}); they were ticked again.`);
      }
      const counts = await remediation(page);
      expect(counts?.done === counts?.actionable && counts.actionable === state.actionable, `all ${state.actionable} items that need action are marked done (the summary says ${counts?.done} of ${counts?.actionable})`);
      await waitFor(async () => (await panel.innerText()).includes('Every check has a result and every item that needs action is marked done.'), { timeout: 30_000, every: 500, label: 'the panel to say that it is ready' });
      report.metric('Approval: sign-offs', `${counts.done} of ${counts.actionable} in ${Math.round((Date.now() - began) / 1000)} s`);
      entry.detail = `${counts.done} of ${counts.actionable} marked done in ${Math.round((Date.now() - began) / 1000)} s`;
      await panel.scrollIntoViewIfNeeded();
      entry.screenshot = await view.shot('61-approval-signed-off');
    }, { fatal: true });

    await step('Items marked done that still show a problem ask for an acknowledgement before anything can be approved', async (entry) => {
      const acknowledgement = panel.getByLabel(/I understand these items were not re-verified/);
      if (!(await acknowledgement.count())) { entry.detail = 'no item that is marked done still shows a problem'; return; }
      const listed = await panel.locator('li').filter({ hasText: /\((warn|fail|manual)\)/ }).count();
      expect(await allOff(), 'the buttons stay off until the acknowledgement is ticked');
      await acknowledgement.check();
      entry.detail = `${listed} items listed; ticked`;
    });

    await step('The evaluation of the model is a gate of its own: accepted when it is missing, old or low', async (entry) => {
      const gate = panel.locator('[data-evaluation]');
      expect(await gate.count() === 1, 'the panel shows the evaluation of the model');
      const kind = await gate.getAttribute('data-evaluation');
      const said = (await gate.innerText()).replace(/\s+/g, ' ');
      report.metric('Approval: evaluation gate', `${kind} — ${said.slice(0, 120)}`);
      if (kind === 'ok') {
        expect(await gate.getByRole('button', { name: 'I accept this evaluation result' }).count() === 0, 'a good evaluation asks for no acceptance');
        entry.detail = `ok: ${said.slice(0, 140)}`;
      } else {
        expect(await allOff(), `the buttons stay off until the evaluation result (${kind}) is accepted`);
        await gate.getByRole('button', { name: 'I accept this evaluation result' }).click();
        await waitFor(async () => /You accepted this evaluation result\./.test(await gate.innerText()), { timeout: 60_000, every: 500, label: 'the acceptance to be recorded' });
        entry.detail = `${kind}: accepted (${said.slice(0, 120)})`;
      }
      await waitFor(allOn, { timeout: 30_000, every: 500, label: 'the three buttons to be on' });
    }, { fatal: true });

    await step('Cancelling the confirmation records nothing', async (entry) => {
      const said = await decide(buttons.approved, `Confirm: ${APPROVED}`, { confirm: false });
      expect(/does not change the setting and cannot check it/.test(said), `the dialog says the app only records what the person did (it says: ${said.replace(/\s+/g, ' ').slice(0, 200)})`);
      expect(new RegExp(`in the settings of "${escapeRegExp(target.modelName)}"`).test(said), 'the dialog names the model');
      expect((await card(APPROVED).innerText()).includes('Not requested yet'), 'after Cancel the setting is still "Not requested yet"');
      entry.detail = 'the dialog named the model and said that the app cannot check the setting; Cancel left it "Not requested yet"';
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

    await step('Apply automatically asks Power BI, and the app says "requested", not "verified"', async (entry) => {
      await page.bringToFront();
      const said = await decide(buttons.apply, 'Confirm: Apply automatically (experimental)', { timeout: 180_000 });
      expect(/undocumented Power BI endpoint/.test(said) && /not verified/.test(said), 'the dialog warns that the endpoint is undocumented and that the result is recorded as requested, not verified');
      const text = (await card(MCP).innerText()).replace(/\s+/g, ' ');
      expect(text.includes(REQUESTED), `the card says "${REQUESTED}" (it says: ${text.slice(-200)})`);
      expect(/State: requested · Method: API/.test(text), `the card shows the state and the method (${text.slice(-120)})`);
      entry.detail = 'requested via API';
      entry.screenshot = await view.shot('63-approval-requested');
    });

    await step(`The portal shows that Power BI turned "${MCP}" on again`, async (entry) => {
      const after = await inPortal(async (settings, shot) => {
        const now = await settings.read();
        entry.screenshot = await shot('64-portal-after-request');
        return now;
      });
      expect(after.copilotMcpAccess === true, `the app said it asked Power BI to turn "${MCP}" on; the portal still shows it off (${describe(after)})`);
      entry.detail = describe(after);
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
      expect(new RegExp(`${state.actionable} of ${state.actionable} actionable items marked done by the reviewer`).test(markdown), `the report says that ${state.actionable} of ${state.actionable} items are marked done`);
      expect(/## Final Copilot approval/.test(markdown), 'the report has the "Final Copilot approval" section');
      expect(new RegExp(`- ${APPROVED}: attested \\(manual\\)`).test(markdown), `the report says "${APPROVED}" was attested manually`);
      expect(new RegExp(`- ${MCP}: requested \\(api\\)`).test(markdown), `the report says "${MCP}" was requested through the API`);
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
      expect(counts?.done === state.actionable && counts.actionable === state.actionable, `the sign-offs came back (${counts?.done} of ${counts?.actionable})`);
      expect((await card(APPROVED).innerText()).includes('Confirmed manually by'), `"${APPROVED}" is still confirmed`);
      expect((await card(MCP).innerText()).includes(REQUESTED), `"${MCP}" is still requested`);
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
