/**
 * Results that a step finished but that the database did not accept are kept here, in this browser tab, until they are saved. The server sealed
 * them, so only it can save them (the page cannot write a verdict of its own), and saving them costs a call, not a run of the agent. A reload of the
 * page keeps them; closing the tab does not. Nothing here is secret: it is the text of findings the page already shows.
 */
const KEY = 'smc.pendingSaves';
/** Long enough for a busy database to recover, short enough that nobody saves results that nobody remembers. */
const MAX_AGE_MS = 6 * 60 * 60_000;
const MAX_ENTRIES = 8;

export interface PendingSave {
  runId: string;
  /** The checks whose results are waiting: the ones with a real verdict, not an execution error. */
  itemIds: string[];
  /** What the server sealed, passed back untouched. */
  payload: string;
  seal: string;
  /** When the step handed the results back. */
  at: number;
}

// Where storage is not available the results are still kept for as long as the page stays open.
let memory: PendingSave[] = [];
let storageFailed = false;

const isEntry = (value: unknown): value is PendingSave => {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.runId === 'string' && typeof entry.payload === 'string' && typeof entry.seal === 'string' && typeof entry.at === 'number'
    && Array.isArray(entry.itemIds) && entry.itemIds.every((id) => typeof id === 'string');
};
const current = (now: number) => (entry: unknown): entry is PendingSave => isEntry(entry) && now - entry.at >= 0 && now - entry.at < MAX_AGE_MS;

function read(now: number): PendingSave[] {
  if (!storageFailed) {
    try {
      const raw = sessionStorage.getItem(KEY);
      const saved: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(saved) ? saved.filter(current(now)) : [];
    } catch (error) {
      // Text that is not ours is ignored; storage that cannot be used leaves the page with what it kept in memory.
      if (error instanceof SyntaxError) return [];
      storageFailed = true;
    }
  }
  return memory.filter(current(now));
}

function write(entries: PendingSave[]): void {
  memory = entries.slice(-MAX_ENTRIES);
  try {
    if (memory.length) sessionStorage.setItem(KEY, JSON.stringify(memory));
    else sessionStorage.removeItem(KEY);
    storageFailed = false;
  } catch {
    // Without storage the results are only kept until the page is closed or reloaded.
    storageFailed = true;
  }
}

export function rememberPendingSave(entry: PendingSave): void {
  write([...read(entry.at).filter((other) => other.seal !== entry.seal), entry]);
}

/** What is waiting to be saved for the review, oldest first. */
export const pendingSavesFor = (runId: string, now = Date.now()): PendingSave[] => read(now).filter((entry) => entry.runId === runId);

export function forgetPendingSave(seal: string, now = Date.now()): void {
  write(read(now).filter((entry) => entry.seal !== seal));
}

/** The checks of a sealed payload that carry a real verdict. A payload of another shape is taken to hold the checks it was asked to run. */
export function realVerdictIds(payload: string, asked: string[]): string[] {
  try {
    const parsed: unknown = JSON.parse(payload);
    const verdicts = parsed && typeof parsed === 'object' ? (parsed as { verdicts?: unknown }).verdicts : undefined;
    if (!Array.isArray(verdicts)) return asked;
    return verdicts.flatMap((verdict: unknown) => {
      const { itemId, status } = (verdict && typeof verdict === 'object' ? verdict : {}) as { itemId?: unknown; status?: unknown };
      return typeof itemId === 'string' && status !== 'error' ? [itemId] : [];
    });
  } catch {
    return asked;
  }
}
