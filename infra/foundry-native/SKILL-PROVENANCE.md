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

Registering these procedures does not install a canonical notebook/analyzer engine. Reports must identify the actual rule set and measurements, and cannot claim a notebook, VertiPaq Analyzer, Desktop visual trace or cold-cache execution that did not occur.

The Learn package's `references/grounding.json` is the shared source for native MCP exposure and the application's embedded approval policy. It permits generic public topics and canonical Microsoft Learn articles only, never customer names, model URLs/IDs, expressions or values in public searches. Documentation is guidance, not evidence that a customer setting has been inspected.
