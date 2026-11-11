import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LeavePageDialog } from '@/LeavePageDialog';

const REASON = 'A change is being applied to the model.';
const WHAT_HAPPENS = 'If you leave this page, the step that is running now finishes on the server and its result is kept, but the next steps wait until you come back and continue.';

function open(props: Partial<Parameters<typeof LeavePageDialog>[0]> = {}) {
  const onStay = vi.fn();
  const onLeave = vi.fn();
  const view = render(<LeavePageDialog reason={REASON} onStay={onStay} onLeave={onLeave} {...props} />);
  return { onStay, onLeave, ...view };
}
const dialog = () => screen.getByRole('alertdialog', { name: 'Leave this page?' });
const stay = () => screen.getByRole('button', { name: 'Stay on this page' });
const leave = () => screen.getByRole('button', { name: 'Leave this page' });

describe('the question before a busy page is left', () => {
  it('is a modal alert dialog, named by its question and described by what is going on', () => {
    open();
    expect(dialog()).toHaveAttribute('aria-modal', 'true');
    expect(dialog()).toHaveAccessibleDescription(`${REASON} ${WHAT_HAPPENS}`);
  });

  it('has the two answers and nothing else to reach', () => {
    open();
    expect(within(dialog()).getAllByRole('button').map((entry) => entry.textContent)).toEqual(['Stay on this page', 'Leave this page']);
  });

  it.each([
    ['A change is being applied.', 'A change is being applied.'],
    ['A change is being applied', 'A change is being applied.'],
    ['Is it still running?', 'Is it still running?'],
    ['Still working…', 'Still working…'],
    ['Almost there!', 'Almost there!'],
  ])('reads "%s" as a sentence, so that the explanation follows it cleanly', (reason, sentence) => {
    open({ reason });
    expect(dialog()).toHaveAccessibleDescription(`${sentence} ${WHAT_HAPPENS}`);
  });

  it('says that the work is over when the page has no reason any more, instead of describing work that is not running', () => {
    open({ reason: undefined });
    expect(dialog()).toHaveAccessibleDescription('The work on this page has finished, so you can leave it now.');
    expect(dialog()).not.toHaveTextContent('next steps wait');
    expect(within(dialog()).getAllByRole('button')).toHaveLength(2);
  });

  it('follows the reason when the page changes it while the question is open', () => {
    const { rerender, onStay, onLeave } = open();
    rerender(<LeavePageDialog reason="The proposal is ready." onStay={onStay} onLeave={onLeave} />);
    expect(dialog()).toHaveAccessibleDescription(`The proposal is ready. ${WHAT_HAPPENS}`);
    rerender(<LeavePageDialog onStay={onStay} onLeave={onLeave} />);
    expect(dialog()).toHaveAccessibleDescription('The work on this page has finished, so you can leave it now.');
  });

  it('starts with the keyboard focus on Stay on this page, the safe answer', () => {
    open();
    expect(stay()).toHaveFocus();
  });

  it('stays only when the person chooses to stay', () => {
    const { onStay, onLeave } = open();
    fireEvent.click(stay());
    expect(onStay).toHaveBeenCalledOnce();
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('leaves only when the person chooses to leave', () => {
    const { onStay, onLeave } = open();
    fireEvent.click(leave());
    expect(onLeave).toHaveBeenCalledOnce();
    expect(onStay).not.toHaveBeenCalled();
  });

  it('stays on Escape, wherever the focus is in it, and keeps the key from reaching anything behind', () => {
    const behind = vi.fn();
    const onStay = vi.fn();
    const onLeave = vi.fn();
    render(<div onKeyDown={behind}><LeavePageDialog reason={REASON} onStay={onStay} onLeave={onLeave} /></div>);
    leave().focus();
    fireEvent.keyDown(leave(), { key: 'Escape' });
    fireEvent.keyDown(dialog(), { key: 'Escape' });
    expect(onStay).toHaveBeenCalledTimes(2);
    expect(onLeave).not.toHaveBeenCalled();
    expect(behind).not.toHaveBeenCalled();
  });

  it.each(['Enter', ' ', 'a', 'ArrowRight'])('does not take "%s" pressed on the dialog itself for an answer', (key) => {
    const { onStay, onLeave } = open();
    fireEvent.keyDown(dialog(), { key });
    expect(onStay).not.toHaveBeenCalled();
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('keeps Tab inside, going round the two buttons, and keeps the browser from moving the focus on its own', () => {
    open();
    expect(fireEvent.keyDown(stay(), { key: 'Tab' })).toBe(false);
    expect(leave()).toHaveFocus();
    expect(fireEvent.keyDown(leave(), { key: 'Tab' })).toBe(false);
    expect(stay()).toHaveFocus();
  });

  it('keeps Shift+Tab inside as well, in the other direction', () => {
    open();
    expect(fireEvent.keyDown(stay(), { key: 'Tab', shiftKey: true })).toBe(false);
    expect(leave()).toHaveFocus();
    expect(fireEvent.keyDown(leave(), { key: 'Tab', shiftKey: true })).toBe(false);
    expect(stay()).toHaveFocus();
  });

  it('brings the focus back to a button when it was on the dialog itself, as after a click on its text', () => {
    open();
    dialog().focus();
    fireEvent.keyDown(dialog(), { key: 'Tab' });
    expect(stay()).toHaveFocus();
    dialog().focus();
    fireEvent.keyDown(dialog(), { key: 'Tab', shiftKey: true });
    expect(leave()).toHaveFocus();
  });

  it('does not take a click on the dark area for an answer, nor lets that click take the focus out', () => {
    const { onStay, onLeave } = open();
    const backdrop = dialog().parentElement as HTMLElement;
    expect(fireEvent.mouseDown(backdrop)).toBe(false);
    fireEvent.click(backdrop);
    expect(stay()).toHaveFocus();
    expect(onStay).not.toHaveBeenCalled();
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('leaves the mouse alone everywhere inside the dialog', () => {
    open();
    expect(fireEvent.mouseDown(leave())).toBe(true);
    expect(fireEvent.mouseDown(screen.getByText('Leave this page?'))).toBe(true);
  });
});
