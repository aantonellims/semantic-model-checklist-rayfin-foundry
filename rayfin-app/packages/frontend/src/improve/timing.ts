/** The waits between the calls that drive an apply or a restore. An object, so that the specs can shorten them. */
export const improveTiming = {
  /** Between two looks at a running apply or restore. */
  pollMs: 3_000,
  /** Before asking again after a call that the server never answered. */
  retryMs: 5_000,
  /** How many unanswered calls in a row end the wait. */
  maxLostCalls: 4,
  pause: (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }),
};
