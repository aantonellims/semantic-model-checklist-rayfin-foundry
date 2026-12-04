import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ImprovePage from '@/ImprovePage';
import { RISK_ACTION } from '@/improve-data';
import { forgetAllDrafts } from '@/improve/context-draft';
import { forgetAllProposals } from '@/improve/in-flight';
import { NOT_SEEN } from '@/improve/ReportsCard';
import type { PageProps } from '@/page-contracts';
import {
  createBackend, impact, pageProps, proposal, reportHit, reportUse, reportsSummary, reviewProposal, statePayload, type Backend, type ProposalPayload, type StatePayload,
} from '@/test/fixtures-improve';

/** The guide of the Improve page, and the reports that a change that needs review can break: what the page says, and what it does when the reports are read. */

vi.mock('@/session-recovery', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/session-recovery')>()), reloadApp: vi.fn(), READ_PAUSES_MS: [0, 0] }));

const linked = (state: StatePayload): StatePayload => ({ ...state, plan: state.plan.map((item) => ({ ...item, ...(state.proposals.some((entry) => entry.itemId === item.itemId) ? { proposalId: state.proposals.find((entry) => entry.itemId === item.itemId)!.id } : {}) })) });
const withProposals = (...entries: ProposalPayload[]) => linked(statePayload({ proposals: entries }));

async function ready(initial: Partial<StatePayload> = {}, overrides: Partial<PageProps> = {}, tune: (backend: Backend) => void = () => undefined) {
  const backend = createBackend(initial);
  tune(backend);
  const props = pageProps(backend, overrides);
  render(<ImprovePage {...props} />);
  await screen.findByRole('heading', { name: 'Plan' });
  return { backend, props };
}

const card = () => within(screen.getByRole('region', { name: 'Reports that use this model' }));
const article = (name: string) => within(screen.getByRole('article', { name }));
const bar = () => within(screen.getByRole('region', { name: 'Apply' }));
const click = (name: string | RegExp, scope: { getByRole: typeof screen.getByRole } = screen) => fireEvent.click(scope.getByRole('button', { name }));
/** Reads the reports from the card of the step, and waits until the page shows what they said. */
async function readReports() {
  click('Check which reports use this model', card());
  await waitFor(() => expect(card().getByRole('button', { name: 'Check the reports again' })).toBeEnabled());
}
/** A call that the test holds until it lets go. */
function hold() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

beforeEach(() => {
  forgetAllProposals();
  forgetAllDrafts();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  forgetAllProposals();
  forgetAllDrafts();
  vi.restoreAllMocks();
});

describe('the guide at the top of the page', () => {
  it('says in four steps how the page works, and to go in small steps, without anything to open', async () => {
    await ready();
    const header = within(screen.getByRole('region', { name: 'Improve the model' }));
    const steps = within(header.getByRole('list', { name: 'How this page works' })).getAllByRole('listitem');
    expect(steps.map((step) => step.querySelector('p')?.textContent)).toEqual(['Choose what to fix', 'Read each proposal', 'Apply it your way', 'Check afterwards']);
    expect(steps[1]).toHaveTextContent('The agent works on a copy: nothing is written to your model yet.');
    expect(header.getByText('Go in small steps')).toBeVisible();
    expect(header.getByText(/Apply the safe changes first/)).toBeVisible();
    expect(header.getByText(/Improve never edits a report\. After a rename, the reports that use the old name have to be edited to use the new one\./)).toBeVisible();
    expect(header.getByText(/try the change on a copy of the model in a test workspace first/)).toBeVisible();
  });

  it('says in a disclosure what each label means and what a person does about it', async () => {
    await ready();
    const toggle = screen.getByRole('button', { name: 'What each label means, and what you do' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('list', { name: 'What each label means and what you do', hidden: true })).not.toBeVisible();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const labels = within(screen.getByRole('list', { name: 'What each label means and what you do' }));
    for (const risk of ['safe', 'review', 'blocked'] as const) expect(labels.getByText(RISK_ACTION[risk])).toBeVisible();
    expect(labels.getByText('Draft')).toBeVisible();
    expect(labels.getByText('No automatic fix')).toBeVisible();
    expect(labels.getAllByText('What you do:')).toHaveLength(5);
    fireEvent.click(toggle);
    expect(screen.getByRole('list', { name: 'What each label means and what you do', hidden: true })).not.toBeVisible();
  });

  it('tells a person what to do under the box of each change, in the words of the guide', async () => {
    await ready(withProposals(proposal(), reviewProposal()));
    expect(article('Describe 4 measures').getByRole('checkbox')).toHaveAccessibleDescription(RISK_ACTION.safe);
    expect(article('Rename 2 columns').getByRole('checkbox')).toHaveAccessibleDescription(RISK_ACTION.review);
    expect(article('Rename 2 columns').getByText(RISK_ACTION.review)).toBeVisible();
  });

  it('says what the box now says once a person ticks a change that needs review or clears a safe one, and the advice again when it is back', async () => {
    await ready(withProposals(proposal(), reviewProposal()));
    const review = article('Rename 2 columns').getByRole('checkbox');
    const safe = article('Describe 4 measures').getByRole('checkbox');
    fireEvent.click(review);
    expect(review).toBeChecked();
    expect(review).toHaveAccessibleDescription('Selected: it goes into the next apply or export.');
    expect(article('Rename 2 columns').queryByText(RISK_ACTION.review)).toBeNull();
    fireEvent.click(safe);
    expect(safe).not.toBeChecked();
    expect(safe).toHaveAccessibleDescription('Not selected: it stays out of the next apply or export until you tick the box.');
    fireEvent.click(review);
    expect(review).toHaveAccessibleDescription(RISK_ACTION.review);
  });
});

describe('the reports that a change that needs review can break', () => {
  it('offers to read the reports, on the card of the step and under each change that needs review, and never under a safe change', async () => {
    await ready(withProposals(proposal(), reviewProposal()));
    expect(card().getByText(/Read the reports of this workspace to see which ones use what the changes below touch\./)).toBeVisible();
    expect(card().getByRole('button', { name: 'Check which reports use this model' })).toBeEnabled();
    expect(card().getByText(NOT_SEEN)).toBeVisible();
    expect(card().getByText('What this does not see.')).toBeVisible();
    const review = article('Rename 2 columns');
    expect(review.getByText(/Reports that may be affected: not checked yet\./)).toBeVisible();
    expect(review.getByRole('button', { name: 'Check which reports use this model' })).toBeEnabled();
    expect(review.getByRole('checkbox', { name: 'Include this change. I understand this can change numbers or break reports that use these names.' })).not.toBeChecked();
    expect(article('Describe 4 measures').queryByText(/Reports that may be affected/)).toBeNull();
  });

  it('has no card for the reports while no change needs review and none was read', async () => {
    await ready(withProposals(proposal()));
    expect(screen.queryByRole('region', { name: 'Reports that use this model' })).toBeNull();
  });

  it('reads the reports with the identity of the person, and says that it is doing so', async () => {
    const gate = hold();
    const { backend, props } = await ready(withProposals(proposal(), reviewProposal()), {}, (made) => {
      made.before = async (name) => { if (name === 'improveReports') await gate.promise; };
    });
    click('Check which reports use this model', card());
    expect(await screen.findByText('Reading the reports of this workspace...')).toBeVisible();
    expect(card().getByRole('button', { name: 'Check which reports use this model' })).toBeDisabled();
    expect(article('Rename 2 columns').getByRole('button', { name: 'Check which reports use this model' })).toBeDisabled();
    await act(async () => { gate.release(); });
    expect(await card().findByText('2 reports of this workspace are connected to this model.')).toBeVisible();
    expect(screen.queryByText('Reading the reports of this workspace...')).toBeNull();
    expect(backend.functions.improveReports.invoke).toHaveBeenCalledWith({ runId: 'run-1', userToken: 'test-token-1' }, { timeoutMs: 245_000 });
    // Fabric exports a report definition only to the item read/write tier of the sign-in, which is asked for only when needed.
    expect(props.withToken).toHaveBeenLastCalledWith({ dataAgent: true }, expect.any(Function));
    expect(backend.named('improveReports')).toHaveLength(1);
  });

  it('lists the reports of the workspace that use the model, with what each one holds of it', async () => {
    await ready(withProposals(proposal(), reviewProposal()));
    await readReports();
    expect(card().getByText(/Read .*: 2 reports in this workspace use this model\./)).toBeVisible();
    const listed = within(card().getByRole('list', { name: 'Reports connected to this model' })).getAllByRole('listitem');
    expect(listed.map((item) => item.textContent)).toEqual(['Sales overview2 pages, 6 visuals, 9 fields of the model', 'Store ranking1 page, 3 visuals, 4 fields of the model']);
    expect(card().queryByText(/not checked yet/)).toBeNull();
  });

  it('says under a change which reports use what it changes, where, and what happens to them', async () => {
    await ready(withProposals(proposal(), reviewProposal()));
    await readReports();
    const review = article('Rename 2 columns');
    expect(review.getByText(/Reports that may be affected: 1 report of 2 connected reports\./)).toBeVisible();
    expect(review.getByText(/A renamed name stops working in the report that uses it, until the report is edited to use the new name\./)).toBeVisible();
    expect(review.getByText(/The app cannot repair a report\./)).toBeVisible();
    const uses = within(review.getByRole('list', { name: 'Reports that use what this changes' }));
    expect(uses.getByText('Sales overview')).toBeVisible();
    expect(uses.getByText('Sales[amt]')).toBeVisible();
    expect(uses.getByText('stops working (renamed to Sales[Amount])')).toBeVisible();
    expect(uses.getByText(/, used in 3 visuals on Overview, its filters/)).toBeVisible();
    expect(review.queryByText(/not checked yet/)).toBeNull();
    expect(article('Describe 4 measures').queryByText(/Reports that may be affected/)).toBeNull();
  });

  it('names the reports next to the box of a change, and keeps the box off until the person chooses', async () => {
    await ready(withProposals(proposal(), reviewProposal()));
    await readReports();
    const box = article('Rename 2 columns').getByRole('checkbox', { name: 'Include this change. I understand it can break or change 1 report that uses these names (Sales overview).' });
    expect(box).not.toBeChecked();
    expect(bar().getByText('1 change selected: 1 safe.')).toBeVisible();
    fireEvent.click(box);
    expect(bar().getByText('2 changes selected: 1 safe, 1 needs review.')).toBeVisible();
  });

  it('says in the confirmation before an apply which reports the selected changes reach', async () => {
    await ready(withProposals(proposal(), reviewProposal()));
    await readReports();
    fireEvent.click(article('Rename 2 columns').getByRole('checkbox'));
    fireEvent.click(bar().getByRole('button', { name: 'Back up and apply 2 changes' }));
    const dialog = screen.getByRole('dialog', { name: 'Back up and apply 2 changes to “Sales model”?' });
    expect(within(dialog).getByText(/Some of these can change numbers or break reports that use these names\. You agreed to this when you selected them\. 1 report in this workspace uses what these changes touch: Sales overview\./)).toBeVisible();
  });

  it('says in the confirmation that the reports were not checked, when they were not', async () => {
    await ready(withProposals(proposal(), reviewProposal()));
    fireEvent.click(article('Rename 2 columns').getByRole('checkbox'));
    fireEvent.click(bar().getByRole('button', { name: 'Back up and apply 2 changes' }));
    expect(within(screen.getByRole('dialog')).getByText(/You have not checked which reports use these names\./)).toBeVisible();
  });

  it('says that no report uses what a change touches, and that reports elsewhere are not covered', async () => {
    await ready(withProposals(reviewProposal()), {}, (made) => { made.found.impactOf = () => impact({ reports: [] }); });
    await readReports();
    const review = article('Rename 2 columns');
    expect(review.getByText('Reports that may be affected: none found.')).toBeVisible();
    expect(review.getByText(/None of the 2 reports connected to this model in this workspace uses a field that this change can break or change\./)).toBeVisible();
    expect(review.getByText(/Reports elsewhere \(other workspaces, Excel, paginated reports\) are not covered\./)).toBeVisible();
    expect(review.getByRole('checkbox', { name: 'Include this change. No report in this workspace uses these names, and I understand that reports elsewhere may.' })).toBeVisible();
  });

  it('says that no report is connected to the model, when the workspace has none', async () => {
    await ready(withProposals(reviewProposal()), {}, (made) => {
      made.found.summary = reportsSummary({ connected: 0, workspaceReports: 1, inspected: 1, list: [] });
      made.found.impactOf = () => impact({ reports: [] });
    });
    await readReports();
    expect(card().getByText(/Read .*: no report in this workspace is connected to this model\./)).toBeVisible();
    expect(card().queryByRole('list', { name: 'Reports connected to this model' })).toBeNull();
    expect(article('Rename 2 columns').getByText(/No report in this workspace is connected to this model\./)).toBeVisible();
  });

  it('does not claim that nothing is affected when the app cannot tie a change to a report', async () => {
    await ready(withProposals(reviewProposal()), {}, (made) => { made.found.impactOf = () => impact({ reports: [], targets: [], unmapped: 2 }); });
    await readReports();
    const review = article('Rename 2 columns');
    expect(review.getByText('Reports that may be affected: the app cannot tell.')).toBeVisible();
    expect(review.getByText('The app cannot tell which reports use 2 other changes, so a report may be affected by those too.')).toBeVisible();
    expect(review.queryByText(/none found/)).toBeNull();
    expect(review.getByRole('checkbox', { name: 'Include this change. I understand this can change numbers or break reports that use these names.' })).toBeVisible();
  });

  it('does not say "none found" either when only part of a change could be tied to a report, and none of those is used', async () => {
    await ready(withProposals(reviewProposal()), {}, (made) => { made.found.impactOf = () => impact({ reports: [], unmapped: 1 }); });
    await readReports();
    const review = article('Rename 2 columns');
    expect(review.getByText('Reports that may be affected: the app cannot tell.')).toBeVisible();
    expect(review.getByText('It found no report that uses the parts of this change it could place.')).toBeVisible();
    expect(review.getByText('The app cannot tell which reports use 1 other change, so a report may be affected by those too.')).toBeVisible();
    expect(review.queryByText(/none found/)).toBeNull();
    expect(review.getByRole('checkbox', { name: 'Include this change. I understand this can change numbers or break reports that use these names.' })).toBeVisible();
  });

  it('says that "none found" holds only for the reports that could be read, in the block, next to the box and in the confirmation, when some could not be read', async () => {
    const unreadable = [{ name: 'Locked report', reason: 'You have no Read and Write permission on it.' }];
    await ready(withProposals(proposal(), reviewProposal()), {}, (made) => {
      made.found.summary = reportsSummary({ unreadable, unreadableCount: 3, partial: 1, truncated: true, workspaceReports: 9, inspected: 6 });
      made.found.impactOf = () => impact({ reports: [] });
    });
    await readReports();
    const review = article('Rename 2 columns');
    expect(review.getByText('Reports that may be affected: none found among the reports that could be read.')).toBeVisible();
    expect(review.getByText('3 reports could not be read, 1 report was read in part only and 3 reports were not read, so they may use what this changes. Check them by hand, or in the lineage view of the workspace.')).toBeVisible();
    expect(review.queryByText(/No report in this workspace is connected|None of the/)).toBeNull();
    expect(review.getByRole('checkbox', { name: 'Include this change. I understand this can change numbers or break reports that use these names.' })).toBeVisible();
    fireEvent.click(review.getByRole('checkbox'));
    fireEvent.click(bar().getByRole('button', { name: 'Back up and apply 2 changes' }));
    const caution = within(screen.getByRole('dialog')).getByText(/None of the 2 reports connected to this model that could be read uses a field that these changes can break or change\./);
    expect(caution).toHaveTextContent('3 reports could not be read, 1 report was read in part only and 3 reports were not read, so they may use what this changes. Check them by hand');
    expect(caution).toHaveTextContent('Reports elsewhere may too.');
  });

  it('says that the reports it found are not all of them, when some could not be read, and what could not be listed', async () => {
    await ready(withProposals(reviewProposal()), {}, (made) => {
      made.found.summary = reportsSummary({ unreadable: [{ name: 'Locked report', reason: '' }], unreadableCount: 1 });
      made.found.impactOf = () => impact({ reports: [reportHit()], moreReports: 2 });
    });
    await readReports();
    const review = article('Rename 2 columns');
    expect(review.getByText(/Reports that may be affected: 3 reports of 2 connected reports\./)).toBeVisible();
    expect(review.getByText('And 2 more reports that use it, which this list leaves out.')).toBeVisible();
    expect(review.getByText(/1 report could not be read, so it may use what this changes\. Check it by hand/)).toBeVisible();
    expect(review.getByRole('checkbox', { name: 'Include this change. I understand it can break or change 3 reports that use these names (Sales overview).' })).toBeVisible();
  });

  it('adds that some other changes cannot be tied to a report to the reports that it did find', async () => {
    await ready(withProposals(reviewProposal()), {}, (made) => { made.found.impactOf = () => impact({ unmapped: 1 }); });
    await readReports();
    const review = article('Rename 2 columns');
    expect(within(review.getByRole('list', { name: 'Reports that use what this changes' })).getByText('Sales overview')).toBeVisible();
    expect(review.getByText('The app cannot tell which reports use 1 other change, so a report may be affected by those too.')).toBeVisible();
  });

  it('says that a measure that changes shows other numbers in the report, and through which measure it does', async () => {
    const margin = reportHit({
      id: 'r2', name: 'Store ranking',
      uses: [reportUse({ field: '[Margin %]', label: '[Margin %]', change: 'its DAX changes', effect: 'numbers', via: '[Total Sales]', visuals: 1, pages: ['Ranking'], shared: false })],
    });
    await ready(withProposals(reviewProposal()), {}, (made) => {
      made.found.impactOf = () => impact({ targets: [{ label: '[Total Sales]', change: 'its DAX changes', effect: 'numbers' }], reports: [margin] });
    });
    await readReports();
    const review = article('Rename 2 columns');
    expect(review.getByText('Store ranking')).toBeVisible();
    expect(review.getByText('shows other numbers (it is made of [Total Sales])')).toBeVisible();
    expect(review.getByText(/, used in 1 visual on Ranking/)).toBeVisible();
    expect(review.getByText(/These reports can show other numbers, another order or an error where they use these names\./)).toBeVisible();
    expect(review.queryByText(/stops working/)).toBeNull();
  });

  it('says where a report uses a field: its visuals, its filters, a bookmark, a measure of its own', async () => {
    const uses = [
      reportUse({ field: 'Sales[amt]', visuals: 2, pages: ['Overview', 'Detail'], shared: false }),
      reportUse({ field: 'Store[name]', label: 'Store[name]', visuals: 0, pages: ['Overview'], shared: true }),
      reportUse({ field: 'Store[city]', label: 'Store[city]', visuals: 0, pages: [], shared: true }),
      reportUse({ field: 'Sales[qty]', label: 'Sales[qty]', visuals: 0, pages: [], shared: false, measures: ['[Units]'] }),
    ];
    await ready(withProposals(reviewProposal()), {}, (made) => { made.found.impactOf = () => impact({ reports: [reportHit({ uses })] }); });
    await readReports();
    const review = article('Rename 2 columns');
    expect(review.getByText(/, used in 2 visuals on Overview and Detail/)).toBeVisible();
    expect(review.getByText(/, used in the filters of Overview/)).toBeVisible();
    expect(review.getByText(/, used in a filter or bookmark of the report/)).toBeVisible();
    expect(review.getByText(/, used in its own measure \[Units\]/)).toBeVisible();
  });

  it('shows the first uses of a report and counts the others', async () => {
    const uses = Array.from({ length: 6 }, (_, index) => reportUse({ field: `Sales[c${index}]`, label: `Sales[c${index}]` }));
    await ready(withProposals(reviewProposal()), {}, (made) => { made.found.impactOf = () => impact({ reports: [reportHit({ uses, more: 2 })] }); });
    await readReports();
    const shown = within(screen.getByRole('list', { name: 'Reports that use what this changes' }));
    expect(shown.getAllByText(/^Sales\[c\d\]$/)).toHaveLength(4);
    expect(shown.getByText('and 4 more uses')).toBeVisible();
  });

  it('warns about a report that could not be read, and says what to do', async () => {
    await ready(withProposals(reviewProposal()), {}, (made) => {
      made.found.summary = reportsSummary({ unreadable: [{ name: 'Locked report', reason: 'You have no Read and Write permission on it.' }] });
    });
    await readReports();
    expect(card().getByText('1 report could not be read, so what it uses is not known:')).toBeVisible();
    expect(card().getByText('Locked report')).toBeVisible();
    expect(card().getByText(/You have no Read and Write permission on it\./)).toBeVisible();
    expect(card().getByText(/Reading a report needs Read and Write permission on it\. Ask its owner, or check it by hand/)).toBeVisible();
  });

  it('warns when the reading stopped before every report was read, because of the number of reports or of the time', async () => {
    const { backend } = await ready(withProposals(reviewProposal()), {}, (made) => { made.found.summary = reportsSummary({ truncated: true, workspaceReports: 60, inspected: 40 }); });
    await readReports();
    expect(card().getByText(/This workspace has more reports than are read at once: 40 of its 60 reports were read\. The others may use what a change touches\./)).toBeVisible();
    backend.found.summary = reportsSummary({ timedOut: true, workspaceReports: 60, inspected: 12 });
    click('Check the reports again', card());
    expect(await card().findByText(/The time limit ended the reading early: 12 of its 60 reports were read\./)).toBeVisible();
  });

  it('says why the reports could not be read, and leaves every change as it was', async () => {
    await ready(withProposals(proposal(), reviewProposal()), {}, (made) => {
      made.before = (name) => { if (name === 'improveReports') throw new Error('The reports of this workspace could not be listed: Forbidden.'); };
    });
    click('Check which reports use this model', card());
    expect(await card().findByRole('alert')).toHaveTextContent('The reports of this workspace could not be listed: Forbidden.');
    expect(article('Rename 2 columns').getByText(/not checked yet/)).toBeVisible();
    expect(card().getByRole('button', { name: 'Check which reports use this model' })).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: 'Include this change' })).toBeChecked();
  });

  it('cannot read the reports without the Microsoft sign-in, and says so', async () => {
    await ready(withProposals(reviewProposal()), { signedIn: false });
    expect(card().getByText('Finish the Microsoft sign-in above to read the reports of this workspace.')).toBeVisible();
    expect(card().getByRole('button', { name: 'Check which reports use this model' })).toBeDisabled();
    expect(article('Rename 2 columns').getByRole('button', { name: 'Check which reports use this model' })).toBeDisabled();
  });

  it('reads the reports again from the card, or from the change, whichever the person uses', async () => {
    const { backend } = await ready(withProposals(reviewProposal()));
    click('Check which reports use this model', article('Rename 2 columns'));
    await waitFor(() => expect(card().getByRole('button', { name: 'Check the reports again' })).toBeEnabled());
    click('Check the reports again', card());
    await waitFor(() => expect(backend.named('improveReports')).toHaveLength(2));
    await waitFor(() => expect(card().getByRole('button', { name: 'Check the reports again' })).toBeEnabled());
    expect(backend.functions.improveReports.invoke.mock.calls.map(([input]) => input.userToken)).toEqual(['test-token-1', 'test-token-2']);
  });

  it('shows what was read before when the page is opened again', async () => {
    await ready({ ...withProposals(proposal(), reviewProposal()), reports: reportsSummary() });
    expect(card().getByText(/Read .*: 2 reports in this workspace use this model\./)).toBeVisible();
    expect(article('Rename 2 columns').getByText(/Reports that may be affected: 1 report of 2 connected reports\./)).toBeVisible();
  });

  it('says right away which reports a change reaches when it is proposed after the reports were read', async () => {
    const { backend } = await ready({ ...withProposals(proposal()), reports: reportsSummary() });
    click('Propose: Columns have clear names');
    await screen.findByText(/A proposal for "Columns have clear names" is ready below\./);
    expect(backend.named('improvePropose')).toHaveLength(1);
    expect(article('Rename 2 columns').getByText(/Reports that may be affected: 1 report of 2 connected reports\./)).toBeVisible();
  });

  it('shows no reports under a change that is out of date: it has to be proposed again first', async () => {
    await ready({ ...withProposals(reviewProposal({ stale: true })), reports: reportsSummary() });
    expect(card().getByText(/Read .*: 2 reports in this workspace use this model\./)).toBeVisible();
    expect(article('Rename 2 columns').queryByText(/Reports that may be affected/)).toBeNull();
  });

  it('puts the focus on the card when the button that was pressed is replaced by what was found', async () => {
    await ready(withProposals(reviewProposal()));
    const pressed = article('Rename 2 columns').getByRole('button', { name: 'Check which reports use this model' });
    pressed.focus();
    fireEvent.click(pressed);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Reports that use this model' })).toHaveFocus());
  });

  it('keeps saying why the reports cannot be read again when the sign-in is lost after they were read', async () => {
    await ready({ ...withProposals(reviewProposal()), reports: reportsSummary() }, { signedIn: false });
    expect(card().getByText('Finish the Microsoft sign-in above to read the reports of this workspace.')).toBeVisible();
    expect(card().getByRole('button', { name: 'Check the reports again' })).toBeDisabled();
  });

  it('shows the reports that could not be read, with their number when more are named than are listed', async () => {
    const named = Array.from({ length: 12 }, (_, index) => ({ name: `Locked ${index + 1}`, reason: 'No permission.' }));
    await ready(withProposals(reviewProposal()), {}, (made) => { made.found.summary = reportsSummary({ unreadable: named, unreadableCount: 15 }); });
    await readReports();
    expect(card().getByText('15 reports could not be read, so what they use is not known:')).toBeVisible();
    expect(card().getByText('Locked 12')).toBeVisible();
    expect(card().getByText('and 3 other reports')).toBeVisible();
  });

  it('says that a report was read in part only', async () => {
    await ready(withProposals(reviewProposal()), {}, (made) => { made.found.summary = reportsSummary({ partial: 2 }); });
    await readReports();
    expect(card().getByText(/2 reports were read in part only \(they are larger than the app reads\): what they use may be missing from what is said below\./)).toBeVisible();
  });

  it('keeps working when the server sends what the reports hold in a shape the page cannot read', async () => {
    await ready(withProposals(proposal(), reviewProposal()), {}, (made) => {
      made.after.improveState = (answer) => ({ ...answer, state: { ...answer.state, reports: { checkedAt: 5 }, proposals: answer.state.proposals.map((entry) => ({ ...entry, impact: 'broken' })) } });
    });
    expect(card().getByRole('button', { name: 'Check which reports use this model' })).toBeEnabled();
    expect(article('Rename 2 columns').getByText(/Reports that may be affected: not checked yet\./)).toBeVisible();
  });
});
