import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const base = fileURLToPath(new URL('../infra/foundry-native/', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(base, 'agents.json'), 'utf8'));
const skillsDir = path.join(base, manifest.projectDirectory, 'skills');
const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8').replace(/\r\n/g, '\n');
const reference = path.join(skillsDir, 'semantic-model-authoring', 'references', 'semantic-model-ai-readiness.md');
const provenance = read(base, 'SKILL-PROVENANCE.md');
const review = read(skillsDir, 'semantic-model-review', 'SKILL.md');
const rules = review.slice(review.indexOf('## AI readiness rules'), review.indexOf('## Live queries (run_dax)'));
const skillsOf = (key) => manifest.agents.find((agent) => agent.key === key).skills;

test('the distilled AI-readiness rules name the version of the reference file they were written from', () => {
  const hash = createHash('sha256').update(read(reference)).digest('hex');
  assert.ok(provenance.includes(hash), 'The reference file changed: re-read it, update the "AI readiness rules" section of semantic-model-review and the hash in SKILL-PROVENANCE.md.');
});

test('the review Skill states the AI-readiness rules that move the verdicts most', () => {
  assert.ok(rules.length > 3000, 'the AI readiness rules section exists and is not a stub');
  for (const [pattern, why] of [
    [/Foundation first/, 'foundation before polish'],
    [/first 200 characters/, 'the description window'],
    [/at most 10,000 characters/, 'the instruction limit'],
    [/agent-editable/, 'the route of definition edits'],
    [/configured by the user in Power BI's Prep data for AI/, 'the route of user settings'],
    [/never present an edit of their stored form/, 'no edits of Copilot parts'],
    [/isDefaultLabel/, 'row labels'],
    [/summarizeBy: none/, 'summarization'],
    [/synonyms/, 'synonyms'],
    [/helper and intermediate measures/, 'a lean AI data schema'],
    [/never mirror report visibility/, 'AI visibility only when it differs'],
    [/at most five candidate questions/, 'verified answers are suggested, not authored'],
    [/qnaEnabled/, 'the Q&A prerequisite'],
  ]) assert.match(rules, pattern, why);
});

test('the rules never ask an agent to open a reference file or to use a tool it does not have', () => {
  assert.doesNotMatch(rules, /references\/|filesystem_read|dax_query_operations|ClearCache|ConnectFabric|\.md\)/);
  assert.match(rules, /reference files cannot be opened here/);
});

test('the reviewers no longer carry the large authoring Skill, and the agents that write TMDL still do', () => {
  for (const key of ['model', 'dax', 'prepai']) assert.ok(!skillsOf(key).includes('semantic-model-authoring'), key);
  for (const key of ['fix', 'improve']) assert.ok(skillsOf(key).includes('semantic-model-authoring'), key);
  for (const key of ['model', 'dax', 'prepai', 'fix', 'improve']) assert.ok(skillsOf(key).includes('semantic-model-review'), key);
  assert.ok(manifest.skills.includes('semantic-model-authoring'), 'the package stays registered for the agents that write');
});
