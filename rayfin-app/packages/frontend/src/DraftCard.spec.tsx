import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DraftCard } from '@/DraftCard';
import type { Draft } from '@/review-data';

const SETTINGS = 'https://app.fabric.microsoft.com/groups/ws/datasets/model/details?experience=power-bi';
const DATA_AGENT = 'https://app.fabric.microsoft.com/groups/ws/dataagents/agent';
const draft = (overrides: Partial<Draft> = {}): Draft => ({
  target: 'AI instructions', title: 'Time periods', text: 'The fiscal year starts in July.\nUse the last 12 months when no period is named.',
  steps: ['Open Prep data for AI.', 'Choose Add AI instructions.', 'Paste the text and select Apply.'], warnings: ['Check the dates against your calendar first.'], ...overrides,
});

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, 'clipboard');
  Reflect.deleteProperty(document, 'execCommand');
});

const clipboard = (writeText: () => Promise<void>) => Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
const copyButton = () => screen.getByRole('button', { name: 'Copy' });
const status = () => screen.getByRole('status');

describe('the draft card', () => {
  it('shows what to paste, where it goes and how, and says that nothing is changed', () => {
    render(<DraftCard draft={draft()} settingsUrl={SETTINGS} />);
    const card = screen.getByRole('region', { name: 'Time periods' });
    expect(within(card).getByRole('heading', { level: 3, name: 'Time periods' })).toBeVisible();
    expect(within(card).getByText('AI instructions')).toBeVisible();
    expect(within(card).getByText('Where to paste it:')).toHaveClass('sr-only');
    expect(within(card).getByText(/The app does not change the model or any setting/)).toBeVisible();
    const text = within(card).getByRole('textbox', { name: 'Text to paste' });
    expect(text).toHaveValue('The fiscal year starts in July.\nUse the last 12 months when no period is named.');
    expect(text).toHaveAttribute('readonly');
    const steps = within(card).getAllByRole('list').find((list) => list.tagName === 'OL');
    expect(steps).toBeDefined();
    expect(within(steps as HTMLElement).getAllByRole('listitem').map((item) => item.textContent)).toEqual([...draft().steps, 'Back in this app, choose Reload the model on the Improve page: the review reads what you saved, and you can run the checks it lists again.']);
    expect(within(card).getByRole('heading', { level: 4, name: 'Steps' })).toBeVisible();
  });

  it('keeps only the steps of a Data Agent draft: the review does not read the instructions of the Data Agent again', () => {
    render(<DraftCard draft={draft({ target: 'Data Agent instructions' })} settingsUrl={SETTINGS} dataAgentUrl={DATA_AGENT} />);
    const steps = screen.getAllByRole('list').find((list) => list.tagName === 'OL') as HTMLElement;
    expect(within(steps).getAllByRole('listitem').map((item) => item.textContent)).toEqual(draft().steps);
  });

  it('sends a draft of the publishing description to the Data Agent too, without the reload step of the model', () => {
    render(<DraftCard draft={draft({ target: 'Data Agent publishing description' })} settingsUrl={SETTINGS} dataAgentUrl={DATA_AGENT} />);
    expect(screen.getByRole('link', { name: /Open the Data Agent/ })).toHaveAttribute('href', DATA_AGENT);
    const steps = screen.getAllByRole('list').find((list) => list.tagName === 'OL') as HTMLElement;
    expect(within(steps).getAllByRole('listitem').map((item) => item.textContent)).toEqual(draft().steps);
  });

  it('sends synonyms to Power BI Desktop, never to Prep data for AI, which has no synonyms editor', () => {
    render(<DraftCard draft={draft({ target: 'Synonyms' })} settingsUrl={SETTINGS} />);
    expect(screen.queryByRole('link', { name: /Open Prep data for AI/ })).toBeNull();
    expect(screen.getByText('Add them in Power BI Desktop: in Model view, the Synonyms box of the Properties pane. Prep data for AI has no synonyms editor.')).toBeVisible();
  });

  it('has no diff and nothing to download', () => {
    render(<DraftCard draft={draft()} settingsUrl={SETTINGS} />);
    expect(screen.queryByRole('button', { name: /Download/ })).toBeNull();
    expect(screen.queryByText(/proposal on a copy/)).toBeNull();
  });

  it('lists the warnings, and has no warning block when there are none', () => {
    const { rerender } = render(<DraftCard draft={draft({ warnings: ['Check the dates first.', 'Keep it short.'] })} settingsUrl={SETTINGS} />);
    expect(screen.getByText('Before you paste it')).toBeVisible();
    expect(screen.getByText('Check the dates first.')).toBeVisible();
    expect(screen.getByText('Keep it short.')).toBeVisible();
    rerender(<DraftCard draft={draft({ warnings: [] })} settingsUrl={SETTINGS} />);
    expect(screen.queryByText('Before you paste it')).toBeNull();
  });

  it('opens Prep data for AI in a new tab that cannot reach back into the app', () => {
    render(<DraftCard draft={draft()} settingsUrl={SETTINGS} />);
    const link = screen.getByRole('link', { name: 'Open Prep data for AI' });
    expect(link).toHaveAttribute('href', SETTINGS);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it.each(['', 'javascript:alert(1)', 'http://app.fabric.microsoft.com/groups', 'not a url'])('shows no link for the settings address "%s"', (settingsUrl) => {
    render(<DraftCard draft={draft()} settingsUrl={settingsUrl} />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('The link to the settings page is not available.')).toBeVisible();
  });

  it('sends the instructions of a Data Agent to the Data Agent, not to Prep data for AI', () => {
    render(<DraftCard draft={draft({ target: 'Data Agent instructions' })} settingsUrl={SETTINGS} dataAgentUrl={DATA_AGENT} />);
    const link = screen.getByRole('link', { name: 'Open the Data Agent' });
    expect(link).toHaveAttribute('href', DATA_AGENT);
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.queryByRole('link', { name: 'Open Prep data for AI' })).toBeNull();
  });

  it('does not send Data Agent instructions to Prep data for AI when it has no Data Agent to open', () => {
    render(<DraftCard draft={draft({ target: 'Data Agent instructions' })} settingsUrl={SETTINGS} />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('The link to the settings page is not available.')).toBeVisible();
  });

  it('copies the text with the Clipboard API and confirms it, then lets the confirmation go', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    clipboard(writeText);
    render(<DraftCard draft={draft()} settingsUrl={SETTINGS} />);
    expect(status()).toBeEmptyDOMElement();
    await act(async () => { fireEvent.click(copyButton()); });
    expect(writeText).toHaveBeenCalledExactlyOnceWith(draft().text);
    expect(within(status()).getByText('Copied')).toBeVisible();
    expect(status()).toHaveTextContent('Copied to the clipboard');
    act(() => { vi.advanceTimersByTime(2_900); });
    expect(within(status()).getByText('Copied')).toBeVisible();
    act(() => { vi.advanceTimersByTime(200); });
    expect(status()).toBeEmptyDOMElement();
  });

  it('keeps the button named "Copy" while it says Copied, so it can be found and used again', async () => {
    clipboard(async () => undefined);
    render(<DraftCard draft={draft()} settingsUrl={SETTINGS} />);
    await act(async () => { fireEvent.click(copyButton()); });
    expect(screen.getByRole('button', { name: 'Copy' })).toBeEnabled();
  });

  it('restarts the confirmation when the text is copied again', async () => {
    vi.useFakeTimers();
    clipboard(async () => undefined);
    render(<DraftCard draft={draft()} settingsUrl={SETTINGS} />);
    await act(async () => { fireEvent.click(copyButton()); });
    act(() => { vi.advanceTimersByTime(2_000); });
    await act(async () => { fireEvent.click(copyButton()); });
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(within(status()).getByText('Copied')).toBeVisible();
    act(() => { vi.advanceTimersByTime(1_100); });
    expect(status()).toBeEmptyDOMElement();
  });

  it('selects the text and copies the selection when the browser has no Clipboard API', async () => {
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    render(<DraftCard draft={draft()} settingsUrl={SETTINGS} />);
    await act(async () => { fireEvent.click(copyButton()); });
    expect(execCommand).toHaveBeenCalledExactlyOnceWith('copy');
    const text = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Text to paste' });
    expect(text.selectionStart).toBe(0);
    expect(text.selectionEnd).toBe(draft().text.length);
    expect(within(status()).getByText('Copied')).toBeVisible();
  });

  it('falls back to copying the selection when the Clipboard API is blocked in the frame', async () => {
    const writeText = vi.fn(async () => { throw new DOMException('The Clipboard API has been blocked.', 'NotAllowedError'); });
    clipboard(writeText);
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    render(<DraftCard draft={draft()} settingsUrl={SETTINGS} />);
    await act(async () => { fireEvent.click(copyButton()); });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(execCommand).toHaveBeenCalledExactlyOnceWith('copy');
    expect(within(status()).getByText('Copied')).toBeVisible();
  });

  it('says so, and leaves the text selected for Ctrl+C, when nothing can copy it', async () => {
    clipboard(async () => { throw new DOMException('Blocked.', 'NotAllowedError'); });
    Object.defineProperty(document, 'execCommand', { value: vi.fn(() => false), configurable: true });
    render(<DraftCard draft={draft()} settingsUrl={SETTINGS} />);
    await act(async () => { fireEvent.click(copyButton()); });
    expect(status()).toHaveTextContent('Copying is not allowed here. The text is selected: press Ctrl+C to copy it.');
    expect(screen.queryByText('Copied')).toBeNull();
    const text = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Text to paste' });
    expect(text).toHaveFocus();
    expect(text.selectionEnd - text.selectionStart).toBe(draft().text.length);
  });

  it('says so, and leaves the text selected, when the browser has neither way to copy', async () => {
    render(<DraftCard draft={draft()} settingsUrl={SETTINGS} />);
    await act(async () => { fireEvent.click(copyButton()); });
    expect(status()).toHaveTextContent('Copying is not allowed here');
    const text = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Text to paste' });
    expect(text).toHaveFocus();
    expect(text.selectionEnd - text.selectionStart).toBe(draft().text.length);
  });

  it('says so, and leaves the text selected, when copying the selection throws', async () => {
    Object.defineProperty(document, 'execCommand', { value: vi.fn(() => { throw new Error('Not supported.'); }), configurable: true });
    render(<DraftCard draft={draft()} settingsUrl={SETTINGS} />);
    await act(async () => { fireEvent.click(copyButton()); });
    expect(status()).toHaveTextContent('Copying is not allowed here');
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Text to paste' })).toHaveFocus();
  });

  it('replaces the failure message with the confirmation when a later try works', async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new DOMException('Blocked.', 'NotAllowedError')).mockResolvedValueOnce(undefined);
    clipboard(writeText);
    render(<DraftCard draft={draft()} settingsUrl={SETTINGS} />);
    await act(async () => { fireEvent.click(copyButton()); });
    expect(status()).toHaveTextContent('Copying is not allowed here');
    await act(async () => { fireEvent.click(copyButton()); });
    expect(within(status()).getByText('Copied')).toBeVisible();
    expect(status()).not.toHaveTextContent('Copying is not allowed here');
  });

  it('leaves no timer behind when the card goes away while it says Copied', async () => {
    vi.useFakeTimers();
    clipboard(async () => undefined);
    const { unmount } = render(<DraftCard draft={draft()} settingsUrl={SETTINGS} />);
    await act(async () => { fireEvent.click(copyButton()); });
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('makes room for a long draft without growing without bound', () => {
    const { rerender } = render(<DraftCard draft={draft({ text: 'one line' })} settingsUrl={SETTINGS} />);
    expect(screen.getByRole('textbox', { name: 'Text to paste' })).toHaveAttribute('rows', '5');
    rerender(<DraftCard draft={draft({ text: Array.from({ length: 40 }, (_, index) => `line ${index}`).join('\n') })} settingsUrl={SETTINGS} />);
    expect(screen.getByRole('textbox', { name: 'Text to paste' })).toHaveAttribute('rows', '14');
  });

  it('shows markup in a draft as text, never as markup', () => {
    render(<DraftCard draft={draft({ title: '<b>Bold</b>', text: '<img src=x onerror=alert(1)>', steps: ['<script>alert(1)</script>'] })} settingsUrl={SETTINGS} />);
    expect(screen.getByRole('heading', { name: '<b>Bold</b>' })).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Text to paste' })).toHaveValue('<img src=x onerror=alert(1)>');
    expect(screen.getByText('<script>alert(1)</script>')).toBeVisible();
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('script')).toBeNull();
  });
});
