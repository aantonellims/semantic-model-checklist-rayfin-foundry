import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { asList, buildNativeProject, definitionHash, ensureAzdProject, parseNativeArgs, prepareAzd, publishWithRetry, retryTransient, validateSkillPackage, verifyNativeDefinition, warmAzdToken, withAzdOnPath } from '../scripts/deploy-agents.mjs';

const base = fileURLToPath(new URL('../infra/foundry-native/', import.meta.url));
const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(base, 'agents.json'), 'utf8'));
const skills = Object.fromEntries(manifest.skills.map((name) => [name, { version: '17' }]));
const agentOf = (key) => manifest.agents.find((agent) => agent.key === key);
const functionNames = (definition) => definition.tools.filter((tool) => tool.type === 'function').map((tool) => tool.name);
// Only the reviewers read Microsoft Learn and the Power BI authoring MCP; no other agent has an MCP tool.
const MCP_AGENTS = ['model', 'dax', 'prepai'];
// The agents whose instructions do not start from native-common.md: the report writer, which has no tools, and the evaluator, which must not be told about model files.
const OWN_INSTRUCTIONS = ['summary', 'evaluate'];

// The names the app looks the agents up by: AGENT_NAMES in the functions' foundry.ts.
function agentNamesOfTheApp() {
  const source = fs.readFileSync(path.join(root, 'rayfin-app', 'packages', 'functions', 'src', 'foundry.ts'), 'utf8');
  const block = /export const AGENT_NAMES = \{([^}]*)\} as const/.exec(source)?.[1];
  assert.ok(block, 'AGENT_NAMES was not found in foundry.ts');
  return Object.fromEntries([...block.matchAll(/(\w+):\s*'([^']+)'/g)].map((match) => [match[1], match[2]]));
}

test('native deployment rejects unknown options, absent values, invalid environments and unknown agents before any cloud work', () => {
  assert.throws(() => parseNativeArgs(['--skip-skill']), /Unknown option/);
  assert.throws(() => parseNativeArgs(['--agent']), /Missing value/);
  assert.throws(() => parseNativeArgs(['--environment', '..']), /Invalid deployment/);
  assert.throws(() => parseNativeArgs(['--agent', 'wrong-agent']), /Unknown native agent/);
  assert.equal(parseNativeArgs(['--agent', 'model', '--render-only']).renderOnly, true);
  for (const agent of manifest.agents) {
    assert.equal(parseNativeArgs(['--agent', agent.key]).agent, agent.key, 'an agent can be chosen by its key');
    assert.equal(parseNativeArgs(['--agent', agent.name]).agent, agent.name, 'and by its name');
  }
});

test('the manifest and the app list the same agents under the same names, so the number of agents follows the manifest', () => {
  const listed = Object.fromEntries(manifest.agents.map((agent) => [agent.key, agent.name]));
  assert.equal(Object.keys(listed).length, manifest.agents.length, 'agent keys are unique');
  assert.equal(new Set(Object.values(listed)).size, manifest.agents.length, 'agent names are unique');
  assert.deepEqual(listed, agentNamesOfTheApp(), 'a name that differs would leave the app saying "Missing Foundry agents" for good');
  for (const agent of manifest.agents) assert.match(agent.name, /^smc-native-[a-z-]+$/, 'the agents are looked up and removed by this prefix');
});

test('every native agent of the manifest pins registered Skills and restricts built-ins, with no function-based Skill impostors', () => {
  const { config, definitions } = buildNativeProject(skills);
  assert.equal(Object.keys(definitions).length, manifest.agents.length);
  assert.equal(Object.keys(config.services).length, manifest.agents.length + 1, 'one service for each agent and one for the project');
  for (const agent of manifest.agents) {
    const definition = definitions[agent.name];
    verifyNativeDefinition(definition, agent, skills);
    const builtins = definition.tools.find((tool) => tool.type === 'microsoft_copilot_toolset_preview');
    assert.deepEqual(builtins, { type: 'microsoft_copilot_toolset_preview', defaultConfig: { enabled: false }, configs: [] }, 'no harness built-in (including file reading) is enabled');
    assert.doesNotMatch(definition.instructions, /filesystem[- _]?read/i, 'instructions never invite file reads');
    assert.ok(definition.skills.every((skill) => skill.version === '17'));
    assert.ok(definition.tools.every((tool) => !['load_skill', 'read_skill_reference'].includes(tool.name)));
    assert.equal(definition.tools.some((tool) => tool.type === 'mcp'), MCP_AGENTS.includes(agent.key), `${agent.key}: only the reviewers have an MCP tool`);
    if (agent.key === 'summary') assert.ok(definition.tools.every((tool) => tool.type !== 'function'));
    // The tools that can change a model copy: the fix author edits and deletes, the improver only replaces text, and nobody else has one.
    const changing = functionNames(definition).filter((name) => /replace|delete|update|refresh/i.test(name));
    if (agent.key === 'improve') assert.deepEqual(changing, ['replace_in_model_file'], 'the improver may only replace text in its working copy');
    else if (agent.key !== 'fix') assert.deepEqual(changing, [], `${agent.key} has no tool that changes anything`);
    assert.equal(new Set(functionNames(definition)).size, functionNames(definition).length, `${agent.key}: a tool is not offered twice`);
    const learn = definition.tools.find((tool) => tool.server_label === 'microsoft_learn');
    if (MCP_AGENTS.includes(agent.key)) {
      assert.equal(learn.server_url, 'https://learn.microsoft.com/api/mcp');
      assert.equal(learn.require_approval, 'always');
      assert.equal('project_connection_id' in learn, false);
      assert.deepEqual(learn.allowed_tools, ['microsoft_docs_search', 'microsoft_docs_fetch']);
      assert.ok(definition.skills.some((skill) => skill.name === 'microsoft-learn-semantic-models'));
    } else assert.equal(learn, undefined);
  }
});

test('rendering never fabricates a Skill version', () => {
  assert.throws(() => buildNativeProject({}), /no resolved immutable version/);
  assert.throws(() => buildNativeProject({ ...skills, 'powerbi-modeling': { version: 'latest' } }), /no resolved immutable version/);
});

test('published verification rejects missing Skills, changed runtime, unrestricted built-ins or MCP policy drift', () => {
  const agent = manifest.agents.find((agent) => agent.key === 'model');
  const { definitions } = buildNativeProject(skills);
  const original = definitions[agent.name];
  for (const mutate of [
    (d) => { delete d.harness; },
    (d) => { d.skills[0].version = 'latest'; },
    (d) => { d.tools[0].defaultConfig.enabled = true; },
    (d) => { d.tools[0].configs = [{ name: 'filesystem_read', enabled: true }]; },
    (d) => { d.tools = d.tools.filter((tool) => tool.type !== 'microsoft_copilot_toolset_preview'); },
    (d) => { d.tools.find((tool) => tool.type === 'mcp').require_approval = 'never'; },
    (d) => { d.tools.find((tool) => tool.type === 'mcp').allowed_tools.push('database_operations'); },
    (d) => { d.tools.find((tool) => tool.server_label === 'microsoft_learn').require_approval = 'never'; },
    (d) => { d.tools = d.tools.filter((tool) => tool.server_label !== 'microsoft_learn'); },
  ]) {
    const changed = structuredClone(original);
    mutate(changed);
    assert.throws(() => verifyNativeDefinition(changed, agent, skills));
  }
});

test('an agent published on another model deployment is not reported as unchanged when the environment moves to a new model', () => {
  const agent = manifest.agents.find((agent) => agent.key === 'model');
  const published = { ...buildNativeProject(skills).definitions[agent.name], model: 'checklist-gpt-54' };
  // The rendered definition carries only a placeholder for the model, so its hash cannot tell; what is published can.
  verifyNativeDefinition(published, agent, skills, 'checklist-gpt-54');
  verifyNativeDefinition(published, agent, skills);
  assert.throws(() => verifyNativeDefinition(published, agent, skills, 'checklist-gpt-61-terra'), /runs on checklist-gpt-54, not on checklist-gpt-61-terra/);
  assert.throws(() => verifyNativeDefinition({ ...published, model: undefined }, agent, skills, 'checklist-gpt-54'), /runs on no model deployment/);
});

test('the reasoning effort is written into every agent only when one was chosen, so that a definition without a choice is the one that was always published', () => {
  const plain = buildNativeProject(skills).definitions;
  for (const unset of [undefined, 'default', '']) {
    const rendered = buildNativeProject(skills, { reasoningEffort: unset }).definitions;
    for (const agent of manifest.agents) {
      assert.equal('reasoning' in rendered[agent.name], false, `${agent.key}: no setting for ${JSON.stringify(unset)}`);
      assert.equal(definitionHash(rendered[agent.name]), definitionHash(plain[agent.name]), `${agent.key}: the same hash, so nothing is published again`);
    }
  }
  const chosen = buildNativeProject(skills, { reasoningEffort: 'low' }).definitions;
  for (const agent of manifest.agents) {
    assert.deepEqual(chosen[agent.name].reasoning, { effort: 'low' }, agent.key);
    assert.notEqual(definitionHash(chosen[agent.name]), definitionHash(plain[agent.name]), `${agent.key}: another effort is another definition, which is published`);
    assert.notEqual(definitionHash(chosen[agent.name]), definitionHash(buildNativeProject(skills, { reasoningEffort: 'high' }).definitions[agent.name]));
    // Nothing else of the definition changes.
    const { reasoning, ...rest } = chosen[agent.name];
    assert.deepEqual(rest, plain[agent.name]);
    assert.deepEqual(reasoning, { effort: 'low' });
  }
  assert.equal(parseNativeArgs(['--reasoning-effort', 'medium']).reasoningEffort, 'medium');
  assert.equal(parseNativeArgs([]).reasoningEffort, undefined, 'without the option the recorded effort applies');
  assert.throws(() => parseNativeArgs(['--reasoning-effort', 'extreme']), /--reasoning-effort must be one of default, none, minimal, low, medium, high, xhigh/);
  assert.throws(() => parseNativeArgs(['--reasoning-effort']), /Missing value/);
});

test('what is published must carry the effort that was asked for: an agent that kept an old one, or that the service did not keep it for, is not reported as done', () => {
  const agent = manifest.agents.find((agent) => agent.key === 'model');
  const plain = buildNativeProject(skills).definitions[agent.name];
  const low = buildNativeProject(skills, { reasoningEffort: 'low' }).definitions[agent.name];
  // Not asked about: nothing is compared (the callers that only check the harness and the Skills).
  verifyNativeDefinition(low, agent, skills, undefined);
  verifyNativeDefinition(low, agent, skills, undefined, { reasoningEffort: 'low' });
  verifyNativeDefinition(plain, agent, skills, undefined, { reasoningEffort: undefined });
  verifyNativeDefinition(plain, agent, skills, undefined, { reasoningEffort: 'default' });
  verifyNativeDefinition({ ...plain, reasoning: { effort: null } }, agent, skills, undefined, { reasoningEffort: 'default' });
  assert.throws(() => verifyNativeDefinition(plain, agent, skills, undefined, { reasoningEffort: 'low' }), /has no reasoning effort, not "low" \(the service did not keep it\)/);
  assert.throws(() => verifyNativeDefinition(low, agent, skills, undefined, { reasoningEffort: 'high' }), /has the reasoning effort "low", not "high"/);
  assert.throws(() => verifyNativeDefinition(low, agent, skills, undefined, { reasoningEffort: 'default' }), /has the reasoning effort "low", not the model's own/);
});

test('the deployment selects its own azd environment before it publishes, because the extensions resolve the default one', () => {
  const source = fs.readFileSync(path.join(root, 'scripts', 'deploy-agents.mjs'), 'utf8');
  const created = source.indexOf("command(['env', 'new', nativeEnvironment");
  const selected = source.indexOf("command(['env', 'select', nativeEnvironment])");
  const published = source.indexOf("command(['deploy', agent.name");
  assert.ok(created > 0 && selected > created && published > selected,
    "without it, a deployment for one environment runs the hooks of another, or fails with \"'<environment>-native': environment not found\" once that one was torn down");
});

test('all nine native packages contain valid Skill manifests and self-contained Markdown references', () => {
  assert.equal(manifest.skills.length, 9);
  for (const name of manifest.skills) {
    assert.match(validateSkillPackage(name, path.join(base, manifest.projectDirectory, 'skills', name)), /^[a-f0-9]{64}$/);
  }
});

test('the review Skill carries its DAX and question procedures inline and no Skill invites file reads, MCP queries or cache clearing', () => {
  const skillText = (name) => fs.readFileSync(path.join(base, manifest.projectDirectory, 'skills', name, 'SKILL.md'), 'utf8');
  const review = skillText('semantic-model-review');
  assert.match(review, /## DAX best practices procedure/);
  assert.match(review, /## Question-to-DAX validation procedure/);
  assert.doesNotMatch(review, /references\/|filesystem_read|dax_query_operations|ClearCache|ConnectFabric/);
  assert.equal(fs.existsSync(path.join(base, manifest.projectDirectory, 'skills', 'semantic-model-review', 'references')), false);
  for (const name of manifest.skills) assert.doesNotMatch(skillText(name), /Use attached Skills and filesystem_read/, name);
});

test('no agent instruction or Skill claims Prep for AI settings cannot be seen: Fabric returns the Copilot/ parts with the definition', () => {
  const stale = /often NOT exposed|cannot prove they are missing|"not visible in the definition" -> manual|Never mark an item `fail` for something you could not see/;
  const { definitions } = buildNativeProject(skills);
  for (const agent of manifest.agents) assert.doesNotMatch(definitions[agent.name].instructions, stale, agent.key);
  const agents = path.join(base, '..', 'agents');
  for (const name of fs.readdirSync(agents).filter((file) => file.endsWith('.md'))) assert.doesNotMatch(fs.readFileSync(path.join(agents, name), 'utf8'), stale, name);
  const review = fs.readFileSync(path.join(base, manifest.projectDirectory, 'skills', 'semantic-model-review', 'SKILL.md'), 'utf8');
  assert.doesNotMatch(review, stale);
  assert.match(review, /Copilot\/Instructions\/instructions\.md/);
  assert.match(review, /A part that does not exist = NOT configured/);
  assert.match(definitions['smc-native-prepai-reviewer'].instructions, /A part that does not exist means that setting is NOT configured/);
  assert.match(definitions['smc-native-model-reviewer'].instructions, /Copilot\/schema\.json/);
});

test('no agent is offered the manual status: the record function lists the four statuses and every reviewer is told it executes each check itself', () => {
  const tools = JSON.parse(fs.readFileSync(path.join(base, '..', 'agents', 'tools.json'), 'utf8'));
  const record = tools.record.find((tool) => tool.name === 'record_item_result');
  assert.deepEqual(record.parameters.properties.status.enum, ['pass', 'warn', 'fail', 'not_applicable']);
  const { definitions } = buildNativeProject(skills);
  for (const agent of manifest.agents) {
    assert.doesNotMatch(definitions[agent.name].instructions, /record manual|answer manual|use `manual`|`manual` (means|=|stays)/i, agent.key);
    if (!OWN_INSTRUCTIONS.includes(agent.key)) assert.match(definitions[agent.name].instructions, /There is no `manual` status: you execute every check yourself/, agent.key);
  }
  for (const name of fs.readdirSync(path.join(base, '..', 'agents')).filter((file) => file.endsWith('.md'))) {
    assert.doesNotMatch(fs.readFileSync(path.join(base, '..', 'agents', name), 'utf8'), /record manual|answer manual|use `manual`|`manual` (means|=|stays)/i, name);
  }
});

test('the agents that do not start from the common instructions are the report writer and the evaluator, and neither records a verdict or has an MCP tool', () => {
  assert.deepEqual(manifest.agents.filter((agent) => !agent.instructions.includes('native-common.md')).map((agent) => agent.key).sort(), [...OWN_INSTRUCTIONS].sort(), 'another agent without the common instructions would miss the rules every other agent is told');
  const { definitions } = buildNativeProject(skills);
  for (const key of OWN_INSTRUCTIONS) {
    const definition = definitions[agentOf(key).name];
    assert.ok(!functionNames(definition).includes('record_item_result'), `${key} does not record checklist verdicts`);
    assert.ok(definition.tools.every((tool) => tool.type !== 'mcp'), `${key} has no MCP tool, so the rule about mixing MCP and application tools does not concern it`);
  }
});

test('the Learn Skill inlines the grounding policy the app enforces, and every agent is told to keep MCP requests out of application-tool steps', () => {
  const skillDir = path.join(base, manifest.projectDirectory, 'skills', 'microsoft-learn-semantic-models');
  const policy = JSON.parse(fs.readFileSync(path.join(skillDir, 'references', 'grounding.json'), 'utf8'));
  const skill = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
  assert.ok(policy.queries.length >= 8 && policy.sourcePaths.length >= 13);
  for (const query of policy.queries) assert.ok(skill.includes(`- ${query}\n`) || skill.includes(`- ${query}\r\n`), `query missing from the Skill text: ${query}`);
  for (const sourcePath of policy.sourcePaths) assert.ok(skill.includes(`- ${sourcePath}\n`) || skill.includes(`- ${sourcePath}\r\n`), `path missing from the Skill text: ${sourcePath}`);
  assert.doesNotMatch(skill, /Read \[the grounding policy\]/, 'the agent cannot open the reference file, so the Skill must not ask it to');
  assert.match(skill, /step of their own/);
  const { definitions } = buildNativeProject(skills);
  for (const agent of manifest.agents.filter((candidate) => !OWN_INSTRUCTIONS.includes(candidate.key))) {
    assert.match(definitions[agent.name].instructions, /only in a step of their own, never in the same step as application tool calls/, agent.key);
  }
});

test('Skill validation accepts Windows newlines but rejects escaped or missing reference files', () => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'smc-native-skill-'));
  try {
    const source = '---\r\nname: test-skill\r\ndescription: A self-contained test Skill.\r\n---\r\n';
    fs.writeFileSync(path.join(directory, 'SKILL.md'), source);
    assert.match(validateSkillPackage('test-skill', directory), /^[a-f0-9]{64}$/);
    for (const target of ['../outside.md', 'missing.md']) {
      fs.writeFileSync(path.join(directory, 'SKILL.md'), `${source}\r\n[Reference](${target})`);
      assert.throws(() => validateSkillPackage('test-skill', directory), /missing or out-of-package/);
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('the DAX reviewer can prepare the shared validation question set and no reviewer can change the source model', () => {
  const { definitions } = buildNativeProject(skills);
  const dax = definitions['smc-native-dax-reviewer'];
  assert.ok(dax.tools.some((tool) => tool.name === 'record_validation_questions'));
  for (const agent of manifest.agents.filter((candidate) => /reviewer/.test(candidate.name))) {
    assert.ok(definitions[agent.name].tools.every((tool) => !/replace|delete|update|refresh/i.test(tool.name ?? '')), agent.name);
  }
});

test('the evaluator is blind, the improver proposes without querying the model, and the question writer records questions it has run', () => {
  const { definitions } = buildNativeProject(skills);
  const evaluator = agentOf('evaluate');
  const evaluatorTools = functionNames(definitions[evaluator.name]);
  assert.ok(!evaluator.toolSets.includes('model'), 'the evaluator has no model tool set');
  for (const name of ['list_model_files', 'read_model_file', 'search_model', 'record_item_result']) assert.ok(!evaluatorTools.includes(name), `the evaluator has no ${name}`);
  for (const name of ['get_ai_context', 'run_dax', 'submit_answer']) assert.ok(evaluatorTools.includes(name), `the evaluator has ${name}`);

  const improverTools = functionNames(definitions[agentOf('improve').name]);
  assert.ok(!improverTools.includes('run_dax'), 'the improver never queries the model');
  for (const name of ['list_model_files', 'read_model_file', 'search_model', 'replace_in_model_file', 'finish_proposal', 'propose_draft', 'no_change']) assert.ok(improverTools.includes(name), `the improver has ${name}`);

  const writerTools = functionNames(definitions[agentOf('questions').name]);
  for (const name of ['record_eval_questions', 'run_dax']) assert.ok(writerTools.includes(name), `the question writer has ${name}`);
});

test('a tool that belongs to one role is offered to that agent alone: drafts, proposals, questions, answers, verdicts', () => {
  const only = {
    finish_draft: ['fix'], finish_fix: ['fix'], no_fix: ['fix'], delete_model_file: ['fix'],
    propose_draft: ['improve'], finish_proposal: ['improve'], no_change: ['improve'],
    record_eval_questions: ['questions'], record_business_context: ['questions'],
    get_ai_context: ['evaluate'], submit_answer: ['evaluate'],
    record_item_result: ['model', 'dax', 'prepai'], record_validation_questions: ['dax'], read_data_agent_definition: ['prepai'],
  };
  const { definitions } = buildNativeProject(skills);
  const offered = {};
  for (const agent of manifest.agents) for (const name of functionNames(definitions[agent.name])) (offered[name] ??= []).push(agent.key);
  for (const [name, keys] of Object.entries(only)) assert.deepEqual([...(offered[name] ?? [])].sort(), [...keys].sort(), `${name} is offered to ${keys.join(', ')} only`);
});

test('the evaluator, the question writer and the improver have no Learn or MCP tool, and the manifest says so', () => {
  const { definitions } = buildNativeProject(skills);
  for (const key of ['improve', 'questions', 'evaluate']) {
    const agent = agentOf(key);
    assert.ok(!agent.mcp && !agent.learn, `${key} is not marked for MCP or Learn in the manifest`);
    assert.ok(definitions[agent.name].tools.every((tool) => tool.type !== 'mcp'), `${key} has no MCP tool`);
    assert.ok(!definitions[agent.name].skills.some((skill) => skill.name === 'microsoft-learn-semantic-models'), `${key} has no Learn Skill`);
  }
});

test('every tool set, instruction file and Skill that an agent of the manifest names exists, and only the reviewers are marked for MCP', () => {
  const groups = JSON.parse(fs.readFileSync(path.join(base, '..', 'agents', 'tools.json'), 'utf8'));
  for (const agent of manifest.agents) {
    for (const name of agent.toolSets) assert.ok(Array.isArray(groups[name]) && groups[name].length, `${agent.key}: the tool set ${name} exists in tools.json`);
    assert.ok(agent.instructions.length, `${agent.key} has instructions`);
    for (const file of agent.instructions) assert.ok(fs.existsSync(path.join(base, '..', 'agents', file)) && fs.statSync(path.join(base, '..', 'agents', file)).size > 0, `${agent.key}: ${file} exists`);
    assert.equal(new Set(agent.skills).size, agent.skills.length, `${agent.key}: a Skill is named once`);
    for (const skill of agent.skills) assert.ok(manifest.skills.includes(skill), `${agent.key}: the Skill ${skill} is in the manifest's list of Skills`);
    assert.equal(Boolean(agent.mcp || agent.learn), MCP_AGENTS.includes(agent.key), `${agent.key}: the manifest marks MCP and Learn for the reviewers only`);
  }
});

test('published verification is as strict for the agents that have no MCP tool: one they must not have, a Skill that drifted or an enabled built-in is refused', () => {
  const { definitions } = buildNativeProject(skills);
  for (const key of ['improve', 'questions', 'evaluate']) {
    const agent = agentOf(key);
    verifyNativeDefinition(definitions[agent.name], agent, skills);
    for (const mutate of [
      (d) => { d.tools.push({ type: 'mcp', server_label: 'powerbi_modeling', server_url: 'https://example.invalid/mcp', require_approval: 'always', allowed_tools: ['dax_query_operations'] }); },
      (d) => { d.tools.push({ type: 'function', name: 'load_skill' }); },
      (d) => { d.skills.pop(); },
      (d) => { d.skills[0].version = 'latest'; },
      (d) => { d.tools[0].defaultConfig.enabled = true; },
      (d) => { d.tools[0].configs = [{ name: 'filesystem_read', enabled: true }]; },
      (d) => { delete d.harness; },
    ]) {
      const changed = structuredClone(definitions[agent.name]);
      mutate(changed);
      assert.throws(() => verifyNativeDefinition(changed, agent, skills), Error, key);
    }
  }
});

test('azd gets its own profile: signed in with the Azure CLI account, with only the missing extensions installed', () => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'smc-azd-profile-'));
  const profile = path.join(directory, 'nested', 'azd');
  const run = (listing) => {
    const calls = [];
    prepareAzd((args) => { calls.push(args.join(' ')); return args[0] === 'extension' && args[1] === 'list' ? listing : ''; }, profile);
    return calls;
  };
  try {
    const fresh = run('WARNING: No extensions installed.\n');
    assert.deepEqual(fresh, [
      'config set auth.useAzCliAuth true', 'extension list --installed',
      'extension install azure.ai.agents --no-prompt', 'extension install azure.ai.skills --no-prompt',
    ]);
    assert.ok(fs.existsSync(profile), 'the profile folder is created');
    const partial = run('ID  NAME  STATUS\nazure.ai.agents   Foundry agents (Beta)   Up to date   1.0.0-beta.23   1.0.0-beta.23   azd\nazure.ai.agentsx  something else\n');
    assert.deepEqual(partial.slice(2), ['extension install azure.ai.skills --no-prompt'], 'a similarly named extension does not count');
    const complete = run('azure.ai.agents  A  Up to date\nazure.ai.skills  B  Up to date\n');
    assert.deepEqual(complete, ['config set auth.useAzCliAuth true', 'extension list --installed']);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a fresh clone gets a minimal azd project so the azd environment can be created, and an existing one is never overwritten', () => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'smc-azd-project-'));
  try {
    assert.equal(ensureAzdProject(directory), true);
    const written = JSON.parse(fs.readFileSync(path.join(directory, 'azure.yaml'), 'utf8'));
    assert.deepEqual(written, { name: 'semantic-model-checklist-native', infra: { provider: 'microsoft.foundry' } });
    fs.writeFileSync(path.join(directory, 'azure.yaml'), 'name: rendered\n');
    assert.equal(ensureAzdProject(directory), false);
    assert.equal(fs.readFileSync(path.join(directory, 'azure.yaml'), 'utf8'), 'name: rendered\n');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('an agent is republished only when its rendered definition changed, which the hash of the definition decides', () => {
  const { definitions } = buildNativeProject(skills);
  const model = definitions['smc-native-model-reviewer'];
  assert.match(definitionHash(model), /^[a-f0-9]{64}$/);
  assert.equal(definitionHash(model), definitionHash(buildNativeProject(skills).definitions['smc-native-model-reviewer']), 'the same inputs render the same definition');
  assert.notEqual(definitionHash(model), definitionHash({ ...model, instructions: `${model.instructions}\nx` }));
  assert.notEqual(definitionHash(model), definitionHash(buildNativeProject({ ...skills, 'powerbi-modeling': { version: '18' } }).definitions['smc-native-model-reviewer']), 'a new Skill version changes it');
  assert.equal(parseNativeArgs(['--republish']).republish, true);
});

test('a project with nothing in it yet lists as null, and a list that is neither empty nor an array is refused', () => {
  assert.deepEqual(asList(null, 'x'), []);
  assert.deepEqual(asList([], 'x'), []);
  assert.deepEqual(asList([{ name: 'a' }], 'x'), [{ name: 'a' }]);
  assert.deepEqual(asList({ data: [{ name: 'b' }] }, 'x'), [{ name: 'b' }]);
  assert.throws(() => asList({}, 'project connection list'), /invalid project connection list/);
  assert.throws(() => asList('text', 'native Skill list'), /invalid native Skill list/);
});

test('the first Foundry calls wait for a role assignment that has not arrived, retry a credential hiccup a few times, and report anything else at once', () => {
  const waits = [];
  const messages = [];
  const options = { refusedAttempts: 4, transientAttempts: 3, waitMs: 5, transientWaitMs: 7, say: (message) => messages.push(message), sleep: (ms) => waits.push(ms) };
  let calls = 0;
  const flaky = () => { if (++calls < 3) throw new Error('azd ai skill list failed: HTTP 403 Forbidden'); return 'listed'; };
  assert.equal(retryTransient(flaky, options), 'listed');
  assert.deepEqual(waits, [5, 5]);
  assert.match(messages[0], /Azure AI User role assignment/);

  assert.throws(() => retryTransient(() => { throw new Error('azd failed: the project was not found (404)'); }, options), /not found/);
  assert.equal(waits.length, 2, 'a different error was not waited for');

  let attempts = 0;
  assert.throws(() => retryTransient(() => { attempts++; throw new Error('PermissionDenied'); }, options), /PermissionDenied/);
  assert.equal(attempts, 4, 'a refusal that never clears is reported after the last attempt');

  waits.length = 0;
  let credential = 0;
  const hiccup = () => { if (++credential < 2) throw new Error('azd ai skill list failed: ERROR: http: AzureDeveloperCLICredential: exit status 1'); return 'ok'; };
  assert.equal(retryTransient(hiccup, options), 'ok');
  assert.deepEqual(waits, [7]);
  assert.match(messages.at(-1), /usually clears by itself/);
  let broken = 0;
  assert.throws(() => retryTransient(() => { broken++; throw new Error('AzureDeveloperCLICredential: exit status 1'); }, options), /AzureDeveloperCLICredential/);
  assert.equal(broken, 3, 'a credential that stays broken is reported after the last attempt');

  // Left to its defaults, a credential hiccup is given five attempts, a quarter of a minute apart.
  let byDefault = 0;
  const defaultWaits = [];
  assert.throws(() => retryTransient(() => { byDefault++; throw new Error('AzureDeveloperCLICredential: exit status 1'); }, { say: () => {}, sleep: (ms) => defaultWaits.push(ms) }), /AzureDeveloperCLICredential/);
  assert.equal(byDefault, 5);
  assert.deepEqual(defaultWaits, [15_000, 15_000, 15_000, 15_000]);
});

test('the azd token request the Foundry extensions make is made once first, without their ten-second limit, and a failure of it is left to the Foundry call', () => {
  const calls = [];
  assert.equal(warmAzdToken((args) => { calls.push(args); return '{"token":"not printed"}'; }), true);
  assert.deepEqual(calls, [['auth', 'token', '--scope', 'https://ai.azure.com/.default', '--output', 'json', '--no-prompt']]);
  assert.equal(warmAzdToken(() => { throw new Error('azd auth token failed'); }), false, 'it never stops the deployment');
});

test('publishing an agent is tried once more when azd fails it, since a token request cut off at ten seconds ends it although the next try works', () => {
  const waits = [];
  const messages = [];
  const options = { waitMs: 3, say: (message) => messages.push(message), sleep: (ms) => waits.push(ms) };
  let calls = 0;
  const hiccup = () => { if (++calls < 2) throw new Error('azd deploy smc-native-fix-author --environment failed: '); return 'published'; };
  assert.equal(publishWithRetry(hiccup, options), 'published');
  assert.deepEqual(waits, [3]);
  assert.match(messages[0], /safe to repeat/);

  let broken = 0;
  assert.throws(() => publishWithRetry(() => { broken++; throw new Error('azd deploy smc-native-fix-author --environment failed: '); }, options), /failed/);
  assert.equal(broken, 2, 'a failure that stays is reported after the second attempt');
  assert.equal(waits.length, 2, 'one wait before the second attempt of each run, and none after the last one');

  let first = 0;
  assert.equal(publishWithRetry(() => { first++; return 'ok'; }, options), 'ok');
  assert.equal(first, 1, 'a publication that works is not repeated');

  // Left to its defaults, one more attempt is made, a quarter of a minute later.
  const defaultWaits = [];
  let byDefault = 0;
  assert.throws(() => publishWithRetry(() => { byDefault++; throw new Error('azd deploy failed'); }, { say: () => {}, sleep: (ms) => defaultWaits.push(ms) }), /azd deploy failed/);
  assert.equal(byDefault, 2);
  assert.deepEqual(defaultWaits, [15_000]);
});

test('a chosen azd is put first on PATH for the extensions, which run whichever azd they find there', () => {
  const chosen = path.resolve('tools', 'azd', 'azd.exe');
  const directory = path.dirname(chosen);
  const env = { Path: ['old-dir', directory, 'other-dir'].join(path.delimiter), KEEP: '1' };
  const result = withAzdOnPath(env, chosen);
  assert.deepEqual(result.Path.split(path.delimiter), [directory, 'old-dir', 'other-dir'], 'first, and not twice');
  assert.equal(result.KEEP, '1');
  assert.deepEqual(Object.keys(result).sort(), ['KEEP', 'Path'], 'the existing spelling of PATH is kept, so the process does not get two');
  assert.equal(withAzdOnPath(env, 'azd'), env, 'an azd found on PATH is left alone');
  assert.equal(withAzdOnPath(env, 'azd.exe'), env);
  assert.equal(withAzdOnPath({ OTHER: '1' }, chosen).PATH, directory, 'without a PATH one is created');
});
