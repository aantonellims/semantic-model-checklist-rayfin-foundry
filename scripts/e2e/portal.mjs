// The real Fabric portal as the witness of the final approval (scripts/e2e/journey-approval.mjs): the two Copilot settings of a semantic model, read and changed on the model's own
// settings page the way a person does (open the section, tick the box, Apply), in a tab of the same signed-in browser as the app. The app cannot read these settings back from Power BI;
// this can, because it looks at the page the person would look at.
import { sleep, waitFor } from './ui.mjs';

/** The settings page of one semantic model in the portal; "Approved for Copilot" and "Copilot and Microsoft's MCP tools" are sections of it. */
export const settingsPageUrl = ({ workspaceId, modelId }) => `https://app.fabric.microsoft.com/groups/${workspaceId}/settings/datasets/${modelId}?experience=power-bi`;

// The keys are the app's own (SettingKey); `section` is the heading that opens the part of the page where the box is.
const SETTINGS = {
  approvedForCopilot: { section: 'Approved for Copilot', box: (page) => page.getByRole('checkbox', { name: 'Approved for Copilot', exact: true }) },
  copilotMcpAccess: { section: 'Explore and AI access', box: (page) => page.getByRole('checkbox', { name: /use AI \(i\.e\. Copilot, Microsoft's MCP tools\)/ }) },
};
export const SETTING_KEYS = Object.keys(SETTINGS);
// The heading is a button whose name also carries the arrow's glyph, so it is found by its text.
const heading = (page, section) => page.locator('button.sectionHeader', { hasText: section });

/** The Microsoft sign-in asks which account to use: the one that was named, or the only one offered. */
async function chooseAccount(page, account) {
  if (!/login\.microsoftonline\.com/.test(page.url())) return;
  const tiles = page.locator('#tilesHolder [data-test-id]');
  if (account) {
    const tile = page.getByText(account, { exact: true }).first();
    if (await tile.count()) await tile.click();
  } else if (await tiles.count() === 1) {
    await tiles.first().click();
  } else if (await tiles.count() > 1) {
    throw new Error('The Microsoft sign-in asks which account to use for the portal: name it with --account <user@domain>.');
  }
}

/** Waits until `page` shows the settings of a model (after the Microsoft sign-in, if it asks); resolves with the address it ended on. */
export async function waitForSettingsPage(page, { account, timeout = 240_000 } = {}) {
  await waitFor(async () => {
    await chooseAccount(page, account);
    return !/login\.microsoftonline\.com/.test(page.url()) && await heading(page, SETTINGS.approvedForCopilot.section).count() > 0;
  }, { timeout, every: 2_000, label: 'the settings page of the model in the portal' });
  await sleep(1_000);
  return page.url();
}

/**
 * Opens the settings page of `target` in a new tab of `context` and returns what can be done there. `read` and `set` always look at the page as it is now in the portal: `read` loads it again
 * first, so that it shows what Power BI keeps and not what an earlier visit left on the screen.
 */
export async function openSettings(context, target, { account, timeout = 240_000 } = {}) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1536, height: 1000 }).catch(() => undefined);

  const load = async () => {
    await page.goto(settingsPageUrl(target), { waitUntil: 'domcontentloaded' });
    await waitForSettingsPage(page, { account, timeout });
  };

  const open = async (key) => {
    const header = heading(page, SETTINGS[key].section).first();
    if (await header.getAttribute('aria-expanded') !== 'true') {
      await header.click();
      await waitFor(async () => SETTINGS[key].box(page).count().then((count) => count > 0), { timeout: 15_000, label: `the "${SETTINGS[key].section}" section to open` });
    }
    return SETTINGS[key].box(page);
  };

  const readNow = async () => {
    const state = {};
    for (const key of SETTING_KEYS) state[key] = await (await open(key)).isChecked();
    return state;
  };

  await load();
  return {
    page,
    url: () => page.url(),
    /** What the portal shows now for both settings (true = on). */
    async read() {
      await load();
      return readNow();
    },
    /** Turns one setting on or off with its own Apply, as a person does, and returns what the portal shows afterwards, on a page that was loaded again. Returns the state unchanged when it already was as asked. */
    async set(key, on) {
      const box = await open(key);
      if (await box.isChecked() !== on) {
        await page.locator(`label[for="${await box.getAttribute('id')}"]`).click();
        const apply = box.locator('xpath=ancestor::div[contains(@class,"expandableInnerContainer")][1]').getByRole('button', { name: 'Apply', exact: true });
        await waitFor(async () => apply.isEnabled(), { timeout: 15_000, label: 'Apply to be offered after the change' });
        await apply.click();
        await waitFor(async () => !(await apply.isEnabled().catch(() => false)), { timeout: 60_000, every: 500, label: 'Apply to finish' });
      }
      return this.read();
    },
    shot: (file) => page.screenshot({ path: file, fullPage: true, timeout: 20_000 }).then(() => true, () => false),
    close: () => page.close().catch(() => undefined),
  };
}
