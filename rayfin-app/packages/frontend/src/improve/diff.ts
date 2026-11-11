/**
 * The server sends the exact changes of a proposal as escaped HTML, built from the text of the model. Whatever the server meant to send, the page
 * keeps only the plain structure of a diff (tables, details, bold and spans), and only the classes the diff uses: no script, link, style, image or
 * form survives, and no class can borrow the page's own styles to draw over it.
 */
const KEEP = new Set(['DETAILS', 'SUMMARY', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'B', 'STRONG', 'I', 'EM', 'SPAN', 'P', 'BR', 'CODE', 'PRE', 'DIV']);
const DROP = new Set([
  'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'BASE', 'FORM', 'INPUT', 'BUTTON', 'TEXTAREA', 'SELECT', 'SVG', 'MATH', 'IMG', 'AUDIO', 'VIDEO',
  'TEMPLATE', 'NOSCRIPT', 'FRAME', 'FRAMESET', 'APPLET', 'CANVAS', 'DIALOG', 'HEAD', 'TITLE',
]);
const CLASSES = new Set(['file', 'diff', 'add', 'del', 'ctx', 'ln', 'sg', 'tx', 'hunk', 'badge', 'stat', 'plus', 'minus']);

function cleanAttributes(element: Element) {
  for (const attribute of [...element.attributes]) {
    const name = attribute.name.toLowerCase();
    if (name === 'class') {
      const kept = attribute.value.split(/\s+/).filter((entry) => CLASSES.has(entry));
      if (kept.length) element.setAttribute('class', kept.join(' ')); else element.removeAttribute('class');
    } else if (name === 'colspan' && /^[1-9]\d?$/.test(attribute.value)) {
      continue;
    } else if (name === 'open' && element.tagName === 'DETAILS') {
      element.setAttribute('open', '');
    } else {
      element.removeAttribute(attribute.name);
    }
  }
}

function clean(parent: Node) {
  for (const child of [...parent.childNodes]) {
    if (child.nodeType === Node.TEXT_NODE) continue;
    if (child.nodeType !== Node.ELEMENT_NODE) {
      child.parentNode?.removeChild(child);
      continue;
    }
    const element = child as Element;
    if (DROP.has(element.tagName)) {
      element.remove();
      continue;
    }
    clean(element);
    if (KEEP.has(element.tagName)) {
      cleanAttributes(element);
    } else {
      element.replaceWith(...element.childNodes);
    }
  }
}

export function sanitizeDiffHtml(html: string): string {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  clean(parsed.body);
  return parsed.body.textContent?.trim() ? parsed.body.innerHTML : '';
}

/** The look of a diff, scoped to the box that holds it: the same colours as the Review page's fix preview. */
export const DIFF_CSS = `
.smc-diff .file{border:1px solid #d0d7de;border-radius:6px;margin:.7rem 0;background:#fff}
.smc-diff .file>summary{cursor:pointer;padding:.4rem .7rem;background:#f6f8fa;font-size:13px}
.smc-diff .stat{float:right;font-family:Consolas,monospace}
.smc-diff .plus{color:#1a7f37}
.smc-diff .minus{color:#cf222e}
.smc-diff .badge{background:#ffebe9;color:#cf222e;border-radius:99px;padding:0 .5rem;margin-left:.4rem;font-size:.8em}
.smc-diff table.diff{border-collapse:collapse;width:100%;font:12.5px/1.45 Consolas,Menlo,monospace}
.smc-diff table.diff td{border:0;padding:0 .4rem;vertical-align:top}
.smc-diff td.ln{width:2.6rem;text-align:right;color:#6e7781;user-select:none;background:#f6f8fa}
.smc-diff td.sg{width:1rem;user-select:none}
.smc-diff td.tx{white-space:pre-wrap;word-break:break-all}
.smc-diff tr.add{background:#e6ffec}
.smc-diff tr.add td.sg,.smc-diff tr.add td.tx{color:#116329}
.smc-diff tr.del{background:#ffebe9}
.smc-diff tr.del td.sg,.smc-diff tr.del td.tx{color:#82071e}
.smc-diff tr.hunk td{background:#ddf4ff;color:#0550ae;padding:.1rem .5rem}`;
