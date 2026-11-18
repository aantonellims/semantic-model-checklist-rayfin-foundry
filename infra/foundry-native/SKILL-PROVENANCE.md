# Native Skill provenance and scope

The `skills/` directories are actual Foundry Skill packages, registered separately and attached to new Copilot-harness agents by immutable version.

| Skill | Source |
|---|---|
| `powerbi-modeling` | Existing repository bundle, including its upstream LICENSE and NOTICE |
| `semantic-model-authoring` | Microsoft `skills-for-fabric`, installed `powerbi-authoring` plugin version 0.3.19 |
| `fabriciq` | Microsoft `skills-for-fabric`, installed `fabric-skills` plugin version 0.3.19 |
| `semantic-model-consumption` | Installed Microsoft Fabric consumption Skill and its discovery reference |
| `semantic-model-review` | Repository checklist procedure; its DAX and question-validation procedures are written into `SKILL.md` because the agents cannot open Skill reference files |
| `semantic-model-bpa` | Repository read-only BPA procedure with explicit rule-coverage limitations |
| `semantic-model-memory-analysis` | Repository live storage-metadata analysis procedure |
| `semantic-model-performance-analysis` | Repository DAX benchmarking procedure with explicit measurement boundaries |
| `microsoft-learn-semantic-models` | Repository-authored grounding procedure using Microsoft's public Learn MCP and verified first-party article paths; not a Microsoft-supplied analyzer |

Microsoft Fabric packages retain the MIT license. Shared Fabric references are included inside each package so references do not depend on files on the deployment operator's machine. Package front matter is normalized to Foundry's required unquoted name/description format, and a runtime-scope adapter prohibits live writes and developer authentication commands.

**Reference files are packaged but not readable by the agents.** In the Copilot-harness preview, an agent that reads a Skill reference file through the harness's file-read built-in leaves its response open indefinitely (reproduced repeatedly; see the reliability notes in `docs/foundry-rayfin.md`). The agents therefore run with every harness built-in disabled and use only the SKILL.md text the harness `skill` tool returns. The repository-authored `semantic-model-review` Skill carries its DAX and question-validation procedures inline for that reason; the third-party packages keep their references so they stay faithful copies, and their runtime-scope adapter tells the agent not to try to open them.

## Distilled AI-readiness rules

The `semantic-model-authoring` Skill is a large package (about 43 KB of SKILL.md) whose AI-readiness workflow lives in one reference file the agents cannot open. In an audit of 788 stored review conversations it was loaded in 7, and never for an AI-readiness item. The three reviewers therefore no longer carry it: the rules their checks need are distilled into the section "AI readiness rules" of `semantic-model-review`, which every reviewer loads. The fix author and the improver keep `semantic-model-authoring` because they write TMDL.

| Distilled from | SHA-256 of the file (line endings normalized to LF) |
|---|---|
| `semantic-model-authoring/references/semantic-model-ai-readiness.md` | `f1d654f29e305f8db8384a322cc868d772145e184b8a41dc99ee8288f7f98cb5` |

When the authoring package is updated and this hash changes, re-read the reference file, update the "AI readiness rules" section and this hash together. `test/skill-rules.test.js` fails until you do, and also checks that the section still states the rules that have the largest effect on the verdicts (the 200-character description limit, the 10,000-character instruction limit, foundation first and the three routes).

Registering these procedures does not install a canonical notebook/analyzer engine. Reports must identify the actual rule set and measurements, and cannot claim a notebook, VertiPaq Analyzer, Desktop visual trace or cold-cache execution that did not occur.

The Learn package's `references/grounding.json` is the shared source for native MCP exposure and the application's embedded approval policy. It permits generic public topics and canonical Microsoft Learn articles only, never customer names, model URLs/IDs, expressions or values in public searches. Documentation is guidance, not evidence that a customer setting has been inspected.
