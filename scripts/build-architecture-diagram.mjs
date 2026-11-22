#!/usr/bin/env node
// Generates docs/img/architecture.svg, the architecture diagram of the README, from what the repository itself says: the agents and Skills of
// infra/foundry-native/agents.json, the secrets of rayfin-app/rayfin/rayfin.yml and the default model of scripts/lib/model.mjs, so that the diagram cannot drift from them.
// The official Microsoft icons of docs/img/icons are embedded in it (a picture that GitHub shows cannot load another file), each next to the name of what it stands for.
//   node scripts/build-architecture-diagram.mjs            writes docs/img/architecture.svg
//   node scripts/build-architecture-diagram.mjs --check    changes nothing; fails when the committed diagram is not what this script produces
// Edit the layout here, build, and commit both. `npm test` runs the same check.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CAPACITY, DEFAULT_MODEL } from './lib/model.mjs';
import { isMain } from './lib/cli.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OUTPUT = path.join(root, 'docs', 'img', 'architecture.svg');
export const ICON_DIR = path.join(root, 'docs', 'img', 'icons');

const W = 1280;
const H = 830;
const FONT = 'Segoe UI, Helvetica, Arial, sans-serif';
const INK = '#1b1b1b';
const MUTED = '#555555';
const COLOR = { line: '#444444', blue: '#0f6cbd', purple: '#7a3e9d', green: '#0b6a5a', grey: '#6b6b6b' };

// A text that is wider than its box is a mistake of this layout, found when the diagram is built and not by a reader. The widths are those of Arial, the widest of the fonts
// that the diagram falls back on, with a margin. Every such text is collected, so that one build lists them all.
const CHAR_WIDTH = 0.56;
export const widthOf = (content, size, weight) => String(content).length * size * CHAR_WIDTH * (weight >= 600 ? 1.07 : 1);
let overflows = [];

const esc = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (value) => Math.round(value * 100) / 100;

// ---------- what the repository says ----------
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

export function facts() {
  const manifest = JSON.parse(read('infra', 'foundry-native', 'agents.json'));
  const secrets = [...read('rayfin-app', 'rayfin', 'rayfin.yml').matchAll(/^\s*- name: ([A-Z_]+)$/gm)].length;
  return { agents: manifest.agents.map((agent) => agent.key), skills: manifest.skills.length, secrets, model: DEFAULT_MODEL, capacity: DEFAULT_CAPACITY };
}

// How the diagram names each agent of the manifest. Every agent of infra/foundry-native/agents.json needs a role here, so that a new agent cannot be left out of the picture, and
// no role may stay for an agent that was removed.
const AGENT_ROLES = {
  model: 'model reviewer',
  dax: 'DAX reviewer',
  prepai: 'Prep for AI reviewer',
  summary: 'report writer',
  fix: 'fix author',
  improve: 'improver',
  questions: 'question writer',
  evaluate: 'evaluator',
};

export function agentRoles(agents) {
  const missing = agents.filter((key) => !(key in AGENT_ROLES));
  const unknown = Object.keys(AGENT_ROLES).filter((key) => !agents.includes(key));
  if (missing.length || unknown.length) {
    throw new Error(`The agents of the diagram (${Object.keys(AGENT_ROLES).join(', ')}) are not the agents of infra/foundry-native/agents.json (${agents.join(', ')}): update AGENT_ROLES in scripts/build-architecture-diagram.mjs.`);
  }
  return agents.map((key) => AGENT_ROLES[key]);
}

// ---------- drawing ----------
let iconCount = 0;
let usedIconNames = new Set();

// The icons that the last diagram embedded.
export const usedIcons = () => [...usedIconNames].sort();

// An icon of docs/img/icons as a nested svg. The ids of its gradients are made unique, so that the same icon can be used twice and no two icons share one.
function icon(name, x, y, size) {
  usedIconNames.add(name);
  const raw = fs.readFileSync(path.join(ICON_DIR, `${name}.svg`), 'utf8');
  const match = /<svg\b([^>]*)>([\s\S]*)<\/svg>\s*$/.exec(raw);
  if (!match) throw new Error(`${name}.svg is not an svg`);
  const [, attributes, body] = match;
  if (/<style|<script|<image|<use|href="https?:/i.test(body)) throw new Error(`${name}.svg holds something that cannot be embedded safely`);
  const width = Number(/\swidth="([\d.]+)"/.exec(attributes)?.[1]);
  const height = Number(/\sheight="([\d.]+)"/.exec(attributes)?.[1]);
  const viewBox = /\sviewBox="([^"]+)"/.exec(attributes)?.[1] ?? (Number.isFinite(width) && Number.isFinite(height) ? `0 0 ${width} ${height}` : undefined);
  if (!viewBox) throw new Error(`${name}.svg has neither a viewBox nor a size`);
  const prefix = `i${++iconCount}-`;
  let inner = body.replace(/<title>[\s\S]*?<\/title>/g, '');
  for (const id of [...inner.matchAll(/(?<=\s)id="([^"]+)"/g)].map((found) => found[1])) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    inner = inner.replace(new RegExp(`(?<=\\s)id="${escaped}"`, 'g'), `id="${prefix}${id}"`)
      .replace(new RegExp(`url\\(#${escaped}\\)`, 'g'), `url(#${prefix}${id})`)
      .replace(new RegExp(`href="#${escaped}"`, 'g'), `href="#${prefix}${id}"`);
  }
  return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${viewBox}">${inner}</svg>`;
}

function text(x, y, content, { size = 13, weight = 400, fill = INK, anchor = 'start', max } = {}) {
  if (max !== undefined && widthOf(content, size, weight) > max) {
    overflows.push(`"${content}" (${size}px) does not fit in ${max}px: it needs about ${Math.round(widthOf(content, size, weight))}px.`);
  }
  return `<text x="${num(x)}" y="${num(y)}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(content)}</text>`;
}

function lines(x, y, rows, { size = 12.5, gap = 17, fill = MUTED, max } = {}) {
  return rows.map((row, index) => text(x, y + index * gap, row, { size, fill, max })).join('\n');
}

// The words of a text, in rows that each fit the width.
export function wrap(content, size, max) {
  const rows = [];
  let row = '';
  for (const word of String(content).split(/\s+/)) {
    const next = row ? `${row} ${word}` : word;
    if (row && widthOf(next, size, 400) > max) {
      rows.push(row);
      row = word;
    } else row = next;
  }
  return row ? [...rows, row] : rows;
}

function box(x, y, w, h, { fill = '#ffffff', stroke = '#bdbdbd', sw = 1.5, dash, rx = 10 } = {}) {
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"${dash ? ` stroke-dasharray="${dash}"` : ''}/>`;
}

// A card: an optional icon, a title and a few lines of detail (given as rows, or as a body that is wrapped to the card), all inside the box.
function card(x, y, w, h, { iconName, iconSize = 34, title, rows = [], body, rowSize = 12.5, rowGap = 17, box: style }) {
  const textX = x + (iconName ? iconSize + 20 : 14);
  const room = x + w - textX - 10;
  const shown = body ? wrap(body, rowSize, room) : rows;
  if (shown.length && 47 + (shown.length - 1) * rowGap + 6 > h) overflows.push(`The card "${title}" is ${h}px high, and its ${shown.length} rows need ${47 + (shown.length - 1) * rowGap + 6}px.`);
  const parts = [box(x, y, w, h, style)];
  if (iconName) parts.push(icon(iconName, x + 11, y + 11, iconSize));
  parts.push(text(textX, y + 28, title, { size: 15, weight: 700, max: room }));
  parts.push(lines(textX, y + 47, shown, { size: rowSize, gap: rowGap, max: room }));
  return parts.join('\n');
}

const markerId = (color) => color.replace('#', '');

function arrow(points, { color = COLOR.line, dash, start = false, end = true, width = 2 }) {
  const d = points.map(([x, y], index) => `${index ? 'L' : 'M'}${x} ${y}`).join(' ');
  return `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}"${dash ? ` stroke-dasharray="${dash}"` : ''}`
    + `${start ? ` marker-start="url(#arrow-${markerId(color)})"` : ''}${end ? ` marker-end="url(#arrow-${markerId(color)})"` : ''}/>`;
}

function badge(n, x, y, color) {
  return `<circle cx="${x}" cy="${y}" r="11" fill="${color}" stroke="#ffffff" stroke-width="2"/>`
    + `<text x="${x}" y="${y + 4.6}" font-family="${FONT}" font-size="13" font-weight="700" fill="#ffffff" text-anchor="middle">${n}</text>`;
}

// One arrowhead per colour: with auto-start-reverse it points away from the line at both ends.
function markers() {
  return Object.values(COLOR).map((color) => `<marker id="arrow-${markerId(color)}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="${color}"/></marker>`).join('');
}

// ---------- the diagram ----------
export function build(data = facts()) {
  const { agents, skills, secrets, model, capacity } = data;
  const roles = agentRoles(agents);
  iconCount = 0;
  usedIconNames = new Set();
  overflows = [];
  const agentCount = agents.length;
  const out = [];
  const add = (...parts) => out.push(...parts);

  const title = 'Semantic Model Checklist: architecture';
  const subtitle = 'In your tenant: a Fabric workspace (the app), a Microsoft Foundry project (the agents) and two Entra app registrations. Nothing else to host.';
  add(text(40, 42, title, { size: 26, weight: 700 }), text(40, 68, subtitle, { size: 14, fill: MUTED, max: W - 80 }));

  // The deployment notebook, across the top, with a dashed arrow to what it creates.
  add(box(40, 88, 1200, 70, { stroke: COLOR.grey }), icon('notebook', 56, 100, 44));
  add(text(116, 113, 'Deployment notebook', { size: 17, weight: 700 }));
  add(lines(116, 133, ['Deploy_Semantic_Model_Checklist, run in Fabric. It creates the Azure resources (the Foundry project and its model),', 'the two Entra app registrations, the agents and the Rayfin app. The same scripts run from a terminal.'], { size: 13.5, gap: 17, max: 1100 }));
  add(arrow([[630, 158], [630, 188]], { color: COLOR.grey, dash: '6 5' }), arrow([[1115, 158], [1115, 188]], { color: COLOR.grey, dash: '6 5' }), badge(6, 630, 173, COLOR.grey));

  // Left column: the people, Entra, and what the app can hand over to your own pipeline.
  add(card(30, 262, 250, 82, { iconName: 'users', title: 'People', rows: ['sign in with their own', 'Microsoft account'] }));
  add(card(30, 360, 250, 112, { iconName: 'entra-app-registrations', iconSize: 36, title: 'Microsoft Entra ID', rows: ['sign-in app (single page,', 'no secret) and the service', 'principal for Foundry'] }));
  add(card(30, 492, 250, 112, { title: 'Your pipeline (optional)', body: 'Improve exports a change set: a pull request and the CI/CD kit (GitHub Actions, Azure Pipelines).', box: { stroke: COLOR.grey, dash: '6 5' } }));

  // Centre: the Fabric workspace and the app, and under it the workspaces that are reviewed.
  add(box(340, 190, 580, 330, { fill: '#eef8f5', stroke: COLOR.green, sw: 2.5, rx: 14 }), icon('fabric', 358, 202, 42));
  add(text(412, 228, 'Microsoft Fabric workspace', { size: 20, weight: 700, fill: COLOR.green, max: 440 }), text(412, 247, 'on an Active capacity', { size: 12.5, fill: MUTED, max: 440 }));
  add(box(362, 262, 536, 184, { stroke: COLOR.green, sw: 2 }), icon('rayfin-app', 376, 272, 34));
  add(text(420, 296, 'Checklist app (a Rayfin item)', { size: 17, weight: 700, max: 460 }));
  const tiles = [
    ['Web site', ['Review, Improve and', 'Evaluate pages,', 'shown in Fabric']],
    ['Functions', ['checklist engine,', 'scoring, replay of', 'edits, agent calls']],
    ['SQL database', ['reviews, proposals', 'and evaluations,', 'row-level security', 'per person']],
  ];
  tiles.forEach(([name, rows], index) => {
    const x = 372 + index * 176;
    add(box(x, 312, 164, 124, { fill: '#fafafa', stroke: '#d0d0d0', rx: 8 }), text(x + 12, 336, name, { size: 15, weight: 700, max: 140 }), lines(x + 12, 356, rows, { size: 12.5, gap: 17, max: 140 }));
  });
  add(lines(362, 470, [`${secrets} secrets stay in`, 'the Rayfin item, and are', 'never printed.'], { size: 12.5, gap: 17, max: 200 }));

  add(box(340, 566, 580, 124, { fill: '#f3f8fd', stroke: COLOR.blue, dash: '7 5' }));
  add(text(354, 589, 'Your workspaces', { size: 15, weight: 700, fill: COLOR.blue, max: 300 }), text(354, 607, "reviewed read-only, with the signed-in person's own token", { size: 12.5, fill: MUTED, max: 540 }));
  add(card(354, 620, 268, 56, { iconName: 'semantic-model', iconSize: 30, title: 'Semantic model', rows: ['definition, DAX, reports'], rowSize: 12, rowGap: 16 }));
  add(card(638, 620, 268, 56, { iconName: 'data-agent', iconSize: 30, title: 'Data Agent', rows: ['optional: its definition'], rowSize: 12, rowGap: 16 }));

  // Right column: the Foundry project.
  add(box(980, 190, 270, 500, { fill: '#f6f1fa', stroke: COLOR.purple, sw: 2.5, rx: 14 }), icon('foundry', 996, 202, 42));
  add(text(1048, 226, 'Microsoft Foundry', { size: 18, weight: 700, fill: COLOR.purple, max: 190 }), text(1048, 245, 'in your Azure subscription', { size: 12.5, fill: MUTED, max: 190 }));
  add(card(996, 262, 238, 86, { iconName: 'foundry-models', title: 'Model deployment', rows: [model, `GlobalStandard, ${capacity}K TPM`] }));
  add(card(996, 372, 238, 168, { iconName: 'foundry-agent-service', title: `${agentCount} agents`, body: `Microsoft Copilot harness: ${roles.join(', ')}.`, rowSize: 12, rowGap: 16 }));
  add(card(996, 558, 238, 114, { title: 'Skills and tools', body: `${skills} versioned Skills, Microsoft Learn MCP (docs), Power BI MCP (Help only) and the functions of the app, called as tools.`, rowSize: 12, rowGap: 16 }));
  add(badge(4, 1222, 372, COLOR.purple));

  // The flows. Each one starts at the part that does it: the web site meets the people, the functions read the models and run the agents.
  add(arrow([[280, 300], [362, 300]], { color: COLOR.line }), badge(1, 321, 300, COLOR.line));
  add(arrow([[280, 416], [362, 416]], { color: COLOR.line, start: true }), badge(1, 321, 416, COLOR.line));
  add(arrow([[600, 436], [600, 566]], { color: COLOR.blue, width: 2.5 }), badge(2, 600, 543, COLOR.blue));
  add(arrow([[660, 436], [660, 470], [996, 470]], { color: COLOR.purple, start: true, width: 2.5 }), badge(3, 800, 470, COLOR.purple));

  // The export, outside Fabric.
  add(arrow([[362, 438], [318, 438], [318, 548], [282, 548]], { color: COLOR.grey, dash: '6 5' }), badge(5, 318, 495, COLOR.grey));

  // What each arrow is.
  const legend = [
    [1, COLOR.line, 'People sign in with their own Microsoft account (Microsoft Entra ID).'],
    [2, COLOR.blue, 'The functions read the model a person picks, read-only, with their token.'],
    [3, COLOR.purple, 'The functions run the agents and answer their tool calls.'],
    [4, COLOR.purple, `The agents use the model deployment, ${skills} Skills and Microsoft Learn.`],
    [5, COLOR.grey, 'Improve can export a change set for your own pipeline.'],
    [6, COLOR.grey, 'The notebook creates all of it, and runs again to update it.'],
  ];
  legend.forEach(([n, color, content], index) => {
    const x = index < 3 ? 40 : 660;
    const y = 712 + (index % 3) * 26;
    add(badge(n, x + 11, y, color), text(x + 30, y + 4.6, content, { size: 13.5, max: index < 3 ? 570 : 540 }));
  });
  add(text(40, H - 14, "Icons: Microsoft Fabric and Azure architecture icons (Microsoft Foundry, Microsoft Entra), used under Microsoft's icon terms.", { size: 11.5, fill: MUTED, max: W - 80 }));

  const description = `People sign in with Microsoft Entra ID to the checklist app, a Rayfin item in a Fabric workspace (a web site, functions and a SQL database). Its functions read the semantic models that a person chooses, read-only and with that person's own token, and run ${agentCount} agents in a Microsoft Foundry project, with a model deployment and ${skills} Skills, using a service principal. Improve can export changes to your own pipeline. A deployment notebook creates all of it.`;
  if (overflows.length) throw new Error(`Some texts of the diagram do not fit their box:\n  ${overflows.join('\n  ')}`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="architecture-title architecture-description">\n`
    + `<title id="architecture-title">${esc(title)}</title>\n<desc id="architecture-description">${esc(description)}</desc>\n`
    + `<defs>${markers()}</defs>\n<rect width="${W}" height="${H}" fill="#ffffff"/>\n${out.join('\n')}\n</svg>\n`;
}

const USAGE = `Usage: node scripts/build-architecture-diagram.mjs [--check]

Writes docs/img/architecture.svg, the architecture diagram of the README, from infra/foundry-native/agents.json, rayfin-app/rayfin/rayfin.yml and scripts/lib/model.mjs.

  --check   Write nothing; exit with an error when the committed diagram is not what this script produces (npm test runs this check).
  --help    Show this text.`;

function main(argv) {
  for (const arg of argv) if (!['--check', '--help'].includes(arg)) throw new Error(`Unknown option: ${arg}`);
  if (argv.includes('--help')) { console.log(USAGE); return; }
  const svg = build();
  const current = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, 'utf8').replace(/\r\n/g, '\n') : undefined;
  if (argv.includes('--check')) {
    if (current !== svg) {
      console.error(`${path.relative(root, OUTPUT)} is not what scripts/build-architecture-diagram.mjs produces. Run: node scripts/build-architecture-diagram.mjs`);
      process.exitCode = 1;
    } else console.log(`${path.relative(root, OUTPUT)} is up to date.`);
    return;
  }
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, svg);
  console.log(`Wrote ${path.relative(root, OUTPUT)} (${svg.length} characters).`);
}

if (isMain(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error instanceof Error ? error.message : 'Building the diagram failed.'); process.exitCode = 1; }
}
