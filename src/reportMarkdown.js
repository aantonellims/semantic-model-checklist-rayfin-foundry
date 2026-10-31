// Markdown rendering of a finished (or partial) review. Shared by the local app and the Rayfin/Foundry app.
export function renderReport({ sections, results, info, summary }) {
  const icon = { pass: '✅', warn: '🟡', fail: '❌', manual: '🖐️', not_applicable: '➖' };
  const count = (s) => Object.values(results).filter((r) => r.status === s).length;
  const out = [`# Semantic model readiness report: ${info.displayName}`, ''];
  out.push(`Pass ${count('pass')} · Warn ${count('warn')} · Fail ${count('fail')} · Manual ${count('manual')} · N/A ${count('not_applicable')}`, '');
  if (summary) out.push(summary, '');
  out.push('## Findings and what to do', '');
  for (const s of sections) {
    out.push(`### ${s.title}`, '');
    for (const i of s.items) {
      const r = results[i.id];
      if (!r) continue;
      out.push(`#### ${icon[r.status]} ${i.text}`, '', r.headline || '', '');
      if (r.recommendation) out.push('**What to do**', '', r.recommendation, '');
    }
  }
  return out.join('\n');
}
