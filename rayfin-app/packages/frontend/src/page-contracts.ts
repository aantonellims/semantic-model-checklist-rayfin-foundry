import type { getRayfinClient } from '@/lib/rayfin-client';
import type { DataState, Finding, Run, Section } from '@/review-data';
import type { TokenNeeds } from '@/use-user-session';

export type Client = Awaited<ReturnType<typeof getRayfinClient>>;

/** The pages of a loaded review. Review is the original page; Improve and Evaluate need a loaded model. */
export type Page = 'review' | 'improve' | 'evaluate';
export const PAGES: readonly Page[] = ['review', 'improve', 'evaluate'];

/** What the shell (HostedChecklist) hands to the Improve and Evaluate pages. */
export interface PageProps {
  client: Client;
  run: Run;
  /** The checklist as the Review page shows it, in its order: the Improve page groups its findings and proposals by these sections. */
  sections: Section[];
  results: Finding[];
  signedIn: boolean;
  accountName: string;
  foundryReady: boolean;
  /** True while the shell itself is busy (loading a model, running checks): pages disable their actions. */
  shellBusy: boolean;
  /** Runs `work` with a fresh user token; the token is never kept in state. */
  withToken: <T>(needs: TokenNeeds, work: (userToken: string) => Promise<T>) => Promise<T>;
  /** Hands the output of `reviewState` (or any function that returns it) to the shell, so the Review page shows the change. */
  applyReviewState: (state: unknown) => void;
  /** Opens the details of one finding on the Review page. */
  openFinding: (itemId: string) => void;
  /** Switches to the Review page and runs these checks again (used after a change was applied to the model). */
  rerunItems: (itemIds: string[]) => void;
  /** Switches page. */
  goTo: (page: Page) => void;
  /** Whether the model held data when the server last asked; absent when it was not asked (a review loaded before the app did) or the answer was unclear. */
  dataState?: DataState;
  /**
   * A page calls this with a short plain sentence (for example "A change is being applied to the model.") while it has work that stops
   * when the page is left, and with null when it is idle. The shell then asks before the person leaves the page, and marks its tab as working.
   * The sentence is cleared by the shell when the page is left; a page needs no clean-up call.
   */
  setBusy?: (reason: string | null) => void;
  /**
   * The Improve page calls this with the number of proposals that wait for review, or with null when it does not know. The shell shows it on
   * the Improve tab, also while another page is shown (hidden for null and for 0).
   */
  reportCount?: (count: number | null) => void;
  /**
   * A page calls this after it changed what the evaluation of the model says: a run finished, its data was deleted, or a change was applied
   * to or restored on the model (which makes every evaluation out of date). The shell then reads the approval again, so that the Evaluate tab
   * and the Final approval panel show the evaluation as the server has it. It returns at once and shows nothing while it works; when the read
   * fails, the evaluation the shell already has stays. The shell also reads it by itself when the person comes back to the Review page.
   */
  refreshGate?: () => void;
}
