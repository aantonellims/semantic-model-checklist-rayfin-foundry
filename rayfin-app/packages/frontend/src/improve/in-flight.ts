import type { ImproveState, Proposal } from '@/improve-data';
import { improveTiming } from '@/improve/timing';
import { isSessionLost } from '@/session-recovery';

/**
 * A proposal takes the agent 30 to 180 seconds and runs on the server, so leaving the page does not stop it. The page that asked for it is gone,
 * though, and the page that comes back loads the plan once: it would never learn that the proposal arrived. This remembers, for each review,
 * which proposal is being prepared, so that the page that comes back after the page was left can look for its result.
 */

/** How long the page looks for such a proposal, counted from when it was asked for: about as long as the longest call the page waits for. */
export const PROPOSAL_WAIT_MS = 4 * 60 * 1000;

export type InFlight = {
  itemId: string; title: string; startedAt: number;
  /** How many findings of "Propose all" were waiting behind this one: the page that ran the loop is gone, so nothing starts them. */
  queued: number;
  /** The proposal the item already had when the call started (an out-of-date one), to tell its replacement from it: the server keeps the id of an item's proposal. */
  before?: { id: string; createdAt: string; revision?: string };
};

const inFlight = new Map<string, InFlight>();

/** A proposal was asked for. Other reviews' entries that are too old to matter any more are dropped on the way. */
export function startedProposal(runId: string, entry: InFlight): void {
  const now = Date.now();
  for (const [key, other] of inFlight) if (now - other.startedAt >= PROPOSAL_WAIT_MS) inFlight.delete(key);
  inFlight.set(runId, entry);
}

/** The call ended while the page was open, so the page knows how it went: there is nothing left to look for. */
export function settledProposal(runId: string, entry: InFlight): void {
  if (inFlight.get(runId) === entry) inFlight.delete(runId);
}

/** What was being prepared when this review's page was left, if that is recent enough to still be waited for. */
export function leftProposal(runId: string): InFlight | undefined {
  const entry = inFlight.get(runId);
  if (!entry) return undefined;
  if (Date.now() - entry.startedAt < PROPOSAL_WAIT_MS) return entry;
  inFlight.delete(runId);
  return undefined;
}

/** The look for it ended while the page was open, with the proposal or without it. */
export function forgetProposal(runId: string): void {
  inFlight.delete(runId);
}

/** For the specs: nothing carries over from one test to the next. */
export function forgetAllProposals(): void {
  inFlight.clear();
}

/** Whether the item has a proposal that was made after the call started: one where there was none, or one that replaced the one it had. */
export function hasArrived(entry: InFlight, proposals: readonly Proposal[]): boolean {
  const found = proposals.find((proposal) => proposal.itemId === entry.itemId);
  if (!found) return false;
  if (!entry.before) return true;
  if (found.id !== entry.before.id) return true;
  if (found.revision || entry.before.revision) return found.revision !== entry.before.revision;
  return found.createdAt !== entry.before.createdAt;
}

type Look = {
  entry: InFlight;
  /** False once the page is gone. */
  active: () => boolean;
  /** The existing call that loads the state. */
  load: () => Promise<ImproveState>;
  onState: (state: ImproveState) => void;
};

/**
 * Asks for the state again and again until the proposal is in it, the time for it is over, or the page is gone. A call that did not get
 * through is simply asked again at the next round; a session that has ended is the one failure that stops the look, and is handed on.
 */
export async function lookForProposal({ entry, active, load, onState }: Look): Promise<'arrived' | 'expired' | 'gone'> {
  for (;;) {
    if (Date.now() - entry.startedAt >= PROPOSAL_WAIT_MS) return 'expired';
    await improveTiming.pause(improveTiming.recoverMs);
    if (!active()) return 'gone';
    let state: ImproveState;
    try {
      state = await load();
    } catch (failure) {
      if (isSessionLost(failure)) throw failure;
      continue;
    }
    if (!active()) return 'gone';
    onState(state);
    if (hasArrived(entry, state.proposals)) return 'arrived';
  }
}

const REMAINING = 'The remaining findings were not proposed: choose Propose all quick wins again.';
const rest = (entry: InFlight) => (entry.queued > 0 ? ` ${REMAINING}` : '');

/** What the status line says while the page looks. */
export const lookingForText = (entry: InFlight) => `A proposal for “${entry.title}” was being prepared when you left. Looking for its result…${rest(entry)}`;
export const arrivedText = (entry: InFlight) => `The proposal arrived.${rest(entry)}`;
export const missedText = (entry: InFlight) => `A proposal for “${entry.title}” was being prepared when you left. It did not arrive. You can ask for it again.${rest(entry)}`;
