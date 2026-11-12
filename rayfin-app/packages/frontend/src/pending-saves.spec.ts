import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetPendingSave, pendingSavesFor, realVerdictIds, rememberPendingSave, type PendingSave } from '@/pending-saves';

const entry = (overrides: Partial<PendingSave> = {}): PendingSave => ({
  runId: 'run-1', itemIds: ['i13', 'i15'], payload: JSON.stringify({ verdicts: [{ itemId: 'i13', status: 'warn' }, { itemId: 'i15', status: 'pass' }] }), seal: 'a'.repeat(64), at: 1_000_000, ...overrides,
});

describe('results that finished but were not saved yet', () => {
  beforeEach(() => sessionStorage.clear());

  it('are kept for their review, oldest first, and forgotten once the server has them', () => {
    rememberPendingSave(entry());
    rememberPendingSave(entry({ runId: 'run-2', seal: 'b'.repeat(64) }));
    rememberPendingSave(entry({ itemIds: ['i16'], seal: 'c'.repeat(64), at: 1_000_500 }));
    expect(pendingSavesFor('run-1', 1_001_000).map((saved) => saved.itemIds)).toEqual([['i13', 'i15'], ['i16']]);
    expect(pendingSavesFor('run-2', 1_001_000)).toHaveLength(1);
    expect(pendingSavesFor('run-3', 1_001_000)).toEqual([]);
    forgetPendingSave('a'.repeat(64), 1_001_000);
    expect(pendingSavesFor('run-1', 1_001_000).map((saved) => saved.itemIds)).toEqual([['i16']]);
  });

  it('are not kept twice when the same results are handed back again', () => {
    rememberPendingSave(entry());
    rememberPendingSave(entry());
    expect(pendingSavesFor('run-1', 1_000_001)).toHaveLength(1);
  });

  it('survive a reload of the page, because they live in the tab, and are dropped when nobody can remember them any more', () => {
    rememberPendingSave(entry());
    expect(sessionStorage.getItem('smc.pendingSaves')).toContain('i13');
    expect(pendingSavesFor('run-1', 1_000_000 + 60 * 60_000)).toHaveLength(1);
    expect(pendingSavesFor('run-1', 1_000_000 + 7 * 60 * 60_000)).toEqual([]);
    expect(pendingSavesFor('run-1', 999_999)).toEqual([]);
  });

  it('ignore whatever the tab holds that is not a saved result, and keep only the newest few', () => {
    sessionStorage.setItem('smc.pendingSaves', JSON.stringify([{ runId: 'run-1' }, 'text', null, entry()]));
    expect(pendingSavesFor('run-1', 1_000_001)).toHaveLength(1);
    sessionStorage.setItem('smc.pendingSaves', '{not json');
    expect(pendingSavesFor('run-1', 1_000_001)).toEqual([]);
    for (let index = 0; index < 12; index++) rememberPendingSave(entry({ seal: String(index).padStart(64, '0'), at: 1_000_000 + index }));
    expect(pendingSavesFor('run-1', 1_000_100)).toHaveLength(8);
    expect(pendingSavesFor('run-1', 1_000_100).at(-1)?.seal).toBe('11'.padStart(64, '0'));
  });

  it('are still kept for as long as the page stays open when the tab cannot store them', () => {
    const refusing = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('The quota has been exceeded.'); });
    try {
      rememberPendingSave(entry({ runId: 'run-9', seal: 'd'.repeat(64) }));
      expect(pendingSavesFor('run-9', 1_000_001)).toHaveLength(1);
    } finally {
      refusing.mockRestore();
    }
    forgetPendingSave('d'.repeat(64), 1_000_001);
    expect(pendingSavesFor('run-9', 1_000_001)).toEqual([]);
  });

  it('keep only the checks that have a real verdict: an execution error is run again, not saved later', () => {
    const payload = JSON.stringify({ verdicts: [{ itemId: 'i13', status: 'error' }, { itemId: 'i15', status: 'warn' }, { itemId: 'i16', status: 'pass' }] });
    expect(realVerdictIds(payload, ['i13', 'i15', 'i16'])).toEqual(['i15', 'i16']);
    expect(realVerdictIds(JSON.stringify({ verdicts: [{ itemId: 'i13', status: 'error' }] }), ['i13'])).toEqual([]);
    // A payload that is not of that shape is taken to hold the checks that were asked for.
    expect(realVerdictIds('[1,2]', ['i13'])).toEqual(['i13']);
    expect(realVerdictIds('not json', ['i13', 'i15'])).toEqual(['i13', 'i15']);
  });
});
