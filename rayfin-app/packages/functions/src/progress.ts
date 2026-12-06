/**
 * How far along a check is: what is already in place, counted.
 *
 * A check used to be a pass, a warning or a failure, and a warning earned half of its points whatever it was about: a model whose descriptions are
 * all there but four earned the same for them as one that had written half. A warning or a failure about objects that can be counted (tables,
 * columns, measures, relationships, queries, rules) now also says how many of them already meet the criterion, in one to four parts, and the score
 * follows: what is in place earns its share of the check's points. A check that is a judgement, with nothing to count, says nothing here and
 * keeps what it always earned (half for a warning, nothing for a failure).
 *
 * Counting only ever adds points. The status already says how serious the problem is, and a count can disagree with it: a live run in which the
 * queries of the agent failed counted "0 of 8 measures verified" under a warning that meant "could not be verified", and scoring that count as it
 * stood took points off a model for a fault of the tooling (28.5 of 50 instead of 31.5 on the same findings). So a warning is never worth less than
 * the half it always earned, a failure never less than nothing, and the count only lifts a check that is mostly in place.
 */
export interface ProgressPart {
  /** What is counted, as a plural noun: "tables", "columns", "measures". */
  what: string;
  /** How many of them already meet the criterion. */
  done: number;
  /** How many the criterion applies to. */
  of: number;
}
export type Progress = readonly ProgressPart[];

export const MAX_PROGRESS_PARTS = 4;
const MAX_WHAT = 60;
const MAX_COUNT = 1_000_000;

/** A label cut to the limit ends on a whole word ("measures using built-in"), never inside one ("measures using built-i"). */
function clipLabel(text: string): string {
  if (text.length <= MAX_WHAT) return text;
  const cut = text.slice(0, MAX_WHAT + 1);
  const space = cut.lastIndexOf(' ');
  return (space > MAX_WHAT / 2 ? cut.slice(0, space) : cut.slice(0, MAX_WHAT)).trim();
}

/** A warning earns at least what it earned before anything was counted: half of its points (a count that disagrees with the status never takes any away)... */
export const WARN_FLOOR = 0.5;
/** ...and never all of them, so that finishing the last of it is still worth something: only a pass earns the whole share. */
export const WARN_CEIL = 0.95;
/** A failure earns what is in place, but never as much as the least a warning earns: it is the status that says that most of it is not. */
export const FAIL_CEIL = 0.45;

export type ProgressCheck = { ok: true; progress: Progress } | { ok: false; reason: string };

/** Reads the progress an agent recorded (or a stored one), and says what is wrong with it when it is not usable. */
export function checkProgress(value: unknown): ProgressCheck {
  const list: unknown = typeof value === 'string' ? safeJson(value) : value;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_PROGRESS_PARTS) return { ok: false, reason: `progress is a list of 1 to ${MAX_PROGRESS_PARTS} parts` };
  const parts: ProgressPart[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') return { ok: false, reason: 'each part of progress is an object with what, done and of' };
    const { what, done, of } = entry as Record<string, unknown>;
    if (typeof what !== 'string' || typeof done !== 'number' || typeof of !== 'number' || !Number.isInteger(done) || !Number.isInteger(of)) {
      return { ok: false, reason: 'each part of progress needs what (text) and done and of (whole numbers)' };
    }
    const label = clipLabel(what.replace(/[\r\n|`*_#<>[\]]/g, ' ').replace(/\s+/g, ' ').trim());
    if (!label) return { ok: false, reason: 'each part of progress needs a what that says what is counted' };
    if (of < 1 || of > MAX_COUNT || done < 0) return { ok: false, reason: `${label}: of must be at least 1 and done at least 0` };
    if (done > of) return { ok: false, reason: `${label}: done (${done}) cannot be more than of (${of})` };
    parts.push({ what: label, done, of });
  }
  return { ok: true, progress: parts };
}

function safeJson(text: string): unknown {
  try {
    return text.trim() ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

/** The progress of a stored finding, or nothing: it never throws, because it is read from rows that may come from an older version. */
export function parseProgress(value: unknown): Progress | undefined {
  const checked = checkProgress(value);
  return checked.ok ? checked.progress : undefined;
}

/** What is stored in the column of a finding: the parts as JSON, or an empty text for none (a column that is empty is how an earlier result without progress reads). */
export const serializeProgress = (progress: Progress | undefined): string => (progress ? JSON.stringify(progress) : '');

/** The share of the criterion that is in place, 0 to 1: the average of the parts, so that a small kind of object (the tables) weighs as much as a big one (the columns). */
export const progressFraction = (progress: Progress): number => progress.reduce((sum, part) => sum + part.done / part.of, 0) / progress.length;

/** Whole percent in place. It never reads 100 for something that is not done. */
export const progressPercent = (progress: Progress): number => Math.min(99, Math.round(progressFraction(progress) * 100));

/** Whether every part is complete: a warning or a failure that says so contradicts itself. */
export const isComplete = (progress: Progress): boolean => progress.every((part) => part.done >= part.of);

/**
 * What a check earns of its share of the points, 0 to 1. A pass earns all of it. A warning earns what is in place, between half and 95 %, and exactly
 * half when nothing was counted; a failure earns what is in place up to 45 %, and nothing when nothing was counted.
 */
export function creditOf(status: string, progress?: Progress): number {
  if (status === 'pass') return 1;
  if (status === 'warn') return progress ? Math.min(WARN_CEIL, Math.max(WARN_FLOOR, progressFraction(progress))) : WARN_FLOOR;
  if (status === 'manual') return WARN_FLOOR;
  if (status === 'fail') return progress ? Math.min(FAIL_CEIL, progressFraction(progress)) : 0;
  return 0;
}

/** "tables 12 of 13, columns 81 of 83". */
export const describeProgress = (progress: Progress): string => progress.map((part) => `${part.what} ${part.done} of ${part.of}`).join(', ');

/** What the page and the reports say about a warning or a failure that counted what is in place. */
export interface ProgressView { parts: ProgressPart[]; percent: number; earns: number }

export function progressView(status: string, value: unknown): ProgressView | undefined {
  if (status !== 'warn' && status !== 'fail') return undefined;
  const progress = parseProgress(value);
  return progress ? { parts: progress.map((part) => ({ ...part })), percent: progressPercent(progress), earns: Math.round(creditOf(status, progress) * 100) } : undefined;
}

/** Why a check earns another share than what is in place: a warning keeps at least half of its points and earns 95 % at most, a failure earns 45 % at most. */
export function earnsReason(status: string, percent: number, earns: number): string {
  if (status === 'warn' && earns > percent) return ': a warning keeps at least half of them';
  if (status === 'warn' && earns < percent) return `: a warning earns ${Math.round(WARN_CEIL * 100)} % of them at most`;
  if (status === 'fail' && earns < percent) return `: a failure earns ${Math.round(FAIL_CEIL * 100)} % of them at most`;
  return '';
}

/** The same in one line, for the details of a finding and for the exported report. */
export function progressLine(status: string, value: unknown): string {
  const view = progressView(status, value);
  return view ? `In place: ${describeProgress(view.parts)} (${view.percent} %). This check earns ${view.earns} % of its points${earnsReason(status, view.percent, view.earns)}.` : '';
}
