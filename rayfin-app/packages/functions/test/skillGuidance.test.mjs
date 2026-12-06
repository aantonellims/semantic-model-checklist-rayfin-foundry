import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALL_SECTIONS, CHECK_SECTIONS, proposalSkillGuidance, reviewSkillGuidance, sectionText, skillSection } from '../dist/skillGuidance.js';
import { checklist } from '../dist/runs.js';

test('every section the app quotes exists in the vendored Skill, so an update that renames or removes one fails here', () => {
  for (const section of ALL_SECTIONS) assert.ok((skillSection(section) ?? '').length > 200, section.join(' # '));
  const ids = new Set(checklist().flatMap((entry) => entry.items.map((item) => item.id)));
  for (const id of Object.keys(CHECK_SECTIONS)) assert.ok(ids.has(id), `${id} is a check of the checklist`);
});

test('a review step quotes the sections its checks use, verbatim and once each, without a file path', () => {
  const text = reviewSkillGuidance(['i08', 'i09', 'i10']);
  assert.match(text, /about 200 characters/, 'descriptions: what the AI reads, from optimize-for-ai');
  assert.match(text, /Declare the grain/, 'a fact states its grain, from the modeling standards');
  assert.match(text, /Business language/, 'naming, from the modeling standards');
  assert.equal(text.split('the optimize-for-ai workflow, "2. Assess, in order"').length - 1, 1, 'a section shared by two checks is quoted once');
  assert.match(text, /The pass, warn and fail rules of this task decide each status/);
  assert.doesNotMatch(text, /--- From references\/|\.md, "/, 'a block is introduced by its workflow, never by a path');
  assert.equal(reviewSkillGuidance(['i79', 'i54']), '', 'a check the Skill does not cover quotes nothing');
  for (const id of Object.keys(CHECK_SECTIONS)) assert.ok(reviewSkillGuidance([id]).length <= 17_000, `${id} stays within the limit`);
});

test('a proposal quotes the rules for any change and the workflow of its kind, and nothing about running tests', () => {
  const edit = proposalSkillGuidance('i57', false);
  assert.match(edit, /Never invent business definitions/, 'the rules of the Skill');
  assert.match(edit, /Rules that break loading/, 'TMDL rules for an edit of the definition');
  assert.match(edit, /Ratios with `DIVIDE`/, 'DAX standards for a DAX fix');
  assert.doesNotMatch(edit, /the test-model workflow/, 'a proposal runs no test');
  const draft = proposalSkillGuidance('i30', true);
  assert.match(draft, /User-configured/, 'the route of a setting the user configures');
  assert.match(draft, /Never invent business definitions/);
  assert.doesNotMatch(draft, /Rules that break loading/, 'a draft edits no TMDL');
  const descriptions = proposalSkillGuidance('i09', false);
  assert.match(descriptions, /Don't polish descriptions on a model with a broken foundation/, 'the Skill quotes its order of work for descriptions');
  assert.match(descriptions, /this proposal fixes its own finding on the model as it is, and another finding that is still open is never a reason to refuse it/, 'that order never blocks the fix of this finding');
});

test('the Skill\'s routing table puts synonyms in Prep data for AI, which Microsoft Learn contradicts: the quote stays verbatim and the app\'s note follows it, wherever it is quoted', () => {
  assert.match(skillSection(['references/optimize-for-ai.md', '3. Route the findings']), /\| AI data schema, synonyms, AI instructions, verified answers \| \*\*User-configured\*\* in the Power BI "Prep data for AI" experience/, 'the vendored text is not edited');
  for (const text of [reviewSkillGuidance(['i10']), proposalSkillGuidance('i10', true), proposalSkillGuidance('i30', true)]) {
    assert.match(text, /verified answers \| \*\*User-configured\*\* in the Power BI "Prep data for AI" experience[^]*?\n--- The app's note on this section, which prevails ---\nSynonyms are not a setting of Prep data for AI[^]*Synonyms box of the Properties pane in Model view/);
  }
});

test('a section ends at the next heading of its level, and a heading inside a code block is not one', () => {
  const markdown = '# A\n## One\ntext\n```\n## not a heading\n```\nmore\n### Sub\nx\n## Two\ny';
  assert.equal(sectionText(markdown, 'One'), '## One\ntext\n```\n## not a heading\n```\nmore\n### Sub\nx');
  assert.equal(sectionText(markdown, 'Two'), '## Two\ny');
  assert.equal(sectionText(markdown, 'Missing'), undefined);
});
