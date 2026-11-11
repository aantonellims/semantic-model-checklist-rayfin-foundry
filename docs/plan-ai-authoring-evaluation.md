# Plan: AI-readiness rules, Improve page, Evaluate page

Branch `feat/ai-authoring-evaluation` in `semantic-model-checklist-rayfin-foundry` (Rayfin edition). Prepared 2026-11-11; **v2 the same day** (adds the CI/CD route in D1 and attaches each experiment to the phase it protects).
**Status: proposal. Nothing is built, deployed or changed.** On "go" this file is committed to the branch as `docs/plan-ai-authoring-evaluation.md`.

## 1. What was asked

1. Apply the earlier advice in a feature branch: distil the AI-readiness rules into our own guidance, tag findings "agent-editable" vs "user configuration", group the summary by that tag, turn `Copilot/*` fixes into paste-ready drafts, detach `semantic-model-authoring` from the three reviewers.
2. **Improve page**: an agent that follows the `semantic-model-authoring` *Semantic Model AI Readiness* workflow (and other skills where they fit) so the user can act on the model and apply recommendations. The original must be backed up before the first change.
3. **Evaluate page**: a writer agent produces ~25 grounded business questions with ground truth (simple to complex); an evaluator agent runs them over the model; the result is a confidence score before the model is made available to Copilot and MCP (the final approval at the bottom of the app).
4. (Follow-up) Let the proposed changes go through a CI/CD process, keep the backup somewhere it can be downloaded again, and re-apply (restore) through the same process.

## 2. Facts that shape the plan

| # | Fact | Source | Consequence |
|---|---|---|---|
| 1 | The app is read-only and says so ("The source model is never changed"). Only reads exist in `fabricItems.ts`; the fix preview is copy-only. | README, `fabricItems.ts`, `engine.ts proposeFix` | Direct apply would be the first write: it goes behind a flag, a backup gate and a changed README promise. The CI/CD route keeps the app read-only. |
| 2 | The sign-in token already carries `SemanticModel.ReadWrite.All` (needed by `getDefinition`). Fabric `updateDefinition` needs read+write on the model and that scope; it is a long-running operation; it does not touch the sensitivity label. | `userAuth.ts BASE_SCOPES`, Learn *Update Semantic Model Definition* | No new consent to apply. The user's own permission is the limit. |
| 3 | A review works on an immutable snapshot taken at load (`model-definition` artifact, SHA-256 fingerprint). | `review.ts prepareReview` | After an apply the snapshot is stale: re-baseline it and re-check. |
| 4 | One invocation must finish in 250 s; the page drives the checks 1 to 3 items per step and recovers lost steps. | `review.ts runReviewItems`, PR #6 | Generate, evaluate and propose-all reuse the page-driven loop, one unit per step. |
| 5 | Live DAX goes through the Power BI authoring MCP with the user's token; agents only get a read-only `run_dax`. | `powerbi.ts PowerBiQueries` | Writer and evaluator reuse it. |
| 6 | Question-to-DAX (i70-i77) has the same agent write 8-10 questions and grade itself; the Data Agent checks "play" the agent (i40, i45, i51). | `foundryGuidance.ts`, `semantic-model-review/SKILL.md` | No independent ground truth, no blind evaluator, no score. The new pages add them; the 79 items stay. |
| 7 | Agents are data: `infra/foundry-native/agents.json` + tool sets in `infra/agents/tools.json` + `AGENT_NAMES` in `foundry.ts`. Native agents must not expose `load_skill`/`read_skill_reference` or any harness built-in (`verifyNativeDefinition`). | `deploy-agents.mjs` | Adding agents is cheap. Skill reference files stay unreadable: rules must live in a `SKILL.md` or in instructions. |
| 8 | The packaged AI-readiness reference equals GitHub `main`. Its policy: AI instructions, AI schema/synonyms and verified answers are configured by the user in "Prep data for AI"; an agent may draft them, not author their persisted form. | `semantic-model-authoring/references/` | Prep-for-AI items become drafts. TOM metadata is applied. |
| 9 | The fix preview edits `Copilot/*` on a copy; whether the service applies an edited `Copilot/` part was never tested. | `docs/validation.md` | P1 switches to drafts; P0 tests it (informational). |
| 10 | The final approval needs every check run and every actionable item ticked, and records the model fingerprint. | `approval.ts evaluateGate`, `ApprovalPanel.tsx` | The evaluation joins that gate. |
| 11 | Fabric IQ MCP (GA, read-only, no natural-language answer tool, delegated `Item.Read.All` + `Item.Execute.All`) and the Power BI Consumption MCP (preview; `Generate Query` uses Copilot's own DAX engine; needs a Copilot license and a tenant setting) exist. | Learn MCP pages | Optional "real engine" evaluator modes, if P0 proves them. |
| 12 | Parallel load once stalled the Foundry harness for tens of minutes. | `docs/architecture.md` "Load sensitivity" | Concurrency 2 by default, measured before raising. |
| 13 | CI/CD building blocks exist: the Fabric Git APIs (status, commit to Git, update from Git); `fabric-cicd` (supports `SemanticModel`, deploys `<Name>.SemanticModel` folders, and **unpublishes items that are missing from the repository** unless told not to); `updateDefinition` accepts service principals when the tenant setting "Service principals can use Fabric APIs" is on. | Learn (Git automation, identity support, `updateDefinition`), `fabric-cicd` docs | The change set can leave the app as a pull request and be applied, verified and rolled back by the customer's own pipeline. The same update call is used, so the data and role questions of P0-1 apply to every route. |

## 3. Design decisions (defaults; overrule any)

**D1. Backup and apply: three routes, one change set.** Whatever the route, the unit of work is the same **change set** (ordered edit operations, risk tiers, finding ids, and the fingerprint of the live definition it was built on). Only the way it reaches the model differs.

| Route | Who writes to Fabric | Backup | Restore | Needs |
|---|---|---|---|---|
| **1. CI/CD** (recommended default for real models; the app stays read-only) | The customer's pipeline, with its own service principal | Baseline commit in Git, a CI artifact, and the app's ZIP | Re-run the restore workflow on an older commit | A repo, a pipeline, a service principal, the tenant setting "Service principals can use Fabric APIs" |
| **2. Direct apply** (dev and demo; flag `MODEL_WRITES`, off by default) | The app, with the signed-in user's token | App database plus ZIP | "Undo" button | Nothing extra |
| **3. Fabric Git sync** (workspace already Git-connected) | Fabric ("Update from Git") | Git history | Revert, then update | A Git-connected workspace |

- **Backup = the raw definition parts exactly as Fabric returns them** (path, payload, SHA-256 per part) plus a manifest, in the layout of a PBIP semantic-model folder (`<Name>.SemanticModel/`: `.platform`, `definition.pbism`, `definition/`...), which is also what Fabric Git and `fabric-cicd` use. It covers the definition only: not data, permissions, RLS membership or refresh schedule (the UI says so). Three copies: the app database (instant, but only as durable as the app), a ZIP download, and Git history or a CI artifact (durable).
- **Route 1, export for CI/CD.** The Improve page builds a **bundle**: the proposed model folder, the pre-change folder, a unified patch, `change-set.json` (workspace and model ids, finding ids, risk tiers, base fingerprint) and `apply-bundle.ps1/.sh` (creates a branch with two commits, "baseline" then "changes", pushes it and runs `gh pr create`; the app never holds a Git credential in v1). The PR body lists the findings with their routes and risk tiers. On merge, the **workflow template** (GitHub Actions and Azure DevOps) runs: export the live model as the backup (artifact; the baseline commit is the long-term copy), drift check against `change-set.json`, publish, re-export and verify, report. **Restore** is the same workflow run on an older commit. Safety rules in the template: one model only, `SemanticModel` only, never delete (`fabric-cicd` unpublishes items that are missing from the repo unless told not to), the target workspace fixed in repository variables (never taken from the bundle), a service principal through OIDC (no stored secret), an environment approval before the job. A team that already has Fabric CI/CD skips our template: the PR is all they need.
- **One engine, two front doors.** The shared apply core (replay, `updateDefinition` as a long-running operation, re-read and verify, restore) is a small Node module with a CLI (`scripts/model-ci.mjs`: `backup`, `verify`, `apply`, `restore`). CI calls it with a service-principal token; Route 2 calls it from the app with the user's token. `fabric-cicd` stays a documented alternative; P0-7 compares the two.
- **Enforced backup (Route 2).** `applyChangeSet` refuses unless a backup of the *current live* definition exists and re-reads identical. Backup #0 (pristine) is never overwritten; every apply and restore adds a snapshot; keep the last 10 plus #0.
- **Git hints (Route 3).** A Git-connected workspace is detected (existing `readGitConnection`, plus the Git status API): before an export the app shows uncommitted or incoming changes, so the Git baseline is the live model.
- **Dev-workspace branch-out** is advised, not depended on. **"Try on a copy"** (create `<name> - AI draft`, test, promote) is optional (P3-12): a copy of an Import model has no data until refreshed and re-credentialed, so it only helps Direct Lake (and similar) models. The experiments decide.
- **"Open PR" from the app** would need a Git credential (Azure DevOps through the user's own token; GitHub through a GitHub App): a security decision, so it is not in v1 (P3-13).

**D2. Agents never write.** The improver edits an in-memory copy through exact-string replace tools; the app records each edit as an operation (a journal). Only code, after explicit approval, replays the selected operations on the *live* definition: the shared apply core, run by CI (Route 1) or by the app (Route 2). A replay that no longer matches (the model changed) aborts with no partial apply.

**D3. Risk tiers, enforced by a TMDL line classifier plus a path allowlist.**
- **Safe** (pre-selected): descriptions (`///`), `isHidden`, `formatString`, `displayFolder`, `summarizeBy`, `dataCategory`, new measures.
- **Review** (off by default, with impact notes): changed DAX, renames, relationships, data types, sort-by. A rename can break reports that bind by name.
- **Blocked** (never applied by the app): RLS roles, expressions and partition/source M code, table deletion, `.platform`, `definition.pbism`, `Copilot/*` files.
- Models with a `refreshPolicy`, or whose experiment result (P0-1) shows data or RLS membership lost on update, are blocked on every route that calls `updateDefinition`; the bundle then says why.

**D4. Prep-for-AI artifacts are drafts.** AI instructions, AI schema/synonyms, verified answers, example prompts: the agent returns a paste-ready draft, the target place in "Prep data for AI", and the steps; the UI has a copy button and a link to the model page. The experimental "write `Copilot/` parts" option stays off unless P0-2 shows the service honours it, and then only behind its own flag.

**D5. Write flag (Route 2 only).** `MODEL_WRITES=enabled|disabled` deployment setting (a deploy-script parameter): `disabled` in `main` deployments until you decide, `enabled` in the feature environment. Disabled = the Improve page still proposes, shows diffs, exports the CI/CD bundle and offers patch/ZIP; it cannot apply. Routes 1 and 3 need no write capability in the app, so the README promise ("the source model is never changed") stays true for them.

**D6. Evaluate = writer with full access, evaluator blind.**
- Writer sees the whole model and a business-context note; it returns ~25 questions: about 8 simple, 9 medium, 5 complex, 3 negative or ambiguous (negative = not answerable; ambiguous = accepted variants), each with reference DAX, and for 5 of them an independent cross-check DAX. The **app** (not the agent) executes the reference DAX, rejects empty or erroring questions (one repair round) and freezes the ground-truth rows; reference DAX is re-run at the start of every evaluation.
- The user reviews, edits, deletes or adds questions, or imports a golden set (CSV `question,expected_answer`); the set can be exported in the Fabric Data Agent evaluation format.
- Evaluator sees only what Copilot sees: AI-visible tables, columns and measures (via `aiSchemaSelection`), descriptions, synonyms, AI instructions, verified-answer triggers, relationships; no measure expressions, no ground truth, no raw TMDL. Tools: `get_ai_context`, `run_dax`, `submit_answer(dax, answer, status: answered | needs_clarification | cannot_answer)`.
- A **deterministic comparator** (not an LLM) scores each question: tolerance on numbers, ordered or unordered rows, extra columns allowed, negatives pass only on `cannot_answer`, ambiguity variants. Confidence = difficulty-weighted pass rate with a breakdown by difficulty and category. It is a signal for finding gaps, not a certification, and the page says so.
- Backends: **A simulated Copilot** (default; no extra licence). **B1 Fabric IQ MCP tools** and **B2 Power BI MCP `Generate Query`** only if P0-4 passes (extra scope `Item.Execute.All` requested incrementally; B2 consumes Copilot capacity). Every result is labelled with its backend.

**D7. Gate.** `evaluateGate` gains an optional evaluation input. The approval panel shows the latest score and whether it belongs to the current fingerprint. Default = advisory: below the threshold (80 %) or no evaluation needs an explicit acknowledgment; a setting makes it blocking.

**D8. Improve follows the skill's six steps.** (1) scope and business context (a form, replaces `ask_user`; the context also feeds the question writer); (2) inventory (snapshot and prior findings); (3) evaluate and route (agent-editable vs user configuration); (4) present by severity with routing tags; (5) apply approved changes (export for CI/CD, or direct apply with backup, replay and verify); (6) save, validate, test: the Evaluate page is step 6.

**D9. Skills per agent.** Improver: `semantic-model-authoring`, `semantic-model-review`, `powerbi-modeling`. Writer: `semantic-model-consumption`, `fabriciq`, `semantic-model-review`. Evaluator: `fabriciq`, `semantic-model-consumption`. Reviewers: authoring detached. No new skill is registered: the distilled AI-readiness rules go into `semantic-model-review` (v5), which every reviewer already loads.

**D10. Rollout.** Integration branch `feat/ai-authoring-evaluation`; one PR per phase into it; deploy the branch as a **separate environment** (own workspace and Foundry project; agent names are per project and would otherwise overwrite the live agents). `main` and the live app stay untouched until you approve. Merge to `main` after live validation.

## 4. Phases and tasks

Order: P1, then experiments P0-4 to P0-6, then P2 (Evaluate, read-only), then experiments P0-1 to P0-3 and P0-7, then P3a (Improve through Route 1: the app stays read-only), then P3b (Route 2, direct apply: optional), then P4. Evaluate comes before Improve because it adds no write risk and is the yardstick that proves an Improve change helped. Reordering is cheap: they are separate PRs.

### P0. Experiments (size S): "try before we build"
Each is a small test on a throwaway copy that answers one yes/no question the documentation cannot. Nothing touches your real models or the live app. Each runs right before the phase it protects. They need a scratch workspace on the F8 capacity and, for P0-7, a throwaway private repository; both are deleted afterwards.

| ID | Runs before | The question in plain words | Task | Done when |
|---|---|---|---|---|
| P0-1 | P3 | If we push a model's own definition back, does anything change or vanish (data, role members, incremental-refresh history)? | Round trip on a scratch copy: `getDefinition`, no-op `updateDefinition`, `getDefinition`; Direct Lake and Import models; an RLS role with a member; a table with a refresh policy; `Copilot/` parts; `.platform`; LRO time. | Parts byte-identical; data still there (`COUNTROWS`); RLS membership kept or the model class blocked; allow and block list written. |
| P0-2 | P3 | Does Power BI use AI instructions written straight into the definition? | Push an edited `Copilot/Instructions/instructions.md` to the scratch copy and look at Prep data for AI. | Yes/no recorded; default stays "drafts only". |
| P0-3 | P3 (optional) | Can we make a working copy of a model from its definition and query it? | Create an item from a definition, query it, delete it. | Go/no-go for "try on a copy" per storage mode. |
| P0-4 | P2 | Can the app call the real Copilot query engine, or Fabric IQ, with the user's token? | Call Fabric IQ MCP and `Generate Query` from a function with the user's delegated token. | Scopes, tenant settings, latency and capacity cost recorded; B1/B2 go/no-go. |
| P0-5 | P2 | Can an agent that sees only what Copilot sees answer sample questions? | 5 questions on `ManufacturingOpsAIReady` with only the AI-visible context. | Time and tokens per question; DAX quality judged. |
| P0-6 | P2 | How many agent steps can run at once before Foundry stalls? | Concurrency probe (2, then 3 steps). | Safe concurrency recorded. |
| P0-7 | P3 | Can a pipeline job apply a model folder with a service principal and keep the same item, its reports, data and roles? | Throwaway repo and workflow: GitHub Actions, OIDC service principal, the shared apply core and `fabric-cicd` side by side, on the scratch workspace; restore from an older commit. | Item id unchanged; no duplicate model; the template's safe settings written down; behaviour on a Git-connected workspace noted. |

### P1. The earlier advice (size M, read-only)
| ID | Task | Done when |
|---|---|---|
| P1-1 | Distil the AI-readiness rules into `semantic-model-review` (v5) and the guidance of i16-i38 and i76-i77: 200-character description limit, AI-instruction DO/DON'T, polarity, clarification rules, prioritised tables, visualisation preferences, "change AI visibility only when it should differ", foundation-first order. Record the source hash in `SKILL-PROVENANCE.md`; a test fails if the upstream reference changes unreviewed. | Skill and guidance updated; provenance test green. |
| P1-2 | Detach `semantic-model-authoring` from model, dax, prepai (new agent versions); fix `agents.test.js` expectations. | Published definitions verified; fewer tokens per step measured. |
| P1-3 | Deterministic `routeOf(item, finding)`: `agent-editable`, `user-config`, `data-agent`, `service-only`, `process`; badge in UI, report and approval summary. | Table-driven tests over all 79 items; badge visible. |
| P1-4 | Summarizer groups by route and orders foundation-first. | Prompt and tests updated; sample summary checked. |
| P1-5 | Paste-ready drafts for `user-config` fixes (`finish_draft` tool); no more `Copilot/*` edits in diffs; copy button and link in the drawer. | Preview of an `i30-i38` finding shows a draft, not a diff. |
| P1-6 | Regression on `ManufacturingOpsAIReady`: the 18 Data Agent items, i01-i15, i57-i77 against the 11-03 and 11-08 baselines. | Verdict classes unchanged except documented flips; recorded in `validation.md`. |
| P1-7 | Docs: architecture, usage, task-coverage, SKILL-PROVENANCE. | `docs-commands` test green. |

### P2. Evaluate (size L, read-only)
| ID | Task | Done when |
|---|---|---|
| P2-0 | App shell: Review / Improve / Evaluate tabs with shared session and run context; no behaviour change. | Existing frontend specs green. |
| P2-1 | `EvalRun` entity (+ artifacts), owner-scoped; "delete my evaluation data". | Additive schema; deploys like `ReviewApproval` did. |
| P2-2 | Question writer agent and tools; batches of 5; app executes reference DAX and freezes ground truth. | 25 questions, all reference DAX run non-empty on both demo models. |
| P2-3 | Questions editor: edit, delete, add, import CSV, export Data Agent format. | Round trip tested. |
| P2-4 | Evaluator agent, `get_ai_context`, `submit_answer`; blind to ground truth and raw TMDL. | Probe from P0-5 repeated end to end. |
| P2-5 | Comparator and scoring with at least 30 table-driven cases. | Unit tests green. |
| P2-6 | Run orchestration: one question per step, concurrency per P0-6, stop/resume, recovery reused. | Run survives a page reload. |
| P2-7 | Results UI: gauge, per-question table, evaluator DAX vs reference, result diff, root-cause tags. | Screenshots in docs. |
| P2-8 | Gate: score and staleness in the approval panel; advisory with acknowledgment; blocking setting. | `approval.test.mjs` extended. |
| P2-9 | If P0-4 is go: B1 and/or B2 backend with incremental scope. | Results labelled by backend. |
| P2-10 | Live validation on `ManufacturingOps` and `ManufacturingOpsAIReady`: baseline scores, two runs for flakiness, duration, token cost. | Recorded in `validation.md`. |

### P3a. Improve through Route 1 (size L; the app stays read-only)
| ID | Task | Done when |
|---|---|---|
| P3-1 | Change-set engine: operation journal, replay on the live definition, conflict detection, TMDL line classifier, path allowlist, size caps. | At least 40 table-driven tests; blocked kinds refused. |
| P3-2 | Backup service: raw parts, manifest, verification by re-read, artifact + `ModelBackup` row, list, ZIP download (PBIP layout), retention. | Restore from a backup gives byte-identical parts. |
| P3-3 | Improver agent: tools (read/list/search, recorded `replace_in_model_file`, `propose_draft`, `finish_proposal`, `no_change`), instructions following the six steps. | Proposals for 5 findings reviewed by hand. |
| P3-4 | Improve page: context form, plan grouped by route and risk, diffs and checkboxes, drafts, "Export for CI/CD", backups list, Git-connected hint. | Browser run end to end. |
| P3-5 | Bundle export: proposed and pre-change model folders, patch, `change-set.json` (base fingerprint), PR body, `apply-bundle.ps1/.sh` (branch, two commits, `gh pr create`). | A bundle applied to a scratch repo produces the expected PR. |
| P3-6 | Shared apply core and `scripts/model-ci.mjs` (`backup`, `verify`, `apply`, `restore`): drift check, all parts round-tripped, `updateDefinition` LRO with host allowlist, re-read and verify (non-target parts identical, targets match), automatic restore on a failed verification. | Failure injection: 403, LRO failure, drift, verification mismatch. |
| P3-7 | CI kit: GitHub Actions and Azure DevOps templates (backup, drift check, apply, verify, restore on an older commit), OIDC service principal, environment approval, repository variables for the target; setup guide (tenant setting, workspace role, branch protection). | Template run green on the scratch workspace; the restore run restores byte-identical parts. |
| P3-8 | Reload after deployment: "Reload model" re-snapshots the live definition, compares it with the expected one, marks affected findings stale and re-runs them; optional Evaluate; before/after delta; sign-offs become "verified". | Delta visible on the demo model. |
| P3-9 | Live validation of Route 1 on a scratch copy, then on `ManufacturingOpsAIReady` with your OK. | Restore leaves the definition byte-identical. |

### P3b. Route 2, direct apply (size M; optional; behind the flag)
| ID | Task | Done when |
|---|---|---|
| P3-10 | `MODEL_WRITES` flag and deploy-script parameter; README wording ("read-only by default; writes only on the Improve page, after a backup and an explicit confirmation"). | Disabled = cannot apply (tested). |
| P3-11 | Apply and restore services on the shared core, with the user's token: enforced backup of the current live definition, typed confirmation (the model name), append-only `ModelChange` audit, re-baseline of the snapshot and fingerprint, "Undo last apply". | Failure injection as in P3-6; round trip proven. |
| P3-12 | Optional: try on a copy, evaluate, promote (only if P0-3 is go). | Copy removed afterwards. |
| P3-13 | Optional, later: "Open PR" from the app (Azure DevOps through the user's token, or a GitHub App). Needs its own security review. | Not in v1. |

### P4. Release (size M)
| ID | Task | Done when |
|---|---|---|
| P4-1 | Independent code review and a security review of the shared apply core, the CI kit and the write path. | Findings fixed. |
| P4-2 | README, screenshots, usage, counts (eight agents), `validation.md`. | Docs current. |
| P4-3 | Fresh end-user deployment of the branch (new agents, tables, flag), then teardown. | Acceptance run green. |
| P4-4 | PRs to `main` per phase; CI green (scripts matrix, typecheck, lint, test, validate:functions, build:fabric). Deploy to the live app only after your OK. | Merged. |

## 5. Risks and mitigations

| Risk | Mitigation |
|---|---|
| An update loses something outside the definition (RLS members, incremental-refresh partitions, Import data). This holds for every route, CI included: the same update call runs. | P0-1 tests it first; classes that fail are blocked; the backup covers the definition only and the UI says so. |
| The simulated evaluator differs from real Copilot. | Labelled as a simulation; B1/B2 real-engine modes if P0-4 passes; the score is a gap-finder. |
| Wrong ground truth (the writer's DAX is wrong). | The app executes it; cross-check on 5 questions; human review step; golden-set import. |
| Prompt injection through model metadata. | Agents have no write or network tools; text from the model is data; classifier and allowlist re-check every operation in code. |
| Rename or DAX change breaks reports. | Risk tiers: off by default, impact note. |
| Harness stalls under load. | Concurrency 2, measured; existing recovery logic. |
| Stored result rows are customer data. | Owner-scoped, size-capped, deletable. |
| Existing deployments lack the new agents. | `foundryStatus` already reports missing agents; upgrade note: re-run the agent deployment step. |
| `fabric-cicd` removes items that are not in the repository. | The template publishes one model, scoped to `SemanticModel`, with unpublish off; P0-7 checks it. |
| A Git-connected workspace drifts from Git after a pipeline publish. | The template has a "Git sync" variant (update from Git); the Git status is shown before an export. |
| The pipeline's service principal can write to every model in its workspace. | A dedicated principal with Contributor on one workspace, an environment approval, and the target fixed in repository variables. |
| CI/CD setup is heavy for small teams. | Route 2 (direct apply, flag) stays available for dev and demo; the bundle and `apply-bundle` script make the PR a single command. |

## 6. Assumptions I made (say if any is wrong)

1. Rayfin edition only; the local (GitHub Copilot) edition gets the P1 rules and tags later if you want.
2. Order P1, P2, P3a, P3b, P4, with each experiment run right before the phase it protects.
3. Route 1 (CI/CD; the app stays read-only) is the recommended default for real models; Route 2 (direct apply, flag) is for dev and demo; "try on a copy" and "Open PR" are optional and later.
4. Prep-for-AI artifacts are drafts, never written by the app.
5. `MODEL_WRITES` is off in `main` deployments and on in the feature environment.
6. The evaluation gate is advisory by default.
7. The question count is 25 and configurable.

## 7. Validation strategy

Unit tests for every pure part (router, classifier, journal replay, backup manifest, comparator, gate); frontend specs for the new pages; fake-Fabric tests for apply and restore failure paths; live runs on a scratch workspace first (and a throwaway repository for the CI kit), then on the demo models; an independent code review; a fresh end-user deployment; evidence recorded in `docs/validation.md` as before.
