import { itemTitle } from './checklist.js';
import { stripSourceMarkers } from './citations.js';

// Markdown rendering of a finished (or partial) review. Shared by the local app and the Rayfin/Foundry app.
export function renderReport({ sections, results, info, summary }) {
  const icon = { pass: '✅', warn: '🟡', fail: '❌', manual: '🖐️', not_applicable: '➖', error: '❗' };
  const count = (s) => Object.values(results).filter((r) => r.status === s).length;
  const out = [`# Semantic model readiness report: ${info.displayName}`, ''];
  // A manual verdict exists only in a review saved before every check was run by an agent: the counter is shown for those only, as on the page.
  out.push(`Pass ${count('pass')} · Warn ${count('warn')} · Fail ${count('fail')}${count('manual') ? ` · Manual ${count('manual')}` : ''} · N/A ${count('not_applicable')}`, '');
  if (count('error')) out.push(`Execution errors: ${count('error')}. Retry these checks; they are not completed assessments.`, '');
  if (summary) out.push(stripSourceMarkers(summary), '');
  out.push('## Findings and what to do', '');
  for (const s of sections) {
    out.push(`### ${s.title}`, '');
    for (const i of s.items) {
      const r = results[i.id];
      if (!r) {
        out.push(`#### ${itemTitle(i)}`, '', 'Not run yet.', '');
        continue;
      }
      out.push(`#### ${icon[r.status]} ${itemTitle(i)}`, '', r.headline || '', '');
      if (r.progressText) out.push(`_${r.progressText}_`, '');
      if (r.recommendation) out.push('**What to do**', '', stripSourceMarkers(r.recommendation), '');
      if (r.evidence) out.push('**Technical evidence**', '', stripSourceMarkers(r.evidence), '');
    }
  }
  return out.join('\n');
}
