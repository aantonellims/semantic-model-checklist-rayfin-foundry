import { describe, expect, it, vi } from 'vitest';
import { readWithRetry } from '@/save-handed-back';
import { didNotAnswer, SLOW_DATABASE } from '@/slow-database';

const unauthorized = () => Object.assign(new Error('HTTP Error 401'), { status: 401 });

describe('asking again for something the database holds', () => {
  it('asks again after each wait while the call fails, says each wait, and gives the answer of the first try that works', async () => {
    const read = vi.fn<(timeoutMs: number) => Promise<string>>()
      .mockRejectedValueOnce(new Error('Request timed out after 90000ms'))
      .mockRejectedValueOnce(new Error('The database is busy.'))
      .mockResolvedValueOnce('the plan');
    const waits: number[][] = [];
    const answer = await readWithRetry(read, [0, 0], { onWait: ({ attempt, tries, pauseMs }) => waits.push([attempt, tries, pauseMs]) });
    expect(answer).toBe('the plan');
    expect(read).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenCalledWith(90_000);
    expect(waits).toEqual([[1, 3, 0], [2, 3, 0]]);
  });

  it('gives the last failure when every try failed', async () => {
    const read = vi.fn(async () => { throw new Error('Request timed out after 90000ms'); });
    await expect(readWithRetry(read, [0, 0])).rejects.toThrow('Request timed out after 90000ms');
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('does not ask again when waiting will not change the failure, or when the session ended', async () => {
    const refused = vi.fn(async () => { throw new Error('Load the semantic model successfully before running checks.'); });
    await expect(readWithRetry(refused, [0, 0], { shouldRetry: didNotAnswer })).rejects.toThrow('Load the semantic model');
    expect(refused).toHaveBeenCalledTimes(1);

    const ended = vi.fn(async () => { throw unauthorized(); });
    await expect(readWithRetry(ended, [0, 0], { shouldRetry: didNotAnswer })).rejects.toThrow('HTTP Error 401');
    expect(ended).toHaveBeenCalledTimes(1);
  });
});

describe('recognising a server that did not answer', () => {
  it('takes a timeout, a gateway failure and the words of a busy database for it, and explains them with the slow-database text', () => {
    for (const text of [
      'Request timed out after 90000ms', 'HTTP Error 502', 'UserThrown: The database did not answer within 15 s.', 'The database is busy.',
      'The stored artifact is incomplete. Retry the operation.', 'Failed to fetch',
    ]) expect(didNotAnswer(new Error(text)), text).toBe(true);
    expect(SLOW_DATABASE).toMatch(/slow to answer, usually because the Fabric capacity is busy\. Nothing was lost/);
  });

  it('does not take a refused request, a lost session or something that is not an error for it', () => {
    for (const text of ['Load the semantic model successfully before running checks.', 'Could not reach the server.', 'Duplicate id']) expect(didNotAnswer(new Error(text)), text).toBe(false);
    expect(didNotAnswer(unauthorized())).toBe(false);
  });
});
