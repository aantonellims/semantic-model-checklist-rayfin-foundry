import { Trash2 } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Alert } from '@/evaluate/Frame';
import { Modal } from '@/evaluate/Modal';
import type { Outcome } from '@/evaluate/use-evaluation';
import { button, stop } from '@/ui';

type Props = {
  title: string;
  confirmLabel: string;
  busyLabel: string;
  children: ReactNode;
  onConfirm: () => Promise<Outcome>;
  onClose: () => void;
  returnTo?: HTMLElement | null;
  fallbackFocus?: () => HTMLElement | null;
};

/** Asks before something is removed. Cancel is where the keyboard starts; a failure is shown inside the dialog, where the person is looking. */
export function ConfirmDialog({ title, confirmLabel, busyLabel, children, onConfirm, onClose, returnTo, fallbackFocus }: Props) {
  const bodyId = useId();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  async function confirm() {
    if (saving) return;
    setSaving(true);
    setFailure('');
    const result = await onConfirm();
    if (!alive.current) return;
    setSaving(false);
    if (result.kind === 'done' || result.kind === 'ended') onClose();
    else setFailure(result.kind === 'failed' ? result.error : 'Another operation is still running. Try again when it finishes.');
  }

  return (
    <Modal title={title} icon={Trash2} busy={saving} onClose={onClose} returnTo={returnTo} fallbackFocus={fallbackFocus} describedBy={bodyId}
      footer={(
        <>
          <button type="button" className={button} data-autofocus disabled={saving} onClick={onClose}>Cancel</button>
          <button type="button" className={stop} disabled={saving} onClick={() => void confirm()}>{saving ? busyLabel : confirmLabel}</button>
        </>
      )}>
      <div className="space-y-3">
        <div id={bodyId} className="space-y-2.5 text-sm leading-relaxed text-slate-700">{children}</div>
        {failure && <Alert text={failure} />}
      </div>
    </Modal>
  );
}
