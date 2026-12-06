import { Marked } from 'marked';
import { itemTitle } from './checklist.js';
import { stripSourceMarkers } from './citations.js';

const ICON = { pass: '✅', warn: '🟡', fail: '❌', manual: '🖐️', not_applicable: '➖', error: '❗' };
const LABEL = { pass: 'Pass', warn: 'Warning', fail: 'Fail', manual: 'Manual', not_applicable: 'N/A', error: 'Execution error' };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const markdown = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    // Raw HTML in a finding (a block or an inline tag) is shown as text, never rendered.
    html({ text }) {
      return esc(text);
    },
    link({ href, tokens }) {
      const label = this.parser.parseInline(tokens);
      if (href.startsWith('#')) return `<a href="${esc(href)}">${label}</a>`;
      try {
        const url = new URL(href);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return label;
        return `<a href="${esc(url.href)}" rel="noopener noreferrer">${label}</a>`;
      } catch {
        return label;
      }
    },
    image({ text }) {
      return esc(text);
    },
  },
});
// Findings are untrusted: prohibit raw HTML, executable links, and remote image requests. Escaping `<` before parsing would escape it twice
// in code, where Marked escapes it again: a DAX comparison such as `<=` would read `&lt;=`. A finding saved with source markers is shown without them.
export const md = (s) => markdown.parse(stripSourceMarkers(s));

/**
 * What a result without a recommendation says. A check that does not apply is not scored, and its headline says why: that it does not apply, or that it could
 * not be assessed in this run (verified answers that Power BI would not export). "Nothing to do" would be wrong for the second.
 */
const noAction = (r) => (r.status === 'not_applicable' ? '<p>➖ Not scored in this review.</p>' : '<p>✅ Nothing to do.</p>');

export function renderItemHtml(item, r) {
  if (!r) return '<p><i>Not run yet. Use the ▶ button to run this item.</i></p>';
  return `<p class="head"><b>${esc(r.headline)}</b></p>${r.progressText ? `<p class="progress">${esc(r.progressText)}</p>` : ''}${r.recommendation ? `<h4>What to do</h4>${md(r.recommendation)}` : noAction(r)}${r.evidence ? `<details class="tech"><summary>Technical details</summary>${md(r.evidence)}</details>` : ''}`;
}

export function renderReportHtml({ sections, results, info, summary }) {
  const count = (s) => Object.values(results).filter((r) => r.status === s).length;
  const chips = Object.keys(LABEL).map((s) => `<span class="chip ${s}">${ICON[s]} ${LABEL[s]} ${count(s)}</span>`).join('');
  const toc = sections.map((s) => `<a href="#${s.id}">${esc(s.title)}</a>`).join('');
  const body = sections.map((s) => `<section id="${s.id}"><h2>${esc(s.title)}</h2>` + s.items.map((i) => {
    const r = results[i.id];
    if (!r) return `<div class="item pending"><b>⏳ ${esc(itemTitle(i))}</b><div class="head">Not run yet</div></div>`;
    return `<details class="item ${esc(r.status)}" id="${i.id}" ${r.status === 'fail' ? 'open' : ''}>
<summary><span class="st">${ICON[r.status]}</span> <b>${esc(itemTitle(i))}</b><div class="head">${esc(r.headline)}</div>${r.progressText ? `<div class="head">${esc(r.progressText)}</div>` : ''}</summary>
${r.recommendation ? `<h4>What to do</h4>${md(r.recommendation)}` : noAction(r)}${r.evidence ? `<details class="tech"><summary>Technical details</summary>${md(r.evidence)}</details>` : ''}</details>`;
  }).join('') + '</section>').join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Readiness report - ${esc(info.displayName)}</title>
<style>
body{font:15px/1.55 Segoe UI,system-ui,sans-serif;margin:0;color:#1b1b1b;background:#fafafa}
header{background:#0f2b46;color:#fff;padding:1.2rem 2rem}header h1{margin:0;font-size:1.4rem}
.wrap{display:flex;gap:2rem;max-width:1200px;margin:0 auto;padding:1.5rem 2rem}
nav{position:sticky;top:1rem;align-self:flex-start;min-width:230px;display:flex;flex-direction:column;gap:.4rem}
nav a{color:#0f6cbd;text-decoration:none}main{flex:1;min-width:0}
.chip{display:inline-block;margin:.2rem .4rem .2rem 0;padding:.2rem .7rem;border-radius:99px;background:#fff;border:1px solid #ddd}
.summary,.item{background:#fff;border:1px solid #e1e1e1;border-radius:8px;padding:.8rem 1.1rem;margin:.7rem 0}
.item.fail,.item.error{border-left:5px solid #c4314b}.item.warn{border-left:5px solid #e0a800}.item.pass{border-left:5px solid #2e8b57}.item.manual{border-left:5px solid #8a8a8a}
summary{cursor:pointer}.head{color:#555;margin-top:.2rem}h2{margin-top:2rem}h4{margin:1rem 0 .2rem;color:#0f2b46}
pre{background:#f3f3f3;padding:.8rem;overflow:auto;border-radius:6px}code{background:#f3f3f3;padding:0 .25rem;border-radius:4px}
table{border-collapse:collapse}td,th{border:1px solid #ddd;padding:.3rem .6rem}
.tech{margin-top:.8rem;color:#555;font-size:.9em}.tech summary{cursor:pointer;color:#0f6cbd}
ul{padding-left:1.3rem}li{margin:.25rem 0}
@media print{nav{display:none}details{display:block}}
</style></head><body>
<header><h1>Semantic model readiness report</h1><div>${esc(info.displayName)}</div></header>
<div class="wrap"><nav><b>Sections</b><a href="#summary">Executive summary</a>${toc}</nav>
<main><div>${chips}</div>
<section id="summary" class="summary">${summary ? md(summary) : '<i>The executive summary is generated once every item has a verdict.</i>'}</section>
${body}</main></div></body></html>`;
}
