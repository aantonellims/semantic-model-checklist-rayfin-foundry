import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { improveStateFrom, proposalFrom, type ImproveState, type Proposal } from '@/improve-data';
import {
  arrivedText, forgetAllProposals, forgetProposal, hasArrived, leftProposal, lookForProposal, lookingForText, missedText, PROPOSAL_WAIT_MS, settledProposal, startedProposal, type InFlight,
} from '@/improve/in-flight';
import { improveTiming } from '@/improve/timing';
import { proposal, statePayload, type ProposalPayload } from '@/test/fixtures-improve';

const NOW = new Date('2026-11-11T10:00:00.000Z');
const entry = (overrides: Partial<InFlight> = {}): InFlight => ({ itemId: 'i16', title: 'Measures have descriptions', queued: 0, startedAt: Date.now(), ...overrides });
const made = (overrides: Partial<Proposal> = {}): Proposal => proposalFrom({ ...proposal(), ...overrides });
const stateWith = (...entries: ProposalPayload[]): ImproveState => improveStateFrom(statePayload({ proposals: entries }));
const unauthorized = () => Object.assign(new Error('HTTP Error 401'), { status: 401 });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  forgetAllProposals();
});
afterEach(() => {
  vi.useRealTimers();
  forgetAllProposals();
});

describe('how long and how often the page looks for a proposal that was being prepared when it was left', () => {
  it('looks for four minutes after the proposal was asked for, every four seconds', () => {
    expect(PROPOSAL_WAIT_MS).toBe(4 * 60 * 1000);
    expect(improveTiming.recoverMs).toBe(4_000);
  });
});

describe('remembering which proposal is being prepared, for each review', () => {
  it('gives back what was started for the review, for as long as it is younger than four minutes', () => {
    const started = entry();
    startedProposal('run-1', started);
    expect(leftProposal('run-1')).toBe(started);
    vi.advanceTimersByTime(PROPOSAL_WAIT_MS - 1);
    expect(leftProposal('run-1')).toBe(started);
  });

  it('forgets it when it is four minutes old, and does not give it back after that', () => {
    startedProposal('run-1', entry());
    vi.advanceTimersByTime(PROPOSAL_WAIT_MS);
    expect(leftProposal('run-1')).toBeUndefined();
    vi.setSystemTime(NOW);
    expect(leftProposal('run-1')).toBeUndefined();
  });

  it('keeps one entry for each review: another review has none, and nothing of one review reaches another', () => {
    const first = entry();
    const second = entry({ itemId: 'i17', title: 'Columns have clear names' });
    startedProposal('run-1', first);
    startedProposal('run-2', second);
    expect(leftProposal('run-1')).toBe(first);
    expect(leftProposal('run-2')).toBe(second);
    expect(leftProposal('run-3')).toBeUndefined();
    settledProposal('run-1', first);
    expect(leftProposal('run-1')).toBeUndefined();
    expect(leftProposal('run-2')).toBe(second);
    forgetProposal('run-2');
    expect(leftProposal('run-2')).toBeUndefined();
  });

  it('keeps only the latest proposal of a review, and an older call that ends late does not forget the newer one', () => {
    const older = entry();
    const newer = entry({ itemId: 'i17', title: 'Columns have clear names' });
    startedProposal('run-1', older);
    startedProposal('run-1', newer);
    settledProposal('run-1', older);
    expect(leftProposal('run-1')).toBe(newer);
    settledProposal('run-1', newer);
    expect(leftProposal('run-1')).toBeUndefined();
  });

  it('keeps what other reviews have when another proposal starts, as long as it is recent', () => {
    const first = entry();
    startedProposal('run-1', first);
    vi.advanceTimersByTime(PROPOSAL_WAIT_MS - 1_000);
    const recent = entry({ itemId: 'i17' });
    startedProposal('run-2', recent);
    vi.advanceTimersByTime(500);
    startedProposal('run-3', entry({ itemId: 'i30' }));
    expect(leftProposal('run-1')).toBe(first);
    expect(leftProposal('run-2')).toBe(recent);
    vi.advanceTimersByTime(1_000);
    expect(leftProposal('run-1')).toBeUndefined();
    expect(leftProposal('run-2')).toBe(recent);
  });

  it('ignores what was never started', () => {
    expect(() => { settledProposal('run-1', entry()); forgetProposal('run-1'); }).not.toThrow();
    expect(leftProposal('run-1')).toBeUndefined();
  });
});

describe('telling when the proposal of an item arrived', () => {
  it('has not arrived while the item has no proposal, whatever the other items have', () => {
    expect(hasArrived(entry(), [])).toBe(false);
    expect(hasArrived(entry(), [made({ itemId: 'i17', id: 'p-i17' })])).toBe(false);
  });

  it('has arrived when the item got a proposal and had none when the call started', () => {
    expect(hasArrived(entry(), [made()])).toBe(true);
    expect(hasArrived(entry(), [made({ itemId: 'i17', id: 'p-i17' }), made()])).toBe(true);
  });

  it('tells the new proposal of an item from the one it had, which the server gives the same id: only the moment it was made differs', () => {
    const before = { id: 'p-i16', createdAt: '2026-11-11T09:30:00.000Z' };
    expect(hasArrived(entry({ before }), [made({ stale: true })])).toBe(false);
    expect(hasArrived(entry({ before }), [made({ createdAt: '2026-11-11T10:01:00.000Z' })])).toBe(true);
    expect(hasArrived(entry({ before }), [made({ id: 'p-other', createdAt: '2026-11-11T09:30:00.000Z' })])).toBe(true);
  });
});

describe('what the page says while it looks, and when it is over', () => {
  const REMAINING = 'The remaining findings were not proposed: choose Propose all quick wins again.';

  it('says which proposal it looks for, in plain words', () => {
    expect(lookingForText(entry())).toBe('A proposal for “Measures have descriptions” was being prepared when you left. Looking for its result…');
    expect(arrivedText(entry())).toBe('The proposal arrived.');
    expect(missedText(entry())).toBe('A proposal for “Measures have descriptions” was being prepared when you left. It did not arrive. You can ask for it again.');
  });

  it('adds that the findings that were waiting were not proposed, when "Propose all quick wins" was left, and only then', () => {
    const queued = entry({ queued: 2 });
    expect(lookingForText(queued)).toBe(`A proposal for “Measures have descriptions” was being prepared when you left. Looking for its result… ${REMAINING}`);
    expect(arrivedText(queued)).toBe(`The proposal arrived. ${REMAINING}`);
    expect(missedText(queued)).toBe(`A proposal for “Measures have descriptions” was being prepared when you left. It did not arrive. You can ask for it again. ${REMAINING}`);
    for (const text of [lookingForText(entry()), arrivedText(entry()), missedText(entry())]) expect(text).not.toContain('remaining');
  });
});

describe('looking for the proposal', () => {
  it('asks for the state every four seconds, hands each answer on, and stops when the proposal is in it', async () => {
    const answers = [stateWith(), stateWith(), stateWith(proposal())];
    const load = vi.fn(async () => answers[load.mock.calls.length - 1]);
    const onState = vi.fn();
    const outcome = lookForProposal({ entry: entry(), active: () => true, load, onState });
    await vi.advanceTimersByTimeAsync(3_999);
    expect(load).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(outcome).resolves.toBe('arrived');
    expect(load).toHaveBeenCalledTimes(3);
    expect(onState.mock.calls.map(([state]) => (state as ImproveState).proposals.length)).toEqual([0, 0, 1]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('gives up four minutes after the proposal was asked for, with one look every four seconds until then', async () => {
    const load = vi.fn(async () => stateWith());
    const onState = vi.fn();
    const outcome = lookForProposal({ entry: entry(), active: () => true, load, onState });
    await vi.advanceTimersByTimeAsync(PROPOSAL_WAIT_MS + 8_000);
    await expect(outcome).resolves.toBe('expired');
    expect(load).toHaveBeenCalledTimes(PROPOSAL_WAIT_MS / 4_000);
    expect(onState).toHaveBeenCalledTimes(PROPOSAL_WAIT_MS / 4_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(PROPOSAL_WAIT_MS / 4_000);
  });

  it('counts the four minutes from when the proposal was asked for, not from when the look begins, and makes no look in a round that starts after them', async () => {
    const load = vi.fn(async () => stateWith());
    const late = entry({ startedAt: Date.now() - PROPOSAL_WAIT_MS + 9_000 });
    const outcome = lookForProposal({ entry: late, active: () => true, load, onState: vi.fn() });
    await vi.advanceTimersByTimeAsync(40_000);
    await expect(outcome).resolves.toBe('expired');
    expect(load).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('does not ask at all for a proposal that was asked for more than four minutes ago', async () => {
    const load = vi.fn(async () => stateWith());
    const outcome = lookForProposal({ entry: entry({ startedAt: Date.now() - PROPOSAL_WAIT_MS }), active: () => true, load, onState: vi.fn() });
    await expect(outcome).resolves.toBe('expired');
    expect(load).not.toHaveBeenCalled();
  });

  it('stops without asking when the page is gone while it waits', async () => {
    let alive = true;
    const load = vi.fn(async () => stateWith());
    const outcome = lookForProposal({ entry: entry(), active: () => alive, load, onState: vi.fn() });
    await vi.advanceTimersByTimeAsync(2_000);
    alive = false;
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(outcome).resolves.toBe('gone');
    expect(load).not.toHaveBeenCalled();
  });

  it('drops the answer of a look that was on its way when the page went away, even when the proposal is in it', async () => {
    let alive = true;
    const load = vi.fn(async () => { alive = false; return stateWith(proposal()); });
    const onState = vi.fn();
    const outcome = lookForProposal({ entry: entry(), active: () => alive, load, onState });
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(outcome).resolves.toBe('gone');
    expect(load).toHaveBeenCalledTimes(1);
    expect(onState).not.toHaveBeenCalled();
  });

  it('asks again after a look that did not get through, and says nothing about it', async () => {
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('Request timed out after 245000ms'))
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce(stateWith(proposal()));
    const onState = vi.fn();
    const outcome = lookForProposal({ entry: entry(), active: () => true, load, onState });
    await vi.advanceTimersByTimeAsync(12_000);
    await expect(outcome).resolves.toBe('arrived');
    expect(load).toHaveBeenCalledTimes(3);
    expect(onState).toHaveBeenCalledTimes(1);
  });

  it('hands on a session that ended, and looks no more', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('Failed to fetch')).mockRejectedValueOnce(unauthorized()).mockResolvedValue(stateWith(proposal()));
    const outcome = lookForProposal({ entry: entry(), active: () => true, load, onState: vi.fn() });
    const failed = expect(outcome).rejects.toThrow('HTTP Error 401');
    await vi.advanceTimersByTimeAsync(8_000);
    await failed;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('tells the replacement of an out-of-date proposal from that proposal, and keeps looking until it is there', async () => {
    const before = { id: 'p-i16', createdAt: '2026-11-11T09:30:00.000Z' };
    const old = proposal({ stale: true });
    const load = vi.fn().mockResolvedValueOnce(stateWith(old)).mockResolvedValueOnce(stateWith(old)).mockResolvedValue(stateWith(proposal({ createdAt: '2026-11-11T10:00:40.000Z' })));
    const onState = vi.fn();
    const outcome = lookForProposal({ entry: entry({ before }), active: () => true, load, onState });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(outcome).resolves.toBe('arrived');
    expect(onState).toHaveBeenCalledTimes(3);
  });
});
