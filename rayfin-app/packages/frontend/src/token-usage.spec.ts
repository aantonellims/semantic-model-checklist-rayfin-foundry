import { describe, expect, it } from 'vitest';
import { addUsage, noUsage, usageFrom, usageText } from '@/token-usage';

describe('token usage', () => {
  it('reads the usage a step answer carries, and nothing from what is not a usage', () => {
    expect(usageFrom({ responses: 3, input: 95_103, cached: 61_645, output: 2_022, reasoning: 705 })).toEqual({ responses: 3, input: 95_103, cached: 61_645, output: 2_022 });
    expect(usageFrom({ responses: 1, input: 100, cached: 900, output: 5 })).toEqual({ responses: 1, input: 100, cached: 100, output: 5 });
    for (const odd of [undefined, null, 'a lot', 7, {}, { input: 'many', output: -1 }, { input: 0, output: 0 }]) expect(usageFrom(odd)).toBeUndefined();
  });

  it('adds the steps of a run up, in place', () => {
    const total = noUsage();
    expect(addUsage(total, { responses: 1, input: 10, cached: 4, output: 2 })).toBe(total);
    addUsage(total, undefined);
    addUsage(total, { responses: 2, input: 5, cached: 5, output: 1 });
    expect(total).toEqual({ responses: 3, input: 15, cached: 9, output: 3 });
  });

  it('says it in one sentence, with the share that came from the prompt cache', () => {
    expect(usageText({ responses: 5, input: 2_412_345, cached: 1_480_000, output: 61_234 })).toBe('The model deployment counted 2.4M input tokens (61 % from the prompt cache, which is billed at a fraction) and 61.2K output tokens for this run.');
    expect(usageText({ responses: 1, input: 0, cached: 0, output: 900 })).toBe('The model deployment counted 0 input tokens and 900 output tokens for this run.');
  });
});
