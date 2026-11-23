import type { AgentKey } from './foundry.js';
import { readArtifactOptional, writeArtifact, type StoreContext } from './store.js';

/**
 * What a review remembers of the conversation that the quick checks of one agent go on in, one step after the other. Going on in it saves what a new conversation has to read
 * again (the agent's rules, the review Skill, the files of the model), but every model call of the step then reads the whole conversation, so it is not kept for ever.
 */
export interface Session {
  conversationId: string;
  /** When a step last used it (milliseconds). */
  at: number;
  /** How many steps went on in it, the first one included. */
  steps: number;
  /** About how many tokens it holds: what the steps put into it (new input and output), without what they read again from it. */
  tokens: number;
  /** A step is using it, or one that did was cut off before it said it was done: no other step goes on in it. */
  busy: boolean;
  /** Which stored copy of the model the conversation read (the stamp of the snapshot): after the review replaces the copy (an applied change, a reload) the files in the conversation are out of date. */
  stamp?: string;
}

/**
 * When a new conversation is cheaper than going on in the old one. The prompt cache that makes a conversation cheap to read again is dropped after a while without use (a
 * conversation of the deployed agents was still cached after six minutes without a step, and the service documents five to ten), and every model call of a step reads the whole
 * conversation, so a long one costs more per step than a new one.
 */
export const SESSION_LIMITS = { idleMs: 300_000, tokens: 55_000, steps: 6 } as const;

export const sessionArtifact = (agent: AgentKey) => `session-${agent}`;

const CONVERSATION_ID = /^[A-Za-z0-9_-]{8,200}$/;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** The session an artifact holds, or undefined for text that is not one. */
export function parseSession(text: string | undefined): Session | undefined {
  if (!text) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object') return undefined;
    const { conversationId, at, steps, tokens, busy, stamp } = value as Record<string, unknown>;
    if (typeof conversationId !== 'string' || !finite(at) || !finite(steps) || !finite(tokens) || typeof busy !== 'boolean') return undefined;
    return { conversationId: CONVERSATION_ID.test(conversationId) ? conversationId : '', at, steps, tokens, busy, ...(typeof stamp === 'string' && stamp ? { stamp } : {}) };
  } catch {
    return undefined;
  }
}

/** Why a step does not go on in the session (a few words, for the step trace), or undefined when it can. `stamp` is the copy of the model that the step reads. */
export function sessionUnusable(session: Session | undefined, now: number, stamp?: string): string | undefined {
  if (!session?.conversationId) return 'none yet';
  if (session.busy) return 'in use, or a step was cut off';
  if (stamp !== undefined && session.stamp !== stamp) return 'the model changed since';
  if (now - session.at > SESSION_LIMITS.idleMs) return `idle ${Math.round((now - session.at) / 60_000)} min, cache expired`;
  if (session.tokens >= SESSION_LIMITS.tokens) return `already ${Math.round(session.tokens / 1000)}K tokens`;
  if (session.steps >= SESSION_LIMITS.steps) return `already ${session.steps} steps`;
  return undefined;
}

/**
 * Takes the session of an agent for one step: reads it, and marks it as busy (or, when it cannot be gone on in, marks a new one as busy), so that no other step goes on in it
 * while this one does, and a step that is cut off leaves it marked. A record that cannot be read (two steps wrote it at the same moment) is replaced, since a write starts from
 * whatever is stored. Undefined when the session could not be marked: the step then has a conversation of its own.
 */
export async function claimSession(ctx: StoreContext, runId: string, agent: AgentKey, now = Date.now(), stamp?: string): Promise<{ earlier?: Session; why?: string } | undefined> {
  let stored: Session | undefined;
  let unreadable = false;
  try {
    stored = parseSession(await readArtifactOptional(ctx, runId, sessionArtifact(agent)));
  } catch {
    unreadable = true;
  }
  const why = unreadable ? 'the record could not be read' : sessionUnusable(stored, now, stamp);
  try {
    const claim: Session = why || !stored ? { conversationId: '', at: now, steps: 0, tokens: 0, busy: true } : { ...stored, busy: true };
    await writeArtifact(ctx, runId, sessionArtifact(agent), JSON.stringify(claim), { tries: 1, quiet: true });
    return why || !stored ? { why } : { earlier: stored };
  } catch {
    return undefined;
  }
}

/** Gives the session back after a step: with the conversation it ended in when it can be gone on in, or emptied when it cannot. */
export async function releaseSession(
  ctx: StoreContext, runId: string, agent: AgentKey, next: { conversationId: string; steps: number; tokens: number; stamp?: string } | undefined, now = Date.now(),
): Promise<void> {
  const session: Session = next && CONVERSATION_ID.test(next.conversationId)
    ? { conversationId: next.conversationId, at: now, steps: next.steps, tokens: Math.max(0, Math.round(next.tokens)), busy: false, ...(next.stamp ? { stamp: next.stamp } : {}) }
    : { conversationId: '', at: now, steps: 0, tokens: 0, busy: false };
  await writeArtifact(ctx, runId, sessionArtifact(agent), JSON.stringify(session), { tries: 1, quiet: true });
}
