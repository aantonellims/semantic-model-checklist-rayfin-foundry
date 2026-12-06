/**
 * Which other checks a change can move, so that they are marked to be run again with the checks it was made for. The Improve page lists the same checks
 * for **Re-run the affected checks** (`affectedChecks` in the frontend's improve-data.ts, which this mirrors): the server records them as out of date, so
 * a score never counts their old verdict once the page is closed, and a restore that undoes the change marks them again.
 */
export interface RecheckOp { kind: string; object: string }
export interface RecheckFinding { itemId: string; status: string; headline: string; evidence: string; recommendation: string }

/** The checks that judge what the measures return (the DAX best practices and the validation questions): a change of a measure can change their verdict. */
const VALUE_CHECK = /^i(?:5[7-9]|6\d|7[0-7])$/;
/** The kinds of change that change what a measure returns. */
const VALUE_CHANGE = new Set(['dax', 'newMeasure', 'relationship']);
/** The kinds of change that can make a table the marked date table: time-intelligence measures then return other values without any change of their DAX. */
const DATE_TABLE_CHANGE = new Set(['key', 'dataCategory']);
/** The checks that judge how a question finds its field or measure: a new name or description of an object that their finding names can resolve it. */
const ROUTING_CHECK = /^i(?:09|30|37|72|75|76|77)$/;
/** The kinds of change that change how a question finds an object. */
const WORDING_CHANGE = new Set(['description', 'rename']);
/** The check that writes the validation questions, and the checks that validate them: writing them again puts every one of those out of date. */
const PREPARES_QUESTIONS = 'i70';
const VALIDATES_QUESTIONS = /^i7[1-5]$/;
const plainName = (text: string) => text.replace(/'/g, '').trim().toLowerCase();

export function affectedChecks(proposals: readonly { itemId: string; ops: readonly RecheckOp[] }[], findings: readonly RecheckFinding[]): string[] {
  const ids = new Set(proposals.map((proposal) => proposal.itemId));
  const opsOf = (kinds: ReadonlySet<string>) => proposals.flatMap((proposal) => proposal.ops.filter((op) => kinds.has(op.kind)));
  const names = new Set(opsOf(VALUE_CHANGE).flatMap((op) => [...op.object.matchAll(/\[([^\]]+)\]/g)].map((match) => match[1].trim().toLowerCase())).filter((name) => name.length > 2));
  const worded = new Set(opsOf(WORDING_CHANGE).flatMap((op) => [...op.object.matchAll(/([\p{L}\p{N}_' ]*)\[([^\]]+)\]/gu)].map((match) => plainName(`${match[1]}[${match[2]}]`))).filter((name) => name.length > 4));
  const dateTable = opsOf(DATE_TABLE_CHANGE).length > 0;
  if (!names.size && !worded.size && !dateTable) return [...ids];
  for (const finding of findings) {
    if (ids.has(finding.itemId)) continue;
    const open = finding.status === 'fail' || finding.status === 'warn';
    const text = `${finding.headline}\n${finding.evidence}\n${finding.recommendation}`.toLowerCase();
    if (VALUE_CHECK.test(finding.itemId) && ((open && dateTable) || ((open || finding.status === 'pass') && [...names].some((name) => text.includes(name))))) ids.add(finding.itemId);
    else if (open && ROUTING_CHECK.test(finding.itemId) && [...worded].some((name) => plainName(text).includes(name))) ids.add(finding.itemId);
  }
  // The question set is written again when its check (i70) runs, and every check that validates it is then out of date: they run again with it.
  if (ids.has(PREPARES_QUESTIONS)) for (const finding of findings) if (VALIDATES_QUESTIONS.test(finding.itemId)) ids.add(finding.itemId);
  return [...ids];
}
