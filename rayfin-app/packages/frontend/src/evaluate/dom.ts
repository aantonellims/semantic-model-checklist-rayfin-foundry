const FOCUSABLE = 'a[href], button:not(:disabled), textarea:not(:disabled), input:not(:disabled), select:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';

/** The id of the card of a step, which the flow indicator scrolls to. */
export const stepAnchor = (step: 'write' | 'review' | 'run' | 'results') => `evaluate-step-${step}`;

/** What the Tab key can reach inside `root`, in the order it reaches it: nothing hidden in a closed disclosure, except the control that opens it. */
export function tabbables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)]
    .filter((element) => {
      const closed = element.closest('details:not([open])');
      return !closed || (element.tagName === 'SUMMARY' && element.parentElement === closed);
    })
    // A selector list is not always answered in document order (jsdom groups the matches by selector); the order of the page is the one that counts.
    .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
}

/** Scrolls the app's own window to an element and puts the keyboard focus on it, without a second scroll. */
export function bringIntoView(target: HTMLElement | null | undefined): void {
  if (!target) return;
  const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  target.scrollIntoView?.({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
  target.focus({ preventScroll: true });
}

/** Saves text as a file the way the Review page does its reports. */
export function downloadFile(content: BlobPart, type: string, name: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
