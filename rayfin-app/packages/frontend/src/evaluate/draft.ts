/**
 * The business context typed in step 1, kept for as long as the app is open: the page is left whenever another tab is shown, and what was typed must
 * still be there when the person comes back. It belongs to one evaluation, so loading another model starts from nothing.
 */
let kept: { runId: string; text: string } | undefined;

/** What was typed in the business context of this evaluation, or undefined when nothing was typed (or the typing belonged to another model). */
export function keptContext(runId: string): string | undefined {
  if (kept?.runId !== runId) kept = undefined;
  return kept?.text;
}

export function keepContext(runId: string, text: string): void {
  kept = { runId, text };
}

/** For the specs: nothing carries over from one test to the next. */
export function forgetContext(): void {
  kept = undefined;
}
