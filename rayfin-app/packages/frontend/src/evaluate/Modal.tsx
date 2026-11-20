import { X, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { tabbables } from '@/evaluate/dom';
import { button, iconTile } from '@/ui';

type Props = {
  title: string;
  icon?: LucideIcon;
  wide?: boolean;
  /** While something is being saved the dialog cannot be closed. */
  busy?: boolean;
  onClose: () => void;
  /** The control that opened the dialog, which gets the focus back. Not every browser focuses a button that is clicked, so it is named, not looked up. */
  returnTo?: HTMLElement | null;
  /** Where the focus goes when that control is gone, for example the row of a question that was deleted. */
  fallbackFocus?: () => HTMLElement | null;
  describedBy?: string;
  children: ReactNode;
  footer: ReactNode;
};

/**
 * A dialog that keeps the keyboard inside it: the focus starts on the control marked `data-autofocus` (or the first one), Tab and Shift+Tab
 * go round, Escape closes it, and the focus goes back to the control that opened it. Rendered on the body, because a card that animates would
 * otherwise become the containing block of this full-screen layer.
 */
export function Modal({ title, icon: Icon, wide, busy, onClose, returnTo, fallbackFocus, describedBy, children, footer }: Props) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const latest = useRef({ busy, onClose, returnTo, fallbackFocus });
  useEffect(() => { latest.current = { busy, onClose, returnTo, fallbackFocus }; });

  useEffect(() => {
    const opener = latest.current.returnTo ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const root = panel.current;
    const first = root?.querySelector<HTMLElement>('[data-autofocus]') ?? (root ? tabbables(root).find((element) => element.getAttribute('aria-label') !== 'Close') : undefined);
    (first ?? root)?.focus();
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !latest.current.busy) latest.current.onClose();
    };
    document.addEventListener('keydown', onEscape);
    return () => {
      document.removeEventListener('keydown', onEscape);
      (opener?.isConnected ? opener : latest.current.fallbackFocus?.())?.focus();
    };
  }, []);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Tab' || !panel.current) return;
    const stops = tabbables(panel.current);
    const first = stops[0];
    const last = stops[stops.length - 1];
    const active = document.activeElement;
    if (!first) event.preventDefault();
    else if (event.shiftKey && (active === first || active === panel.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm">
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={describedBy} tabIndex={-1} onKeyDown={onKeyDown}
        className={`rise flex max-h-[92vh] w-full flex-col rounded-2xl bg-white shadow-2xl ring-1 ring-slate-900/10 outline-none ${wide ? 'max-w-2xl' : 'max-w-lg'}`}>
        <div className="flex items-start gap-3 border-b border-slate-100 px-6 py-4">
          {Icon && <span className={iconTile}><Icon className="size-[18px]" aria-hidden /></span>}
          <h3 id={titleId} className="min-w-0 flex-1 pt-1 text-lg font-semibold text-slate-900">{title}</h3>
          <button type="button" className={`${button} px-2.5!`} aria-label="Close" disabled={busy} onClick={onClose}><X className="size-4" aria-hidden /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto overscroll-contain px-6 py-5">{children}</div>
        <div className="flex flex-wrap items-center justify-end gap-3 rounded-b-2xl border-t border-slate-100 bg-slate-50/70 px-6 py-4">{footer}</div>
      </div>
    </div>,
    document.body,
  );
}
