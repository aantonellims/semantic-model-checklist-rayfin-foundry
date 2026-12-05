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
const authoring = path.join(skillsDir, 'semantic-model-authoring');
const provenance = read(base, 'SKILL-PROVENANCE.md');
const review = read(skillsDir, 'semantic-model-review', 'SKILL.md');
const rules = review.slice(review.indexOf('## AI readiness rules'), review.indexOf('## Live queries (run_dax)'));
const skillsOf = (key) => manifest.agents.find((agent) => agent.key === key).skills;

/** The hash SKILL-PROVENANCE.md records for the vendored workflows: each file's path relative to references/, a line feed, then its text, in path order. */
function referencesHash() {
  const dir = path.join(authoring, 'references');
  const files = [];
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(file);
      else files.push(file);
    }
  };
  walk(dir);
  const hash = createHash('sha256');
  for (const file of files) hash.update(path.relative(dir, file).split(path.sep).join('/')).update('\n').update(read(file));
  return hash.digest('hex');
}

test('the vendored authoring Skill is the release that SKILL-PROVENANCE.md names, and its workflows are unchanged copies', () => {
  assert.ok(provenance.includes(referencesHash()), 'The vendored workflows changed: check the section map of skillGuidance.ts, the "AI readiness rules" of semantic-model-review, and update the release and the hash in SKILL-PROVENANCE.md.');
  for (const file of ['optimize-for-ai.md', 'review-model.md', 'test-model.md', 'modify-model.md', 'kb/modeling-standards.md', 'kb/dax.md', 'kb/tmdl.md']) {
    assert.ok(fs.existsSync(path.join(authoring, 'references', file)), file);
  }
  assert.ok(!fs.existsSync(path.join(authoring, 'references', 'semantic-model-ai-readiness.md')), 'the reference that v0.3.24 replaced is gone');
  const skill = read(authoring, 'SKILL.md');
  assert.match(skill, /^---\nname: semantic-model-authoring\ndescription: >\n {2}Create, inspect and modify Power BI semantic models/, 'unquoted front matter');
  assert.match(skill, /## Foundry checklist runtime scope[\s\S]+the application quotes inside each task the sections that the task uses/);
  assert.doesNotMatch(skill, /\.\.\/\.\.\/common\//, 'no link leaves the package');
});

test('the review Skill states the rules this app adds to Microsoft\'s workflow, and leaves the workflow to the quoted sections', () => {
  assert.ok(rules.length > 2500, 'the AI readiness rules section exists and is not a stub');
  for (const [pattern, why] of [
    [/Microsoft's `semantic-model-authoring` Skill holds the AI-readiness workflow/, 'the workflow is Microsoft\'s'],
    [/every task quotes the sections of it that its checks use/, 'and reaches the agent through the task'],
    [/Foundation first, but a star schema is strongly recommended, never required/, 'the app\'s tier of the star schema'],
    [/at most 10,000 characters/, 'the instruction limit'],
    [/agent-editable/, 'the route of definition edits'],
    [/configured by the user in Power BI's Prep data for AI/, 'the route of user settings'],
    [/never present an edit of their stored form/, 'no edits of Copilot parts'],
    [/Never invent business meaning/, 'no invented definitions'],
    [/synonyms/, 'synonyms'],
    [/helper and intermediate measures/, 'a lean AI data schema'],
    [/a hidden column that a selected measure uses is not noise/, 'the dependencies of i18 are never noise for i17'],
    [/never mirror report visibility/, 'AI visibility only when it differs'],
    [/they are not security/, 'hiding is not security'],
    [/at most five candidate questions/, 'verified answers are suggested, not authored'],
    [/qnaEnabled/, 'the Q&A prerequisite'],
    [/never recommend Q&A phrasings or linguistic tuning/, 'Q&A is being retired'],
  ]) assert.match(rules, pattern, why);
  for (const [pattern, why] of [[/first 200 characters/, 'the description window is quoted from optimize-for-ai'], [/Literal reading/, 'naming is quoted from the Skill'], [/Consumption decides/, 'scoping is quoted from the Skill']]) {
    assert.doesNotMatch(rules, pattern, why);
  }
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
