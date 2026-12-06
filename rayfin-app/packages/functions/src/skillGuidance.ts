import { RESOURCE_FILES } from './resources.generated.js';

/**
 * Microsoft's semantic-model-authoring Skill (skills-for-fabric) is a router: SKILL.md picks a workflow (`references/*.md`) and each workflow
 * names, on its **Uses:** line, the knowledge sections (`references/kb/*.md`) to read. The agents of this app cannot open a Skill's reference
 * files (the harness file-read built-in stalls responses, see docs/architecture.md), so the application does that routing for them: each check
 * and each kind of proposal is mapped to the sections its workflow uses, and those sections are quoted verbatim into the task. The text is
 * Microsoft's, from the package the agents carry (infra/foundry-native/.../skills/semantic-model-authoring, embedded at build time); only the
 * choice of sections is the app's. A test fails when an update of the Skill renames or removes a section named here.
 */
export const AUTHORING_RELEASE = 'skills-for-fabric v0.3.24 (semantic-model-authoring 0.1.7)';

/** A section of a file of the Skill: the file relative to the Skill's folder and the exact text of its heading. */
export type SkillSection = readonly [file: string, heading: string];

const AI = 'references/optimize-for-ai.md';
const STANDARDS = 'references/kb/modeling-standards.md';
const DAX = 'references/kb/dax.md';
const TEST = 'references/test-model.md';
const MODIFY = 'references/modify-model.md';
const TMDL = 'references/kb/tmdl.md';

const SCOPE_IT: SkillSection = [AI, '1. Scope it'];
const ASSESS: SkillSection = [AI, '2. Assess, in order'];
const ROUTE: SkillSection = [AI, '3. Route the findings'];
const AI_APPLY: SkillSection = [AI, '4. Apply'];
const AI_TEST: SkillSection = [AI, '5. Test'];
const AI_GOTCHAS: SkillSection = [AI, 'Gotchas'];
const SHAPE: SkillSection = [STANDARDS, 'Shape'];
const STORAGE: SkillSection = [STANDARDS, 'Storage mode'];
const COLUMNS: SkillSection = [STANDARDS, 'Columns and data types'];
const RELATIONSHIPS: SkillSection = [STANDARDS, 'Relationships'];
const DATE_TABLE: SkillSection = [STANDARDS, 'Date table'];
const MEASURES: SkillSection = [STANDARDS, 'Measures'];
const SECURITY: SkillSection = [STANDARDS, 'Security'];
const NAMING: SkillSection = [STANDARDS, 'Naming'];
const DAX_STANDARDS: SkillSection = [DAX, 'Standards'];
const DAX_CONTEXT: SkillSection = [DAX, 'Context: where wrong numbers come from'];
const DAX_PERFORMANCE: SkillSection = [DAX, 'Performance patterns'];
const DAX_QUERIES: SkillSection = [DAX, 'DAX Queries'];
const TEST_LAYERS: SkillSection = [TEST, '2. Pick the test layers'];
const TEST_REFERENCE: SkillSection = [TEST, '3. Get a reference'];
const TEST_SIGNALS: SkillSection = [TEST, '5. Fix failures and rerun'];
const REVIEW_EVALUATE: SkillSection = ['references/review-model.md', '3. Evaluate'];
const RULES: SkillSection = ['SKILL.md', 'Rules'];

/** For each check, the sections of the Skill that its workflow uses to judge it, most important first. A check that is not listed has none (a Data Agent setting, a report title). */
export const CHECK_SECTIONS: Readonly<Record<string, readonly SkillSection[]>> = {
  i01: [SHAPE, RELATIONSHIPS],
  i02: [REVIEW_EVALUATE],
  i03: [COLUMNS],
  i04: [STORAGE],
  i05: [COLUMNS],
  i06: [SHAPE, COLUMNS],
  i07: [DAX_PERFORMANCE],
  i08: [ASSESS, NAMING],
  i09: [ASSESS, COLUMNS, SHAPE],
  i10: [ROUTE, AI_GOTCHAS],
  i11: [COLUMNS],
  i12: [MEASURES],
  i13: [COLUMNS],
  i14: [MEASURES],
  i15: [MEASURES, ASSESS],
  i16: [SCOPE_IT],
  i17: [ASSESS, SECURITY],
  i18: [ASSESS],
  i19: [ASSESS],
  i20: [ASSESS, MEASURES],
  i21: [ASSESS],
  i22: [ASSESS],
  i23: [SCOPE_IT, ASSESS],
  i24: [ASSESS, ROUTE],
  i25: [ASSESS],
  i26: [ASSESS],
  i27: [ASSESS],
  i28: [ASSESS],
  i29: [AI_TEST],
  i30: [SCOPE_IT, ASSESS, RULES],
  i31: [SCOPE_IT, ASSESS, RULES],
  i32: [SCOPE_IT, ASSESS, RULES],
  i33: [ASSESS, DATE_TABLE],
  i34: [SCOPE_IT, ASSESS],
  i35: [ASSESS, DAX_QUERIES],
  i36: [ASSESS],
  i37: [ASSESS],
  i38: [ASSESS],
  i57: [DAX_CONTEXT, TEST_LAYERS, TEST_REFERENCE, TEST_SIGNALS],
  i58: [DAX_STANDARDS],
  i59: [DAX_STANDARDS, DAX_CONTEXT, RULES],
  i60: [DAX_STANDARDS],
  i61: [DAX_STANDARDS, RULES],
  i62: [DAX_PERFORMANCE, DAX_CONTEXT],
  i63: [DAX_STANDARDS, RULES],
  i64: [DAX_STANDARDS, DAX_CONTEXT, RULES],
  i65: [DATE_TABLE, DAX_CONTEXT],
  i66: [COLUMNS, DAX_CONTEXT],
  i67: [DAX_STANDARDS, RULES],
  i68: [DAX_QUERIES, DAX_STANDARDS, RULES],
  i69: [DAX_CONTEXT, TEST_LAYERS],
  i70: [DAX_QUERIES, AI_TEST],
  i71: [DAX_QUERIES, TEST_SIGNALS],
  i72: [DAX_STANDARDS, DAX_QUERIES],
  i73: [TEST_REFERENCE, DAX_QUERIES],
  i74: [DAX_PERFORMANCE],
  i75: [ASSESS, ROUTE],
  i76: [AI_TEST],
  i77: [SCOPE_IT, AI_TEST],
  i78: [AI_GOTCHAS],
};

/** The checks whose fix is a DAX change: their proposals also get the DAX standards and context. */
const DAX_FIXES = new Set(['i57', 'i58', 'i59', 'i60', 'i61', 'i62', 'i63', 'i64', 'i65', 'i66', 'i67', 'i68', 'i69', 'i72']);

/** Every section the app can quote, for the test that keeps them in step with the Skill. */
export const ALL_SECTIONS: readonly SkillSection[] = [
  ...new Map([...Object.values(CHECK_SECTIONS).flat(), RULES, AI_APPLY, ROUTE, [MODIFY, '6. Apply'] as const, [MODIFY, 'Gotchas'] as const,
    [TMDL, 'Rules that break loading'] as const, [TMDL, 'Edit safely'] as const, DAX_STANDARDS, DAX_CONTEXT].map((section) => [section.join('#'), section])).values(),
];

/** A review step quotes up to this many characters of the Skill; a proposal a little more, because it also needs the editing rules. */
const REVIEW_LIMIT = 16_000;
const PROPOSAL_LIMIT = 20_000;

const fileOf = (file: string): string | undefined => RESOURCE_FILES[`authoring/${file}`];

/** How a quoted section is introduced: by the name of its workflow or knowledge file, never by a path (a path invites the agent to open a file, which it cannot do here). */
const LABELS: Readonly<Record<string, string>> = {
  'SKILL.md': 'the Skill itself',
  [AI]: 'the optimize-for-ai workflow',
  'references/review-model.md': 'the review-model workflow',
  [TEST]: 'the test-model workflow',
  [MODIFY]: 'the modify-model workflow',
  [STANDARDS]: 'the modeling standards',
  [DAX]: 'the DAX knowledge',
  [TMDL]: 'the TMDL knowledge',
};
const labelOf = ([file, heading]: SkillSection) => `${LABELS[file] ?? file}, "${heading}"`;

/**
 * Where a quoted section says something that Microsoft Learn contradicts today, the app adds its own note after the verbatim text, never an edit of it: the
 * Skill's routing table puts synonyms with the settings of Prep data for AI, while Learn's Prep data for AI page lists only the AI data schema, verified
 * answers and AI instructions, and its Q&A pages put synonyms in Power BI Desktop (docs/architecture.md, "Routes"). The vendored Skill is not edited.
 */
export const APP_NOTES: Readonly<Record<string, string>> = {
  [ROUTE.join('#')]: 'Synonyms are not a setting of Prep data for AI: Microsoft Learn\'s Prep data for AI page lists three features (the AI data schema, verified answers and AI instructions), and its Q&A best practices say to type synonyms in Power BI Desktop, in the Synonyms box of the Properties pane in Model view (Q&A setup > Synonyms is in Power BI Desktop only, too). Prep data for AI and the Properties pane of the Power BI service have no synonyms box. Route synonyms to Power BI Desktop, never to Prep data for AI.',
};

/** The text of a section, from its heading to the next heading of the same or a higher level (headings inside code blocks are not headings). */
export function sectionText(markdown: string, heading: string): string | undefined {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let fenced = false;
  let start = -1;
  let level = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : /^(#{1,6}) (.+?)\s*$/.exec(line);
    if (!match) continue;
    if (start < 0) {
      if (match[2] === heading) { start = index; level = match[1].length; }
    } else if (match[1].length <= level) {
      return lines.slice(start, index).join('\n').trim();
    }
  }
  return start < 0 ? undefined : lines.slice(start).join('\n').trim();
}

export function skillSection([file, heading]: SkillSection): string | undefined {
  const markdown = fileOf(file);
  return markdown ? sectionText(markdown, heading) : undefined;
}

/** Quotes the given sections once each, in order, until the limit; what does not fit is named so that the agent knows it exists. */
function quote(sections: readonly SkillSection[], limit: number, intro: string): string {
  const unique = [...new Map(sections.map((section) => [section.join('#'), section])).values()];
  const quoted: string[] = [];
  const left: string[] = [];
  let size = 0;
  for (const section of unique) {
    const text = skillSection(section);
    if (!text) continue;
    const note = APP_NOTES[section.join('#')];
    const block = `--- From ${labelOf(section)} ---\n${text}${note ? `\n--- The app's note on this section, which prevails ---\n${note}` : ''}`;
    if (size + block.length > limit) { left.push(labelOf(section)); continue; }
    quoted.push(block);
    size += block.length;
  }
  if (!quoted.length) return '';
  return `${intro}\n${quoted.join('\n\n')}${left.length ? `\n\n(Not quoted for lack of room: ${left.join(', ')}.)` : ''}\n--- end of the quoted Skill sections ---`;
}

/**
 * The sections of the Skill that the checks of a review step use, quoted for the agent. They are the standard to judge against and to word the
 * recommendation with; the task's own pass, warn and fail rules decide the verdict, and the evidence must come from this model.
 */
export function reviewSkillGuidance(itemIds: readonly string[]): string {
  const sections = itemIds.flatMap((id) => CHECK_SECTIONS[id] ?? []);
  return quote(sections, REVIEW_LIMIT, `Microsoft's semantic-model-authoring Skill (${AUTHORING_RELEASE}), the sections that the checks of this step use, quoted because its files cannot be opened here: where the quoted text names another file of the Skill, what you need of it is quoted here too, so never try to open a file. They are the standard to judge against and to word recommendations with. The pass, warn and fail rules of this task decide each status; this text never replaces evidence from this model, and it gives no permission to change it.`);
}

/**
 * The sections a proposal follows: the Skill's rules for any change, then the workflow of the change (a draft of a setting the user configures
 * follows optimize-for-ai; an edit of the definition follows modify-model and the TMDL rules), then the standards of the check and, for a DAX
 * fix, the DAX standards and context.
 */
export function proposalSkillGuidance(itemId: string, drafting: boolean): string {
  // The workflow sections about running tests are for the checks: a proposal edits a copy and runs nothing (the app re-runs the checks after an apply).
  const standards = (CHECK_SECTIONS[itemId] ?? []).filter((section) => section[0] !== TEST);
  const sections: SkillSection[] = drafting
    ? [RULES, ROUTE, ...standards]
    : [RULES, [MODIFY, '6. Apply'], [MODIFY, 'Gotchas'], [TMDL, 'Rules that break loading'], [TMDL, 'Edit safely'],
      ...(DAX_FIXES.has(itemId) ? [DAX_STANDARDS, DAX_CONTEXT] : []), ...(standards.includes(ASSESS) ? [AI_APPLY] : []), ...standards];
  return quote(sections, PROPOSAL_LIMIT, `Microsoft's semantic-model-authoring Skill (${AUTHORING_RELEASE}), the sections this proposal follows, quoted because its files cannot be opened here: where the quoted text names another file of the Skill, what you need of it is quoted here too, so never try to open a file. Where they say to ask the user, to stop for approval, to deploy, refresh or test on the live model, this app does it: you only prepare the proposal on the working copy, and the person approves, applies and checks it. The order of work they describe (the foundation before names and descriptions) is for planning, which the review report does: this proposal fixes its own finding on the model as it is, and another finding that is still open is never a reason to refuse it. The rules of this task prevail.`);
}
