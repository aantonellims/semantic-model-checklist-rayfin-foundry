// Asks a published agent for one trivial answer, the way the app does (a conversation, then a background response that is polled), and says whether it answered. Used after the first agent
// of a run is published: the service takes any model deployment and any reasoning effort for an agent, and only a run of the agent finds out that the harness cannot use them together
// ("400 Unsupported parameter: 'reasoning.effort' is not supported with this model", which every check of every review would then end in), so that is the one way to know before a person's first review fails.

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'incomplete']);

/** Whether the words of a failure say that the model refuses a parameter that the agents send (it cannot be used with them), as opposed to anything else that can go wrong (a role, a time-out, a service error). */
export const modelRefused = (message) => /unsupported parameter|not supported with this model/i.test(String(message ?? ''));

const messageOf = (value) => {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value.message === 'string') return value.message;
  if (value.error) return messageOf(value.error);
  return '';
};

/**
 * @returns {Promise<{ ok: boolean, status?: string, message?: string }>} never throws: a probe that cannot be made says so in `message`.
 */
export async function probeAgent({ endpoint, agent, token, fetch: send = globalThis.fetch, input = 'Reply with the single word OK.', timeoutMs = 120_000, pollMs = 2_000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = () => Date.now() }) {
  const base = `${String(endpoint).replace(/\/+$/, '')}/agents/${encodeURIComponent(agent)}/endpoint/protocols/openai`;
  const call = async (method, url, body) => {
    const response = await send(url, { method, headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    let parsed;
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { message: text.slice(0, 300) }; }
    if (!response.ok) return { failed: true, status: response.status, message: `HTTP ${response.status}: ${messageOf(parsed) || text.slice(0, 300)}` };
    return { body: parsed };
  };
  try {
    const began = now();
    const conversation = await call('POST', `${base}/conversations?api-version=v1`, {});
    if (conversation.failed) return { ok: false, message: conversation.message };
    const id = conversation.body?.id;
    if (typeof id !== 'string' || !id) return { ok: false, message: 'The agent endpoint returned no conversation.' };
    const submitted = await call('POST', `${base}/responses?api-version=v1`, { conversation: id, store: true, background: true, input });
    if (submitted.failed) return { ok: false, message: submitted.message };
    let response = submitted.body ?? {};
    while (!TERMINAL.has(String(response.status))) {
      if (now() - began > timeoutMs) return { ok: false, status: String(response.status), message: `No answer within ${Math.round(timeoutMs / 1000)} seconds.` };
      await sleep(pollMs);
      const polled = await call('GET', `${base}/responses/${encodeURIComponent(String(response.id ?? ''))}?api-version=v1`);
      if (polled.failed) return { ok: false, message: polled.message };
      response = polled.body ?? {};
    }
    if (response.status === 'completed') return { ok: true, status: 'completed' };
    return { ok: false, status: String(response.status), message: messageOf(response.error) || messageOf(response.incomplete_details) || `The response ${String(response.status)}.` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
