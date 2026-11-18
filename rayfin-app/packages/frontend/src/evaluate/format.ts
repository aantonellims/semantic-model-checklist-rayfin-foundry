import type { Cell } from '@/eval-data';

const NUMBERS = new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 });

/** A value of a result table as it is shown: numbers with thousands separators, a blank as such, and no locale surprises beside the query next to it. */
export function formatCell(cell: Cell): string {
  if (cell === null) return '(blank)';
  if (typeof cell === 'number') return cell !== 0 && Math.abs(cell) < 0.000001 ? cell.toExponential(3) : NUMBERS.format(cell);
  if (typeof cell === 'boolean') return cell ? 'TRUE' : 'FALSE';
  return cell;
}

export function formatWhen(value: string | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** The day alone, for a comparison that does not need the minute. */
export function formatDay(value: string | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(undefined, { dateStyle: 'medium' });
}

/** Whole minutes a run takes: about a minute per question, with `concurrency` questions answered at the same time. */
export function minutesFor(count: number, concurrency: number): number {
  return Math.max(1, Math.ceil(count / Math.max(1, concurrency)));
}

/** An id for the page's own elements, from a value the server sent. */
export const domId = (prefix: string, value: string) => `${prefix}-${value.replace(/[^A-Za-z0-9_-]/g, '_')}`;
