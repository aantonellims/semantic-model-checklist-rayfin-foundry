import { Hourglass } from 'lucide-react';
import { useEffect, useId, useRef, type KeyboardEvent, type MouseEvent } from 'react';
import { button, iconTile, primary } from '@/ui';

/** The reason as a sentence, whether or not the page ended it with a full stop. */
const sentence = (text: string) => (/[.!?\u2026]$/.test(text) ? text : `${text}.`);

type Props = {
  /** What the page is busy with. Undefined when that work finished while the question was open: leaving is then safe. */
  reason?: string;
  onStay: () => void;
  onLeave: () => void;
};

/**
 * Asks before a page that is busy is left. The safe answer is the default: the focus starts on "Stay on this page", Escape stays, a click
 * outside does nothing, and Tab only goes round the two buttons.
 */
export function LeavePageDialog({ reason, onStay, onLeave }: Props) {
  const titleId = useId();
  const bodyId = useId();
  const stay = useRef<HTMLButtonElement>(null);
  const leave = useRef<HTMLButtonElement>(null);
  useEffect(() => { stay.current?.focus(); }, []);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onStay();
      return;
    }
    if (event.key !== 'Tab') return;
    const stops = [stay.current, leave.current].filter((stop): stop is HTMLButtonElement => !!stop);
    const at = stops.findIndex((stop) => stop === document.activeElement);
    const to = event.shiftKey ? (at < 0 ? stops.length - 1 : (at - 1 + stops.length) % stops.length) : (at + 1) % stops.length;
    event.preventDefault();
    stops[to]?.focus();
  }
  // A click on the dark area must neither answer the question nor take the focus out of it.
  function keepFocus(event: MouseEvent<HTMLDivElement>) {
    if (event.target === event.currentTarget) event.preventDefault();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm" onMouseDown={keepFocus}>
      <div role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={bodyId} tabIndex={-1} onKeyDown={onKeyDown}
        className="rise w-full max-w-md space-y-4 rounded-2xl bg-white p-6 shadow-2xl ring-1 ring-slate-900/10 outline-none">
        <div className="flex items-start gap-3">
          <span className={iconTile}><Hourglass className="size-[18px]" aria-hidden /></span>
          <h3 id={titleId} className="pt-1 text-lg font-semibold text-slate-900">Leave this page?</h3>
        </div>
        <p id={bodyId} className="text-sm leading-relaxed text-slate-700">
          {reason
            ? `${sentence(reason)} If you leave this page, the step that is running now finishes on the server and its result is kept, but the next steps wait until you come back and continue.`
            : 'The work on this page has finished, so you can leave it now.'}
        </p>
        <div className="flex flex-wrap justify-end gap-3 pt-1">
          <button ref={stay} type="button" className={primary} onClick={onStay}>Stay on this page</button>
          <button ref={leave} type="button" className={button} onClick={onLeave}>Leave this page</button>
        </div>
      </div>
    </div>
  );
}
