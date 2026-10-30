import { approveAll, defineTool } from '@github/copilot-sdk';
import { guidanceFor } from './prompts.js';
import { ModelCopy } from './fixes.js';
import { createCopilotClient, modelSessionOptions, SKILLS_DIR, MCP_URL } from './copilotEnv.js';

export const STATUSES = ['pass', 'warn', 'fail', 'manual', 'not_applicable'];
const MAX_TOOL_CHARS = 24000;

const clip = (s, n = MAX_TOOL_CHARS) => (s.length > n ? `${s.slice(0, n)}\n...[truncated ${s.length - n} chars]` : s);

const SYSTEM = `You are a Power BI / Microsoft Fabric semantic model expert preparing a model for Fabric Data Agent and Copilot (Prep for AI).
You assess ONE checklist section at a time against a real semantic model and you EXECUTE the checks yourself. Never delegate a check to the user when you can run it.
Tools:
- Custom read-only tools: list_model_files / read_model_file / search_model (the downloaded TMDL definition) and record_item_result. There is NO other DAX tool: all live DAX/INFO/DMV queries MUST go through the powerbi-modeling MCP.
- MCP server "powerbi-modeling" (hosted Power BI authoring MCP, already authenticated as the signed-in user). Its tools are deferred: call tool_search_tool (e.g. pattern "powerbi-modeling") to load them; they are named powerbi-modeling-<tool> (ignore any "powerbi-modeling-mcp-*" duplicates). FIRST call powerbi-modeling-connection_operations with {"request":{"operation":"ConnectFabric", ...}} using the workspace/model ids from the prompt (call operation "Help" first if unsure). Then use powerbi-modeling-dax_query_operations (Execute) for DAX incl. INFO.* functions and timing, and model/table/column/measure/relationship/partition/database (ExportTMDL) operations with READ-ONLY operations only (Help, Get, List, Execute, Validate, ExportTMDL, ConnectFabric, Disconnect, ClearCache). Any Create/Update/Delete/Refresh/Rename/Remove operation is forbidden and will be rejected.
- Skill semantic-model-review: procedures for Best Practice Analyzer rules, Memory Analyzer, performance timing, dependency tracing.
Rules:
- Gather evidence by running tools before judging. Never guess. Prefer MCP/DAX results over inference from TMDL.
- Prep for AI settings (AI data schema, verified answers, AI instructions) may be exposed in the definition (Copilot/ folder, annotations) or via MCP; look for them. If after looking nothing is visible, you cannot prove they are missing: use manual and explain how to verify; use fail only with concrete evidence.
- For EVERY checklist item call record_item_result exactly once with status:
  pass = verified OK; warn = partially OK / improvement advised; fail = clearly not met;
  manual = only for pure process/UI items that no tool can verify (Data Agent UI, M365 publishing, team processes) or when your tools genuinely failed (state the error);
  not_applicable = does not apply to this model (e.g. Direct Lake items on an Import model).
- Write for END USERS (business owners, not engineers) and format everything as clean markdown.
  headline: one plain-text line (max 120 chars) stating the finding in plain language.
  recommendation: a numbered or bulleted list of 2-6 actions, MOST IMPORTANT FIRST. Each line = a verb + exact object + where/how to do it + short reason, in this shape: "- **Turn off auto date/time** (File > Options > Data load): removes 18 hidden date tables and ~3 MB." Name the tool/menu when the fix is done in Power BI Desktop or the service. No unexplained jargon (if you must use a term like "cardinality" or "DAX", explain it in 3-5 words). Never write a paragraph. At most one short fenced code snippet, last, only when the fix is a formula. Empty if pass.
  fixable: set true only when the recommendation can be implemented by editing the model definition (TMDL); false for UI/process/source/Power Query/service-setting actions.
  evidence (shown collapsed as "Technical details"): structured markdown only: short bullets, one fact per bullet, bold labels (e.g. "**Rule:** ..."), and a markdown table when listing more than 4 objects (columns like Object | Issue | Size). No long paragraphs, no raw dumps. Max ~25 lines.
- Items marked critical matter most; be strict.
- Do not modify the model. Do not ask the user questions; decide with the evidence available.`;

export function buildTools({ model, results, emit, dataAgent, validIds }) {
  const files = async () => model.loadDefinition();
  let agentFiles = null;
  const agentTools = dataAgent
    ? [
        defineTool('read_data_agent_definition', {
          description: 'Read the definition files of the customer\'s existing Fabric Data Agent (instructions, data source selection, example queries). Without a path it lists files with sizes; with a path it returns that file.',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, additionalProperties: false },
          skipPermission: true,
          handler: async ({ path } = {}) => {
            try {
              agentFiles ??= await dataAgent.load();
            } catch (e) {
              return `Could not read the Data Agent definition: ${e.message}`;
            }
            if (!path) return [...agentFiles].map(([p, c]) => `${p}\t${c.length}`).join('\n');
            return agentFiles.has(path) ? clip(agentFiles.get(path)) : `File not found: ${path}`;
          },
        }),
      ]
    : [];
  return [
    ...agentTools,
    defineTool('list_model_files', {
      description: 'List all files of the semantic model definition (TMDL) with their size in characters.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      skipPermission: true,
      handler: async () => {
        const f = await files();
        return [...f].map(([p, c]) => `${p}\t${c.length}`).join('\n');
      },
    }),
    defineTool('read_model_file', {
      description: 'Read a file of the semantic model definition by exact path (see list_model_files). Large files are paged with offset.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, offset: { type: 'integer', minimum: 0 } },
        required: ['path'],
        additionalProperties: false,
      },
      skipPermission: true,
      handler: async ({ path, offset = 0 }) => {
        const f = await files();
        if (!f.has(path)) return `File not found: ${path}. Use list_model_files.`;
        return clip(f.get(path).slice(offset));
      },
    }),
    defineTool('search_model', {
      description: 'Case-insensitive regex search over all model definition files. Returns path:line: text (max 80 hits).',
      parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'], additionalProperties: false },
      skipPermission: true,
      handler: async ({ pattern }) => {
        let re;
        try {
          re = new RegExp(pattern, 'i');
        } catch (e) {
          return `Invalid regex: ${e.message}`;
        }
        const hits = [];
        for (const [p, c] of await files()) {
          c.split(/\r?\n/).forEach((line, i) => {
            if (hits.length < 80 && re.test(line)) hits.push(`${p}:${i + 1}: ${line.trim().slice(0, 200)}`);
          });
        }
        return hits.length ? hits.join('\n') : 'No matches.';
      },
    }),
    defineTool('run_dax', {
      description: 'Run a read-only DAX query (must start with EVALUATE or DEFINE) against the semantic model. Returns up to 100 rows as JSON.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
      skipPermission: true,
      handler: async ({ query }) => {
        if (!/^\s*(--[^\n]*\n\s*|\/\/[^\n]*\n\s*)*(EVALUATE|DEFINE)\b/i.test(query)) return 'Only EVALUATE/DEFINE queries are allowed.';
        try {
          const r = await model.executeDax(query, 100);
          return clip(JSON.stringify(r));
        } catch (e) {
          return `DAX error: ${e.message}`;
        }
      },
    }),
    defineTool('record_item_result', {
      description: 'Record the verdict for one checklist item. Call exactly once per item.',
      parameters: {
        type: 'object',
        properties: {
          item_id: { type: 'string' },
          status: { type: 'string', enum: STATUSES },
          headline: { type: 'string', description: 'One-line finding in plain language, max 120 chars, no markdown' },
          fixable: { type: 'boolean', description: 'true ONLY if the recommendation can be implemented by editing the model definition (TMDL: descriptions, hidden, summarizeBy, formatString, data type, DAX expression, rename, removing tables/columns). false for process/UI/Power Query/source/service-setting actions.' },
          evidence: { type: 'string', description: 'Technical details as structured markdown: short bullets with bold labels, and a table when listing more than 4 objects. No paragraphs.' },
          recommendation: { type: 'string', description: 'Prioritized list of 2-6 actions, each "- **Verb + object** (where/how): short reason". Plain language, no paragraphs; empty if pass' },
        },
        required: ['item_id', 'status', 'headline', 'fixable', 'evidence'],
        additionalProperties: false,
      },
      skipPermission: true,
      handler: async ({ item_id, status, headline, fixable = false, evidence, recommendation = '' }) => {
        if (validIds && !validIds.has(item_id)) return `Unknown item_id "${item_id}". Use exactly one of the ids listed in the prompt: ${[...validIds].join(', ')}`;
        if (!STATUSES.includes(status)) return `Invalid status. Use one of: ${STATUSES.join(', ')}`;
        const r = { itemId: item_id, status, headline: String(headline).slice(0, 180), fixable: !!fixable && ['warn', 'fail'].includes(status) && !!recommendation, evidence: evidence.slice(0, 4000), recommendation: recommendation.slice(0, 3000) };
        results.set(item_id, r);
        emit({ type: 'item', ...r });
        return 'recorded';
      },
    }),
  ];
}

const TOOL_NAMES = ['list_model_files', 'read_model_file', 'search_model', 'record_item_result', 'read_data_agent_definition', 'mcp:*', 'skill', 'tool_search_tool'];
const MCP_SERVER = 'powerbi-modeling';
const READ_ONLY_OPS = /^(help|get\w*|list\w*|execute|validate\w*|exporttmdl|connectfabric|connect|disconnect|clearcache|checkstatus)$/i;

// Allows read-only MCP operations and benign built-ins; rejects any mutating MCP operation, shell, file writes and URLs.
export function permissionHandler(request) {
  if (request.kind === 'mcp') {
    if (request.serverName !== MCP_SERVER) return { kind: 'reject', feedback: `Only the ${MCP_SERVER} MCP server may be used in this review.` };
    let op = '';
    try {
      const a = typeof request.args === 'string' ? JSON.parse(request.args) : request.args;
      const body = typeof a?.request === 'string' ? JSON.parse(a.request) : (a?.request ?? a);
      op = String(body?.operation ?? body?.Operation ?? '');
    } catch {
      /* fall through: unknown shape handled below */
    }
    if (/^execute$/i.test(op) && !/dax_query_operations$/i.test(String(request.toolName ?? ''))) {
      return { kind: 'reject', feedback: 'Only read-only DAX query execution is permitted.' };
    }
    if (op ? READ_ONLY_OPS.test(op) : request.readOnly) return { kind: 'approve-once' };
    return { kind: 'reject', feedback: `Operation "${op || 'unknown'}" is not allowed: this review is read-only.` };
  }
  if (['shell', 'write', 'url'].includes(request.kind)) return { kind: 'reject', feedback: 'Not allowed in this review.' };
  return { kind: 'approve-once' };
}

function sectionPrompt(section, info, ctx) {
  const lines = section.items.map((i) => {
    const g = guidanceFor(i.id);
    return `- ${i.id}${i.critical ? ' [CRITICAL]' : ''}: ${i.text}\n    How to assess: ${g.how}${g.manual ? '\n    (Process/UI item: answer manual unless a tool gives direct evidence.)' : ''}`;
  });
  return `Use the semantic-model-review skill for procedures.
Semantic model: "${info.displayName}" (modelId ${info.id}) in Fabric workspace "${ctx.workspaceName}" (workspaceId ${ctx.workspaceId}).
Your FIRST action must be tool_search_tool with pattern "powerbi-modeling" to load the MCP tools, then powerbi-modeling-connection_operations ConnectFabric (workspaceId ${ctx.workspaceId}, modelId ${info.id}). Do not assess any item before the connection succeeds; if it fails, retry once and report the error in evidence.
Checklist section: "${section.title}"
${section.scope === 'dataagent' ? `This section is about the customer's EXISTING Fabric Data Agent: ${ctx.dataAgentUrl || 'URL not available'}. Use read_data_agent_definition to read its configuration (selected tables, instructions, example queries) and compare it with the semantic model; if it cannot be read, say so in the evidence and use manual for items that need it.\n` : ''}
${section.notes.length ? `Context: ${section.notes.join(' ')}\n` : ''}Assess every item below and call record_item_result once per item id.
${lines.join('\n')}
When all items are recorded, reply with the single word DONE.`;
}

export async function runChecklist({ sections, model, emit, copilotModel = process.env.COPILOT_MODEL, signal, itemIds, existing, dataAgent, runtime = {} }) {
  const info = await model.getInfo();
  emit({ type: 'model', name: info.displayName, id: info.id });
  emit({ type: 'status', message: 'Downloading semantic model definition (TMDL)...' });
  const files = await model.loadDefinition();
  emit({ type: 'status', message: `Definition loaded: ${files.size} files.` });
  const ctx = { workspaceId: model.workspaceId, workspaceName: (await model.getWorkspaceName?.()) ?? model.workspaceId, dataAgentUrl: dataAgent?.url };

  const results = existing ?? new Map();
  const targets = (itemIds
    ? sections.map((s) => ({ ...s, items: s.items.filter((i) => itemIds.includes(i.id)) })).filter((s) => s.items.length)
    : sections);
  const client = (runtime.createClient ?? createCopilotClient)();
  await client.start?.();
  try {
    const fresh = new Set();
    const track = (e) => {
      if (e.type === 'item') fresh.add(e.itemId);
      emit(e);
    };
    const runSection = async (section, lastError) => {
      if (signal?.aborted) throw new Error('Run cancelled.');
      emit({ type: 'section', id: section.id, title: section.title, items: section.items.length });
      const token = await model.getToken('https://api.fabric.microsoft.com');
      const session = await client.createSession({
        ...(runtime.modelOptions ?? modelSessionOptions)(copilotModel),
        tools: buildTools({ model, results, emit: track, dataAgent, validIds: new Set(section.items.map((i) => i.id)) }),
        skillDirectories: [runtime.skillsDir ?? SKILLS_DIR],
        mcpServers: { 'powerbi-modeling': { type: 'http', url: MCP_URL, headers: { Authorization: `Bearer ${token}` }, tools: ['*'] } },
        availableTools: TOOL_NAMES,
        systemMessage: { mode: 'append', content: SYSTEM },
        onPermissionRequest: permissionHandler,
      });
      const off = session.on((evt) => {
        if (evt.type === 'tool.execution_start') {
          const name = evt.data?.toolName ?? evt.data?.name;
          if (name && name !== 'record_item_result') emit({ type: 'tool', name });
        }
      });
      try {
        await session.sendAndWait({ prompt: sectionPrompt(section, info, ctx) }, runtime.sectionTimeoutMs ?? 25 * 60 * 1000);
      } catch (e) {
        lastError.message = e.message;
        emit({ type: 'status', message: `Section "${section.title}" failed: ${e.message}` });
      } finally {
        off();
        await session.disconnect();
      }
    };
    for (const section of targets) {
      const err = { message: '' };
      await runSection(section, err);
      // One automatic retry for items that got no verdict in this run (e.g. transient session failure).
      let missing = section.items.filter((i) => !fresh.has(i.id));
      if (missing.length && runtime.retryMissing !== false) {
        emit({ type: 'status', message: `Retrying ${missing.length} item(s) without a verdict...` });
        await runSection({ ...section, items: missing }, err);
        missing = section.items.filter((i) => !fresh.has(i.id));
      }
      for (const item of missing) {
        const r = {
          itemId: item.id,
          status: 'manual',
          headline: 'The agent could not complete this check.',
          evidence: `- **Error:** ${err.message || (runtime.retryMissing === false ? 'no verdict returned within the bounded invocation' : 'no verdict returned after a retry')}`,
          recommendation: '- **Re-run this item** with the ↻ button; if it keeps failing, review it manually.',
        };
        results.set(item.id, r);
        emit({ type: 'item', ...r });
      }
    }
    const complete = sections.every((s) => s.items.every((i) => results.has(i.id)));
    let summary = '';
    if (complete && runtime.includeSummary !== false) {
      emit({ type: 'status', message: 'Writing recommendations...' });
      summary = await summarize({ client, sections, results, info, copilotModel, runtime });
    }
    return { info, results: Object.fromEntries(results), summary };
  } finally {
    await client.stop?.();
  }
}

export async function summarize({ client, sections, results, info, copilotModel, runtime = {} }) {
  const rows = sections.flatMap((s) =>
    s.items.map((i) => {
      const r = results.get(i.id);
      return `${i.id} | ${s.title} | ${i.critical ? 'CRITICAL | ' : ''}${r.status} | ${i.text.slice(0, 120)} | ${r.evidence.slice(0, 700)} | ${r.recommendation}`;
    }),
  );
  const session = await client.createSession({
    ...(runtime.modelOptions ?? modelSessionOptions)(copilotModel),
    availableTools: [],
    systemMessage: { mode: 'append', content: 'You write concise, prioritized remediation reports for semantic model owners. Use only the findings provided.' },
    onPermissionRequest: approveAll,
  });
  try {
    const res = await session.sendAndWait(
      {
        prompt: `Model: ${info.displayName}. Findings (id | section | [critical] | status | item | evidence | recommendation):\n${rows.join('\n')}\n\nWrite a SHORT, plain-language report for business end users (no jargon), using only ### headings (never # or ##): 1) "### Verdict" (2-3 sentences: is the model ready for a Fabric Data Agent, and why), 2) "### Top 5 actions" (a numbered list, most important first; each one line: what to do and where, e.g. "Turn off auto date/time in Options > Data Load"), 3) "### Quick wins" (max 4 bullets, under 30 minutes each), 4) "### Needs a person" (max 4 bullets: things to verify in the Power BI / Data Agent UI). Keep every bullet under 25 words. Do not repeat the item table.`,
      },
      runtime.summaryTimeoutMs ?? 5 * 60 * 1000,
    );
    return res?.data?.content ?? '';
  } finally {
    await session.disconnect();
  }
}

const FIX_SYSTEM = `You prepare a PROPOSED fix for one finding of a Power BI / Fabric semantic model review. You never change the real model: you only edit an in-memory copy of its TMDL definition, and the user will review a diff before anything is applied.
Tools: list_model_files, read_model_file, search_model (they read the working copy, including your edits), replace_in_model_file (exact, unique string replacement), delete_model_file, finish_fix, no_fix. You may also use the powerbi-modeling MCP (tool_search_tool to load; READ-ONLY operations only) to check facts with INFO.* queries.
Rules:
- Read the relevant TMDL first, then make the MINIMAL edits that implement the recommendation. Respect TMDL syntax: tab indentation, "///" description lines directly above table/column/measure, properties such as isHidden, summarizeBy: none, formatString:, dataType:, displayFolder:, and measure expressions.
- Deleting a table: delete its file AND remove every reference to it (relationships.tmdl entries, "ref table" lines in model.tmdl, annotations referencing it) so the definition stays valid.
- Renames: also update every DAX reference found with search_model.
- If the fix touches many objects (>30), do the most important ones and say so in warnings.
- If the recommendation cannot be expressed as a TMDL edit (UI/process/source/Power Query), call no_fix with a one-sentence reason and stop.
- Always end by calling finish_fix with: summary (one plain-language sentence, e.g. "Adds descriptions to 8 tables and hides 3 helper columns") and warnings (0-4 short plain-language impact notes such as "Renaming Total commits may break existing reports that use the old name"). No questions to the user.`;

export async function runFix({ model, item, result, info, copilotModel = process.env.COPILOT_MODEL, runtime = {} }) {
  const files = await model.loadDefinition();
  const copy = new ModelCopy(files);
  const state = { summary: '', warnings: [], noFix: '' };
  const tools = [
    defineTool('list_model_files', {
      description: 'List files of the working copy of the model definition with sizes.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      skipPermission: true,
      handler: async () => [...copy.files].map(([p, c]) => `${p}\t${c.length}`).join('\n'),
    }),
    defineTool('read_model_file', {
      description: 'Read a file of the working copy by exact path. Large files are paged with offset.',
      parameters: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer', minimum: 0 } }, required: ['path'], additionalProperties: false },
      skipPermission: true,
      handler: async ({ path, offset = 0 }) => (copy.files.has(path) ? clip(copy.files.get(path).slice(offset)) : `File not found: ${path}`),
    }),
    defineTool('search_model', {
      description: 'Case-insensitive regex search over the working copy. Returns path:line: text (max 80 hits).',
      parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'], additionalProperties: false },
      skipPermission: true,
      handler: async ({ pattern }) => {
        let re;
        try {
          re = new RegExp(pattern, 'i');
        } catch (e) {
          return `Invalid regex: ${e.message}`;
        }
        const hits = [];
        for (const [p, c] of copy.files) c.split(/\r?\n/).forEach((l, i) => hits.length < 80 && re.test(l) && hits.push(`${p}:${i + 1}: ${l.trim().slice(0, 200)}`));
        return hits.length ? hits.join('\n') : 'No matches.';
      },
    }),
    defineTool('replace_in_model_file', {
      description: 'Replace an exact string in a file of the working copy. old_str must match exactly once (unless replace_all).',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, old_str: { type: 'string' }, new_str: { type: 'string' }, replace_all: { type: 'boolean' } },
        required: ['path', 'old_str', 'new_str'],
        additionalProperties: false,
      },
      skipPermission: true,
      handler: async ({ path, old_str, new_str, replace_all = false }) => {
        try {
          return `replaced ${copy.replace(path, old_str, new_str, replace_all)} occurrence(s)`;
        } catch (e) {
          return `Error: ${e.message}`;
        }
      },
    }),
    defineTool('delete_model_file', {
      description: 'Delete a file (for example a whole table definition) from the working copy.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
      skipPermission: true,
      handler: async ({ path }) => {
        try {
          copy.remove(path);
          return 'deleted';
        } catch (e) {
          return `Error: ${e.message}`;
        }
      },
    }),
    defineTool('finish_fix', {
      description: 'Call once when all edits are done.',
      parameters: {
        type: 'object',
        properties: { summary: { type: 'string' }, warnings: { type: 'array', items: { type: 'string' } } },
        required: ['summary'],
        additionalProperties: false,
      },
      skipPermission: true,
      handler: async ({ summary, warnings = [] }) => {
        state.summary = String(summary).slice(0, 300);
        state.warnings = warnings.slice(0, 4).map((w) => String(w).slice(0, 200));
        return 'ok';
      },
    }),
    defineTool('no_fix', {
      description: 'Call when the recommendation cannot be implemented as a model definition edit.',
      parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'], additionalProperties: false },
      skipPermission: true,
      handler: async ({ reason }) => {
        state.noFix = String(reason).slice(0, 300);
        return 'ok';
      },
    }),
  ];

  const client = (runtime.createClient ?? createCopilotClient)();
  await client.start?.();
  try {
    const token = await model.getToken('https://api.fabric.microsoft.com');
    const session = await client.createSession({
      ...(runtime.modelOptions ?? modelSessionOptions)(copilotModel),
      tools,
      skillDirectories: [runtime.skillsDir ?? SKILLS_DIR],
      mcpServers: { 'powerbi-modeling': { type: 'http', url: MCP_URL, headers: { Authorization: `Bearer ${token}` }, tools: ['*'] } },
      availableTools: [...tools.map((t) => t.name), 'mcp:*', 'skill', 'tool_search_tool'],
      systemMessage: { mode: 'append', content: FIX_SYSTEM },
      onPermissionRequest: permissionHandler,
    });
    try {
      await session.sendAndWait(
        {
          prompt: `Model "${info.displayName}". Checklist item: ${item.text}\nFinding: ${result.headline}\nRecommended actions:\n${result.recommendation}\n\nTechnical details:\n${result.evidence}\n\nPrepare the proposed TMDL fix now.`,
        },
        runtime.fixTimeoutMs ?? 15 * 60 * 1000,
      );
    } finally {
      await session.disconnect();
    }
  } finally {
    await client.stop?.();
  }
  const changes = copy.changes();
  if (!changes.length && !state.noFix) state.noFix = 'The agent did not produce any change for this recommendation.';
  return { changes, files: copy.files, summary: state.summary, warnings: state.warnings, noFix: state.noFix };
}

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
