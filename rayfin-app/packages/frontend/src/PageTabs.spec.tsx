import { fireEvent, render, screen, within } from '@testing-library/react';
import { createRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { PAGES, type Page } from '@/page-contracts';
import { evaluationFrom, type EvaluationGate } from '@/review-data';
import { PageNotices, PageTabPanel, PageTabs } from '@/PageTabs';
import { SESSION_ENDED } from '@/session-recovery';

const gate = (overrides: Record<string, unknown> = {}): EvaluationGate => evaluationFrom({
  state: 'ok', score: 0.86, threshold: 0.8, runId: 'eval-run-1', ackRequired: false, acknowledged: false, ...overrides,
});

type HarnessProps = Partial<Parameters<typeof PageTabs>[0]> & { initial?: Page; onSelect?: (page: Page) => void };

/** The tabs with their panels, kept in step the way the shell does it. */
function Tabs({ initial = 'review', onSelect, ...props }: HarnessProps) {
  const [page, setPage] = useState<Page>(initial);
  return (
    <>
      <PageTabs base="t" page={page} assessed={12} total={79} {...props} onSelect={(next) => { onSelect?.(next); setPage(next); }} />
      {PAGES.map((each) => <PageTabPanel key={each} base="t" page={each} active={page === each}>The {each} page</PageTabPanel>)}
    </>
  );
}
const tab = (name: string) => screen.getByRole('tab', { name });
const tabs = () => screen.getAllByRole('tab');

describe('the page tabs', () => {
  it('is a tab list named Pages with the three pages in order', () => {
    render(<Tabs />);
    const list = screen.getByRole('tablist', { name: 'Pages' });
    expect(within(list).getAllByRole('tab').map((entry) => entry.textContent?.replace(/\d.*$/, ''))).toEqual(['Review', 'Improve', 'Evaluate']);
  });

  it('selects one tab, and only that one is in the tab order', () => {
    render(<Tabs initial="improve" />);
    expect(tabs().map((entry) => entry.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
    expect(tabs().map((entry) => entry.getAttribute('tabindex'))).toEqual(['-1', '0', '-1']);
  });

  it('ties every tab to its panel, and shows only the panel of the selected tab', () => {
    render(<Tabs initial="improve" />);
    for (const entry of tabs()) {
      const panel = document.getElementById(entry.getAttribute('aria-controls') ?? '');
      expect(panel).not.toBeNull();
      expect(panel).toHaveAttribute('role', 'tabpanel');
      expect(panel).toHaveAttribute('aria-labelledby', entry.id);
    }
    expect(screen.getByRole('tabpanel', { name: 'Improve' })).toHaveTextContent('The improve page');
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    expect(screen.getByText('The review page')).not.toBeVisible();
    expect(screen.getByText('The evaluate page')).not.toBeVisible();
  });

  it('opens a page when its tab is clicked', () => {
    const onSelect = vi.fn();
    render(<Tabs onSelect={onSelect} />);
    fireEvent.click(tab('Evaluate'));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('evaluate');
    expect(tab('Evaluate')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: 'Evaluate' })).toBeVisible();
    expect(tab('Evaluate')).toHaveAttribute('tabindex', '0');
    expect(tab('Review')).toHaveAttribute('tabindex', '-1');
  });

  it('moves the focus with the arrow keys, going round at both ends, without opening anything', () => {
    const onSelect = vi.fn();
    render(<Tabs onSelect={onSelect} />);
    tab('Review').focus();
    fireEvent.keyDown(tab('Review'), { key: 'ArrowRight' });
    expect(tab('Improve')).toHaveFocus();
    fireEvent.keyDown(tab('Improve'), { key: 'ArrowRight' });
    expect(tab('Evaluate')).toHaveFocus();
    fireEvent.keyDown(tab('Evaluate'), { key: 'ArrowRight' });
    expect(tab('Review')).toHaveFocus();
    fireEvent.keyDown(tab('Review'), { key: 'ArrowLeft' });
    expect(tab('Evaluate')).toHaveFocus();
    fireEvent.keyDown(tab('Evaluate'), { key: 'ArrowLeft' });
    expect(tab('Improve')).toHaveFocus();
    expect(onSelect).not.toHaveBeenCalled();
    expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
  });

  it('goes to the first and last tab with Home and End', () => {
    render(<Tabs initial="improve" />);
    tab('Improve').focus();
    fireEvent.keyDown(tab('Improve'), { key: 'End' });
    expect(tab('Evaluate')).toHaveFocus();
    fireEvent.keyDown(tab('Evaluate'), { key: 'Home' });
    expect(tab('Review')).toHaveFocus();
  });

  it('opens the tab that has the focus when it is activated', () => {
    render(<Tabs />);
    tab('Review').focus();
    fireEvent.keyDown(tab('Review'), { key: 'ArrowRight' });
    fireEvent.click(document.activeElement as HTMLElement);
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel', { name: 'Improve' })).toBeVisible();
  });

  it('keeps the browser from scrolling on the keys it uses, and leaves every other key alone', () => {
    render(<Tabs />);
    tab('Review').focus();
    expect(fireEvent.keyDown(tab('Review'), { key: 'ArrowRight' })).toBe(false);
    expect(fireEvent.keyDown(tab('Improve'), { key: 'Home' })).toBe(false);
    expect(fireEvent.keyDown(tab('Review'), { key: 'ArrowDown' })).toBe(true);
    expect(fireEvent.keyDown(tab('Review'), { key: 'a' })).toBe(true);
    expect(tab('Review')).toHaveFocus();
  });

  it.each([{ altKey: true }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }])('leaves the arrow keys alone when %j is held, as the browser uses them', (modifier) => {
    render(<Tabs />);
    tab('Review').focus();
    expect(fireEvent.keyDown(tab('Review'), { key: 'ArrowRight', ...modifier })).toBe(true);
    expect(tab('Review')).toHaveFocus();
  });

  it('describes the Review tab by how many checks have a result, without making that part of its name', () => {
    render(<Tabs assessed={12} total={79} />);
    const review = tab('Review');
    expect(review).toHaveAccessibleDescription('12 of 79 checks assessed.');
    expect(within(review).getByText('12/79')).toHaveAttribute('aria-hidden', 'true');
  });

  it('shows no count before there are checks', () => {
    render(<Tabs assessed={0} total={0} />);
    expect(tab('Review')).not.toHaveAccessibleDescription();
    expect(screen.queryByText('0/0')).toBeNull();
  });

  it.each([[undefined], [0]])('shows no proposals on the Improve tab when the count is %s', (improveCount) => {
    render(<Tabs improveCount={improveCount} />);
    expect(tab('Improve')).not.toHaveAccessibleDescription();
  });

  it.each([[1, '1 proposal is waiting for your review.'], [4, '4 proposals are waiting for your review.']])('shows %i proposals on the Improve tab', (improveCount, note) => {
    render(<Tabs improveCount={improveCount} />);
    expect(within(tab('Improve')).getByText(String(improveCount))).toBeVisible();
    expect(tab('Improve')).toHaveAccessibleDescription(note);
  });

  it('shows nothing on the Evaluate tab when the server reports no evaluation', () => {
    render(<Tabs />);
    expect(tab('Evaluate')).not.toHaveAccessibleDescription();
  });

  it.each([
    ['none', { state: 'none', score: null, ackRequired: true }, 'Not run', 'bg-slate-100', 'No evaluation has been run on this model yet.'],
    ['ok', { state: 'ok', score: 0.86 }, '86 %', 'bg-emerald-50', 'Latest evaluation: 86 %, high confidence.'],
    ['medium', { state: 'low', score: 0.7, ackRequired: true }, '70 %', 'bg-amber-50', 'Latest evaluation: 70 %, medium confidence, below the 80 % threshold.'],
    ['low', { state: 'low', score: 0.4, ackRequired: true }, '40 %', 'bg-rose-50', 'Latest evaluation: 40 %, low confidence, below the 80 % threshold.'],
    ['out of date', { state: 'stale', score: 0.86, ackRequired: true }, '86 % · out of date', 'bg-slate-100', 'The latest evaluation scored 86 %, but the model changed since.'],
  ])('shows the %s evaluation on the Evaluate tab, in words and in colour', (_name, overrides, text, look, note) => {
    render(<Tabs evaluation={gate(overrides)} />);
    const chip = within(tab('Evaluate')).getByText(text);
    expect(chip).toHaveClass(look);
    expect(chip).toHaveAttribute('aria-hidden', 'true');
    expect(tab('Evaluate')).toHaveAccessibleDescription(note);
  });

  it('follows the evaluation it is given when that changes, as when the shell reads the approval again', () => {
    const { rerender } = render(<Tabs evaluation={gate()} />);
    expect(tab('Evaluate')).toHaveAccessibleDescription('Latest evaluation: 86 %, high confidence.');
    rerender(<Tabs evaluation={gate({ state: 'none', score: null, ackRequired: true })} />);
    expect(tab('Evaluate')).toHaveAccessibleDescription('No evaluation has been run on this model yet.');
    expect(within(tab('Evaluate')).getByText('Not run')).toBeVisible();
    rerender(<Tabs evaluation={gate({ state: 'stale', ackRequired: true })} />);
    expect(tab('Evaluate')).toHaveAccessibleDescription('The latest evaluation scored 86 %, but the model changed since.');
    rerender(<Tabs />);
    expect(tab('Evaluate')).not.toHaveAccessibleDescription();
  });

  it('keeps the names of the tabs to their words, whatever the chips say', () => {
    render(<Tabs evaluation={gate()} improveCount={3} />);
    expect(tabs().map((entry) => entry.getAttribute('aria-describedby') !== null)).toEqual([true, true, true]);
    expect(screen.getByRole('tab', { name: 'Review' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Improve' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Evaluate' })).toBeVisible();
  });

  it('names the model on the right, as one piece of text, and gives the whole name as its tooltip', () => {
    render(<Tabs modelName="Sales model" />);
    const name = screen.getByText('Model: Sales model');
    expect(name).toHaveAttribute('title', 'Sales model');
    expect(screen.queryByText('Sales model')).toBeNull();
  });

  it('shows no model name when it has none', () => {
    render(<Tabs />);
    expect(screen.queryByText(/^Model:/)).toBeNull();
  });

  it('hands the selected tab to the page, and the newly selected one after a change', () => {
    const selectedRef = createRef<HTMLButtonElement>();
    render(<Tabs selectedRef={selectedRef} />);
    expect(selectedRef.current).toBe(tab('Review'));
    fireEvent.click(tab('Evaluate'));
    expect(selectedRef.current).toBe(tab('Evaluate'));
  });
});

describe('a tab whose page is working', () => {
  const REASON = 'A change is being applied to the model.';
  const working = { page: 'improve' as const, reason: REASON };
  const live = () => screen.getByRole('tablist').parentElement?.querySelector('[aria-live]') as HTMLElement;

  it('says Working… on the tab of that page only, and not as part of its name', () => {
    render(<Tabs initial="improve" working={working} />);
    const indicator = within(tab('Improve')).getByText('Working…');
    expect(indicator).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getAllByText('Working…')).toHaveLength(1);
    expect(within(tab('Review')).queryByText('Working…')).toBeNull();
    expect(within(tab('Evaluate')).queryByText('Working…')).toBeNull();
  });

  it('shows it on a tab that is not the one selected as well', () => {
    render(<Tabs working={{ page: 'evaluate', reason: 'Questions are being written.' }} />);
    expect(within(tab('Evaluate')).getByText('Working…')).toBeVisible();
    expect(live()).toHaveTextContent('Evaluate is working. Questions are being written.');
  });

  it('puts what the page is doing in the description of its tab', () => {
    render(<Tabs initial="improve" working={working} />);
    expect(tab('Improve')).toHaveAccessibleDescription(`Working. ${REASON}`);
    expect(tab('Review')).toHaveAccessibleDescription('12 of 79 checks assessed.');
  });

  it('adds it after what the chip of the tab says', () => {
    render(<Tabs initial="improve" improveCount={2} working={working} />);
    expect(tab('Improve')).toHaveAccessibleDescription(`2 proposals are waiting for your review. Working. ${REASON}`);
  });

  it('tells a screen reader politely, as one message, which page is working and with what', () => {
    const { rerender } = render(<Tabs initial="improve" />);
    expect(live()).toHaveAttribute('aria-live', 'polite');
    expect(live()).toHaveAttribute('aria-atomic', 'true');
    expect(live()).toBeEmptyDOMElement();
    rerender(<Tabs initial="improve" working={working} />);
    expect(live()).toHaveTextContent(`Improve is working. ${REASON}`);
    rerender(<Tabs initial="improve" />);
    expect(live()).toBeEmptyDOMElement();
  });

  it('is not a status of its own, so that it does not compete with the notices of the shell', () => {
    render(<Tabs initial="improve" working={working} />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(live()).not.toHaveAttribute('role');
  });

  it('is hidden from the eye, since the tab already says so, and takes no room in the page', () => {
    render(<Tabs initial="improve" working={working} />);
    expect(live()).toHaveClass('sr-only');
  });

  it('says nothing while the page is idle', () => {
    render(<Tabs initial="improve" />);
    expect(screen.queryByText('Working…')).toBeNull();
    expect(tab('Improve')).not.toHaveAttribute('aria-describedby');
    expect(tab('Improve')).not.toHaveAccessibleDescription();
  });

  it('opens another tab when it is clicked, as it does not decide whether the page may be left', () => {
    const onSelect = vi.fn();
    render(<Tabs initial="improve" working={working} onSelect={onSelect} />);
    fireEvent.click(tab('Review'));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('review');
  });
});

describe('a page panel', () => {
  it('is plain page content while there are no tabs', () => {
    render(<PageTabPanel base="t" page="review" active tabbed={false} className="stack">Choose a model</PageTabPanel>);
    const content = screen.getByText('Choose a model');
    expect(content).not.toHaveAttribute('role');
    expect(content).not.toHaveAttribute('id');
    expect(content).toBeVisible();
    expect(content).toHaveClass('stack');
  });

  it('is hidden, not removed, when it is not the page being shown', () => {
    render(<PageTabPanel base="t" page="review" active={false}>Findings</PageTabPanel>);
    expect(screen.getByText('Findings')).toHaveAttribute('hidden');
    expect(screen.queryByRole('tabpanel')).toBeNull();
  });
});

describe('the notices on the other pages', () => {
  const notices = (props: Partial<Parameters<typeof PageNotices>[0]> = {}) => (
    <PageNotices busy="" error="" onShowReview={props.onShowReview ?? vi.fn()} onReconnect={props.onReconnect ?? vi.fn()} {...props} />
  );

  it('shows nothing when the Review page has nothing to report', () => {
    const { container } = render(notices());
    expect(container).toBeEmptyDOMElement();
  });

  it('says what the checks on the Review page are doing, and goes there on request', () => {
    const onShowReview = vi.fn();
    render(notices({ busy: 'Foundry agent checking AI Readiness: i78, i79...', onShowReview }));
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('On the Review page: Foundry agent checking AI Readiness: i78, i79...');
    fireEvent.click(within(status).getByRole('button', { name: 'Open the Review page' }));
    expect(onShowReview).toHaveBeenCalledTimes(1);
  });

  it('points an error to the Review page without repeating it', () => {
    const onShowReview = vi.fn();
    render(notices({ error: 'Some checks could not finish. Use Retry failed checks; an execution error is not an assessment.', onShowReview }));
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('The last operation on the Review page did not complete.');
    expect(alert).not.toHaveTextContent('Retry failed checks');
    fireEvent.click(within(alert).getByRole('button', { name: 'Open the Review page' }));
    expect(onShowReview).toHaveBeenCalledTimes(1);
  });

  it('offers to reconnect when the session ended, with what the person has to do', () => {
    const onReconnect = vi.fn();
    render(notices({ error: `${SESSION_ENDED} Completed findings have been saved. Choose Reconnect and resume to carry on where it stopped.`, onReconnect }));
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Completed findings have been saved. Choose Reconnect and resume');
    expect(within(alert).queryByRole('button', { name: 'Open the Review page' })).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: 'Reconnect and resume' }));
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it('shows the work in progress rather than an old error', () => {
    render(notices({ busy: 'Writing the executive summary...', error: 'An old problem.' }));
    expect(screen.getByRole('status')).toHaveTextContent('Writing the executive summary...');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the sign-in bar it is given, even when nothing else is going on', () => {
    render(notices({ signIn: <button type="button">Sign in again</button> }));
    expect(screen.getByRole('button', { name: 'Sign in again' })).toBeVisible();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
