/** The waits between the calls that drive an apply or a restore. An object, so that the specs can shorten them. */
export const improveTiming = {
  /** Between two looks at a running apply or restore. */
  pollMs: 3_000,
  /** Before asking again after a call that the server never answered. */
  retryMs: 5_000,
  /** How many unanswered calls in a row end the wait. */
  maxLostCalls: 4,
  /** Between two looks for a proposal that was being prepared when the page was left. */
  recoverMs: 4_000,
  /** Before a proposal that the model deployment turned away is asked for again, at one proposal fewer at the same time: the minute that ran out of tokens has to pass. */
  throttleMs: 20_000,
  /** How long the plan may take to load before the page says that it is slow. */
  slowLoadMs: 20_000,
  pause: (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }),
};
