import { DIFFICULTIES, SIZES, type EvalSettings } from '@/eval-data';

/**
 * The business context typed in step 1, kept for as long as the app is open: the page is left whenever another tab is shown, and what was typed must
 * still be there when the person comes back. It belongs to one evaluation, so loading another model starts from nothing.
 */
let kept: { runId: string; text: string } | undefined;

/** What was typed in the business context of this evaluation, or undefined when nothing was typed (or the typing belonged to another model). */
export function keptContext(runId: string): string | undefined {
  if (kept?.runId !== runId) kept = undefined;
  return kept?.text;
}

export function keepContext(runId: string, text: string): void {
  kept = { runId, text };
}

/** Clear only the draft that was actually saved; a newer edit must survive. */
export function forgetSavedContext(runId: string, text: string): boolean {
  if (kept?.runId !== runId || kept.text !== text) return false;
  kept = undefined;
  return true;
}

/** For the specs: nothing carries over from one test to the next. */
export function forgetContext(): void {
  kept = undefined;
}

const SETTINGS_KEY = 'smc.evalSettings';

/**
 * The number of questions and the levels chosen for the set of one evaluation, kept for as long as the tab is open (it survives leaving the page and a
 * reload): the batches of a set are planned from them, so the ones that are written after a stop must be written with the settings of the first.
 */
export function keptSettings(runId: string): EvalSettings | undefined {
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(SETTINGS_KEY) ?? 'null');
    if (!raw || typeof raw !== 'object') return undefined;
    const { runId: owner, settings } = raw as { runId?: unknown; settings?: { size?: unknown; levels?: unknown } };
    if (owner !== runId || !settings || !Array.isArray(settings.levels)) return undefined;
    const size = SIZES.find((candidate) => candidate === settings.size);
    const levels = DIFFICULTIES.filter((level) => (settings.levels as unknown[]).includes(level));
    return size && levels.length ? { size, levels } : undefined;
  } catch {
    return undefined;
  }
}

export function keepSettings(runId: string, settings: EvalSettings): void {
  try {
    sessionStorage.setItem(SETTINGS_KEY, JSON.stringify({ runId, settings }));
  } catch {
    // The settings then last as long as the page does.
  }
}
