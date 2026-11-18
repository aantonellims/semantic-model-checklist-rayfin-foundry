import { ChevronDown, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { button } from '@/ui';

export type MenuItem = { id: string; label: string; hint?: string; onSelect: () => void };

type Props = { label: string; icon?: LucideIcon; items: MenuItem[]; disabled?: boolean };

/**
 * A button that opens a short list of actions, with the keyboard behaviour of a menu: Arrow keys, Home and End move, Escape closes and gives the
 * focus back to the button, Tab leaves, and a click outside closes it.
 */
export function Menu({ label, icon: Icon, items, disabled }: Props) {
  const [open, setOpen] = useState(false);
  const buttonId = useId();
  const menuId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const entries = useRef<(HTMLButtonElement | null)[]>([]);
  const start = useRef(0);
  const shown = open && !disabled;

  useEffect(() => {
    if (!shown) return;
    entries.current[start.current]?.focus();
    const away = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [shown]);

  const openAt = (index: number) => {
    start.current = index;
    setOpen(true);
  };
  const close = (returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) trigger.current?.focus();
  };

  function onTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      openAt(0);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      openAt(items.length - 1);
    }
  }

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = entries.current.findIndex((entry) => entry === document.activeElement);
    const move = (to: number) => {
      event.preventDefault();
      entries.current[(to + items.length) % items.length]?.focus();
    };
    if (event.key === 'ArrowDown') move(index + 1);
    else if (event.key === 'ArrowUp') move(index <= 0 ? items.length - 1 : index - 1);
    else if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(items.length - 1);
    else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === 'Tab') close(false);
  }

  return (
    <div ref={root} className="relative inline-block">
      <button ref={trigger} id={buttonId} type="button" className={button} disabled={disabled} aria-haspopup="menu" aria-expanded={shown} aria-controls={shown ? menuId : undefined}
        onClick={() => (shown ? close(false) : openAt(0))} onKeyDown={onTriggerKeyDown}>
        {Icon && <Icon className="size-4" aria-hidden />}
        {label}
        <ChevronDown className="size-4" aria-hidden />
      </button>
      {shown && (
        <div id={menuId} role="menu" aria-labelledby={buttonId} onKeyDown={onMenuKeyDown}
          className="absolute right-0 z-20 mt-1.5 w-72 max-w-[85vw] rounded-xl border border-slate-200 bg-white p-1.5 shadow-lg ring-1 ring-slate-900/5">
          {items.map((item, index) => (
            <button key={item.id} ref={(node) => { entries.current[index] = node; }} type="button" role="menuitem" tabIndex={-1}
              className="flex w-full flex-col gap-0.5 rounded-lg px-3 py-2 text-left text-sm text-slate-800 hover:bg-primary/5 focus-visible:bg-primary/10 focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => {
                close(true);
                item.onSelect();
              }}>
              <span className="font-medium">{item.label}</span>
              {item.hint && <span className="text-xs text-slate-500">{item.hint}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
