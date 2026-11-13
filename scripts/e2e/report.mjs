// The record of an end-to-end run (scripts/e2e.mjs): what was asked of the app, what happened at every step, the numbers worth keeping, and what was not verified.
// Pure: it keeps and formats what it is told, so that it can be tested without a browser.

const escapeCell = (text) => String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
export const clock = (seconds) => (seconds >= 60 ? `${Math.floor(seconds / 60)} min ${String(Math.round(seconds % 60)).padStart(2, '0')} s` : `${Math.round(seconds * 10) / 10} s`);

export function createReport({ title, target, mode, now = () => Date.now(), onStep }) {
  const startedAt = now();
  const steps = [];
  const metrics = {};
  const notes = [];
  const unverified = [];
  let phase = '';

  return {
    title, target, mode, steps, metrics, notes, unverified,
    startPhase(name) { phase = name; onStep?.({ phase: name, name: '', status: 'phase' }); },
    /** Runs one step of the journey: it passes when `work` returns, fails when it throws, and a failure does not stop the next steps unless the step is `fatal`. A step that throws an error marked `blocked` met the environment (a capacity that refuses or is paused), not a fault of the app. */
    async step(name, work, { fatal = false, onFail } = {}) {
      const began = now();
      const entry = { phase, name, status: 'pass', seconds: 0, detail: '' };
      steps.push(entry);
      try {
        const value = await work(entry);
        entry.seconds = (now() - began) / 1000;
        onStep?.(entry);
        return value;
      } catch (error) {
        entry.seconds = (now() - began) / 1000;
        entry.status = error?.blocked ? 'blocked' : 'fail';
        entry.error = String(error instanceof Error ? error.message : error).split('\n')[0].slice(0, 400);
        if (onFail) entry.screenshot = await Promise.resolve(onFail(name)).catch(() => undefined);
        onStep?.(entry);
        if (fatal) throw Object.assign(new Error(`The step "${name}" ${entry.status === 'blocked' ? 'was blocked and' : 'failed and'} the journey cannot go on: ${entry.error}`), { reported: true, blocked: !!error?.blocked });
        return undefined;
      }
    },
    skip(name, reason) { const entry = { phase, name, status: 'skip', seconds: 0, detail: reason }; steps.push(entry); onStep?.(entry); },
    metric(key, value) { metrics[key] = value; },
    note(text) { notes.push(text); },
    notVerified(text) { unverified.push(text); },
    totals() {
      const count = (status) => steps.filter((entry) => entry.status === status).length;
      return { passed: count('pass'), failed: count('fail'), blocked: count('blocked'), skipped: count('skip'), total: steps.length, seconds: (now() - startedAt) / 1000 };
    },
    toJSON() { return { title, target, mode, startedAt: new Date(startedAt).toISOString(), totals: this.totals(), steps, metrics, notes, unverified }; },
    toMarkdown(extra = {}) {
      const totals = this.totals();
      const blockedBy = steps.find((entry) => entry.status === 'blocked')?.error;
      const verdict = totals.failed ? `**${totals.failed} of ${totals.total} steps failed**${totals.blocked ? ` (and ${totals.blocked} blocked by the environment)` : ''}`
        : totals.blocked ? `**Blocked by the environment, not failed:** ${blockedBy}. ${totals.passed} steps passed; the steps after the blocked one were not run`
          : `**All ${totals.passed} steps passed**${totals.skipped ? ` (${totals.skipped} skipped)` : ''}`;
      const lines = [
        `# ${title}`, '',
        `- **Target:** ${target}`, `- **Run against:** ${mode}`, `- **Started:** ${new Date(startedAt).toISOString()}`, `- **Duration:** ${clock(totals.seconds)}`,
        `- **Result:** ${verdict}`, '',
      ];
      for (const [heading, values] of Object.entries(extra.sections ?? {})) {
        lines.push(`## ${heading}`, '');
        for (const entry of values) lines.push(`- ${entry}`);
        lines.push('');
      }
      if (Object.keys(metrics).length) {
        lines.push('## Numbers', '', '| What | Value |', '|---|---|');
        for (const [key, value] of Object.entries(metrics)) lines.push(`| ${escapeCell(key)} | ${escapeCell(typeof value === 'object' ? JSON.stringify(value) : value)} |`);
        lines.push('');
      }
      let current;
      for (const entry of steps) {
        if (entry.phase !== current) {
          current = entry.phase;
          lines.push(`## ${current || 'Steps'}`, '', '| | Step | Time | Detail |', '|---|---|---|---|');
        }
        const mark = entry.status === 'pass' ? 'PASS' : entry.status === 'fail' ? '**FAIL**' : entry.status === 'blocked' ? '**BLOCKED**' : 'skip';
        const detail = entry.status === 'fail' || entry.status === 'blocked' ? `**${entry.error}**${entry.detail ? ` — ${entry.detail}` : ''}` : entry.detail;
        lines.push(`| ${mark} | ${escapeCell(entry.name)} | ${entry.status === 'skip' ? '' : clock(entry.seconds)} | ${escapeCell(detail)}${entry.screenshot ? ` ([screenshot](${entry.screenshot}))` : ''} |`);
      }
      lines.push('');
      if (notes.length) lines.push('## Observations', '', ...notes.map((note) => `- ${note}`), '');
      if (unverified.length) lines.push('## Not verified', '', ...unverified.map((text) => `- ${text}`), '');
      return lines.join('\n');
    },
  };
}
