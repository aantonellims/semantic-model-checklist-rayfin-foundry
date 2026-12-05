# Native Skill provenance and scope

The `skills/` directories are actual Foundry Skill packages, registered separately and attached to new Copilot-harness agents by immutable version.

| Skill | Source |
|---|---|
| `powerbi-modeling` | Existing repository bundle, including its upstream LICENSE and NOTICE |
| `semantic-model-authoring` | Microsoft `skills-for-fabric` release v0.3.24 (commit `28efc43`, 2026-12-03; the Skill's own version 0.1.7): `SKILL.md`, the workflows of `references/`, the knowledge files of `references/kb/` and the shared file its `SKILL.md` links (`common/COMMON-CLI.md`) |
| `fabriciq` | Microsoft `skills-for-fabric`, installed `fabric-skills` plugin version 0.3.19 |
| `semantic-model-consumption` | Installed Microsoft Fabric consumption Skill and its discovery reference |
| `semantic-model-review` | Repository checklist procedure; its DAX and question-validation procedures are written into `SKILL.md` because the agents cannot open Skill reference files |
| `semantic-model-bpa` | Repository read-only BPA procedure with explicit rule-coverage limitations |
| `semantic-model-memory-analysis` | Repository live storage-metadata analysis procedure |
| `semantic-model-performance-analysis` | Repository DAX benchmarking procedure with explicit measurement boundaries |
| `microsoft-learn-semantic-models` | Repository-authored grounding procedure using Microsoft's public Learn MCP and verified first-party article paths; not a Microsoft-supplied analyzer |

Microsoft Fabric packages retain the MIT license. Shared Fabric references are included inside each package so references do not depend on files on the deployment operator's machine. Package front matter is normalized to Foundry's required unquoted name/description format, a link that leaves the package (`../../common/COMMON-CLI.md` in the authoring `SKILL.md`) is pointed at the copy inside it, and a runtime-scope adapter prohibits live writes and developer authentication commands. Nothing else of Microsoft's text is changed.

**Reference files are packaged but not readable by the agents.** In the Copilot-harness preview, an agent that reads a Skill reference file through the harness's file-read built-in leaves its response open indefinitely (reproduced repeatedly; see the reliability notes in `docs/foundry-rayfin.md`). The agents therefore run with every harness built-in disabled and use only the SKILL.md text the harness `skill` tool returns. The repository-authored `semantic-model-review` Skill carries its DAX and question-validation procedures inline for that reason; the third-party packages keep their references so they stay faithful copies, and their runtime-scope adapter tells the agent not to try to open them.

## Microsoft's workflows, quoted by the application

Since release v0.3.24 the `semantic-model-authoring` Skill is a router: `SKILL.md` picks a workflow (`review-model`, `optimize-for-ai`, `test-model`, `modify-model`, …) and each workflow names on its **Uses:** line the knowledge sections it needs (`kb/modeling-standards.md`, `kb/dax.md`, `kb/tmdl.md`, …). Its guidance is in those files, which the agents cannot open. The application therefore does the routing: `rayfin-app/packages/functions/src/skillGuidance.ts` maps each check, and each kind of proposal, to the sections its workflow uses, and quotes them verbatim into the task (the files are embedded from this package at build time, so there is one copy). The choice of sections is the app's; the text is Microsoft's. The three reviewers do not carry the package itself: in an audit of 788 stored review conversations it was loaded in 7, and never for an AI-readiness item. The fix author and the improver keep it, because they write TMDL and its `SKILL.md` holds the rules for any change.

The section "AI readiness rules" of `semantic-model-review` no longer restates Microsoft's workflow (it did, distilled from the `semantic-model-ai-readiness.md` reference that v0.3.24 replaced with `optimize-for-ai.md`). It holds what this app adds to it: platform facts (the 10,000-character instruction limit, the Q&A prerequisite outside the Copilot tooling experience) and how the app's routes, drafts and AI-schema checks work.

The Skill's **Definition of done** is the app's own wherever the app makes the change: "Scope" is the check that only the intended files changed, "Valid" (no measure in an error state) is read in Fabric after every apply and a change that leaves a measure invalid is rolled back, "Correct" is the re-run of the checks that the change was for, and "Persisted" is the change log, which says where the change lives ([Architecture](../../docs/architecture.md#native-agents-and-real-skills)).

| Vendored | SHA-256 of `references/` (each file's path relative to it, a line feed, then its text with LF line endings, in path order) |
|---|---|
| `semantic-model-authoring` v0.3.24 | `ac74d23f9e708947407182d7931552f1bb9bcaabe70b91b34aaa98921e232190` |

When the package is updated and this hash changes, check the section map of `skillGuidance.ts` (a functions test fails when a mapped section is renamed or removed), re-read `optimize-for-ai.md` against the "AI readiness rules" of `semantic-model-review`, and update the release and this hash together. `test/skill-rules.test.js` fails until you do.

Registering these procedures does not install a canonical notebook/analyzer engine. Reports must identify the actual rule set and measurements, and cannot claim a notebook, VertiPaq Analyzer, Desktop visual trace or cold-cache execution that did not occur.

The Learn package's `references/grounding.json` is the shared source for native MCP exposure and the application's embedded approval policy. It permits generic public topics and canonical Microsoft Learn articles only, never customer names, model URLs/IDs, expressions or values in public searches. Documentation is guidance, not evidence that a customer setting has been inspected.
