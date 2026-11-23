/** The tokens that the model deployment counted for the responses of an agent, as Foundry reports them on each completed response. */
export interface TokenUsage {
  /** Completed responses that reported tokens (one response holds every internal model call the harness made for it). */
  responses: number;
  /** Input tokens, those read from the prompt cache included. */
  input: number;
  /** The part of the input that the deployment served from its prompt cache (billed at a fraction of the rest). */
  cached: number;
  output: number;
  /** The part of the output that was the model's own reasoning (billed as output). */
  reasoning: number;
}

export const noUsage = (): TokenUsage => ({ responses: 0, input: 0, cached: 0, output: 0, reasoning: 0 });

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0);
const part = (value: unknown, key: string): unknown => (value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined);

/** What Foundry reports for one completed response; undefined when it reports nothing. */
export function usageOf(response: Record<string, unknown>): TokenUsage | undefined {
  const usage = response.usage;
  if (!usage || typeof usage !== 'object') return undefined;
  const input = count(part(usage, 'input_tokens'));
  const output = count(part(usage, 'output_tokens'));
  if (!input && !output) return undefined;
  return {
    responses: 1, input, output,
    cached: Math.min(input, count(part(part(usage, 'input_tokens_details'), 'cached_tokens'))),
    reasoning: Math.min(output, count(part(part(usage, 'output_tokens_details'), 'reasoning_tokens'))),
  };
}

/** Adds `more` to `total` (in place) and returns `total`. */
export function addUsage(total: TokenUsage, more: Partial<TokenUsage> | undefined): TokenUsage {
  if (!more) return total;
  total.responses += count(more.responses);
  total.input += count(more.input);
  total.cached += count(more.cached);
  total.output += count(more.output);
  total.reasoning += count(more.reasoning);
  return total;
}

/** A usage that came back from a step of the app (a number for each count), or undefined when it holds nothing. */
export function readUsage(value: unknown): TokenUsage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const usage = addUsage(noUsage(), value as Partial<TokenUsage>);
  return usage.input || usage.output ? usage : undefined;
}

const thousands = new Intl.NumberFormat('en-US');

/** One line for a step trace or a log: "95,103 input tokens (61,645 from the cache, 65 %), 2,022 output, 3 responses". */
export function describeUsage(usage: TokenUsage): string {
  const share = usage.input ? ` (${thousands.format(usage.cached)} from the cache, ${Math.round((100 * usage.cached) / usage.input)} %)` : '';
  return `${thousands.format(usage.input)} input tokens${share}, ${thousands.format(usage.output)} output, ${usage.responses} response${usage.responses === 1 ? '' : 's'}`;
}
