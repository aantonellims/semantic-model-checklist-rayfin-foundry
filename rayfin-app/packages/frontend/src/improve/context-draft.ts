import type { ImproveContext } from '@/improve-data';

/**
 * What was typed in Step 1 and not saved yet. Leaving the tab unmounts the page, and the typing would go with it. It is kept here for the review it
 * belongs to, until it is saved, put back as it was saved, or another review is opened (a draft of one model must never turn up in another).
 */
let kept: { runId: string; draft: ImproveContext } | undefined;

/** The draft of this review, if there is one. Asking for another review's draft is how a draft of an earlier review is let go. */
export function unsavedDraft(runId: string): ImproveContext | undefined {
  if (kept && kept.runId !== runId) kept = undefined;
  return kept?.draft;
}

export function keepUnsavedDraft(runId: string, draft: ImproveContext): void {
  kept = { runId, draft };
}

export function dropUnsavedDraft(runId: string): void {
  if (kept?.runId === runId) kept = undefined;
}

/** For the specs: nothing carries over from one test to the next. */
export function forgetAllDrafts(): void {
  kept = undefined;
}
