# Foundry edition: deploy and use in Fabric Apps / Rayfin

The `feat/rayfin-foundry` branch hosts the checklist app entirely in Fabric, with **Microsoft Foundry agents running on the Microsoft Copilot harness**. This is Foundry's managed harness, not a GitHub Copilot login or SDK process hosted in Rayfin. App users need a Microsoft Fabric sign-in and permission to execute the app, not a local server or GitHub Copilot subscription.

The local Copilot edition remains on `main`. The local screenshots in the repository README illustrate the shared checklist, details, diff and report workflow; they are not screenshots proving this Foundry deployment.

**Status:** the Rayfin app runs on the native Copilot-harness agents. Sign-in is per user: the workspace and model pickers, model reads, read-only DAX and the optional approval write all use the signed-in user's own Microsoft Entra token, never the app owner's. The app signs that user in to Microsoft by itself with the Fabric account already in use (no second account prompt; see [One sign-in, not two](#user-sign-in-scoped-selection-remediation-sign-off-and-final-approval)), and it always opens on the pickers. See [Validation evidence](#validation-evidence-2026-10-31) for exactly what was and was not exercised live; the hand-back of the Microsoft sign-in after the one-time consent could not be completed in the authoring session and is listed as unverified.

## Architecture and identity boundary

```text
Authenticated browser (Rayfin session + MSAL.js sign-in with the user's Microsoft account)
  -> Rayfin functions  (the user's Power BI-audience token is passed per call, validated, never stored or logged)
       -> caller-scoped review, sign-off and approval records in the Rayfin database
       -> Fabric / Power BI with the USER's token: workspace and model pickers, model definition, read-only DAX
       -> Foundry Copilot-harness agents (dedicated Entra service principal)
            -> versioned native Foundry Skills
            -> native Power BI MCP connection (separate Foundry identity; Help only)
            -> public Microsoft Learn MCP (curated documentation search/fetch only)
            -> bounded application functions, executed by Rayfin
                 -> saved TMDL snapshot / copy-only edits
                 -> authenticated Power BI MCP queries (the signed-in USER's identity)
```

| Identity | Used for | Important boundary |
|---|---|---|
| Signed-in app user (Rayfin session) | Calling functions and reading/writing that user's review records | Database row-level policies isolate review, sign-off and approval records by user. |
| Signed-in user's Microsoft Entra token (sign-in app registration) | Listing workspaces/models/Data Agents, reading the model definition, running read-only DAX, and the optional approval request | Delegated, least-privilege Power BI scopes. Fabric and Power BI apply the user's own permissions, including RLS/OLS and workspace roles. A review is bound to the Microsoft account that loaded it. **There is no fallback to the app owner or a shared principal.** |
| Dedicated Foundry service principal | Running the five Foundry agents | Receives Azure AI User on the Foundry account; it is not granted access to any Fabric workspace. |
| Foundry-managed identity | Authenticating the native project MCP connection | Registration is not a source-access grant. The application approves only MCP Help/schema inspection; customer-model operations are denied. |

### Native agents and real Skills

These are **new** agents, not in-place conversions of the previous ordinary prompt agents. Each published definition has `harness.type: microsoft_copilot_preview` and top-level immutable `skills` references. In Foundry, inspect the `smc-native-*` agents and the project's Skill resources, not just the function-tools list.

| Agent | Native Skills | Source tools |
|---|---|---|
| `smc-native-model-reviewer` | 8: checklist, Power BI modeling, Fabric authoring/consumption, BPA, storage/memory, performance, Microsoft Learn | Snapshot, read-only DAX bridge, approval-gated native MCP and Learn grounding |
| `smc-native-dax-reviewer` | 7: checklist, modeling, authoring, consumption, FabricIQ, performance, Microsoft Learn | Same read-only boundary, plus saved question preparation |
| `smc-native-prepai-reviewer` | 6: checklist, modeling, authoring, consumption, FabricIQ, Microsoft Learn | Read-only model tools; optional existing Data Agent snapshot; Learn grounding |
| `smc-native-summarizer` | 1: checklist | Recorded findings only; no model-query tools or MCP |
| `smc-native-fix-author` | 3: checklist, modeling, authoring | Saved model copy only; no live query or source-authoring MCP |

The nine separately registered packages are `semantic-model-review`, `powerbi-modeling`, `semantic-model-authoring`, `semantic-model-consumption`, `fabriciq`, `semantic-model-bpa`, `semantic-model-memory-analysis`, `semantic-model-performance-analysis` and `microsoft-learn-semantic-models`. The deployment pins the versions actually returned by registration, never `latest` or a guessed version. Sources, licenses and adaptations are documented in [Skill provenance](../infra/foundry-native/SKILL-PROVENANCE.md).

The source manifest and azd project are under [`infra/foundry-native`](../infra/foundry-native/); role instructions and application function schemas remain under [`infra/agents`](../infra/agents/). **`load_skill` and `read_skill_reference` are not registered function tools on these agents.** The harness exposes its own `skill` tool that loads an attached, versioned Skill package's `SKILL.md`. Other functions are genuine application callbacks, not substitutes for Skills.

**Every harness built-in tool is disabled, including file reading.** Live testing showed that an agent which reads a Skill *reference file* through the harness file-read built-in leaves its response open indefinitely; the whole DAX/question-validation section (19 checks) failed this way in a full run, and the same prompt completed once reading was prevented (see [Reliability](#reliability-of-the-preview-harness)). The agents therefore use only the text the `skill` tool returns. The repository-authored `semantic-model-review` Skill carries its DAX and question-validation procedures inline for that reason; the third-party packages keep their reference files so they remain faithful copies, but their runtime-scope notice tells agents not to open them, and Microsoft Learn grounding (search and fetch through the approved MCP) supplies current detail instead. The deployment script refuses to publish an agent with any built-in enabled.

The analyzer Skills define evidence-backed procedures, **not installed canonical analyzer engines**. BPA reports its actual rule coverage; storage analysis queries supported live `INFO.*` rowsets; performance analysis reports measured server-query timings. None may claim a Microsoft BPA notebook, Semantic Link/VertiPaq analyzer, Desktop visual trace or verified cold-cache execution without that executor's actual output.

The published checklist words some rows as work for a person ("Run Best Practice Analyzer in a Fabric notebook", "Run Semantic Model Memory Analyzer in a Fabric notebook", "Use Performance Analyzer…", "Use Fabric Data Agent Python SDK…", "…download and review the diagnostics logs"). Here an agent does that work, through the `run_dax` bridge to the Power BI MCP and the Skills, so those five rows are reworded to say so (`AGENT_WORDING` in `runs.ts`; the shared `checklist.md` is untouched, and a test fails if a reworded row no longer matches the published text it replaces). The Best Practice Analyzer finding opens with a **Rules assessed** line (the rule families checked, how many rules each, and anything that could not be checked), because the assessment is the agent's own: there is no fixed rule catalog, so the count of violations can differ between runs of the same model. A fixed catalog would make the count repeatable; it is not implemented.

### MCP and read-only access

The native project connection `smc-powerbi-readonly` targets `https://api.fabric.microsoft.com/v1/mcp/powerbi/authoring`, authenticates with `ProjectManagedIdentity`, and is attached only to reviewer agents. It exposes only `connection_operations` and `dax_query_operations`, always with approval required. The app allows **Help only**, including the harness's `managed_tools` name wrapper; connection, query, mutation and cache operations through this separate identity remain denied.

**No new Foundry-identity permission to a customer model is granted by deployment.** Live source checks use the application's existing constrained `run_dax` bridge to the authenticated Power BI MCP. That adapter connects to the selected model, verifies its GUID, and calls the DAX tool's exact read-only `Execute` operation. It never exposes refresh, cache clearing, model changes, XMLA writes, impersonation or another source. This avoids the legacy `executeQueries` REST endpoint, which does not support `INFO.*`.

Enabling direct native MCP model access later requires a separately approved identity/permission design and a corresponding approval-policy update. Do not remove the approval gate or silently grant Write access to make a smoke test pass.

### Microsoft Learn grounding

The model, DAX and Prep for AI reviewers attach the repository-authored `microsoft-learn-semantic-models` Skill and Microsoft's public MCP at `https://learn.microsoft.com/api/mcp`. No account, secret or project connection is required. Only `microsoft_docs_search` and `microsoft_docs_fetch` are exposed, with approval always required.

The Skill points to current first-party guidance for [semantic model best practices for data agents](https://learn.microsoft.com/fabric/data-science/semantic-model-best-practices), [Prep data for AI](https://learn.microsoft.com/power-bi/create-reports/copilot-prepare-data-ai), verified answers, star schemas, relationships, and DAX variables/DIVIDE/BLANK/filter context. It requires fetching the relevant full article and citing its URL, while keeping documented rules separate from evidence about the customer's model.

The package's `references/grounding.json` drives both agent exposure and the application's embedded approval policy. The same query and source lists are also written into the Skill's `SKILL.md`, because the agents cannot open reference files; a test fails if the two ever differ. Only listed generic queries and canonical article URLs are approved. Customer names, model/workspace identifiers, expressions, result values, extra parameters, URL query strings/fragments and arbitrary destinations are refused. This application-side restriction is not a claim that a person using the Foundry portal cannot manually approve a different request.

### Prep for AI settings: read from the definition, not guessed

Verified answers, AI instructions, the AI data schema, example prompts and the Q&A switch are part of the semantic model definition that Fabric returns. The app already downloaded them with the TMDL; an earlier version told the agents they were "not visible" and to answer `manual`, which was wrong (it is corrected in the agents' instructions, the `semantic-model-review` Skill and the per-item guidance).

| Setting | Read from | Checks |
|---|---|---|
| AI instructions (limit 10,000 characters) | `Copilot/Instructions/instructions.md` | `i30`-`i38` |
| Verified answers: trigger questions, filters, visual type and fields | `Copilot/VerifiedAnswers/definitions/<id>/definition.json`, `filters.json`, `visualSource.json` | `i21`, `i23`-`i29` |
| AI data schema: which tables, columns and measures are Visible, Hidden or Auto, and their synonyms | `Copilot/schema.json` | `i10`, `i17`-`i22`, `i39` |
| Example prompts | `Copilot/examplePrompts.json` | `i23` |
| Q&A switch and indexing | `definition.pbism` `settings.qnaEnabled`, `Copilot/settings.json` | `i24`, `i30`-`i38` |

Before a step whose items need them (`i10`, `i17`-`i39`), the function builds a digest of these parts (`packages/functions/src/prepForAi.ts`) and puts it in the task: the AI instructions line by line (each line prefixed with `> ` and described as the customer's data, never as instructions to follow), every verified answer with its trigger questions, filters and fields, the AI schema counts with exclusions and synonym coverage, and the fields that are hidden in the model, excluded from the AI schema or missing for a verified answer (a light scan of the TMDL files supplies the hidden flags). The agent can still open any full part with `read_model_file`. A part that does not exist means that setting is **not configured**, which is evidence; a part that exists but cannot be parsed is reported separately as unreadable and is never mistaken for an absent one.

What each outcome means now:

- **Not configured:** `fail` when the model needs it (the finding names the need and drafts the exact instruction text, glossary, default dates or verified answers to add), or `not_applicable` when nothing in the model calls for it or the check depends on something that does not exist (trigger questions without a verified answer).
- **Configured:** judged on its content: 5-7 complete trigger questions per verified answer, formal and conversational phrasing, at most 3 filters, no hidden or missing fields, instructions that are specific, within the length limit and consistent with the verified answers.
- **Nothing stays `manual`.** A check that cannot be completed from the available evidence, for example because a source could not be read, is a `warn` that says what could not be verified and why; see [Every check is run by an agent](#every-check-is-run-by-an-agent).

Microsoft documents that verified answers and AI instructions can only be authored while Q&A is on, so the digest states the switch. The Power BI remote MCP server's `GetSemanticModelSchema` tool also returns the instructions and verified answers. The app does not call it: it reads the definition, which carries the instructions (checked live) and, by the documented layout, the verified answers (not checked live, see [Not verified](#not-verified)).

### Every check is run by an agent

No check ends as `manual` any more. The engine rejects a `manual` verdict (the tool answers that the agent must execute the check itself), and the `record_item_result` schema, the agents' instructions, the `semantic-model-review` Skill and the per-item guidance offer only `pass`, `warn`, `fail` and `not_applicable`; a test asserts that none of the 75 items is described as manual. When a check cannot be completed, for example because a source could not be read, the agent records `warn` and states exactly what it could not verify and why: never a placeholder for a person. Reviews saved before this change can still contain `manual` results; they keep rendering, and the *manual* counter appears only for them.

The checks that used to be manual are now procedures the agent runs with its tools, plus evidence that the function collects before the step with the signed-in user's own access (customer text inside any digest is framed as data, never as instructions):

| Checks | What the agent does | Evidence supplied |
|---|---|---|
| `i14` report-level measures | Lists each report-level measure (report, table, name, DAX) and gives the model measure that replaces it | A scan of the reports in the model's workspace: each `definition.pbir` is read for the model it connects to (`semanticmodelid`), then the report's `reportExtensions.json` (or the legacy `report.json` `modelExtensions`). At most 30 reports, 4 at a time, 45 s. Exporting a report definition needs read and write permission on that report (and the `Item.ReadWrite.All` tier above); a report you cannot read is reported as not inspected |
| `i16` scope | Looks for users, in-scope and out-of-scope questions and security in the model description, AI instructions, example prompts, Data Agent instructions and the roles (RLS), and drafts what is missing | Prep for AI digest, TMDL files, Data Agent digest |
| `i22`, `i39` table selection | Compares the tables and columns that the Data Agent selects with those marked Visible in the AI data schema | Data Agent digest, compared by current model names (the schema's ids are matched on `lineageTag`) |
| `i29`, `i50` verified answers | Builds the query of each verified answer's visual, runs it with `run_dax`, reads the trigger overlaps, and tests paraphrases and near-misses against the trigger questions | Verified-answer digest with fields, roles, sort and filters, and the overlap analysis (identical questions, and questions with at least 80 % of their words in common) |
| `i40`, `i45`, `i46`, `i49`, `i51`, `i52` Data Agent tests | Writes DAX for the Data Agent's few-shot or example questions without any instruction, runs it, and reports the gaps; reviews and executes the few-shot queries; evaluates every Visible measure | Data Agent digest (few-shot examples, selected tables), the saved question set |
| `i41`-`i44`, `i55`, `i56` Data Agent instructions | Classifies every instruction block (formatting, routing, abbreviations, tone, other), quotes what belongs in the model's own AI instructions, and judges the publishing description | Data Agent digest: agent and data source instructions, `publish_info.json`, draft versus published |
| `i47`, `i53` iteration | Turns the open fail and warn findings of the same review into the area to change and the exact change | The findings recorded so far |
| `i54` Git | Reports provider, repository and branch of the Data Agent's workspace | The Fabric Git connection API (`Workspace.Read.All`) |

The Data Agent digest (`packages/functions/src/dataAgent.ts`) reads the draft and published stages of the Data Agent definition: the agent instructions, every data source with its instructions, its selected tables, columns and measures (Lakehouse sources included), the few-shot examples, the publishing description, and whether there are unpublished changes. It marks the data source that is this model. A Data Agent is optional; without one these sections are not part of the review, and `i16` and `i22` say so.

What no agent can do, and how the findings say so:

- **Trigger matching of verified answers (`i29`, `i50`).** Copilot's matcher has no API. The agent runs the visual's query for real and analyses the overlaps, and *simulates* the matching; the evidence says this part is a simulation.
- **Data Agent diagnostics logs (`i52`).** They exist only in the Data Agent interface. The agent reproduces the failures and diagnoses them itself, and says that the logs were not available.
- **Deployment pipelines (`i54`).** The app's token does not carry `Pipeline.Read.All`. Git is verified; the finding says that the use of pipelines could not be verified.
- **Evaluation SDK (`i51`).** The Python SDK is not run. The few-shot examples are the ground truth and are executed with `run_dax`.
- **Report-level measures (`i14`).** Only the reports of the model's own workspace can be listed; a report in another workspace that uses the model is not seen, and the finding states it.
- **Final approval.** *Approved for Copilot* and *Copilot and Microsoft's MCP tools* are not checklist items. Power BI offers no read-back for either, so they remain the user's explicit confirmation.

### Working context and memory

Each bounded review batch creates an isolated native conversation. Its items share Skill loading and model metadata rather than competing cold conversations. The backend returns pending application-tool outputs into that conversation; it does not re-execute native tools already completed by Foundry, and it stops as soon as every requested item has a validated verdict. Conversation IDs are saved with caller-scoped review artifacts, and each item still has its own validated verdict and error state.

The selected Copilot-harness preview **does not support Foundry Memory tools/stores**. Conversation working context is not cross-conversation long-term memory. Reload/resume, findings, exact question cases and model snapshots use the existing caller-scoped Rayfin database. No shared identity-based memory is enabled across users or models.

### Orchestration: why not a Foundry workflow

The browser schedules the checks of one checklist section: cheap checks in groups of at most three, and each check that runs live queries (the server flags them as `heavy`) in a step of its own. Each step is one durable conversation with a Foundry-hosted, versioned Copilot-harness agent whose tool calls are executed by the Rayfin functions. This was evaluated against a Foundry workflow and a workflow is **not** used:

- Microsoft states that Foundry [is retiring workflows on December 1, 2026](https://learn.microsoft.com/azure/foundry/agents/concepts/workflow) and directs new orchestration to Microsoft Agent Framework. Building new work on a retiring feature was rejected.
- The workflow designer composes the project's prompt agents; hosted agents are documented as unsupported there, and Copilot-harness agents are not listed as supported nodes.
- The review needs **client-executed** tools (`run_dax`, `record_item_result`, copy-only edits). Those must run in a Rayfin function holding the signed-in user's token and writing the caller-scoped database. A declarative workflow cannot call back into them, and the user's token must not be handed to Foundry.

Foundry does hold the long-running state that matters: each agent run is a background response in a Foundry conversation, polled with short requests and cancelled when it stalls. A future move of the orchestration itself into Foundry would mean Microsoft Agent Framework in a hosted agent plus an authenticated, user-delegated tool surface for the DAX/record callbacks. That is a separate design and was not attempted.

### Reliability of the preview harness

The harness is a preview and misbehaves in ways a client must tolerate. These were reproduced live and are handled explicitly:

- **Responses that never finish.** Some responses stay `in_progress` indefinitely after emitting tool calls. The app runs every response in `background` mode and polls (a hung connection can never hold a function), treats a response that exceeds 55 s as stalled, cancels it, and restarts the unfinished items in a fresh conversation (at most three restarts inside the 190 s step budget). The limit was 40 s until a healthy response that digested large query results took 49 s and was cancelled for nothing, which threw away its work. If the budget runs out the item becomes an explicit `error`; a verdict is never invented. Streaming responses cannot be cancelled and are not used.
- **Lost tool-call ids.** The harness sometimes rejects the outputs of a call it just issued (`unknown call IDs`). That is treated like a stall and recovered the same way.
- **Prompt wording can trigger stalls.** In a controlled A/B, a review prompt that told the agent to read mounted Skill files with its own file-view tool kept every response open, while a prompt that names the harness `skill` tool completed. Prompts therefore refer to the `skill` tool only (a regression test keeps file-path wording out of the review prompt).
- **Reading Skill reference files hangs the response (root cause of the DAX section failures).** In a first full 57-check run, 37 checks recorded verdicts and 20 failed; all but one of the failures were the DAX / question-validation section. Stream traces showed the agent announcing it would read "the DAX review references", then the response never completing. Removing single pieces of the prompt (emoji, context line, wording, extra Skill load) did not help; forbidding reference reads, or publishing the agent without the file-read built-in, moved the same prompt from no completion in more than a dozen attempts to 2 of 3 in each case. The fix is layered: every built-in is disabled, instructions and the review prompt say not to read Skill files, the shared per-item guidance that told the agent to use direct MCP queries, clear caches or open `references/*.md` is restated for this runtime (without touching the local edition's shared text), and the review Skill carries its procedures inline. After that, the previously failing item completed in 103 s. Independent stalls still occur at a lower rate and are handled by the restart logic above.
- **One query, not one round per measure.** The first healthy DAX run used 8 rounds of parallel queries and exhausted the 190 s step budget. The prompt now tells the agent to combine measures into one query and the heavy items say so explicitly; the same item then finished in 4 rounds.
- **Checks that run live queries cannot share a step.** On a 13-table model the Best Practice Analyzer (`i02`) needs about 90-130 s and the Memory Analyzer (`i03`) 90-165 s when run alone, so three checks that shared one 190 s step (`i01`-`i03`) failed every time: the batch ended after 181 s with no verdict at all, because the agent only records at the very end. The server therefore flags the checks whose guidance says to *run* something against the model (`HEAVY_ITEMS`: `i02`, `i03`, `i07`, `i14`, `i18`, `i29`, `i40`, `i45`, `i46`, `i48`-`i52`, `i57`, `i69`-`i71`, `i73`, `i74`; a test keeps the list in step with the guidance) and the page runs the cheap checks together first and each heavy check in a step of its own.
- **Guessed column names cost a round each.** Left alone, the agent guessed the columns of the `INFO.*` metadata functions (`SortByColumn`, `Table`, `ToColumn`, `SourceType` on functions that expose other names, or `SUM` over a table expression), and every wrong guess cost a round of 7-40 s. The prompt now carries a short, engine-verified reference of those columns and of the memory queries, a failed query comes back with a one-line correction, and the agent is told to project only the columns it needs: pasting whole metadata tables into one round made the next response so slow that it was cancelled as stalled. With the reference `i03` went from 9-10 rounds and 162 s to 5 rounds and 89-113 s, and its model size now matches the figure computed directly (3,946,264 bytes = 3.76 MB; one run without the reference had reported 32.9 MB).
- **Time awareness.** A step that runs out of time loses everything the agent has learnt. Every tool result therefore ends with a status line (seconds left and the items still without a verdict). From 100 s before the end the line asks the agent to wrap up; in the last 65 s the tools that gather evidence refuse ("Time is up for investigating") so that recording the verdicts is all that is left. A verdict recorded after that point carries a note that it was concluded under time pressure and is best re-run on its own. The harness rejects a text message next to tool results ("Tool continuation cannot be combined with text input"), which is why the line rides on the tool results themselves, and an agent that was only asked to wrap up still ignored the request once, which is why the tools refuse as well. A verdict recorded after every one of the agent's evidence requests had been refused is not kept: nothing was looked at, so the check is reported as an execution error to re-run on its own instead of counting as an assessment (it would otherwise carry a Done checkbox and ask a person to fix something nobody had found).
- **A step that mixes an MCP request with application tool calls hangs the response (second root cause).** After reference reads were prevented, the DAX Best Practices checks still stalled about nine times in ten, even on the healthy model agent. A stream of the failing prompt showed the model asking Microsoft Learn for DAX guidance in the same step as `run_dax` / `search_model` calls. Synthetic prompts isolated it: an approval request together with application calls hung 3 of 3 runs, the same request on its own completed 3 of 3, and every application-call-only step completed. Lower reasoning effort (published and measured) did not help. The prompt, the agent instructions and the Learn Skill now say that MCP tools (Learn search/fetch, Power BI Help) are requested only in a step of their own; the failing prompt then completed 5 of 5 times, and the six checks that had errored in the previous full run all completed on a retry with no stalls. Application tools themselves are unaffected, and MCP calls that were already approved and executed can safely appear next to application calls in later steps.
- **Model search is time-bounded.** The `search_model` tool lets the agent supply a regular expression that runs on the function's only thread, so it executes under a hard execution timeout that also interrupts catastrophic backtracking (hits found before the limit are kept).
- **A step whose call is lost.** Once a step vanished without a trace (details and evidence in [A step that vanished](#a-step-that-vanished-and-the-recovery-2026-11-02)); the cause is not established. The page now recovers such a step by itself, everything before the agent starts counts against the invocation's 195 s budget (the workspace-name lookup, which ran outside every deadline, is bounded to 15 s and only kept when it succeeds), and every step writes a heartbeat record (`step-trace`) so that a lost step shows where and when it stopped. It then happened a second time, with the agent's work finished and nothing saved ([The second vanished step](#the-second-vanished-step-and-what-the-database-showed-2026-11-02-0951-utc)): the app now keeps a finished step's verdicts when the database refuses them, answers by itself before the platform gives up, renews the session before each step and records how long the session token of each call still had.
- **Load sensitivity.** Dozens of parallel stress probes made both reviewer and fix agents stall for tens of minutes; after a quiet period normal service returned. Do not stress-test a shared project with large parallel batches.

### User sign-in, scoped selection, remediation sign-off and final approval

**Implemented.** Everything below uses the signed-in user's own Microsoft Entra token; there is no app-owner or service-principal fallback.

**Sign-in and consent.** Deployment creates an Entra single-page-app registration (`<service-principal-name>-signin`, public client, no secret, no implicit grant) whose redirect URIs are the hosting origin, its `/redirect.html` page and localhost for development. The browser signs users in with MSAL.js (authorization code + PKCE; tokens kept only in MSAL's `sessionStorage` cache). Scopes are requested incrementally:

| When | Delegated Power BI scopes | Why |
|---|---|---|
| Sign-in | `Workspace.Read.All`, `Item.Read.All`, `SemanticModel.ReadWrite.All`, `Dataset.Read.All` | List workspaces/models, read the model definition (Fabric's Get Definition requires read **and** write permission; the app only reads) and run read-only DAX. |
| A Data Agent is selected, or the check for report-level measures (`i14`) runs | `Item.ReadWrite.All` | Fabric requires item read/write to export a definition (the Data Agent's, and those of the workspace's reports); the app only reads. |
| The user starts the approval request | `Dataset.ReadWrite.All` | Only for the optional settings request. |

**One sign-in, not two.** Opening the app in Fabric already signs you in to Rayfin, and that session is the identity the app trusts. It cannot be used to read Power BI *as you*: the Rayfin session is an opaque, Rayfin-issued token; functions only receive the *app's* tokens in `ctx.Tokens` (Rayfin documents function connections as running as the app identity, the owner of the Fabric app item, and its own tests list "function reads as the caller" as not supported); the Fabric host passes the app only a single-use handoff code, never your Fabric token; and the platform's delegated `fabric-semanticmodel` connector is bound to one model fixed in `rayfin.yml`. The pattern Microsoft's own Rayfin examples use to call Fabric as the signed-in user is the one used here: an Entra single-page-app registration with delegated Power BI scopes, MSAL in the browser, the Rayfin session's e-mail as the `login_hint`, a silent attempt first, a full-page redirect (never a pop-up, which the Fabric frame blocks) as the fallback, and tenant-wide admin consent granted once. The app therefore needs a Microsoft Entra token for you, and it obtains it with no button, window or account chooser:

1. The Fabric account's e-mail (from the Rayfin session) is handed to MSAL as the `login_hint`.
2. The app asks Microsoft for a token with a hidden request (`ssoSilent`, `prompt=none`). With an existing Microsoft session in the browser and the consent given, this finishes in about a second: nothing is shown and your workspaces are listed straight away.
3. If Microsoft cannot answer silently and the app is the page of its own tab, the whole page is sent to Microsoft and back (`acquireTokenRedirect`, with the app's own page as the redirect URI). With your session and the consent in place Microsoft returns it signed in within a second or two and the page starts again; the first time, without a tenant-wide consent, you see Microsoft's *Permissions requested* page there. A page that came back without being signed in is not sent away again for five minutes, so a refusal can never become a loop; the reason is shown with **Try again**. A token request that needs Microsoft again later (for example the session ended) does the same.
4. Inside the Fabric portal frame Microsoft cannot show a page, so no redirect is attempted there. If the hidden request cannot finish (nobody has consented yet, or the browser blocks third-party cookies) the page says so and links to the app in its own tab; one visit to that tab, with the consent given, makes the frame silent afterwards.
5. A Microsoft account cached in the tab is reused only for the same Fabric user (the e-mail it was signed in for is kept in `sessionStorage` next to MSAL's cache); if another person signs in to Fabric in that tab, the cached tokens are discarded first. There is no separate sign-out: the identity is the Fabric one.

**Consent.** The one thing the app cannot do for itself is approve its own permissions. Until someone does, Microsoft cannot answer silently (on 2026-11-01 the sign-in app had no permission grant), and Microsoft's *Permissions requested* screen appears the first time. It was seen live: it lists *View all workspaces*, *Make API calls that require read permissions on all Fabric items*, *Read and write semantic models*, *View all datasets*, *View your basic profile* and *Maintain access to data you have given it access to*. Each user can approve once. A tenant administrator can tick **Consent on behalf of your organisation** on that screen (it covers the four sign-in scopes being requested), or open the admin-consent URL the deployment prints, or run `az ad app permission admin-consent --id <sign-in client id>`; the last two cover all six declared scopes, including the two write-capable ones that are otherwise only requested when a Data Agent is selected, the report-measure check runs or an approval is recorded. After a tenant-wide approval nobody in the tenant is asked anything: the sign-in finishes in the background. Deployment can do it for you, but only when you ask: add `--grant-admin-consent` to `scripts\deploy-foundry.mjs` (needs a Global Administrator, Privileged Role Administrator or Cloud Application Administrator). It creates one tenant-wide delegated grant from the sign-in app to the Power BI service for the six scopes, is idempotent, and never narrows an existing grant. Without the flag the script grants nothing; it only reads whether a tenant-wide grant already covers every scope, and says so in its summary (a caller who may not read grants gets the neutral "no admin consent" note, never a failure). For this deployment the grant was created on 2026-11-01 and the silent sign-in was then verified live (see the [validation evidence](#consent-granted-silent-sign-in-and-the-redesigned-interface-verified-live-2026-11-01)).

Each function validates the token's audience, tenant, client id (must be this sign-in app), expiry and that it is a delegated user token, then forwards it only to Fabric/Power BI. The token is not stored, logged or returned. (Signature verification is left to Fabric/Power BI, which enforce the user's permissions; the app's checks stop tokens issued to other apps being used here.) A review is bound to the Microsoft account that loaded it and cannot continue under another identity.

**Pickers.** The app always opens on the pickers; nothing is preloaded. As soon as the Microsoft token is available (normally with no click) the user's workspaces load automatically in a searchable, keyboard-friendly list that shows only the workspaces visible to that user. The user then picks a semantic model and optionally a Data Agent (default **None**; its workspace defaults to the model's). Lists come from Fabric with the user's token, paginated up to 1,000 entries per list with a visible "truncated" notice. Changing a workspace clears dependent selections. If Fabric cannot read the chosen model because the capacity behind its workspace is paused, the app says so in plain words (resume the capacity or choose another model) instead of showing Fabric's raw error, and that message goes away as soon as another choice is made. The search boxes switch browser autofill off, so a browser never offers saved personal data there.

**Resuming.** The server offers the account's latest review only when it can be continued: it finished loading (not `preparing` or `error`) and it recorded the Microsoft account that started it. A review saved before per-user sign-in has no recorded account, so it is never offered. An offered review appears as **Last review: &lt;model&gt; · started &lt;date&gt; [Resume last review]** under the pickers; it is only loaded when the user chooses it, and loading another model drops the offer.

**Remediation sign-off.** Items whose latest finding is `warn` or `fail` (or `manual`, in a review saved before manual checks were removed) get a **Done** checkbox, stored per user, run and item. A tick is the user's own confirmation, never evidence: if the latest automated result is still `warn`/`fail` the item is flagged **not re-verified**. Items with `error` must be re-run first. Ticks, progress and the approval trail are included in the exported report.

**Final approval.** The panel unlocks only when every in-scope check has a real result, none is an execution `error`, and every actionable item is marked Done. Two settings are handled separately and each needs an explicit confirmation that is recorded (actor, time, model fingerprint) in an append-only audit table:

- **Approved for Copilot** — Power BI documents this only as a portal setting (Settings → Approved for Copilot). There is no public API for it, so the app links to the model's settings and records a **manual attestation** ("Confirmed manually by …").
- **Copilot and Microsoft's MCP tools** (read-permission users may use Copilot, the Data Agent and Microsoft MCP tools on the model) — the app can ask Power BI to enable it with the same request the portal toggle sends. This is an **undocumented, experimental** endpoint. Live test on a temporary dataset created in the app's own workspace (and deleted afterwards): the request flow was accepted (HTTP 204), but Power BI offers no read-back (the metadata `featureSwitches` value did not change), so the app reports **"Requested via API – verify in the model settings"**, never "verified". If Power BI rejects the request the app records `failed` and points to the manual steps. It was never run against a customer model.

The setting is documented in [Use Copilot with semantic models](https://learn.microsoft.com/power-bi/create-reports/copilot-semantic-models#control-copilot-access-for-semantic-models): users with write permission control whether read-only users can use Copilot; the default allows them.

**What the sign-off and audit data do and do not prove.** Before recording an attestation or sending an approval request, the function asks Power BI to read the model with the user's token. A forged, expired or revoked token fails there, and a user who lost access cannot record an approval. The run-to-account binding (`run-identity`) is a consistency check that stops a review from silently continuing under another account; it is **not** an authorization boundary. Sign-offs, findings and the run record are rows the signed-in user owns and could edit through the app's data API. Approval rows are declared create-and-read only in the data model, so the app's data API offers no update or delete on them (deployment accepted that configuration; it was not exercised with a signed-in session). Neither the ticks nor the audit rows replace the real control: Power BI itself decides whether a person may change a model's settings, and the actual setting must still be confirmed in the model's settings page.

**Not verified in this work:** the full-page redirect sign-in at the top level of the app's own tab (see [Not verified](#not-verified)); that the hosted Power BI MCP accepts the granular delegated scopes for DAX (read-only DAX was verified with a broader Azure CLI `user_impersonation` token); that Power BI accepts the approval request with a granular SPA token; and whether the Rayfin platform itself logs function arguments (the app never does).

### Prompt, reasoning and cost optimization gate

The portal's full **Agent Optimizer** currently supports ordinary prompt agents **without** the Microsoft Copilot harness. Do not remove the requested harness to enable that wizard. The text-only **Prompt Optimizer** is a separate capability; its suggestions still require review and evaluation, and it does not tune tools, reasoning effort or memory automatically.

No optimized prompt or explicit reasoning-effort winner has been promoted. With the native baseline now measurable (see [Validation evidence](#validation-evidence-2026-10-31)), the next step is to compare each role on the same fixtures, preserving correct verdicts, exact question cases, source isolation, citations and copy-only patch validity. Measure completion within the step budget, tool calls and token use; a shorter prompt or lower effort alone is not proof of improvement. Summarization is a candidate for lower effort; DAX validation and TMDL fixes must retain correctness before cost reductions.

**What was tested.** A per-request `reasoning` value is rejected on an agent endpoint ("Not allowed when agent is specified"); effort can only be set in the published agent definition, which accepts it. While investigating the stalls, `low` was published to the model reviewer as a diagnostic: it did not remove the hangs (0 of 4 completions on a prompt that otherwise stalled every time) and was reverted. The stalls had other causes (see [Reliability](#reliability-of-the-preview-harness)). This is a diagnostic result about hangs, not an evaluation of review quality, so no effort setting is promoted.

The supported `prompt_optimize` MCP operation is not exposed in the current authoring session. No unsupported optimization job was submitted, no runtime was converted, and no manually rewritten prompt is represented as a Foundry-optimized result. Memory remains caller/run/model-scoped application state rather than an unsupported shared memory store.

## Prerequisites

- Node.js **24 LTS**, Git, Azure CLI, and access to the Rayfin preview packages. The app pins Rayfin **1.36.2**. Registry credentials belong in your own credential store/configuration, never in the repository.
- Azure Developer CLI (**azd 1.37+**) with current `microsoft.foundry` extensions and `azure.ai.agents` **1.0.0-beta.23+**. Use an authenticated azd profile for the same intended tenant/project. Older CLIs/extensions may silently omit the harness; deployment verifies the published definitions and fails rather than accepting that result.
- An Azure subscription with permission to deploy resource groups, Foundry resources/models and role assignments, plus permission to create an Entra app registration and service principal.
- Model availability and sufficient quota in the chosen region. Defaults are `gpt-5.4`, version `2026-03-05`, GlobalStandard, Sweden Central, **500 thousand tokens/minute**. Availability and quota vary by subscription.
- A Fabric capacity and permission to create/use the target workspace and AppBackend. Keep the capacity running while the app is in use.
- For **each user** who runs a review: **Read + Write** on the semantic model (Fabric's Get Definition requires it) and the permissions the hosted Power BI MCP needs to query it. An administrator must enable **Users can use the Power BI Model Context Protocol server endpoint**.
- If an existing Data Agent is selected, the same user also needs Read + Write on it.
- The deployer needs permission to create the Entra **sign-in app registration**. If your tenant does not allow users to consent to apps on their own, a tenant administrator must approve its delegated permissions once (the deployment prints the admin-consent URL).

The automation assumes the Azure CLI account can access the intended Azure subscription and Fabric tenant. It does not silently grant source workspace access, change tenant settings, obtain administrator consent, or disable authentication. Resolve these prerequisites with the appropriate administrator first.

## Deploy

Check out the Foundry branch and install its workspace dependencies:

```powershell
git checkout feat/rayfin-foundry
Set-Location rayfin-app
npm ci
Set-Location ..
az login
azd auth login
azd extension install microsoft.foundry
```

Preview Azure changes without creating anything:

```powershell
node scripts\deploy-foundry.mjs --subscription <subscription-id> --what-if
```

The preview creates **no** Entra application, client secret, Azure resource or Fabric item. When the service principal does not exist yet, its future app role assignment cannot be previewed with a real principal ID.

Deploy into an existing, approved Fabric workspace:

```powershell
node scripts\deploy-foundry.mjs --subscription <subscription-id> --workspace-id <fabric-workspace-id> --use-azure-cli-token
```

Or explicitly request a workspace on your existing capacity:

```powershell
node scripts\deploy-foundry.mjs --subscription <subscription-id> --capacity-id <fabric-capacity-id> --workspace-name "Semantic Model Checklist" --use-azure-cli-token
```

Use your own IDs. Do not copy the development operator's tenant, account, subscription or workspace. `--use-azure-cli-token` authenticates the **deployment CLI** with your current Azure CLI sign-in; it does not install an application-wide user token or change browser sign-in.

The script performs these steps:

1. Creates/reuses a dedicated Entra service principal and saves its deployment state privately.
2. Deploys [`infra/main.bicep`](../infra/main.bicep): resource group, Entra-only Foundry account, project, GPT deployment and role assignments.
3. Initializes the native azd environment against those resources, registers/versions all nine Skill packages, creates/reuses the authenticated Power BI MCP connection, attaches public Learn MCP to the three reviewers, and deploys five new Copilot-harness agents. Unchanged Skill packages retain their recorded immutable versions; each agent deployment creates an immutable agent version. Any earlier ordinary prompt agents in the project are left untouched.
4. Resolves/creates the Fabric workspace, previews Rayfin operations, then deploys its database schema, protected UI, authentication and functions.
5. Creates/updates the Entra **sign-in app registration** (single-page app, public client; delegated Power BI scopes resolved from your tenant; redirect URIs from the real hosting origin). No secret, implicit grant or consent grant is created; the script prints the optional admin-consent URL.
6. Sets the `FOUNDRY_*` secrets and `USER_AUTH_CLIENT_ID` (the sign-in app's client id, not a secret) through CLI standard input, without printing values, and emits the Fabric portal link.

Per-environment state lives under `infra/.deployment/<environment>/state.json` and is git-ignored. **It contains the client secret**, along with native package hashes/version pins and published-agent details. Restrict its filesystem access and retain it securely for redeployments. Never commit, attach or share it. The nested azd `.azure/` environment and Rayfin deployment state are also ignored.

Useful deployment options:

| Option | Purpose |
|---|---|
| `--environment <name>` | Separate deployment state and Azure resource names; 3-20 lowercase letters/digits. Use a separate target workspace for a separate environment. |
| `--location`, `--model`, `--model-version`, `--model-capacity` | Select a supported deployment and quota allocation. |
| `--skip-azure` | Reuse recorded Azure resources; update agents and Rayfin. |
| `--skip-agents` | Leave existing agent definitions unchanged. |
| `--skip-rayfin` | Update the Azure/agent backend without redeploying the app (the sign-in registration is skipped too, because its redirect URI needs the hosting origin). |
| `--skip-signin` | Do not create/update the Entra sign-in app registration (the app then cannot sign users in until it is configured). |
| `--azd-path <executable>` | Use a compatible isolated CLI without changing a shared/global installation. |

For code-only app updates, pass the same subscription and workspace with `--skip-azure --skip-agents`. For agent changes, leave `--skip-agents` off. A recorded environment cannot be silently reused with a different subscription.

For native-agent-only updates after the Azure phase:

```powershell
node scripts\deploy-native-foundry.mjs --environment <environment>
node scripts\deploy-native-foundry.mjs --environment <environment> --agent model --skip-skills
```

`--agent` accepts one role key or exact native agent name. `--skip-skills` reuses registered versions; it does not mark changed source packages as uploaded. `--render-only` regenerates local declarations from resolved private version pins without cloud writes, and refuses unresolved versions. Package validation rejects missing/out-of-package references and symlinks before upload.

Changing instructions, a Skill or the agent definition requires republishing: a changed Skill package is re-registered as a new immutable version and every agent must be republished to pin it. Agents are published as new versions of the same agent name; the deployment script never deletes an agent, Skill, connection or resource, and it refuses to publish a definition with any harness built-in enabled.

The earlier ordinary-prompt `smc-*` agents are not used by this edition and are not required. Do not attempt to convert a harness agent in place or to mix the old response protocol with native agent names.

Verify the deployment from `rayfin-app` using `npx rayfin up status --json` with your normal Rayfin login. Management health alone does not prove model access; complete the browser checks below.

## Use the app

1. Open the **hosting URL emitted by deployment** (or **Open** the app in Fabric) and sign in to the Rayfin app. Inside the Fabric portal frame Microsoft cannot show a page, so until the tenant has consented (see [Consent](#user-sign-in-scoped-selection-remediation-sign-off-and-final-approval)) the app may ask you to open it in its own tab; after a tenant-wide consent the frame signs you in by itself.
2. Wait for **Microsoft Foundry agents ready**, the configured model deployment, and five agents.
3. The app signs you in to Microsoft with the Fabric account you are already using and lists your workspaces; there is nothing to type or choose, and no sign-in button. In its own tab the page may go to Microsoft and straight back; the first time (until the tenant has consented) you approve the permission request there. Choose a **workspace**, then a **semantic model** (use the search boxes), and optionally a **Data Agent** (default *No Data Agent*; its workspace defaults to the model's). You only see what your own account can see. Select **Load model**. To carry on with an earlier review, use **Resume last review** under the pickers instead.
4. Run one row, a selection, a section, or **Run full checklist**. Without a Data Agent, there are **57 applicable checks**; the two Data-Agent-only sections are excluded.
5. Open findings for **What to do** and technical evidence. **Open full report** offers HTML and Markdown downloads, now including the remediation and approval trail.
6. On supported findings, **Preview fix** generates a diff on a copy. Download the patch and model-copy ZIP for independent review. **Nothing is applied to the live model.**
7. After you act on a finding in the model, tick its **Done** box. Items still reporting a warning/failure are marked *not re-verified – re-run to confirm*; use **Re-run** to verify.
8. When every check has a result and every flagged item is Done, **Final approval – Copilot readiness** unlocks. Acknowledge any not-re-verified items, then confirm each setting separately: **Approved for Copilot** (open the model settings, tick the box, then select *I enabled this setting*) and **Copilot and Microsoft's MCP tools** (experimental *Apply automatically*, or the manual route). The app never reports either setting as verified, because Power BI offers no read-back.

> The screenshots below were captured from the built UI with **sample data and a fake sign-in** (no customer model, no live Microsoft or Foundry call). They show the layout, not a live deployment; the live checks are in the [validation evidence](#browser-driven-end-to-end-run-in-the-apps-own-tab-2026-11-01-latest).

**The interface.** The page header says what the app does and whether the Foundry agents behind it are ready (agent count and model). A four-step rail (*Choose a model → Run the checks → Fix and sign off → Approve for Copilot*) shows where you are and each step's own progress, for example *57 of 57 assessed* or *9 of 28 done*. The pickers are three panes: a searchable list of your workspaces, a searchable list of the chosen workspace's semantic models, and the optional Data Agent. The lists are keyboard-friendly (arrow keys, Home/End and Page Up/Down move; Enter or Space chooses) and are disabled while a run is in flight. Below them, a segmented bar shows the verdict mix (pass, warn, fail, n/a, error; plus manual for a review saved before manual checks were removed) with counters, and every check row carries a colored rail and a status badge; critical checks are marked. Opening a finding shows *Why this matters*, *What to do* and the evidence in a side drawer. The final approval card sits at the end and unlocks only when its conditions are met.

![Workspace, semantic model and Data Agent pickers](img/rayfin-01-pickers.png)

![Results with the verdict bar and the Done sign-off](img/rayfin-02-results-and-signoff.png)

![Final approval panel](img/rayfin-03-final-approval.png)

![Confirmation before recording an approval](img/rayfin-04-approval-confirm.png)

The app runs each step within Fabric's 250-second function ceiling: cheap checks together (at most three), each check that runs live DAX queries on its own. Reviewer/fix-agent budgets are 190 seconds, leaving time for database work. Any item of a shared step that did not finish is automatically retried once by itself with a fresh budget, and **Retry failed checks** runs failed items one at a time. A stalled agent response is cancelled after 55 seconds and restarted for the unfinished items, and near the end of a step the agent is told to record what it has (see the reliability notes). Full reviews take many steps (expect about 30 to 60 minutes for all 57 checks, longer on a large model), and token throttling or a cold MCP connection can extend the overall time. A long review needs the browser tab open: each call silently renews your Microsoft token, and **Resume remaining checks** continues after a closed tab.

Summaries and fix proposals use the saved review/snapshot and do not request a live Fabric resource token. A fix agent cannot run live DAX or write to the source; only model preparation, review execution and the optional approval request use your Microsoft token.

Question preparation (`i70`) runs first and saves the exact questions and DAX. Checks `i71`-`i75` reuse that set instead of inventing new questions. Regenerating it invalidates dependent findings, which must be rerun.

### Results and recovery

- `pass`, `warn`, `fail` and `not_applicable` are the assessments an agent can record about the model or checklist requirement. `manual` no longer exists for new reviews (older saved reviews may still contain it).
- `error` means the execution did not finish. It is **not** counted as a completed assessment, and an executive summary cannot claim completion while errors remain.
- **Resume remaining checks** skips successful saved assessments. **Retry failed checks** targets execution errors.
- **Stop after current batch** preserves completed findings. **Generate summary** retries only the summary if the checks completed but summary generation failed.
- Reloading the app starts on the pickers again. Choose **Resume last review** to restore the signed-in user's saved review. **Reload app** also retries initialization/health failures and keeps a review that is already open. Changing a model or Data Agent URL disables execution until **Load model** is used again.
- If the Fabric session ends while checks are running, the page says "Your Fabric session ended, so the app could not continue", keeps everything already saved, and offers **Reconnect and resume**. That reloads the page, which signs you in again (silently inside Fabric; with one sign-in in the app's own tab), restores the review and carries on with the checks it had not finished. It only applies to the review that was running, within 15 minutes, and only once.
- If the server never answers a step (the page waits 245 s and the call ends with "Request timed out after 245000ms", or the connection drops), the page does not give up on the review. The server may have saved some of that step's checks, so the page waits 15 s (a slow step then finishes or is stopped), reads what was saved, and repeats only the checks that are still missing, one check per step and once. Only when a repeated check is lost again does the run stop, with "… The server did not answer for i67, even when it ran on its own. Everything checked so far is saved …" and the **Resume remaining checks** button: no reload is needed. An answer from the app itself (a refused access, a Foundry error) is never repeated this way. A step that is stuck now answers by itself after 230 s ("The step did not finish in time (…last stages…)"), before the page's 245 s and the platform's 250 s, and the page treats that answer the same way.
- A step runs with the Rayfin session of the moment it was called, and the server cannot renew it. The page therefore renews its session before every step when it would end within five minutes (the library only refreshes at expiry). If the database still refuses a finished step's results (an ended session, a service that did not answer), the step hands the verdicts back, **signed by the server**, instead of losing them: the page saves them with one more call (`saveReviewFindings`, which accepts only verdicts this server sealed for this run and this user) and the checks are not run again. If that fails as well, the run stops with "i02, i03 finished, but their results could not be saved. …" and everything checked before stays saved.
- A verdict that ends with "Concluded under time pressure" was recorded after the agent was asked to wrap up because the step was nearly out of time. It is the agent's best-supported answer from what it had gathered; run that check on its own (**Run selected**) for a fuller pass.

Every checklist item is executed by an agent, with the application's tools and the evidence it supplies; nothing is left for a person to verify (see [Every check is run by an agent](#every-check-is-run-by-an-agent) for how the former process items work and what stays out of reach). Analyzer procedures have the coverage boundaries described above; registration alone does not execute the upstream notebooks.

## Troubleshooting

| Symptom | Action |
|---|---|
| "Microsoft sign-in is not configured for this deployment" | The `USER_AUTH_CLIENT_ID` secret or the sign-in app registration is missing. Redeploy without `--skip-signin` (and without `--skip-rayfin`). |
| Sign-in asks for consent / fails with AADSTS65001, AADSTS65004, AADSTS90094 or AADSTS90095 | Your tenant needs consent for the sign-in app's delegated Power BI permissions. Approve on the Microsoft page the app sends you to (inside Fabric, open the app in its own tab first), or have a tenant administrator approve once (tick **Consent on behalf of your organisation**, use the admin-consent URL the deployment printed, or rerun the deployment with `--grant-admin-consent`). |
| Inside Fabric the page says Microsoft needs a one-time approval that cannot be shown inside Fabric | Expected until the sign-in app has been approved (see Consent), or when the browser blocks third-party cookies for the hidden request. Open the app in its own tab once; after a tenant-wide consent it should not appear in a normal browser window. |
| The page keeps asking you to try again, or says "did not finish" | Microsoft sent the page back without signing you in. The page waits five minutes before it tries on its own again; **Try again** does so now. Check that the sign-in app lists the current hosting origin as a redirect URI (AADSTS50011) and that the browser allows site storage for the app. |
| Sign-in fails with AADSTS50011 | The redirect URI is not registered: rerun the deployment so the sign-in app lists the current hosting origin and `/redirect.html`. |
| "Sign in again" from a function | The Microsoft token expired or was issued to another app/tenant. Use **Sign in again**: the page goes to Microsoft and comes back. |
| "started before per-user sign-in" / "different Microsoft account" | A review is bound to the account that loaded it. Load the model again (or sign in with the original account). A review saved before per-user sign-in is no longer offered for resuming. |
| Workspace/model not listed, or "does not have access" | Fabric filters lists to your own permissions. Ask for access; loading also needs Read + Write on the model. |
| Foundry credentials/model/agents not ready | Inspect the named configuration error, Azure AI User assignment and deployed `FOUNDRY_*` secrets. Rerun the appropriate deployment phase. Never paste secrets into chat or logs. |
| "The agent stopped responding" / checks end as `error` | The preview harness stalled or lost tool-call ids more often than the restarts could absorb. Use **Retry failed checks**; completed findings stay saved. Avoid running large parallel stress tests against the same project, and do not edit agent instructions or prompts to make agents read Skill files or request MCP tools in the same step as application tools: the preview harness hangs on both (see [Reliability](#reliability-of-the-preview-harness)). |
| Loading a model fails with "Premium capacity connection health…", or the app is unreachable | The Fabric capacity that hosts the workspace is paused (state **Inactive**). Resume it in the Azure portal or Fabric admin portal and retry. The app and the source model are both unavailable while it is paused. |
| Foundry shows only function tools on an old agent | Open the `smc-native-*` agent. Verify its Microsoft Copilot harness, top-level pinned Skills and the project's nine Skill resources. The earlier ordinary-prompt agents are not used by this edition. |
| Native MCP model operation denied | Expected under the current identity policy: use the app's read-only bridge. Direct native model access needs separate approval; do not broaden permissions as a workaround. |
| Harness/Skill definition rejected by azd | Check azd and extension versions, the active `<environment>-native` environment, exact pinned Skill versions and the published definition. Do not fall back to ordinary prompt agents. |
| Model definition denied | Verify the selected model, your Read + Write access and its workspace role. System-generated usage metrics models are not supported. |
| Verified answers or AI instructions reported as not configured, although you set them up | The app reads what Fabric returns for the **model**: Q&A must be on (`qnaEnabled`) and the settings must be saved on the model, not only in a report. The finding's evidence names the `Copilot/` parts that were found. If Fabric's definition lacks a part you created, the finding is wrong for that model: tell the maintainers (see [Not verified](#not-verified)). |
| MCP connection/query denied | Check the tenant MCP setting, source capacity and your access. The adapter refuses a connection that resolves to another model GUID. If only DAX fails for a signed-in user, the delegated scopes in `BASE_SCOPES` may need adjusting for the hosted MCP (unverified; see the guide). |
| Approval request fails or Power BI rejects it | The request needs write access to the model and consent to `Dataset.ReadWrite.All`; the endpoint is undocumented and may change. Use the manual steps and attest them. |
| Rate limit / timeout | Wait for quota recovery and use **Retry failed checks**. Completed findings stay saved. |
| "Request timed out after 245000ms", or "The step did not finish in time (…)" | The server did not answer a step in time. A step normally ends within about 3.5 minutes, so something was lost on the way (the connection, the function host, or a database call that never came back). When the function itself is still alive it now answers after 230 s with "The step did not finish in time" and the last stages it reached; the page treats both texts alike. The page reads what was saved and repeats the missing checks once on its own (see [Results and recovery](#results-and-recovery)), so you only see this text when the repeat is lost too; **Resume remaining checks** then carries on. Each step leaves a small trace for support: `SELECT part, content FROM AgentArtifacts WHERE referenceId = '<run id>' AND name = 'step-trace' ORDER BY part` returns its items, the last stages it reached (including `session token: Ns left of Ns`, how long the call's session still had when the step began), `lastBeatAt`, which the step refreshes every 10 s while it lives, and `writesFailed` / `lastWriteFailure` when its own writes were refused. `state: running` with an old `lastBeatAt` means the step stopped without finishing; `finished` means it ended (`answered`, or `failed:` with the reason) and only the answer was lost; `saved by the page` means the step finished but its database writes were refused, and the page saved its verdicts afterwards (the record then holds what the step knew, including `saveError`). |
| "… finished, but their results could not be saved" | The checks ran, but neither the step nor the page could write their results (an ended session, or a database that did not answer twice). Everything checked before is saved. Use **Resume remaining checks** (or **Reconnect and resume** when the text says the session ended): those checks are run again. |
| "Your Fabric session ended, so the app could not continue" | The Rayfin session was rejected (the client library reports it as "HTTP Error 401"). Everything already checked is saved. Choose **Reconnect and resume**: the page reloads, signs you in again and carries on with the unfinished checks. If it happens again within minutes, close other tabs of the app in the same browser profile (they share one stored session) and tell the maintainers: the cause is not established (see the validation notes). |
| A finding ends with "Concluded under time pressure" | The step was nearly out of time, so the agent was asked to record what it had. Re-run that check on its own with **Run selected**. |
| Browser returns to the Rayfin sign-in | Reauthenticate in the app. Do not disable protected hosting or reuse another person's credentials. |
| A CLI/Node SDK test cannot exchange its Entra token | Direct external exchange requires a delegated Power BI/Fabric token with `Item.Execute.All`. A default Azure CLI `user_impersonation` token is not sufficient. Use the normal browser flow or an appropriately consented test client; do not broaden permissions merely to bypass the gate. |
| `MissingInput` for a context argument | Keep literal `RayfinContext<...>` annotations on registered handlers; regenerate the contract using the supported dev host. |
| Missing bundled checklist/skill file | Rebuild through the provided functions build command; resources must be embedded, not read from a deployment-specific source path. |

Client secrets expire. Renew the Foundry application credential through your approved identity-management process, update the Rayfin secret with the CLI's masked input, and keep the private automation state consistent. Revoking source access or sharing the app is a separate administrator decision.

## Developer validation

From `rayfin-app`, run serially:

```powershell
npm run typecheck
npm run build
npm run lint
npm test
npm run validate:functions
```

`npm test` includes frontend **and** functions tests. `packages/functions/src/types.ts` is the contract the frontend is typed against: `npm run validate:functions` fails if it drifts from the registered functions. The supported `rayfin dev functions apply` host regenerates it; for the user-scoped functions it was edited by hand to match the registrations and verified only by that validator, because the development host could not be run in the authoring environment.

From the repository root, `npm test` also covers shared/local behavior and deployment preview safety. A direct Foundry-engine harness can exercise a few items or the full model checklist with the deploying user's own Azure CLI identity:

```powershell
node scripts\run-foundry.mjs "<semantic-model-url>" i09,i13
node scripts\run-foundry.mjs "<semantic-model-url>" all --summary --report-dir "<private-report-folder>"
node scripts\run-foundry.mjs "<semantic-model-url>" i02,i03,i07 --foundry-service-principal
```

The harness uses the same compiled engine, native agents, registered Skills and hosted MCP adapter. By default Foundry and Fabric calls use the deploying user's Azure CLI identity. `--foundry-service-principal` instead tests Foundry with the actual application identity from private deployment state; Fabric access still uses the operator's Azure CLI identity. It verifies source-definition fingerprints before/after and can export reports, but **does not validate Rayfin authentication, owner-token bindings, database persistence or browser behavior**.

Before calling a deployment end-to-end verified, test in the actual app: sign-in, model load, all applicable checks, matching counters/rows, reload persistence, executive summary, both report formats, and a real copy-only patch/ZIP. Verify the source definition is unchanged. Record permission/sign-in blockers rather than claiming that mocks or a management health check prove this flow.

## Validation evidence (2026-10-31)

Measured on the deployment described in this guide, against one sample semantic model (13 tables, 29 measures). Treat the numbers as results from a preview platform whose behavior changed several times during this work, not as guarantees.

### Automated tests

- **Frontend 260, functions 168, shared/deployment 56 tests pass** (after the hand-back of verdicts and the session renewal described in [The second vanished step](#the-second-vanished-step-and-what-the-database-showed-2026-11-02-0951-utc); 246, 152 and 56 after the lost-step recovery, 237, 142 and 56 before it, and 235, 116 and 55 before the removal of manual checks). Type checking, production build, lint and the function-contract validator also pass. They cover user-token validation, the silent Microsoft sign-in with the Fabric account as hint (including the full-page redirect fallback, its loop guard, the frame behavior, cross-user protection and blocked storage, and that the sign-in area claims neither "not configured" nor offers a button while the app is still reading its configuration), the pickers (including their keyboard behavior and the plain-language paused-capacity message), resuming, sign-off, the approval gate and its audit rows, one warning sign per critical check in both report formats, native conversation handling and restart logic, the status line, the final-window refusal and the time-limit note, step planning for heavy checks, losing and restoring a session, the time-bounded model search, agent/Skill definition checks (no harness built-in enabled, Learn policy in sync) and the deployment script's safety checks (including the tenant-wide consent grant and its read-only detection), and the reading of the Prep for AI parts (fixtures in the real layout, renamed objects, malformed or missing parts, the digest size limits, the instruction text framed as data, and which findings may be marked fixable), the refusal of a `manual` verdict, the report-level measure scan and the Data Agent digest (including how both reach the agent through the review function), the Git connection and findings evidence, and the time-limit rule for a verdict with no evidence behind it.

### Sign-in and resume update (2026-11-01)

Why a second sign-in was shown and a model was already loaded, and what changed:

- **Second sign-in.** The Rayfin session cannot read Power BI as the user (see [One sign-in, not two](#user-sign-in-scoped-selection-remediation-sign-off-and-final-approval)), and the app's own Microsoft sign-in only asked for a click and an account every time, with no silent attempt. It now reuses the Fabric account's e-mail as the login hint and signs in silently.
- **Why it still asks once.** Microsoft Graph listed **no permission grant** for the sign-in app, so Microsoft could never answer silently: the first sign-in needs a consent (per user, or once for the tenant).
- **Preloaded model.** The page restored the account's latest saved review on every start. That review (`ManufacturingOps`) had been loaded before per-user sign-in and recorded no account, so it could not even be continued. The app now starts on the pickers, and only offers a review that can be continued as **Resume last review**.

Live checks on the redeployed app in Edge (standalone hosting URL, signed in to Fabric as the test administrator):

- The page opened with no model loaded, the checklist showed "Not run", and no review was offered (the old one has no recorded account).
- It tried to sign in silently, ended without an error message, and showed a single button, **Continue as &lt;the Fabric account's e-mail&gt;**, with the explanation that Microsoft needs one confirmation.
- Selecting it opened the Microsoft window directly on the *Permissions requested* screen for the sign-in app with that account already chosen (no account chooser, no password). The consent was **not** approved and no permission was granted.

### Automatic redirect sign-in (2026-11-01, later)

The button above was the remaining second sign-in, so the flow was reworked to follow the pattern Microsoft's own Rayfin examples use for calling Fabric as the signed-in user (an Entra SPA registration with delegated scopes, MSAL in the browser, the Rayfin e-mail as `login_hint`, silent first, full-page redirect as the fallback, tenant admin consent granted once). What was established, and from what:

- **No platform-provided user token exists.** Rayfin documents function connections (`ctx.Tokens`) as running as the app identity and its own end-to-end test matrix lists "function reads as the caller" as not supported for GA; current tooling rejects `services.functions.auth.type: delegated`; the Fabric host gives the app only a single-use handoff code and never the Fabric token; and connectors are bound to one item fixed in `rayfin.yml`. A Microsoft example app that lists workspaces as the user (Fabric Control Plane) uses exactly the MSAL pattern above and states that it needs admin consent.
- **What changed in the app.** No sign-in button, no pop-up, no relay page and no sign-out in the normal path. Silent first; at the top level of a tab, a full-page redirect that Microsoft completes by itself once a session and a consent exist; inside the Fabric frame, where Microsoft cannot show a page, a link to the app's own tab. A page that comes back without being signed in is not redirected again for five minutes.
- **Verified live (Edge, Fabric portal frame, build `98aacc4`, signed in to Fabric as the test administrator, consent not granted).** The app loaded with the five Foundry agents ready and showed no **Continue as** button, no pop-up button and no **Sign out**. It showed only "Microsoft needs a one-time approval that cannot be shown inside Fabric. Open the app in its own tab to finish; after that it signs in by itself." with the link.
- **Not verified at that point (done later the same day; see the next section).** Everything after the consent: silent sign-in in the frame, the top-level redirect completing, and the pickers listing the user's workspaces automatically. Granting the consent is a tenant-wide permission grant that needs the tenant administrator's approval, so it had not been done. To do it: `node scripts\deploy-foundry.mjs --subscription <id> --workspace-id <id> --skip-azure --skip-agents --use-azure-cli-token --grant-admin-consent`, or open the admin-consent URL the deployment prints.
- **Separate from this app.** Opening the hosting URL directly (not through the Fabric portal) first shows Fabric's own **Sign in required** page, because static hosting is `assetAccess: protected`. That gate belongs to the platform, not to this app.

### Consent granted, silent sign-in and the redesigned interface verified live (2026-11-01)

- **Consent.** Granted with `--grant-admin-consent` as the tenant administrator ("Tenant-wide consent granted"). Read back from Microsoft Graph: one `AllPrincipals` grant from the sign-in app to the Power BI service for `Workspace.Read.All`, `Item.Read.All`, `SemanticModel.ReadWrite.All`, `Dataset.Read.All`, `Item.ReadWrite.All` and `Dataset.ReadWrite.All`. A rerun of the deployment now reports "Tenant-wide consent is already in place".
- **Silent sign-in (Edge, Fabric portal frame, signed in to Fabric as the test administrator).** After a reload the app showed **Signed in as System Administrator** and listed the account's **98 workspaces** by itself: no sign-in button, pop-up, account chooser or second login.
- **User-scoped pickers.** Choosing a workspace listed the semantic models that account can see in it, and the Data Agent panel reported "No Data Agents you can access in this workspace".
- **Load, run and report.** A model whose workspace was on a paused capacity failed to load. Fabric reported "Premium capacity connection health issue", which the app now words as "The Fabric capacity that hosts this model is paused or not reachable… Resume the capacity, or choose a model in a workspace on an active capacity" (confirmed live after that change), and the message went away as soon as another workspace was chosen. A model on the active capacity loaded ("Loaded: Sales Analytics", step 2 "0 of 57 assessed"). **Run full checklist** started the Foundry agents ("Foundry agent checking Semantic Model Optimization: i01, i02, i03…") and **Stop after current batch** stopped after the first batch with **3 of 57 checks assessed** and one actionable item waiting for the sign-off. **Open full report** showed the partial report: two passes and one manual item with their evidence-based headlines, and "Not run yet" for the rest. After a reload the app offered that review as **Last review: Sales Analytics · Resume last review**, so the saved run persisted.
- **Browser autofill.** Edge offered a saved personal e-mail address over the workspace search box. The search boxes now switch autofill off, and the popup did not reappear in the live app afterwards.
- **Not exercised in this run.** The other 54 checks, the Done ticks and the final approval were not run live, and the app was not opened in a browser tab of its own (the standalone URL first shows Fabric's own **Sign in required** page; signing in there is the platform's step, not the app's). The app's own tab, the complete review and the sign-off were run later the same day; see the next section.

### Browser-driven end-to-end run in the app's own tab (2026-11-01, latest)

An AI agent drove a real Edge window with the computer-use tools, as the test administrator, against the deployed app on its standalone hosting URL. The model was a throwaway four-table star schema created for the purpose in the app's own workspace, with deliberately AI-unfriendly names (`TR_AMT`, `TR_QTY`, `CustName`) and no descriptions. It was deleted afterwards, together with its saved review (findings, sign-offs and conversation logs), and the other saved reviews were left alone.

- **Sign-in.** The first visit to the standalone URL shows Fabric's own **Sign in required** page (the platform's gate; a new window of the same browser profile did not show it again). After one click and choosing the account that was already connected, the app loaded and **signed in by itself**: "Signed in as System Administrator", 98 workspaces, five Foundry agents ready. A brand-new browser window of the same profile went straight to the app, with no gate and no sign-in step of its own. This is the app's own tab, which the earlier checks had not covered.
- **Choosing a model.** Typing in the workspace search box filtered the list to one workspace, choosing it listed the model created minutes earlier, and the Data Agent panel said "No Data Agents you can access in this workspace". **Load model** read the definition with the user's access and showed "Loaded: UX-test-throwaway", step 2 "0 of 57 assessed".
- **Running the checks.** **Run section** on *Semantic Model Optimization* (15 checks): in the first batch of three, one check passed and two ended as execution errors (the cause was not inspected; the app's design expects checks that share a backend step to run out of its time together). The app re-ran each of them on its own ("Foundry agent re-checking …: i02 on its own") and both returned real findings, so the section finished with no execution error (7 pass, 4 warn, 2 fail, 1 manual, 1 not applicable) in about 15 minutes. **Resume remaining checks** then ran the other 42 in about 16 minutes: **57 of 57 assessed** (21 pass, 6 warn, 5 fail, 21 manual, 4 not applicable, 0 errors). The saved run was cross-checked read-only in the database: 57 finding rows with those same counts, an executive-summary artifact, the prepared-questions artifact and run status `complete`.
- **Findings.** Opening a finding shows a drawer with the status, the one-line result, "What to do" bullets that name the real objects (`Sales[TR_AMT]`, `Customer[CustName]`, the technical keys to hide, the missing descriptions), collapsible **Technical details** (a rule, objects and fix table) and **Preview fix** (not run in this pass).
- **Sign-off.** Ticking **Done** on the seven actionable items of the first section updated "Remediation: n of 7", the step rail ("n of 7 done") and the approval panel immediately. The six warn and fail items showed **Not re-verified – re-run to confirm** (the tick is the person's statement while the automated result still reports a problem); the manual item did not. After a full page reload and **Resume last review** the progress was still "7 of 7 done" (saved per run and account).
- **Report.** **Open full report** opened the full-page report: status chips, "Partial review: 15 of 57 checks have results. The executive summary is not yet available.", a section navigator and collapsible per-check cards. **Download Markdown** produced a 501-line, 25 KB `readiness-report.md` with every finding and its evidence tables.
- **Approval gate.** The final-approval panel stayed locked and said exactly what was missing at each stage ("42 checks have not been run yet" and "7 items still need to be marked done", then "5 items", then "36 checks have not been run yet", then "25 items still need to be marked done" after the full run), with every action button disabled and the "cannot read these settings back" notice visible throughout.
- **Layout.** In a narrow window the header, the Foundry status card and the four-step rail restacked cleanly (the rail wrapped to two columns).
- **Defects found and fixed.** (1) For about a second at startup the sign-in area said "Microsoft sign-in is not configured for this deployment" before the real state appeared, because the app treated "configuration still loading" like "no sign-in registration". It now says "Signing you in…" while loading, shows the not-configured notice only when the deployment really has no registration, and shows nothing there when the configuration could not be read at all (the error banner explains). This is proven by unit tests that fail on the old code; the one-second startup moment itself was not captured live on the fixed build, only that the fixed build loads and signs in normally. (2) In the HTML report every critical check showed two warning signs (the checklist text already starts with one and the renderer added another), and the Markdown report had one stuck to the text; both reports now show exactly one, followed by a space. Both have regression tests that fail on the old code.
- **Observations.** The checks are driven by the page (one backend call per batch of up to three), so the tab has to stay open while a review runs; a closed tab loses nothing that was saved and **Resume last review** continues. A batch of three can lose some of its checks as execution errors ("did not finish within the time available for one step"); here the automatic single retry recovered both, at the cost of a few minutes. On a larger model the same thing happened to the first batch of every run; its cause was found later the same day and fixed (see the next section). On a model with no Prep for AI configuration, the AI-schema, verified-answer and instruction items ended as **manual** (21 of 57). That was the guidance's doing, not a limit of the platform: it told the agents these settings were not visible in the definition, when Fabric returns them (see [Prep for AI settings](#prep-for-ai-settings-read-from-the-definition-not-guessed)); the guidance has since been corrected. A window that other windows covered stopped updating in the automation tool's view (it showed "21 of 57" for over ten minutes while the database already held every result) and caught up as soon as the window was restored; the review itself kept running. "Last review" is the account's newest review, not the browser session's, so two sessions of the same account share it.

### A failure on a larger model: causes, fixes and the re-run (2026-11-01, evening)

The first review of a real model (`ManufacturingOps`, 13 tables, 29 measures) failed twice in a row at its first step: `i01`-`i03` ended as "The agent could not complete this check", and the page then stopped with "HTTP Error 401 Completed findings have been saved. Reload the app and choose Resume last review to continue." Both were investigated with the same engine, agents and model from a workstation.

**The three errors (cause established).** Checks `i01`-`i03` shared one backend step of 190 s. Run alone, the same checks needed 50 s, 100 s and 163 s, so about 313 s of work in a step that holds 190 s, and the agent records nothing until it has finished investigating, so a step that runs out saves no verdict at all. The shared batch reproduced locally ended after 181 s with zero verdicts. It was not caused by a redeployment (the second failed run started 40 minutes after the last redeployment; Foundry's metrics for both windows showed only HTTP 200 and healthy latency) and not by the model deployment. It was latent before: in the browser run above two checks of the first batch also ended as errors, and the single retry hid it because they were light.

**Why a single heavy check was slow, unstable and sometimes wrong (cause established).** Alone, `i02` took 100 s in one run and ran out of its 190 s step in another; `i03` took 162 s and once reported a model size of 32.9 MB. The failing tool calls showed why: the agent guessed the columns of the `INFO.*` functions and every wrong guess cost a round. The queries that compute the real figures were then verified on the live engine: the model is 3,946,264 bytes (dictionaries 1,081,384 + data segments 2,864,880), or 3.76 MB, which is what the other `i03` run had reported.

**What changed.** Heavy checks run in steps of their own; the prompt carries a verified reference of the `INFO.*` columns and the memory queries, and a rejected query returns a correction; the agent can see the time left and is made to record before the step ends; the stall limit is 55 s; and a lost Rayfin session no longer ends in a bare HTTP error (see below). Details are in the [reliability notes](#reliability-of-the-preview-harness).

**Re-run on the same model** (engine only, same agents; the app, database and browser are not involved):

| | Before | After |
|---|---|---|
| `i01`-`i03` as one shared step | 181 s, no verdict | no longer used |
| Same checks one by one | 50 s + 100 s + 163 s, 494 s with the failed batch (549 s elapsed) | 58 s + 88 s + 89 s = 235 s, three verdicts, no error |
| `i03` size | 3.76 MB in one run, 32.9 MB in another | 3.76 MB in each of two runs |
| `i03` rounds / tool calls | 9-10 / 25-30 | 5 / 13 (first run with the reference) |
| Three cheap checks (`i01`, `i04`, `i05`) in one step | not measured | 87 s, three verdicts |
| `i02` with only 120 s of budget (to exercise the wrap-up) | 113 s, no verdict (the agent was only asked to wrap up, and ignored it) | 79 s, verdict recorded after the "wrap up" and "final call" lines |

The question-validation chain also ran with the status line active: `i70` (question preparation) 113 s, `i72` 60 s and `i71` (running every saved query) 73 s, all with verdicts ("9 of 9 generated queries run and return plausible values").

**The HTTP 401 (cause not established).** The text comes from the Rayfin client library: it is thrown after the library has already tried to refresh the session once and retried the call, and it has no message because the gateway sends none. It appeared on the call that followed a three-minute step, in both runs. The app's own functions word their own sign-in problems, but a database call of a function that is refused for the same reason would surface as the same text, and a later finding makes that a second plausible source: a step runs with the caller's session token, which the function cannot renew (see [The second vanished step](#the-second-vanished-step-and-what-the-database-showed-2026-11-02-0951-utc)). The static-hosting layer only protects the static files, and a default Azure CLI token cannot open a Rayfin session from outside the browser (it lacks `Item.Execute.All`), so it could not be reproduced here. Nothing in the repository sets a session lifetime (`rayfin.yml` has no `expiryInMinutes` or refresh-token setting) and the platform default is not documented, so the lifetime was not measured either. One plausible contributor: the library keeps one session per browser profile and signs every tab out when one tab clears it, and several tabs of the app, including windows opened for these tests, were open in that profile (one of mine was found in Edge's "sleeping" state with the app still loaded, which is exactly the kind of tab that wakes up with a stale session). That is a hypothesis, not a finding. What changed: the page says "Your Fabric session ended, so the app could not continue", keeps the saved findings, remembers the review that was running, offers **Reconnect and resume** and, after the reload, restores that review and carries on with its unfinished checks once. This is covered by unit tests and has not been exercised against a real expired session.

### Prep for AI settings read from the definition (2026-11-01, night)

The question was whether an agent can verify the verified answers and AI instructions instead of answering `manual`. For almost everything it can: Fabric returns them with the model definition. The earlier guidance, agent instructions and Skill said they were "not visible", so the agents never looked, and the previous saved review of the same model had recorded 14 of the 19 checks below as `manual` (and `i10` and `i17` as `fail`).

**What Fabric returns** (checked on the real model and on a test copy). The definition of `ManufacturingOps` has `Copilot/schema.json`, `Copilot/examplePrompts.json` (8 prompts), `Copilot/settings.json`, `Copilot/Instructions/version.json` and `definition.pbism` with `qnaEnabled: false`; it has **no** `Copilot/Instructions/instructions.md` and no `Copilot/VerifiedAnswers`, which is what "not configured" looks like. Its AI schema selects everything (13 tables, 95 columns, 29 measures, all Visible). The Power BI remote MCP tool `GetSemanticModelSchema` agrees: no custom instructions and no verified answers. The test copy was made from Microsoft's public "AI ready" workshop model in the app's own workspace and deleted afterwards: Fabric returned its `instructions.md` (845 characters) and a schema with 5 tables, 43 columns and 18 measures excluded, and the MCP tool returned the same instructions.

**Runs of the compiled engine and the five republished agents** (Skill `semantic-model-review` version 4), checks `i10`, `i17`, `i21` and `i23`-`i38`:

| Model | Recorded | Errors | pass | warn | fail | not applicable | manual |
|---|---|---|---|---|---|---|---|
| `ManufacturingOps`: Q&A off, no instructions, no verified answers | 19 of 19 | 0 | 2 | 3 | 6 | 8 | 0 |
| Test copy of the "AI ready" workshop model: instructions and exclusions, no verified answers | 19 of 19 | 0 | 0 | 7 | 5 | 7 | 0 |

The source definition fingerprint was identical before and after each run. On `ManufacturingOps` the agents reported that Q&A is off and that no instructions and no verified answers exist, proposed five verified answers and glossary, time-period, default-date and metric-preference lines built from the model's real measures (including the five cryptic ones, `sls_amt_x` and the like), and listed which tables and columns to keep or exclude from the AI schema. On the test copy they read the real instruction text and found that its example DAX depends on a `Latest Date` measure that its own AI schema does not include, that sales, purchasing and inventory fields the example prompts ask about are excluded from the AI schema, and that `ProductionLog` has two date columns with no default stated. Checks that depend on something that does not exist (trigger questions without a verified answer) ended as `not applicable`, not as `manual`.

**Two defects found by these runs and fixed.**

- *Fix previews that could not work.* The agents marked "create verified answers" and "add AI instructions" findings as fixable, but the copy-only fix preview can only edit a file that already exists. The app now decides this itself: verified-answer findings (`i24`-`i27`) are never fixable, instruction findings (`i30`-`i38`) only when `instructions.md` exists with content, and `i23` only when `examplePrompts.json` exists. A rerun with the final code confirmed it on both models (`i24`, `i30` and `i33` not fixable on `ManufacturingOps`; `i35` and `i37` still fixable on the test copy, which has instructions).
- *Stale names.* The AI schema in `ManufacturingOps` still lists 39 columns under their old source names (`Plants[Name]`, `Lines[line_name]`) because they were renamed after it was saved. The digest first listed those old names, which would have sent people looking for columns that no longer exist. Schema entries are now matched to model objects by id (the schema's ids are the TMDL `lineageTag`s: all 137 objects matched), the digest uses the current names, and it says how many were renamed.

The rest of the checklist was re-run in the next section.

### Manual checks removed: every check run by an agent (2026-11-01, late night)

The request: nothing in the checklist may end as `manual`; for the verified answers, AI instructions, AI data schema, question-to-DAX validation, DAX best practices and Data Agent parts, an agent has to execute every line. The checks that were still handed to a person were the report-level measures (`i14`), the scope text (`i16`), the Data Agent table selection (`i22`), the trigger questions (`i29`) and the Data Agent sections (`i39`-`i56`). Each now has a procedure, and the evidence the agent cannot fetch itself (the report scan, the Data Agent digest, the Git connection, the findings so far) is collected by the function and handed over (see [Every check is run by an agent](#every-check-is-run-by-an-agent)).

**Runs of the compiled engine with the five republished agents**, authenticated with the operator's Azure CLI identity (the Fabric calls, including the report and Git reads, therefore used a broader token than the app's own sign-in; see the permission note below):

| Run | Checks | Recorded | Errors | pass | warn | fail | not applicable | manual |
|---|---|---|---|---|---|---|---|---|
| `ManufacturingOps` (Q&A off, no instructions, no verified answers), all 57 checks, 40 min | 57 | 57 | 0 | 14 | 17 | 16 | 10 | 0 |
| Test copy of the "AI ready" model with the Data Agent `MfgOps_DA_AIReady_Agent`: `i14`, `i16`, `i22`, `i29`, `i39`-`i56` | 22 | 22 | 0 | 5 | 6 | 7 | 4 | 0 |

The source definition fingerprint was identical before and after both runs, and the executive summary of the first run now ends with *Changes only the Power BI service can make* instead of *Needs a person*. One batch of three checks stalled without a single tool call (185 s) and its checks were recorded when re-run on their own, as the app does.

What the formerly manual checks found:

- **`i52`** debugged the Data Agent's questions by running them and found a real model defect: every asset returned the same totals (46,704 units, 87.60 % OEE) because `Assets` reaches `Lines` and `ProductionLog` only through two inactive relationships.
- **`i22` and `i39`** compared the Data Agent with the AI data schema: the same 8 tables on both sides (`i22` passes), but the Data Agent selects 21 measures and columns that the schema excludes (sales, purchasing, `sls_amt_x` and others) and leaves six key columns out (`i39` fails).
- **`i40` and `i45`** ran five baseline questions without any instruction: two were usable as written, three needed a default time window or a definition of "available inventory".
- **`i46`, `i49`** ran and judged the queries behind the Data Agent's example questions and all 20 visible measures (all returned values); **`i51`** failed because the Data Agent has no few-shot examples to use as ground truth.
- **`i54`** read the workspace's Git connection (not connected) and said that the use of deployment pipelines could not be verified.
- **`i14`** found 2 reports in the workspace, 1 connected to the model, and no report-level measure. On a throwaway report that did have one (created in the app's workspace and deleted afterwards) the scan found it in about 6 s and the agent failed the check, naming the model measure that replaces it.
- **`i29` and `i50`** were `not applicable` on both models because neither has a verified answer, so the path that runs a verified answer's query was only exercised offline.

**Two defects found and fixed.**

- *An empty verdict.* In the full run `i57` (do the key measures return correct values) was recorded as `warn: verification was blocked`: the step ran out of time before the agent had read anything, so the verdict said nothing about the model, yet it would have carried a Done checkbox. A verdict recorded after every one of the agent's evidence requests was refused for lack of time is now not kept; the check becomes an execution error to re-run on its own. Re-run alone it found a real defect: `po_ok_flagish` divides all on-time purchase orders by the high-value ones (44.31 % instead of 20.78 %).
- *A permission the sign-in does not request.* The harness used a broad token, but the deployed app's sign-in asks for `Item.Read.All` and adds `Item.ReadWrite.All` only when a Data Agent is selected, whereas Fabric requires `Item.ReadWrite.All` to export a report definition. The page now requests that tier for the step that runs `i14` as well. The tenant-wide consent already covers it, so users are not asked anything; this was not exercised in a browser (see below).

### A step that vanished, and the recovery (2026-11-02)

During a full review of `ManufacturingOps` in the deployed app (run `fa000002…`, started 08:13 UTC) the page ended with "Request timed out after 245000ms Completed findings have been saved. Reload the app and choose Resume last review to continue."

**What the evidence shows.**

- The database held the findings of the eleven steps before it, each saved 25-154 s after the previous one, the last (`i64`-`i66`) at 08:33:48. The step after it, `i67` and `i68`, saved nothing, **not even an error row**: a step that runs out of its budget or fails always writes error rows, so this one never reached its save.
- The model account's request metric (Azure Monitor, one-minute buckets) shows 2 to 6 requests per minute for the whole review, 2 in the 08:34 minute (the first rounds of that step) and then **none for the next ten minutes**. A step that merely ran over its budget would have kept asking until its 190 s deadline. A local re-run of the same step, with the same compiled engine and agents, shows up in that same metric at 08:51-08:52 (so the zeros are not a reporting delay) and finished in 99 s with both verdicts.
- So the function stopped working about a minute after the step began, and the page waited its whole 245 s for an answer that never came.

**What is not established.** Why. A dropped connection that made the platform cancel the invocation, a restarted function host, or a defect of the app would all look like this. The host's logs are not reachable (no Application Insights is attached to the Foundry project, and the Rayfin CLI has no log command), the same step passes locally, and every code path that could outlast a step was read: the agent loop has a hard deadline, the regular-expression search runs under a hard timeout, the MCP client closes without waiting, and the error helpers use linear patterns. No defect that explains it was found.

**What changed.**

- *The page recovers* (see [Results and recovery](#results-and-recovery)): a step that never answers is no longer the end of the review. Seven specs cover it (plus two for recognising such a step), and five of them fail when the recovery is switched off.
- *The invocation budget counts from the start.* The agent used to get 190 s counted from when it started, after the access check, the snapshot load and the evidence had run outside any limit. It now gets what is left of 195 s (never more than 190 s, never less than 30 s). The workspace-name lookup, which also ran before the agent and was only bounded by a 190 s signal, now gives up after 15 s, and a failed lookup is no longer remembered (it could otherwise make every query of the step fail).
- *Every step writes a heartbeat* (`step-trace`, see [Troubleshooting](#troubleshooting)): its items, the last stage (agent round, tool call, saving) and `lastBeatAt` every 10 s. The closing write never holds the answer back for more than 4 s. If a step vanishes again, the record says where and when it stopped, which separates a lost connection (the step finished or failed on the server) from a lost host (the record stops mid-step). A race in its writer was found by a test and fixed: when the previous write had finished but had not yet cleared its marker, the closing "finished" write was dropped, so a finished step could have looked like a vanished one. A test now sweeps the possible timings (225 alignments; the old writer lost the closing write in 9 of them).

### The second vanished step, and what the database showed (2026-11-02, 09:51 UTC)

During a full review of `ManufacturingOpsAIReady` in the deployed app (run `da2e599c…`, started 09:42 UTC) the step of `i03` (the memory analysis, which runs alone) began at 09:51:00 and its finding was never saved; the check stayed "Not run". This time the agent had finished.

**What the evidence shows.**

- Foundry's own record (the app's service principal lists the responses of its own conversations) shows one conversation for the step, with rounds from 09:51:05 to 09:52:49, the last one calling `record_item_result`. The function was alive and answering the agent for those 108 s.
- The database's Query Store (the SQL statements the Rayfin data layer ran) shows the statements of the step's start at 09:51:00 (the ownership check, the snapshot read, the first trace write) and then **nothing from this run at all**: not the heartbeat writes, which until then had run every 10 s (31 trace writes in that hour), and not the findings. The `step-trace` still read `+0s started`, with `lastBeatAt` equal to `startedAt`.
- So for the whole step the database received nothing from the function while the function's calls to Foundry went on. The first lost step (08:33 UTC) is not shown to be the same fault: no Foundry conversation was ever created for it, and that version wrote no trace.

**What is not established.** Why the database went silent. The function reaches it with the caller's Rayfin session token, which is fixed when the call is made and cannot be renewed by the function. The library refreshes the page's session at its expiry (a timer set at `expiresAt`; the 60 s margin applies only when a tab wakes), so a step started shortly before that moment carries a token that ends during the step, after which every database call of the step would be refused while its calls to Foundry and Power BI, which use other credentials, keep working. That fits the silence and the earlier 401 after a three-minute step, but the token's lifetime was never measured (a default Azure CLI token cannot open a Rayfin session, and the refused writes leave no trace in the database), so it is a hypothesis. A database service that stopped answering this function would look the same.

**What changed.** These do not depend on which of the two it was.

- *A finished step's verdicts are never lost to a refused database.* When saving fails after the agent finished, the step answers with the verdicts, signed by the server (an HMAC over run, user and content), and the page saves them with one more call, `saveReviewFindings`, which writes nothing it did not sign. The checks are not run again. The same applies when the step runs out of its own time while saving. A step that prepares the validation questions (`i70`) keeps the plain failure, because its question set is saved separately.
- *The step answers before the platform gives up.* After 230 s it returns the verdicts if it has them, otherwise "The step did not finish in time" with the last stages it reached; the page handles that like a silent step.
- *The page renews its session before each step* when it would end within five minutes, so a step is sent with a session that outlasts it. A renewal that fails or takes over 10 s is ignored; the step that follows reports a session that really ended.
- *The trace says more.* Its first write states how long the call's session token still had (`session token: 2950s left of 3600s`, from the token's own `iat` and `exp`; never the token). Each trace write is bounded to 8 s, so one stuck request can no longer keep every later heartbeat from being written, and refused writes are counted (`writesFailed`, `lastWriteFailure`). When a step hands its verdicts back, its trace travels with them and is left in the database by the call that saves them, which is the one write a step that lost its database could not make.
- The rows of the checklist that sent a person to a notebook were reworded and the Best Practice Analyzer finding got a **Rules assessed** line (see [Native agents and real Skills](#native-agents-and-real-skills)).

Covered by function tests (the database refusing or never answering, tampered or foreign verdicts, the deadline with and without verdicts, the trace) and frontend specs (saving handed-back results, a failed save, an ended session, the renewal). **Not verified against the deployed runtime:** that a Rayfin session in the Fabric broker flow has a refresh token the renewal can use, and whether the session token really was the cause. The first `session token: …` line in the next trace shows the lifetime; a step that again goes silent shows `writesFailed` or `saved by the page`.

### Live engine runs against a real model

These runs use the compiled engine, the five published agents, the nine Skills and the Learn MCP exactly as the Rayfin functions do, authenticated as the app's Foundry service principal (Fabric access used the operator's own Azure CLI identity). They do **not** exercise Rayfin sign-in, the database or the browser. In every run the source model's definition fingerprint was identical before and after.

| Run | Configuration | Verdicts recorded | Time | Execution errors |
|---|---|---|---|---|
| A | Before the root-cause fixes | 37 of 57 | 56 min | 20: the whole DAX / question-validation section, plus one |
| B | Skill-file reads prevented, harness built-ins disabled | 51 of 57 | 71 min | 6: five DAX checks out of budget, one that coincided with republishing an agent during the run |
| B retry | Plus MCP requests kept out of application-tool steps | 6 of 6 re-run checks | about 6 min | 0, no stalls |
| C | Final configuration | **56 of 57**: 11 pass, 13 warn, 11 fail, 19 manual, 2 not applicable | 50 min | 1: `i17` (repeated preview stalls; it stalled again on two further attempts) |

- The executive summary was generated live by the summarizer agent from all 57 findings (56 from run C plus `i17` from run B) in 17 s, with Verdict, Top 5 actions, Quick wins and Needs a person sections.
- "fail" and "warn" are findings about the sample model, not application errors. The exported reports contain every finding with its evidence. Counts differ between runs because the agents judge a live model; none of the runs changed the model.
- A heavy check can use its whole 190 s step on retries after preview stalls and end as an explicit `error` (never an invented verdict). The UI's **Retry failed checks** re-runs those one at a time.
- Earlier in this work: a native copy-only fix preview (98 s, four files changed on a copy, 26-file ZIP, source unchanged); a three-check batch (63 to 109 s); Fabric listing with the operator's token (98 workspaces, 2 models and 6 Data Agents in the test workspace); an approval request accepted (HTTP 204) on a throwaway dataset that was created and deleted for that purpose; a read-back of the Entra registration (single tenant, public client, 6 SPA redirect URIs, no secret, no permission grant, 6 delegated Power BI scopes); and the database tables created by deployment.

### Not verified

- **The full-page redirect sign-in at the top level of the app's own tab.** In the app's own tab the silent sign-in worked (see the browser-driven run above), so the redirect fallback was never needed there; it is covered by unit tests only.
- How the hosted sign-in behaves in a browser that blocks third-party cookies (the hidden request then cannot finish, and the page links to the app in its own tab).
- Whether the hosted Power BI MCP and Power BI's settings endpoint accept the granular delegated scopes issued to the sign-in app (they were verified with a broader Azure CLI token).
- Whether the Rayfin platform itself logs function arguments (the app never does), and the append-only behavior of approval rows (declared in the data model; deployment accepted it).
- The final approval's unlocked state, its confirmation dialog and both ways of recording it (the manual "I enabled this setting" attestation and the experimental **Apply automatically** call) were not exercised in the browser: the panel stayed locked, correctly, until every one of the 32 actionable items is ticked. They are covered by the unit and function tests only, and the approval request itself was accepted by Power BI earlier on a throwaway dataset (see above). Continuing a finished review is only possible while it is the account's newest one (loading a model always starts a new review), and another session of the same account had just started one, so the test review was not continued.
- The **Download HTML** button and **Preview fix** on a finding (both are covered by tests and by the earlier engine runs), and opening the final report after the executive summary was written (the summary artifact was saved, 1.6 KB, but its rendering in the report was not looked at).
- **The deployed app after the evening fix, in a browser.** The fix was deployed (the deployment finished without error), but the browser could not be driven afterwards: the Microsoft sign-in popup that Fabric's private-app gate opens stayed blank in the automation window. The new step planning therefore ran against the real model only through the engine harness, which uses the same compiled code as the functions, and the page logic (step planning, **Reconnect and resume**, the restore after a reload) is covered by unit tests only. The first full review run in the deployed app after this change is the real test.
- A review whose Fabric session ends in the middle of a long run. The cause of the HTTP 401 seen on a larger model is not established and the session lifetime was not measured; the first `session token: …` line of a step trace now records it. **Reconnect and resume**, and the automatic restore and continuation after the reload, are covered by unit tests only: they were never run against a real expired session. If it happens again, note whether the app was open in one tab or several and how long the review had been running.
- `i17` in the final configuration, and any run longer than about an hour on a shared preview project.
- **Verified answers on a live model that has one.** Fabric accepted but silently dropped the `Copilot/VerifiedAnswers` parts sent through its REST create and update calls (also with the caller's own object id as contact), so none could be created for a test, and `ManufacturingOps` has none. The reader follows Microsoft's published sample files (parsed offline: title, visual type, five trigger questions, a filter and three fields) and the documented definition layout. Whether `getDefinition` returns a verified answer that was created in the Power BI service is the one assumption not checked live; the Power BI MCP `GetSemanticModelSchema` tool also reports verified answers and would be the cross-check. If a model that does have verified answers shows "none configured", this is the gap, and the troubleshooting table says what to do.
- **Whether trigger questions match** (`i29`, `i50`). Copilot's matcher has no API, so the agent runs the query of each verified answer's visual, analyses the overlaps between trigger questions and *simulates* the matching with paraphrases and near-misses (the finding says so). That path was only exercised offline: neither test model has a verified answer.
- **The removal of manual checks in the deployed app, in a browser.** It was validated through the engine harness (the same compiled engine and agents) and, for the way the review function collects the report scan, the Git connection and the findings so far, through function-level tests. Whether Microsoft issues the `Item.ReadWrite.All` tier silently for the report scan in the deployed tenant, and how the scan behaves for a user who has no read and write permission on some of the reports, were not exercised. A browser run of the deployed app was attempted after the deployment, but the automation could not drive it: the window exposed no page content, as in the earlier attempt. The first review in the deployed app after this change is the real test.
- **Checks that cannot be completed by any agent, by design:** the use of deployment pipelines (`i54`, no `Pipeline.Read.All`), the Data Agent diagnostics logs (`i52`, UI only), the Python evaluation SDK (`i51`) and reports in other workspaces (`i14`). The findings state each limit.
- **Why the steps of 2026-11-02 vanished.** See [A step that vanished](#a-step-that-vanished-and-the-recovery-2026-11-02) and [The second vanished step](#the-second-vanished-step-and-what-the-database-showed-2026-11-02-0951-utc): the evidence rules out a budget overrun and a deterministic defect of the first step, and shows that during the second the database received nothing from a function that was still talking to Foundry. Why is a hypothesis (the session token of the call ending mid-step). The host's logs cannot be read from here.
- **The recovery, the heartbeat and the hand-back of verdicts in the deployed app.** The page's recovery is covered by specs (they fail when it is switched off) and the heartbeat by function tests, including a sweep for the race described above. The heartbeat did run in the Rayfin runtime (31 trace writes in the hour before the second vanished step), and its silence during that step is part of the evidence. The hand-back of verdicts (`saveReviewFindings`), the 230 s answer and the session renewal were exercised by unit tests only; none was run in a browser against the deployed functions, and the first step that really loses its database is their real test.
- **The fix preview on Prep for AI findings.** Findings about an existing `instructions.md`, `schema.json` or `examplePrompts.json` can be marked fixable, but the preview was not run on those files, and whether the Power BI service applies an edited `Copilot/` part when a definition is pushed back was not tested.
- **The Prep for AI change in the deployed app, in a browser.** It was validated through the engine harness (the same compiled engine and the same agents), and the app was redeployed afterwards; the first review in the deployed app after this change is the real test.

## Costs and lifecycle

Fabric capacity, Foundry model usage and any associated services incur charges. A full checklist invokes multiple agents and live queries. Set appropriate Azure budgets and monitor usage/quota; token capacity is not a spending limit.

The deployment script does **not** delete resources. Decommissioning the app, database, Foundry resource group and Entra application is a separate, explicitly approved operation. Do not remove the source model workspace or an unrelated capacity when cleaning up this app.

References: [Power BI Authoring MCP](https://learn.microsoft.com/power-bi/developer/mcp/power-bi-authoring-mcp), [Microsoft Learn MCP](https://learn.microsoft.com/training/support/mcp), [executeQueries limitations](https://learn.microsoft.com/rest/api/power-bi/datasets/execute-queries), [Foundry runtime](https://learn.microsoft.com/azure/foundry/agents/concepts/runtime-components), [Copilot-harness limits and Memory support](https://learn.microsoft.com/azure/foundry/agents/concepts/limits-quotas-regions), [Agent Optimizer scope](https://learn.microsoft.com/azure/foundry/agents/quickstarts/quickstart-optimize-prompt-agent), [text Prompt Optimizer](https://learn.microsoft.com/azure/foundry/observability/how-to/prompt-optimizer).
