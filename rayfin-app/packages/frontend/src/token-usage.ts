/** What the model deployment counted for the work of the agents, as the steps of the server report it. */
export interface TokenUsage {
  responses: number;
  /** Input tokens, those served from the prompt cache included. */
  input: number;
  /** The part of the input that the deployment served from its prompt cache. */
  cached: number;
  output: number;
}

export const noUsage = (): TokenUsage => ({ responses: 0, input: 0, cached: 0, output: 0 });

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0);

/** The usage that a step answer carries, or undefined when it carries none (a server that does not report it, or a step that used nothing). */
export function usageFrom(value: unknown): TokenUsage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { responses, input, cached, output } = value as Record<string, unknown>;
  const usage: TokenUsage = { responses: count(responses), input: count(input), cached: Math.min(count(cached), count(input)), output: count(output) };
  return usage.input || usage.output ? usage : undefined;
}

/** Adds `more` to `total` (in place) and returns it. */
export function addUsage(total: TokenUsage, more: TokenUsage | undefined): TokenUsage {
  if (more) {
    total.responses += more.responses;
    total.input += more.input;
    total.cached += more.cached;
    total.output += more.output;
  }
  return total;
}

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

/** "Foundry counted 2.4M input tokens (61 % from the cache, which costs a fraction) and 61K output tokens." */
export function usageText(usage: TokenUsage): string {
  const cache = usage.input ? ` (${Math.round((100 * usage.cached) / usage.input)} % from the prompt cache, which is billed at a fraction)` : '';
  return `The model deployment counted ${compact.format(usage.input)} input tokens${cache} and ${compact.format(usage.output)} output tokens for this run.`;
}
