import { readFile, readdir } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { guidanceFor } from './core/prompts.js';
import { ModelCopy } from './core/fixes.js';
import { AGENT_NAMES, runAgent, type AgentKey, type FoundryClient, type ToolHandler } from './foundry.js';

export const STATUSES = ['pass', 'warn', 'fail', 'manual', 'not_applicable'] as const;
export type Status = (typeof STATUSES)[number];
export interface Finding {
  itemId: string; status: Status; headline: string; evidence: string; recommendation: string; fixable: boolean;
}
export interface Item { id: string; text: string; critical: boolean }
export interface Section { id: string; title: string; scope: string; notes: string[]; items: Item[] }
export interface ModelAccess {
  workspaceId: string;
  modelId: string;
  loadDefinition(): Promise<Map<string, string>>;
  executeDax(query: string, maxRows?: number): Promise<{ rowCount: number; rows: unknown[] }>;
  getWorkspaceName?(): Promise<string>;
}

const MAX_TOOL_CHARS = 24_000;
const clip = (text: string, limit = MAX_TOOL_CHARS) => text.length > limit ? `${text.slice(0, limit)}\n...[truncated ${text.length - limit} chars]` : text;
const str = (value: unknown, limit: number) => typeof value === 'string' ? value.slice(0, limit) : '';

/** Which specialised Foundry agent reviews which checklist section. */
export function agentForSection(sectionId: string): AgentKey {
  if (sectionId === 's1' || sectionId === 's2') return 'model';
  if (sectionId === 's7' || sectionId === 's8') return 'dax';
  return 'prepai';
}

// ---- Skills: the bundled SKILL.md files are served to the agents on demand (progressive disclosure). ----

export async function listSkills(skillsDir: string): Promise<{ name: string; description: string }[]> {
  const skills: { name: string; description: string }[] = [];
  for (const entry of await readdir(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const text = await readFile(join(skillsDir, entry.name, 'SKILL.md'), 'utf8').catch(() => '');
    const description = /^description:\s*(.+)$/m.exec(text)?.[1] ?? '';
    if (text) skills.push({ name: entry.name, description: description.replace(/^['"]|['"]$/g, '') });
  }
  return skills;
}

export function skillTools(skillsDir: string): Record<string, ToolHandler> {
  const base = resolve(skillsDir);
  const skillPath = (skill: string) => {
    if (!/^[a-z0-9-]+$/.test(skill)) throw new Error('Invalid skill name.');
    return join(base, skill);
  };
  return {
    load_skill: async ({ name }) => {
      const dir = skillPath(str(name, 64));
      const body = await readFile(join(dir, 'SKILL.md'), 'utf8').catch(() => '');
      if (!body) return `Unknown skill "${str(name, 64)}". Available: ${(await listSkills(base)).map((s) => s.name).join(', ')}`;
      const references = await readdir(join(dir, 'references')).catch(() => [] as string[]);
      return clip(`${body}\n\nReference files (read with read_skill_reference): ${references.join(', ') || 'none'}`);
    },
    read_skill_reference: async ({ skill, path }) => {
      const dir = skillPath(str(skill, 64));
      const target = resolve(dir, str(path, 200));
      if (!target.startsWith(dir + sep) || !target.endsWith('.md')) return 'Only Markdown files inside the skill folder can be read.';
      return clip(await readFile(target, 'utf8').catch(() => 'File not found.'));
    },
  };
}

// ---- Model tools: read-only access to the downloaded definition and live DAX. ----

function modelTools(model: ModelAccess, files: Map<string, string>): Record<string, ToolHandler> {
  return {
    list_model_files: async () => [...files].map(([path, content]) => `${path}\t${content.length}`).join('\n'),
    read_model_file: async ({ path, offset }) => {
      const key = str(path, 400);
      if (!files.has(key)) return `File not found: ${key}. Use list_model_files.`;
      return clip((files.get(key) as string).slice(Number.isInteger(offset) && (offset as number) > 0 ? offset as number : 0));
    },
    search_model: async ({ pattern }) => {
      let expression: RegExp;
      try { expression = new RegExp(str(pattern, 300), 'i'); } catch (error) { return `Invalid regex: ${error instanceof Error ? error.message : ''}`; }
      const hits: string[] = [];
      for (const [path, content] of files) {
        content.split(/\r?\n/).forEach((line, index) => {
          if (hits.length < 80 && expression.test(line)) hits.push(`${path}:${index + 1}: ${line.trim().slice(0, 200)}`);
        });
      }
      return hits.length ? hits.join('\n') : 'No matches.';
    },
    run_dax: async ({ query }) => {
      const text = str(query, 20_000);
      if (!/^\s*(--[^\n]*\n\s*|\/\/[^\n]*\n\s*)*(EVALUATE|DEFINE)\b/i.test(text)) return 'Only EVALUATE/DEFINE queries are allowed.';
      try {
        return clip(JSON.stringify(await model.executeDax(text, 100)));
      } catch (error) {
        return `DAX error: ${error instanceof Error ? error.message : 'failed'}`;
      }
    },
  };
}

export const REVIEW_TOOLS = ['load_skill', 'read_skill_reference', 'list_model_files', 'read_model_file', 'search_model', 'run_dax', 'read_data_agent_definition', 'record_item_result'];
export const FIX_TOOLS = ['load_skill', 'read_skill_reference', 'list_model_files', 'read_model_file', 'search_model', 'replace_in_model_file', 'delete_model_file', 'finish_fix', 'no_fix'];

export function reviewPrompt(section: Section, model: ModelAccess, info: { id: string; displayName: string }, workspaceName: string, dataAgentUrl?: string): string {
  const lines = section.items.map((item) => {
    const guidance = guidanceFor(item.id) as { how: string; manual?: boolean };
    return `- ${item.id}${item.critical ? ' [CRITICAL]' : ''}: ${item.text}\n    How to assess: ${guidance.how}${guidance.manual ? '\n    (Process/UI item: answer manual unless a tool gives direct evidence.)' : ''}`;
  });
  return `The semantic-model-review skill is already part of your instructions; use read_skill_reference for its reference files and load_skill for "powerbi-modeling" when you need modelling or DAX rules.
Semantic model: "${info.displayName}" (modelId ${info.id}) in Fabric workspace "${workspaceName}" (workspaceId ${model.workspaceId}).
Checklist section: "${section.title}"
${section.scope === 'dataagent' ? `This section is about the customer's EXISTING Fabric Data Agent: ${dataAgentUrl || 'URL not available'}. Use read_data_agent_definition to read its configuration and compare it with the semantic model; if it cannot be read, say so in the evidence and use manual for items that need it.\n` : ''}${section.notes.length ? `Context: ${section.notes.join(' ')}\n` : ''}Assess every item below and call record_item_result once per item id.
${lines.join('\n')}
When all items are recorded, reply with the single word DONE.`;
}

export async function reviewSection(client: FoundryClient, options: {
  section: Section; itemIds: string[]; model: ModelAccess; info: { id: string; displayName: string };
  skillsDir: string; timeoutMs: number; dataAgent?: { url: string; files: Map<string, string> };
}): Promise<{ findings: Map<string, Finding>; failures: Map<string, string>; toolCalls: string[]; text: string }> {
  const { section, model, info } = options;
  const files = await model.loadDefinition();
  const workspaceName = (await model.getWorkspaceName?.()) ?? model.workspaceId;
  const dataAgentFiles = options.dataAgent?.files;
  const fileIndex = [...files].map(([path, content]) => `${path} (${content.length})`).join('\n');
  const findings = new Map<string, Finding>();

  // Each item is reviewed by its own agent run, in parallel, so one slow item cannot starve the others.
  const reviewItem = async (item: Item) => {
    const valid = new Set([item.id]);
    const tools: Record<string, ToolHandler> = {
      ...skillTools(options.skillsDir),
      ...modelTools(model, files),
      read_data_agent_definition: async ({ path }) => {
        if (!dataAgentFiles) return 'No Data Agent definition was provided for this review.';
        if (!path) return [...dataAgentFiles].map(([name, content]) => `${name}\t${content.length}`).join('\n');
        return dataAgentFiles.has(str(path, 400)) ? clip(dataAgentFiles.get(str(path, 400)) as string) : `File not found: ${str(path, 400)}`;
      },
      record_item_result: async (args) => {
        const itemId = str(args.item_id, 32);
        const status = str(args.status, 32) as Status;
        if (!valid.has(itemId)) return `Unknown item_id "${itemId}". Use exactly: ${item.id}`;
        if (!STATUSES.includes(status)) return `Invalid status. Use one of: ${STATUSES.join(', ')}`;
        const recommendation = str(args.recommendation, 3000);
        findings.set(itemId, {
          itemId, status, headline: str(args.headline, 180), evidence: str(args.evidence, 4000), recommendation,
          fixable: args.fixable === true && (status === 'warn' || status === 'fail') && !!recommendation,
        });
        return 'recorded';
      },
    };
    const scoped = { ...section, items: [item] };
    const prompt = `${reviewPrompt(scoped, model, info, workspaceName, options.dataAgent?.url)}\n\nFiles of the model definition (path and size in characters):\n${fileIndex}`;
    return await runAgent(client, {
      agent: AGENT_NAMES[agentForSection(section.id)], input: prompt, tools, timeoutMs: options.timeoutMs,
      stopWhen: () => findings.has(item.id),
    });
  };

  const targets = section.items.filter((item) => options.itemIds.includes(item.id));
  const runs = await Promise.allSettled(targets.map(reviewItem));
  const failures = new Map<string, string>();
  runs.forEach((run, index) => {
    if (run.status === 'rejected') failures.set(targets[index].id, run.reason instanceof Error ? run.reason.message : 'The agent run failed.');
  });
  if (failures.size === targets.length && !findings.size) throw new Error([...failures.values()][0]);
  const fulfilled = runs.filter((run): run is PromiseFulfilledResult<Awaited<ReturnType<typeof runAgent>>> => run.status === 'fulfilled').map((run) => run.value);
  return {
    findings, failures, toolCalls: fulfilled.flatMap((run) => run.toolCalls), text: fulfilled.map((run) => run.text).join('\n'),
  };
}

export async function summarizeFindings(client: FoundryClient, options: {
  sections: Section[]; findings: Map<string, Finding>; info: { displayName: string }; timeoutMs: number;
}): Promise<string> {
  const rows = options.sections.flatMap((section) => section.items.map((item) => {
    const finding = options.findings.get(item.id);
    return `${item.id} | ${section.title} | ${item.critical ? 'CRITICAL | ' : ''}${finding?.status ?? 'not run'} | ${item.text.slice(0, 120)} | ${(finding?.evidence ?? '').slice(0, 700)} | ${finding?.recommendation ?? ''}`;
  }));
  const result = await runAgent(client, {
    agent: AGENT_NAMES.summary, timeoutMs: options.timeoutMs,
    input: `Model: ${options.info.displayName}. Findings (id | section | [critical] | status | item | evidence | recommendation):\n${rows.join('\n')}\n\nWrite a SHORT, plain-language report for business end users (no jargon), using only ### headings (never # or ##): 1) "### Verdict" (2-3 sentences: is the model ready for a Fabric Data Agent, and why), 2) "### Top 5 actions" (a numbered list, most important first; each one line: what to do and where, e.g. "Turn off auto date/time in Options > Data Load"), 3) "### Quick wins" (max 4 bullets, under 30 minutes each), 4) "### Needs a person" (max 4 bullets: things to verify in the Power BI / Data Agent UI). Keep every bullet under 25 words. Do not repeat the item table.`,
  });
  return result.text;
}

export async function proposeFix(client: FoundryClient, options: {
  model: ModelAccess; item: Item; finding: Pick<Finding, 'headline' | 'recommendation' | 'evidence'>; info: { displayName: string };
  skillsDir: string; timeoutMs: number;
}) {
  const copy = new ModelCopy(await options.model.loadDefinition());
  const state = { summary: '', warnings: [] as string[], noFix: '' };
  const tools: Record<string, ToolHandler> = {
    ...skillTools(options.skillsDir),
    list_model_files: async () => [...copy.files].map(([path, content]) => `${path}\t${content.length}`).join('\n'),
    read_model_file: async ({ path, offset }) => {
      const key = str(path, 400);
      return copy.files.has(key) ? clip((copy.files.get(key) as string).slice(Number.isInteger(offset) && (offset as number) > 0 ? offset as number : 0)) : `File not found: ${key}`;
    },
    search_model: async ({ pattern }) => {
      let expression: RegExp;
      try { expression = new RegExp(str(pattern, 300), 'i'); } catch (error) { return `Invalid regex: ${error instanceof Error ? error.message : ''}`; }
      const hits: string[] = [];
      for (const [path, content] of copy.files as Map<string, string>) {
        content.split(/\r?\n/).forEach((line, index) => { if (hits.length < 80 && expression.test(line)) hits.push(`${path}:${index + 1}: ${line.trim().slice(0, 200)}`); });
      }
      return hits.length ? hits.join('\n') : 'No matches.';
    },
    replace_in_model_file: async ({ path, old_str, new_str, replace_all }) => {
      try { return `replaced ${copy.replace(str(path, 400), str(old_str, 20_000), str(new_str, 20_000), replace_all === true)} occurrence(s)`; } catch (error) { return `Error: ${error instanceof Error ? error.message : 'failed'}`; }
    },
    delete_model_file: async ({ path }) => {
      try { copy.remove(str(path, 400)); return 'deleted'; } catch (error) { return `Error: ${error instanceof Error ? error.message : 'failed'}`; }
    },
    finish_fix: async ({ summary, warnings }) => {
      state.summary = str(summary, 300);
      state.warnings = Array.isArray(warnings) ? warnings.slice(0, 4).map((warning) => str(warning, 200)) : [];
      return 'ok';
    },
    no_fix: async ({ reason }) => { state.noFix = str(reason, 300); return 'ok'; },
  };
  await runAgent(client, {
    agent: AGENT_NAMES.fix, tools, timeoutMs: options.timeoutMs,
    input: `Model "${options.info.displayName}". Checklist item: ${options.item.text}\nFinding: ${options.finding.headline}\nRecommended actions:\n${options.finding.recommendation}\n\nTechnical details:\n${options.finding.evidence}\n\nPrepare the proposed TMDL fix now.`,
  });
  const changes = copy.changes();
  if (!changes.length && !state.noFix) state.noFix = 'The agent did not produce any change for this recommendation.';
  return { changes, files: copy.files, summary: state.summary, warnings: state.warnings, noFix: state.noFix };
}
