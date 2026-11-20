import type { Cell } from '@/eval-data';
import { formatCell } from '@/evaluate/format';

type Props = {
  caption: string;
  columns: string[];
  rows: Cell[][];
  /** How many rows the whole result has, when more than `rows` are shown. */
  rowCount?: number;
  truncated?: boolean;
  empty?: string;
};

/** A column of numbers (blanks allowed) is aligned to the right, header included, so that the digits line up under their name. */
const isNumeric = (rows: Cell[][], column: number) => rows.some((row) => typeof row[column] === 'number') && rows.every((row) => row[column] === null || row[column] === undefined || typeof row[column] === 'number');

/**
 * A compact table of a query result. It scrolls sideways on its own when it is wider than the page, and takes the keyboard focus so that it can be scrolled without a mouse.
 * It is never given a height of its own: a box that scrolls up and down inside a long page catches the mouse wheel on its way past, so the page seems to stick.
 */
export function RowsTable({ caption, columns, rows, rowCount, truncated, empty = 'No rows.' }: Props) {
  const total = rowCount ?? rows.length;
  const more = total > rows.length || truncated === true;
  return (
    <div className="space-y-1.5">
      <div role="region" aria-label={caption} tabIndex={0} className="overflow-x-auto rounded-lg border border-slate-200 bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
        {columns.length === 0 ? (
          <p className="px-3 py-2 text-xs text-slate-500">{empty}</p>
        ) : (
          <table className="min-w-full text-xs">
            <caption className="sr-only">{caption}</caption>
            <thead className="bg-slate-50 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                {columns.map((column, index) => (
                  <th key={`${index}-${column}`} scope="col" className={`px-2.5 py-1.5 whitespace-nowrap ${isNumeric(rows, index) ? 'text-right' : ''}`}>{column}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.length === 0 ? (
                <tr><td colSpan={columns.length} className="px-2.5 py-2 text-slate-500">{empty}</td></tr>
              ) : rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {columns.map((_, columnIndex) => {
                    const cell = row[columnIndex] ?? null;
                    const text = formatCell(cell);
                    return (
                      <td key={columnIndex} title={text.length > 40 ? text : undefined}
                        className={`max-w-56 truncate px-2.5 py-1.5 ${isNumeric(rows, columnIndex) ? 'text-right tabular-nums' : ''} ${cell === null ? 'italic text-slate-500' : 'text-slate-800'}`}>
                        {text}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <p className="text-xs text-slate-500">{more ? `Showing the first ${rows.length} of ${total} rows.` : `${total} ${total === 1 ? 'row' : 'rows'}.`}</p>
    </div>
  );
}
