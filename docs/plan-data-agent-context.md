# Plan: Data Agent context readiness

Branch `feat/data-agent-context`, one per repository. Prepared 2026-11-03.

> **Status (2026-11-03, later): Phase 0 is built in both editions on this branch; Phases 1 and 2 wait for Microsoft's previews.** Section 12 says what was built, what was verified live, what changed from this plan and what is left. The sections before it are the plan as it was written; where section 12 differs, section 12 is right. The same file is committed to both repositories, the **local** edition (`semantic-model-checklist-agent`, GitHub Copilot) and the **Rayfin + Foundry** edition (`semantic-model-checklist-rayfin-foundry`), so each branch stands alone. A task applies to the edition whose column (L or R) has a box; `–` means "not for that edition". Section 12 records which boxes were ticked.
>
> Everything about Microsoft's roadmap comes from public sources (section 2): a public livestream and Microsoft Learn. Nothing from the private preview is used. Dates are Microsoft's targets, not commitments, and the formats of unreleased features are **unknown** until task E0-2 captures them.

## 1. Findings in one page

1. **The published checklist has not changed; the product has.** The bundled `checklist.md` is identical to upstream `main` (last upstream change 2026-01-12, compared 2026-11-03). Every gap below is *beyond* the published checklist.
2. **We are strong where Microsoft is stable:** model design, Prep for AI (AI data schema, AI instructions, verified answers), DAX quality, agent-level Data Agent configuration, and a question-to-DAX validation that runs real queries. All 75 items are executed by an agent.
3. **Some of our guidance will become wrong.** Today the DAX tool reads only Prep for AI and Learn says data source instructions and descriptions are not supported for semantic models, so we tell people never to put model-specific instructions at agent level (critical item `i44`) and to select the same tables in both places (`i22`, `i39`). When semantic-model configuration reaches public preview (target: end of November or early December 2026), the right answer depends on which configuration is in force.
4. **Several checkable things are not checked:** the runtime, instance value indexing and the Q&A retirement (February 2027, extended from December 2026), descriptive report visual titles, example queries, query templates, topics, and splitting one broad model into domain agents.
5. **The biggest upgrade is to produce and test, not only grade.** The speakers demonstrated instructions drafted then verified after saving, example queries, and templates validated with parameter variations. Our agents already write, run and time DAX; we do not yet produce the Data Agent context itself, nor ask the real published agent (it is an MCP server) instead of simulating it.
6. **Enablers first:** the counts 75, 57 and 18 are hard-coded in the READMEs, the guides and several tests of both editions, the Rayfin edition has no generated per-item coverage matrix, and the two editions keep ported copies of the same digests and guidance.

Proposed growth: 75 to 86 items (57 to 62 for any model, 18 to 24 with a Data Agent), 49 tasks in 10 epics, three phases.

## 2. Sources

| Source | Date | Used for |
|---|---|---|
| Microsoft Fabric UK user group session on semantic models in Fabric data agents (YouTube). Speakers: Virginia Roman, product manager for data agents and the semantic model integration; Sandeep Pawar, customer advisory team. Hosted by Leon Gordon | date not in the transcript; the speakers describe early November 2026 as upcoming | Roadmap and recommendations; cited as V with the time in the video (m:ss). The link was not in the transcript we were given |
| Learn: Semantic model best practices for data agent | page updated 2026-09-01 | Current guidance, advanced DAX generation, instance value indexing, Q&A retirement, report visuals |
| Learn: Fabric data agent runtime | 2026-10-22 | Standard versus preview runtime, programmatic switch |
| Learn: Data agent configurations | 2026-09-29 | Templates for agent and data source instructions, example queries |
| Learn: Topics in a Fabric data agent (preview) | 2026-09-10 | Topics (SQL sources only today) |
| Learn: Evaluate your data agent | 2026-09-01 | Evaluation SDK: ground truth with `question` and `expected_answer` columns |
| Learn: Data agent as MCP server | 2026-09-04 | A published agent is an MCP server with one tool; replaces the old Python client page |
| Learn: Source control, CI/CD and ALM for Fabric data agent (preview) | 2026-08-31 | What is stored in Git |
| Learn: SemanticModel definition | 2026-03-18 | The `Copilot/` parts we read |
| fabric-toolbox checklist, and microsoft/skills-for-fabric v0.3.20 | 2026-01-12 and 2026-10-29 | Baseline is unchanged; a code search of skills-for-fabric (2026-11-03) finds no skill for Data Agent context or query templates |

## 3. What we have today

### 3.1 The checklist as built

| Section | Items | Origin | Needs a Data Agent |
|---|---|---|---|
| Semantic Model Optimization | `i01`-`i15` (15) | Microsoft | no |
| AI Data Schema | `i16`-`i22` (7) | Microsoft | no (`i16`, `i22` use it when given) |
| Verified Answers | `i23`-`i29` (7) | Microsoft | no |
| AI Instructions | `i30`-`i38` (9) | Microsoft | no |
| Data Agent Configuration | `i39`-`i44` (6) | Microsoft | yes |
| Testing and Validation | `i45`-`i56` (12) | Microsoft | yes |
| DAX Best Practices | `i57`-`i69` (13) | added here | no |
| Question-to-DAX Validation | `i70`-`i75` (6) | added here | no |

75 items: 57 for any model and 18 that need a Data Agent. Ten are critical: `i01`, `i17`, `i22`, `i25`, `i39`, `i44`, `i57`, `i58`, `i70`, `i71`. Verdicts are `pass`, `warn`, `fail` and `not_applicable`; no item ends as manual. IDs are positional: items are numbered in the order they appear in `checklist.md` and then `checklist-extra.md`, so **new items must be appended at the end of `checklist-extra.md`**, never inserted. Two rules live in `core/checklist.js` and must be extended for new sections (E9-1): whether a section needs a Data Agent is a test on its title (today the two Microsoft sections), and an item is critical when its text carries a warning sign.

### 3.2 How the items are verified

From the local edition's generated matrix (`docs/task-coverage.md`); the Rayfin edition's guidance is a port and is expected to match, which task E9-2 will prove.

| Evidence | Items | What it is |
|---|---|---|
| Model definition (TMDL, `definition.pbism`, `Copilot/` parts) | 75 | Read by the agent with file tools |
| Live DAX through the Power BI authoring MCP | 26 | DAX, `INFO.*` functions, timings, with the signed-in user's token |
| Prep for AI digest | 25 | AI instructions, verified answers with fields and trigger overlaps, AI data schema with synonyms, example prompts, Q&A switch, `indexingEnabled` |
| Data Agent digest | 20 | Agent and data source instructions, descriptions, selected tables and columns, few-shot examples, publishing description, draft versus published, comparison with the AI data schema |
| Report scan | 1 | Report-level measures (`i14`) |
| Git connection | 1 | `i54` |
| Earlier findings of the same review | 2 | `i47`, `i53` |
| Simulation | 6 | `i29`, `i40`, `i45`, `i50`, `i51`, `i52`; the finding says so |

### 3.3 Stated limits today

- `i29`, `i50`: matching of trigger questions to verified answers is simulated (no matcher API).
- `i40`, `i45`: the agent plays the Data Agent; there is no conversation with the real one.
- `i51`: the Python SDK is not run; few-shot examples are replayed with DAX. `i52`: the diagnostics logs are not accessible; failures are reproduced.
- `i54`: deployment pipelines are not read (no `Pipeline.Read.All`); Git only.
- `i14`: only the reports of the model's own workspace are listed.
- `i47`, `i53`: derived from the current review, not from any history.
- Not checkable at all: *Approved for Copilot* and the model's Copilot access setting (no read-back); the Rayfin approval panel records the user's confirmation.

### 3.4 The two editions

| | Local | Rayfin + Foundry |
|---|---|---|
| Agents | GitHub Copilot SDK with the user's Copilot account | 5 Foundry agents on the Microsoft Copilot harness |
| Skills | 2 bundled (`semantic-model-review`, `powerbi-modeling`) | 9 versioned (adds authoring, consumption, FabricIQ, BPA, memory, performance, Learn grounding) |
| Microsoft Learn grounding | no | yes (docs MCP, restricted queries) |
| Sign-in | Microsoft device code; GitHub for Copilot | Entra single-page app, silent inside Fabric, per-user delegated Power BI scopes |
| State | in memory, lost on restart | Rayfin SQL database: reviews, sign-off, approvals, step traces |
| Selection | paste URLs | workspace, model and Data Agent pickers; resume |
| Fix preview, patch and ZIP | yes | yes |
| Executive summary, HTML and Markdown report | yes | yes |
| Remediation sign-off, final approval panel | no | yes |
| Generated per-item coverage matrix with a freshness test | yes | no |
| Prep for AI digest, Data Agent digest, report scan, Git | yes | yes (ported) |

## 4. What the product group said, and where we stand

V is the video (time m:ss), D is Learn. **Covered**, **Partly** or **Missing** describes our current checks.

| Ref | What Microsoft says | Where we stand | Plan |
|---|---|---|---|
| V1 | Prep for AI (schema, AI instructions, verified answers) is the supported way to add context today, and stays the recommendation after agent configuration arrives; always add descriptions, synonyms and a clear schema in the model (2:41-4:45, 16:26-17:22, 31:49-34:44) | **Covered**: `i16`-`i38` | Keep; make guidance mode-aware (E1-2, E1-3) |
| V2 | Customer pain: configuration spread over three places; agent selects tables while Prep for AI selects columns and measures; verified answers are expected to return a visual but only act as context (4:45-6:31) | **Partly**: `i22`/`i39` compare tables and columns; verified-answer wording talks about visuals | E1-3, E3-6 |
| V3 | Main complaints: answer quality, latency, and different answers than in Copilot (6:31-7:09) | **Partly**: `i48`/`i74` time DAX; nothing measures repeatability or the real agent | E5-1, E5-2, E6-0 |
| V4 | Advanced DAX generation: agentic and iterative, instance value indexing, same tools as Fabric IQ, Power BI Copilot and M365 Copilot; preview runtime now, standard runtime in early November; test your draft agent on the preview runtime (7:15-10:14) | **Missing**: runtime not read; Q&A and indexing shown but not judged | E2-1, E2-2, E0-1 |
| V5 | Configure semantic models in the data agent: description, data source instructions, example queries (JSON import), column-level schema; import from Prep for AI by opt-in; once on, only the agent's configuration is used and verified answers are not; hidden columns unsupported and write access needed at first; public preview end of November or early December (10:14-16:26) | **Partly**: the digest already reads description, instructions, few-shots and column selection for any source; no mode logic, no checks | E1-2, E3-1 to E3-3, E3-6 |
| V6 | Several agents over one model, each specialised by domain; a broad model adds noise (11:49-12:16, 37:24-38:25) | **Missing** | E3-7 |
| V7 | SDK and APIs to configure agents, so Git, CI/CD and production readiness (18:24-19:01) | **Partly**: `i54` reads the Git connection only | E8-3 |
| V8 | Build with AI for semantic models: draft examples and instructions in conversation, review before saving, open the stored configuration to check it, test in a fresh conversation (19:06-24:39) | **Missing**: we draft text inside findings; we produce and verify no artifact | E4-1 to E4-3 |
| V9 | Query templates: parameterised verified DAX; matched at run time; 15 s or less, 8 s in the demo; fewer tokens; more deterministic. Authored with a skill in Copilot CLI or Build with AI, grounded in the report, verified answers, benchmark sets or query history; each tested with parameter variations. Also available on the model. Public preview target end of November (24:39-31:42, 34:50) | **Missing** | E3-4, E4-1, E4-2, E4-5 |
| V10 | Topics: large Markdown guidance searched at run time, 15,000 to 1,000,000 characters; SQL sources today, semantic models later (35:24-36:52) | **Missing** (not applicable to semantic models yet) | E1-4, E3-5 |
| V11 | Evaluate with the Python SDK and iterate (38:40-38:52, 41:28-41:48) | **Partly**: `i51` replays few-shots; `i53` sees only the current review | E5-5, E6-1 to E6-3 |
| V12 | Clean star schema, business-friendly names, descriptions, synonyms, remove noise, scope the schema (39:14-42:16) | **Covered**: `i01`, `i06`-`i10`, `i15`, `i17`-`i20` | None |
| V13 | Start with the Fabric IQ plugin in M365 Copilot (no Fabric capacity needed; works with Pro or trial), then a curated data agent (43:03-45:20) | Not a check | E8-1 |
| V14 | Capacity: data agent use is a background job smoothed over 24 hours; dedicated Copilot capacity; F0 on demand; policies on who may create data agents; a model setting restricts Copilot and data agents (46:09-50:22) | **Partly**: Rayfin approval panel can request the model setting, with no read-back | E0-3, E8-1, E8-2 |
| D1 | Instance value indexing needs the model's Q&A setting; Q&A retires in February 2027 (extended from December 2026) and a replacement setting is promised | **Partly**: `qnaEnabled` and `indexingEnabled` are read and shown; `i78` judges the switch, except for a model on the Copilot tooling experience, where the service makes it unavailable | E2-2, E2-3, E0-4 |
| D2 | Prepare report visuals: descriptive titles, including hidden pages and visuals; visual metadata feeds DAX generation | **Missing**: the report scan only lists report-level measures (`i14`) | E7-1 |
| D3 | Verified answers act as context for DAX generation; the visual is not returned in a data agent | **Partly**: wording | E1-3 |
| D4 | A published data agent is an MCP server (one tool; the publishing description is the tool description) | **Missing**: our Data Agent tests simulate the agent | E0-5, E6-0 |
| D5 | Source control for data agents (preview) stores schema selection, AI instructions, data source instructions, example queries | **Partly**: `i54` | E8-3 |

## 5. Changes to existing items

| Item | Today | Change |
|---|---|---|
| `i16` scope | Scope documented where the AI reads it | Also say which agent serves which domain (links to `i80`) |
| `i22`, `i39` table match | The Data Agent selection must match Prep for AI | Mode-aware: when the agent's own configuration is in force its column-level selection is authoritative and Prep for AI is compared only to show divergence; note that hidden columns cannot be selected in the agent at first |
| `i24`, `i29`, `i50` verified answers | Propose visuals; matching simulated | Describe them as context for DAX generation, not a returned visual; in agent-configured mode they are not used, so propose converting them to example queries or templates (the visual-to-DAX builder of `i29` already exists) |
| `i35` | Example DAX inside AI instructions | Keep; point to structured example queries (`i83`) when an agent is used |
| `i37`, `i48` | Hard limit 10,000 characters for AI instructions | Limit per field: Prep for AI 10,000; data agent about 15,000 per the video (36:20); topics up to 1,000,000 per file; warn at 80 percent |
| `i38` | Instructions versus verified answers | Also versus data source instructions, examples, templates, topics |
| `i40`, `i45`, `i46`, `i51`, `i52` | The agent plays the Data Agent; few-shots replayed | For a published agent also ask the real one through its MCP endpoint (answers, latency, repeatability); keep the simulation for unpublished agents; the golden set (E5-5) is the ground truth |
| `i41`-`i44` | Agent-level instructions only for cross-source guidance; never model-specific | Unchanged at agent level; in agent-configured mode model-specific guidance belongs in that source's data source instructions (`i82`); use Learn's template for the shape |
| `i42` routing | Routing instructions | Also data source descriptions, which the agent uses to choose a source |
| `i47`, `i53` | Derived from this review | Name the new configuration surfaces; `i53` uses review history |
| `i54` | Git only | Optionally deployment pipelines (needs `Pipeline.Read.All`); data agent source control is a preview |
| `i55` | Publishing description | Distinguish from the data source description (`i81`); the publishing description is the MCP tool description |
| `i70`-`i75` | Question set, run, cross-check, timing, gaps | Business-term and value questions (`i77`), repeatability (`i76`), end-to-end latency budget, template recommendations for slow or unstable questions, export of the validated set |

## 6. Proposed new items

Appended to the end of `checklist-extra.md`, so no existing ID changes. The Question-to-DAX additions join that section; the two new sections are displayed after Testing and Validation. Numbers and wording are proposals; the list may shrink after the spikes in section 8 (E0).

| ID | Section | Item (draft wording) | Evidence | Needs agent | Verdicts |
|---|---|---|---|---|---|
| `i76` | Question-to-DAX Validation | Answers are repeatable: regenerating the DAX for the same question gives the same result | Live DAX, 3 generations per question | no | pass if equal; warn on small drift; fail on conflicting results |
| `i77` | Question-to-DAX Validation | Filter values and business terms resolve: what users type (categories, regions, "holiday season") maps to real values or a defined range | Live DAX distinct-value lookups, AI instructions | no | pass; warn on near-duplicates or unmatched terms; fail on unresolvable terms |
| `i78` | AI Readiness Additions | Instance value indexing can work: the Q&A setting (or its replacement) is on | `definition.pbism`, `Copilot/settings.json` | no | **critical**; pass if on; fail if off; warn if unset |
| `i79` | AI Readiness Additions | Reports connected to the model have descriptive visual titles, including hidden pages and visuals | Report scan extended to visuals | no | pass; warn on default or missing titles; `not_applicable` without reports |
| `i80` | AI Readiness Additions | A model that spans several business domains is served by scoped agents, one per domain | Model structure, agent selection | no | pass; warn with a proposed split |
| `i81` | Data Agent Context | The semantic model has a data source description: what it contains and when to use it | Data Agent digest | yes | pass; warn if vague; fail if missing with several sources |
| `i82` | Data Agent Context | Data source instructions follow Learn's template and neither duplicate nor contradict Prep for AI | Data Agent digest, Prep for AI digest | yes | pass; warn; `not_applicable` in Prep-for-AI mode (not honoured yet) |
| `i83` | Data Agent Context | An example query library (question and DAX pairs) covers the main question types and every example runs | Digest, live DAX | yes | pass; warn on thin or duplicated coverage; fail on a failing example |
| `i84` | Data Agent Context | Query templates exist for frequent, slow or unstable questions and each passes with several parameter values | Template parts (E0-2), live DAX | yes | pass; warn; fail on a failing template |
| `i85` | Data Agent Context | Large guidance is organised as topics with headings that match user vocabulary | Topic parts (after release) | yes | pass; warn; `not_applicable` below 80 percent of the limit |
| `i86` | Data Agent Context | You know which configuration is in force; verified answers are converted when the agent's own is on | Mode detection (E1-2) | yes | **critical**; pass; fail on silent divergence |

## 7. New capabilities beyond items

1. **Data Agent configuration pack (E4).** From a finished review, generate: data source description, data source instructions (Learn template), example queries as importable JSON, parameterised template candidates, topics when needed, a schema scoping recommendation, and the golden evaluation set. Every query and template is executed (with test values and at least one variation, timed) and marked validated or unvalidated. The user approves a diff and copies or downloads the pack; a **Re-check** reads the stored Data Agent definition back and compares it with what was approved, as the speakers did in the demo (21:59-22:10, 23:03-23:14). The app stays read-only on sources.
2. **Real-agent probe (E0-5, E6-0).** For a *published* agent, send the golden questions to its MCP endpoint with the user's token and record answers, latency and repeatability. This replaces simulation in `i40`, `i45`, `i51` and partly `i52` where it works. It sends the questions to the agent and its answers into the review, so it must be explicit and opt-in.
3. **Evaluation set and notebook (E5-5, E6-1).** Export `question,expected_answer` CSV in the SDK's format, with a richer JSON (DAX, sample result, timings, cross-checked or single-path). Generate a Fabric notebook that runs the evaluation. The SDK runs only in a notebook, so the app generates it and does not run it.
4. **Review history and diff (E6-2).** Compare with the previous review of the same model; show what improved or regressed and re-run only what a change affects.
5. **Facts banners (E2-1, E2-3).** Runtime, configuration mode, Q&A retirement.
6. **Advisory appendix (E8-1).** Capacity behaviour, dedicated Copilot capacity, F0, who may create data agents, restricting Copilot, starting with the Fabric IQ plugin. Text with links, no verdicts.

Out of scope: writing to the source model or the original Data Agent by default; anything from private previews; running the Python SDK inside the app; testing in M365 Copilot.

## 8. Tasks

**Pri**: P0 start now (no dependency on unreleased features), P1 when the feature lands, P2 later or optional. **Size**: S up to a day, M two to four days, L a week or more. L and R are the editions; `☐` is open, `–` not applicable.

### E0 Discovery spikes

| ID | Task | Pri | Size | Depends | Done when | L | R |
|---|---|---|---|---|---|---|---|
| E0-1 | Create a Data Agent on a semantic model (trial or F capacity), switch it to the preview runtime, publish, read its definition and record exact parts and keys: runtime flags (probably under `experimental` in `stage_config.json`), data source description and instructions, few-shots, column-level selection, published stage. Commit sanitized fixtures | P0 | S | a tenant | Fixtures in both repos; digest tests parse them; format noted in section 10 | ☐ | ☐ |
| E0-2 | Repeat when semantic-model configuration, example queries, query templates and topics reach public preview: opt-in or import marker, template and topic parts, example JSON format | P1 | M | Microsoft release | Fixtures and parser changes; section 10 questions answered | ☐ | ☐ |
| E0-3 | Look for a read-back of the model's Copilot access setting and of *Approved for Copilot* (REST, definition parts); otherwise keep it a stated limit | P1 | S | none | Documented answer | ☐ | ☐ |
| E0-4 | Confirm what `Copilot/settings.json` `indexingEnabled` controls and the replacement for the Q&A setting once documented | P1 | S | Microsoft docs | `i78` wording final | ☐ | ☐ |
| E0-5 | Call a published Data Agent through its MCP endpoint with the signed-in user's token (token audience and scopes, answer shape, whether DAX or run steps come back, latency, limits) from a function and from the local server | P0 | S | a published agent | Written result and a working probe function | ☐ | ☐ |

### E1 Guidance currency and context modes

| ID | Task | Pri | Size | Depends | Done when | L | R |
|---|---|---|---|---|---|---|---|
| E1-1 | Record the guidance baseline (upstream checklist commit and date, the Learn pages and dates relied on) and add a script that diffs the bundled checklist against upstream, skipped offline | P0 | S | | Diff reports identical today; dates in docs | ☐ | ☐ |
| E1-2 | Add **context modes** to the Data Agent digest: *Prep-for-AI mode* (the DAX tool reads only Prep for AI) and *agent-configured mode* (it reads the agent's own description, instructions, examples or templates and schema, and not Prep for AI). Pluggable detector, default Prep-for-AI mode | P0 (detector P1) | M | E0-1, E0-2 | Digest prints the mode and why; tests for both | ☐ | ☐ |
| E1-3 | Make guidance mode-aware: `i22`, `i38`, `i39`, `i41`-`i44`, `i55`; reword `i24`, `i29`, `i50` (context for DAX generation; unused in agent-configured mode) | P1 | M | E1-2 | Guidance, coverage matrix and tests updated; `i44` still critical | ☐ | ☐ |
| E1-4 | Limits per field and a warning at 80 percent in `i37`, `i48` and the digests | P0 | S | | Digests show the limits; tests | ☐ | ☐ |
| E1-5 | Draft text in findings follows Learn's templates (agent instructions: Objective, Data sources, Key terminology, Response guidelines, Handling common topics; data source instructions: General knowledge, Table descriptions, When asked about) | P0 | S | | `i16`, `i30`-`i36`, `i41`-`i43` findings use them | ☐ | ☐ |
| E1-6 | Add Microsoft Learn grounding to the local edition (docs MCP, same query restrictions as Rayfin) | P0 | M | | Preflight reports it; tests; README | ☐ | – |

### E2 Runtime, Q&A and instance value indexing

| ID | Task | Pri | Size | Depends | Done when | L | R |
|---|---|---|---|---|---|---|---|
| E2-1 | Show runtime facts (preview or standard; draft versus published; a published agent keeps the runtime it was published with) in the digest and report header. Informational, no verdict | P1 | S | E0-1 | Facts shown; fixtures | ☐ | ☐ |
| E2-2 | New `i78` instance value indexing prerequisites | P0 | S | E0-4 for final wording | Item, guidance, evidence, counts | ☐ | ☐ |
| E2-3 | Q&A retirement readiness: digest feature-detects the replacement setting once known; banner and docs | P1 | S | E0-4 | Both settings handled | ☐ | ☐ |

### E3 Data source context checks

| ID | Task | Pri | Size | Depends | Done when | L | R |
|---|---|---|---|---|---|---|---|
| E3-1 | New `i81` data source description | P1 | S | E0-2 | Item, guidance, tests | ☐ | ☐ |
| E3-2 | New `i82` data source instructions | P1 | M | E0-2, E1-3 | Item, guidance, tests | ☐ | ☐ |
| E3-3 | New `i83` example query library; every example is executed | P1 | M | E0-2 | Item, guidance, tests | ☐ | ☐ |
| E3-4 | New `i84` query templates; each run with test values and at least one variation, timed | P1 | L | E0-2, E5-5 | Item, guidance, tests | ☐ | ☐ |
| E3-5 | New `i85` topics for semantic models | P2 | M | Microsoft release | Item, guidance, tests | ☐ | ☐ |
| E3-6 | New `i86` configuration in force: mode, divergence from Prep for AI, verified answers converted | P1 | M | E1-2 | Item, guidance, tests | ☐ | ☐ |
| E3-7 | New `i80` domain scoping, with a proposed split and object lists | P1 | M | | Item, guidance, tests | ☐ | ☐ |
| E3-8 | Reword `i42`, `i47`, `i55` for descriptions and the new surfaces | P1 | S | E3-1 | Guidance and tests | ☐ | ☐ |

### E4 Configuration pack

| ID | Task | Pri | Size | Depends | Done when | L | R |
|---|---|---|---|---|---|---|---|
| E4-1 | Generate the pack from a finished review (section 7, item 1) | P1 | L | E3, E5-5 | Pack downloadable; unit tests on fixtures | ☐ | ☐ |
| E4-2 | Validation harness: execute examples and templates with test values and a variation; timings; plausibility; mark unvalidated | P1 | M | E4-1 | Evidence table per artifact | ☐ | ☐ |
| E4-3 | Propose, approve, verify: diff against the current configuration; copy or download; **Re-check** reads the stored definition back | P1 | M | E4-1, E0-2 | Re-check compares approved and stored | ☐ | ☐ |
| E4-4 | Optional: apply the pack to a **copy** of the Data Agent (never the original) so old and new can be compared | P2 | L | E0-2, write scope decision | Copy created; compare run | ☐ | ☐ |
| E4-5 | Adopt Microsoft's context-authoring skill when published (not in skills-for-fabric v0.3.20): local adds it to `skills/`; Rayfin registers a new Skill version with provenance | P1 | M | Microsoft release | Skill loaded; license recorded | ☐ | ☐ |

### E5 Question-to-DAX 2.0

| ID | Task | Pri | Size | Depends | Done when | L | R |
|---|---|---|---|---|---|---|---|
| E5-1 | New `i76` repeatability: three independent generations per question; compare DAX patterns and results | P0 | M | | Item, guidance, tests; opt-in or critical questions only if cost requires | ☐ | ☐ |
| E5-2 | End-to-end latency budget (about 15 s) beside the cold and warm query time of `i74`; name the slow questions | P0 | S | | `i74`, `i48` guidance and tests | ☐ | ☐ |
| E5-3 | New `i77` filter values and business terms resolve (distinct-value lookups; terms from AI instructions, verified answers, example prompts) | P0 | M | | Item, guidance, tests | ☐ | ☐ |
| E5-4 | `i75` recommends templates for slow or unstable questions | P1 | S | E5-1, E5-2 | Guidance | ☐ | ☐ |
| E5-5 | Golden set export: CSV with `question,expected_answer` plus rich JSON; mark cross-checked versus single-path | P0 | M | | Downloadable in both editions | ☐ | ☐ |

### E6 Real agent, evaluation and history

| ID | Task | Pri | Size | Depends | Done when | L | R |
|---|---|---|---|---|---|---|---|
| E6-0 | Probe the real published agent in `i40`, `i45`, `i46`, `i51`, `i52`; opt-in; keep simulation for unpublished agents | P1 | M | E0-5, E5-5 | Findings say real or simulated | ☐ | ☐ |
| E6-1 | Evaluation notebook generator (`fabric-data-agent-sdk`, golden CSV, sandbox or production stage) | P1 | M | E5-5 | Notebook downloads and imports in Fabric | ☐ | ☐ |
| E6-2 | Review history and diff (Rayfin: database; local: opt-in JSON file) | P1 | M | | Diff shows improved and regressed items | ☐ | ☐ |
| E6-3 | `i53` uses the history | P1 | S | E6-2 | Guidance and tests | ☐ | ☐ |

### E7 Report grounding

| ID | Task | Pri | Size | Depends | Done when | L | R |
|---|---|---|---|---|---|---|---|
| E7-1 | New `i79` report visual metadata: extend the report scan to visuals (titles, hidden pages and visuals); same limits as `i14` | P0 | M | | Item, guidance, tests | ☐ | ☐ |
| E7-2 | Offer report visuals as candidates for verified answers and templates | P1 | S | E7-1 | Candidates listed in findings | ☐ | ☐ |

### E8 Governance, capacity and lifecycle

| ID | Task | Pri | Size | Depends | Done when | L | R |
|---|---|---|---|---|---|---|---|
| E8-1 | Advisory appendix in the report (section 7, item 6) | P2 | S | | Text and links, no verdicts | ☐ | ☐ |
| E8-2 | Approval panel: guidance on restricting Copilot; read-back if E0-3 finds one | P2 | S | E0-3 | Panel updated | – | ☐ |
| E8-3 | `i54`: deployment pipelines (needs `Pipeline.Read.All` and a consent decision) and data agent source control | P2 | M | consent decision | Limit lifted or reconfirmed | ☐ | ☐ |

### E9 Enablers

| ID | Task | Pri | Size | Depends | Done when | L | R |
|---|---|---|---|---|---|---|---|
| E9-1 | Derive the counts (75, 57, 18, section sizes) from the checklist files in docs, UI text and tests instead of hard-coding them; replace the section-title test in `core/checklist.js` with an explicit marker in `checklist-extra.md` so new Data Agent sections are scoped correctly | P0 | S | | Adding an item or section needs no manual count or scope edit | ☐ | ☐ |
| E9-2 | Port the per-item coverage generator to the Rayfin edition, with a freshness test and a column for context mode | P0 | M | | Matrix generated and tested | – | ☐ |
| E9-3 | Parity fixtures: one set of Data Agent and Prep for AI fixtures used by both editions, with a check that they are identical | P0 | S | | Same fixtures, same digest output | ☐ | ☐ |
| E9-4 | Step planning and budgets for the new heavy items (repeatability, templates) | P1 | S | E5-1, E3-4 | Heavy items in their own steps | – | ☐ |
| E9-5 | Add the new procedures to the repository-authored `semantic-model-review` Skill (inline, since agents cannot open reference files) and publish a new version | P1 | M | items defined | Skill verified after publishing | ☐ | ☐ |
| E9-6 | Data model and UI for artifacts and history (Rayfin); downloads (local) | P1 | M | E4-1, E6-2 | Works for a signed-in user | ☐ | ☐ |
| E9-7 | Versioning: show *new since your last review*; old reviews keep rendering | P1 | S | | Old review opens unchanged | – | ☐ |
| E9-8 | Docs and validation records: what was verified live, what was not | P1 | S | each epic | Validation notes updated | ☐ | ☐ |

## 9. Phases, gates and first week

| Phase | When | Content | Exit |
|---|---|---|---|
| 0 Ship what is checkable today | now to mid-November | E0-1, E0-5, E1-1, E1-4 to E1-6, E2-2, E5-1 to E5-3, E5-5, E7-1, E9-1 to E9-3 | Items `i76`-`i80` in both editions; golden set export; counts derived; Rayfin coverage matrix; Learn grounding in local |
| 1 Adapt when previews land | end of November to December 2026 | E0-2 to E0-4, E1-2, E1-3, E2-1, E2-3, E3-1 to E3-4, E3-6 to E3-8, E4, E5-4, E6, E7-2, E9-4 to E9-8 | Items `i81`-`i84`, `i86`; configuration pack; real-agent probe; evaluation notebook; history |
| 2 Hardening | Q1 2027 | E3-5, E4-4, E8 | Topics for semantic models; optional apply-as-copy; governance advisories |

Gates (Microsoft's stated targets): standard runtime update (early November); semantic-model configuration in the data agent and query templates in public preview (end of November or early December); Q&A retirement (February 2027, extended from December 2026); publication of the context-authoring skill (date unknown).

First week: E0-1 and E0-5 (they unlock the most), E9-1, E1-1, E1-4, E5-5, E2-2, E7-1.

## 10. Assumptions, open questions and risks

**Assumptions.** Plan only on this branch. The same branch name in both repositories, no pull requests opened. New item IDs are proposals. Nothing is built against an unreleased format before E0-2 captures it. Only public information is used.

**Open questions** (answered by the spikes or by Microsoft):

1. How is *agent-configured mode* marked in the definition, and does importing from Prep for AI copy or reference it?
2. Where is the runtime flag, and is it copied when publishing?
3. What replaces the Q&A setting for instance value indexing after February 2027, and is it `indexingEnabled`?
4. Are query templates and topics stored per data source in the agent definition, on the semantic model (a new `Copilot/` part, which our Prep for AI reader would then need to read), or both?
5. Is there a read-back for the model's Copilot access setting?
6. Does the Data Agent MCP endpoint accept the Power BI-audience token our sign-in produces, or only a Fabric `.default` token, and does it return the DAX?
7. Will the context-authoring skill be published, and under which license?
8. Should repeatability (`i76`) be on by default? Recommendation: on for the critical questions, opt-in for the full set, to bound cost.

| Risk | Mitigation |
|---|---|
| Unreleased formats change | Spikes first; parsers ignore unknown keys; digests never throw; fixtures from real definitions |
| Verdicts shift for existing users | Append items; show *new since your last review* (E9-7); old reviews keep rendering |
| Cost and time grow (more items, three generations per question) | Heavy items in their own steps; critical questions only by default; measure before and after |
| Editions drift apart | Parity fixtures (E9-3), generated matrices (E9-2), same task IDs in both |
| Calling the real agent sends data to it | Opt-in, stated in the finding, published agents only |
| Write scopes for apply-as-copy | Optional, separate consent, never the original |
| Private preview content leaks into a public repository | Use only public sources; review each commit |

## 11. Working the branches

- Branch `feat/data-agent-context` in each repository, from `main`. Keep commits per task; reference the task ID.
- A task is done when: unit tests and fixtures pass (`npm test`, plus the Rayfin app's functions and frontend tests); the per-item guidance and the coverage matrix are regenerated; the feature is checked on the sample AI-ready model with the edition's review harness and the result is written in the validation notes, including what was **not** verified; no item can end as manual; stated limits appear in the finding.
- Rayfin changes that touch deployment (Skill version, data model) also need an acceptance run from a fresh clone before merging.
- Local and Rayfin changes to shared logic (digests, guidance, checklist text) land in both editions in the same week, using the same fixtures.

## 12. Phase 0 outcome (2026-11-03)

### 12.1 What was built, by task

| Task | Outcome | L | R |
|---|---|---|---|
| E7-1 | `i79` descriptive visual titles. The report scan reads pages and visuals (PBIR, and the older single-file layout), keeps hidden pages, hidden visuals and groups, and feeds `i79` with the same single scan as `i14`. | done | done |
| E2-2 | `i78` (critical): the Q&A setting that instance value indexing needs, with the storage mode of the tables, the documented default (on for Import and Direct Lake), the Q&A retirement and `indexingEnabled` shown but never judged. Final wording waits for E0-4. | done | done |
| E5-1 | `i76` **phrasing stability** (see 12.3, it is not what E5-1 said). | done | done |
| E5-3 | `i77` filter values and business terms resolve to real values. | done | done |
| E1-1 | `scripts/check-upstream` compares the bundled `checklist.md` with Microsoft's. Run on 2026-11-03: identical (56 rows) in both editions. | done | done |
| E1-4 | The documented 10,000 character limit of the AI instructions is flagged from 80 percent of it, in the digest and in `i37`. `i48` was left alone (it does not receive the digest). | partly | partly |
| E1-5 | The guidance of `i41`-`i43` follows the five headings of Learn's agent instruction template. The draft text of `i16` and `i30`-`i36` does not yet follow the templates. | partly | partly |
| E9-1 | Tests read the counts from the checklist; one test guards the 56 published rows the ids are keyed to; the README numbers are tested; a section is about a Data Agent when a `<!-- scope: dataagent -->` line says so (the two Microsoft sections are still recognised by their titles). The numbers in prose are still edited by hand. | done | done |
| E9-2 | The per-item coverage matrix (`docs/task-coverage.md`) is generated for the Rayfin edition too, with a freshness test and the limits the findings must state. Doing so found disclosures the Rayfin guidance lacked (12.4). | – | done |
| E0-1 | Partly, without creating an agent: two sample agents of the lab workspace, one per runtime, show how the runtime is stored (12.5). The digest of both editions now shows it as information. | partly | partly |
| E2-1 | The runtime (draft and published) is shown in the Data Agent digest, informational. Brought forward because E0-1 answered where the flag is. | done | done |

### 12.2 Verified live

Both editions ran `i78` and `i79` on both sample models (`ManufacturingOps`: Q&A off, two untitled cards; `ManufacturingOpsAIReady`) and `i76` and `i77` on the AI-ready one, read-only; the Rayfin edition through the live Foundry agents (the source definition fingerprint was identical before and after). Real report definitions were read: two PBIR reports and one report in the older layout. The findings were checked against the raw definitions (both models have `qnaEnabled: false` and 13 Import partitions). The runs, the numbers and the limits are in the validation notes of each repository (`README.md` of the local edition, `docs/validation.md` of the Rayfin edition). Both editions were then run end to end: the local edition through its page (a full 79-item run: 18 pass, 35 warn, 15 fail, 11 not applicable, 0 could not finish) and the Rayfin edition, built from the branch into a new environment and driven in a browser (a full 79-item review: 17 pass, 29 warn, 22 fail, 11 not applicable, 0 errors; `i76` to `i79`, the fix preview, the report, a reload and **Resume last review**).

### 12.3 Changes from this plan

- **Items: `i76`-`i79`, not `i76`-`i80`.** `i80` (domain scoping) moves to Phase 1: its advice (split a broad model into narrower agents) conflicts with `i22` and `i39` ("select the same tables in both places") until the agent-configured mode of E1-2 exists. The checklist now has 79 items: 61 for any model and 18 with a Data Agent; 11 are critical (`i78` is the new one). The new section is called "AI Readiness" (not "AI Readiness Additions").
- **`i76` is phrasing stability, not repeatability.** Three independent generations of the same question would need the real Data Agent: one agent writing them all in one conversation does not measure how much the Data Agent varies from one attempt to the next, and the finding says so. What it can test is whether three phrasings of one question (formal, conversational, with an abbreviation or a synonym) reach the same measure, filters and result. Live runs added two rules: only the wording may change (an earlier run changed "last 30 days" into "last month" and called the difference instability), and the twelve phrasings run as columns of one `ROW` query (on the Foundry agents the check once used up its whole 190 s step without running a query).
- **E5-2 (end-to-end latency budget) is dropped.** No latency budget is documented, and end-to-end latency cannot be measured without the real agent. The cold and warm query times of `i74` stay as they are.
- **E9-1 does not remove the numbers from prose.** The tests derive the counts and guard the README, but the sentences still carry the numbers.
- **The 15,000 character figure is not used.** Only the 10,000 character limit of the AI instructions is documented on Microsoft Learn; the other figure came from the video only.
- **A section can be added without touching code** only for its scope. Which Foundry agent reviews it is still decided by the section id in `agentForSection`.

### 12.4 What the Rayfin coverage matrix showed

Generating the matrix from the guidance and testing the limits against it showed that the Rayfin guidance did not make the agents state what the local edition already stated: that `i40` and `i45` played the Data Agent, that `i47` and `i53` derive from this review's own verdicts, that `i50` simulated the matching, that `i03` and `i07` are the agent's own measurements. `docs/architecture.md` claimed some of it without the guidance asking for it. The guidance now asks for each, and a test fails if it stops.

### 12.5 What the spikes answered, and what is open

- **Runtime (open question 2, partly).** In the definition of a Data Agent, the preview runtime is `experimental.enableExperimentalFeatures: true` in `stage_config.json` (the Python SDK calls it `enable_experimental_features`); the agent on the standard runtime has `experimental: {}`; an older agent has `experimental: {codeInterpreterEnabled: true}`. Learn says a published agent keeps the runtime it was published with. Whether publishing copies the flag to `published/stage_config.json` was not seen (neither sample agent is published).
- **Q&A and `indexingEnabled` (open question 3).** Both sample models have `qnaEnabled: false` and `indexingEnabled: true`, so the flag is set independently of Q&A. What it controls is still undocumented.
- **Report formats.** Real PBIR and older-layout definitions were read; hidden PBIR pages, hidden PBIR visuals and groups did not occur in the lab workspace, and how the older layout marks a hidden visual was not seen.

### 12.6 Not done in Phase 0, and why

| Task | Why |
|---|---|
| E0-5 (call a published agent's MCP endpoint) | Not attempted: needs a published agent and the token and endpoint details, which are the point of the spike. |
| E1-6 (Learn grounding in the local edition) | Needs the same restricted-query policy as the Rayfin edition (no customer names or identifiers may leave in a search query); deliberately not rushed. |
| E5-5 (golden set export) | Needs the expected answers computed by executing the saved DAX at export time with the user's token (Rayfin) and a structured question set that the local edition does not have. |
| E9-3 (parity fixtures) | The two editions still keep their own fixtures; the ported digests were each tested, not compared with each other. |
| E1-2, E1-3, E2-3, E3, E4, E6, E7-2, E9-4 to E9-8, E8 | Phase 1 and 2: they depend on Microsoft's releases (section 9). |

### 12.7 Not verified

The pass path of `i78` (no model with Q&A on was available and the models are read-only here); run-to-run variation of the four new checks (a few single runs: `i76` was stable, 4 of 4, in the Rayfin browser run and was not, 3 of 4, in the other runs); the new checks in the live Rayfin environment (a new environment built from the branch ran them in a browser; the live one was redeployed from the branch the same evening and lists them, but no review was run there by that check; reviews were run there afterwards, and its Data Agent checks on 2026-11-08, see `validation.md`); hidden pages, visuals and groups in real PBIR reports; hidden visuals in real older-layout reports; the replacement of the Q&A setting (not documented).
