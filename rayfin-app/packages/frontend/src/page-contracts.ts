import type { getRayfinClient } from '@/lib/rayfin-client';
import type { Finding, Run, Section } from '@/review-data';
import type { TokenNeeds } from '@/use-user-session';

export type Client = Awaited<ReturnType<typeof getRayfinClient>>;

/** The pages of a loaded review. Review is the original page; Improve and Evaluate need a loaded model. */
export type Page = 'review' | 'improve' | 'evaluate';
export const PAGES: readonly Page[] = ['review', 'improve', 'evaluate'];

/** What the shell (HostedChecklist) hands to the Improve and Evaluate pages. */
export interface PageProps {
  client: Client;
  run: Run;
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
}
