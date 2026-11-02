# Semantic Model Checklist Agent

**Two editions, the same checklist workflow:**

| Edition | Agent backend | Where it runs | Guide |
|---|---|---|---|
| `main` | Your own GitHub Copilot account | Your computer | [Run locally](#run-locally-with-github-copilot) |
| `feat/rayfin-foundry` | Five Foundry Copilot-harness agents with nine native Skills; no GitHub Copilot subscription for app users | Fabric Apps / Rayfin | [Deploy and use the Foundry edition](docs/foundry-rayfin.md) |

This branch contains the Foundry edition and its Azure/Rayfin deployment automation. It keeps the local app available; `npm start` still starts the local Copilot edition, not the hosted Foundry backend.

**Status of the Foundry edition.** The hosted Rayfin app runs on the five native Foundry agents (Microsoft Copilot harness, nine versioned Skills, Microsoft Learn MCP), with per-user Microsoft sign-in that **reuses the Fabric account you are already signed in with** (no button, pop-up or account chooser; a tenant administrator approves the sign-in app once, otherwise each user sees Microsoft's one-time permission screen), workspace/model pickers scoped to what each user can see, a **Done** sign-off per remediation and a final "Copilot approval" step. A full live 57-check review of a sample model recorded 56 verdicts in about 50 minutes (the 57th check stalled on the preview harness and can be retried), and the source model was left unchanged. What was **not** verified is listed in the [validation evidence](docs/foundry-rayfin.md#validation-evidence-2026-10-31). After the tenant-wide consent was granted, the silent sign-in inside the Fabric portal, the automatic listing of the user's 98 workspaces, loading a model and running a first batch of checks (3 of 57, with the report) were verified live; the full-page redirect sign-in in the app's own tab, a complete 57-check review and the final approval inside Fabric still need a person.

Paste a Power BI / Fabric semantic model URL. A GitHub Copilot agent runs a **readiness checklist** against the live model, executes the checks itself (Best Practice Analyzer rules, memory analysis, DAX best practices, DAX it writes and runs), and gives end-user-friendly findings with **"What to do"** steps and a **diff preview** of the fix.

- Checklist = Microsoft's [Semantic Model Data Agent Checklist](https://github.com/microsoft/fabric-toolbox/blob/main/samples/data_agent_checklist_notebooks/Semantic%20Model%20Data%20Agent%20Checklist.md) (`checklist.md`) + two sections added here (`checklist-extra.md`): **DAX Best Practices** and **Question-to-DAX Validation**.
- The agent reads the model through the hosted **Power BI authoring MCP** with *your* Fabric token. It is read-only (a permission guard rejects every write).
- The two **Data Agent** sections only appear if you also paste the URL of an existing Data Agent.

## Run locally with GitHub Copilot

**`main` is the restored local version.** The web UI, Express API, GitHub Copilot runtime, skills, and MCP integration run on your computer. No Rayfin deployment or active capacity for hosting this app is required. The source semantic model must still be available in Fabric.

**Prerequisites:** Node 24 LTS, Git, a GitHub account with Copilot, and access to the semantic model. Reading its definition requires **Read + Write** permission, although this app does not modify it.

```powershell
git clone <repository-url> semantic-model-checklist-agent
cd semantic-model-checklist-agent
npm ci
npm start
```

Replace `<repository-url>` with this repository's HTTPS clone URL from **Code**, or your fork's URL. Repository access and Copilot authentication are separate: every user runs their own local instance with **their own GitHub Copilot account**. No account, token, tenant, workspace, or semantic model is preconfigured by the repository.

Open **http://localhost:3000** and keep the terminal running. Complete Microsoft sign-in in the app, select the Copilot model, and paste your semantic model URL. Runs and findings are held in memory and disappear when the server restarts.

The default Copilot mode reuses the launching user's existing local Copilot login. No developer or repository-owner account is selected in code. If no usable login exists, authenticate the project-local CLI with **your own Copilot-enabled account** first:

```powershell
npx --no-install copilot login --web-flow
npm start
```

Alternatively, **Sign in with a different GitHub account** in the local UI uses the CLI's browser flow with a localhost callback. GitHub authorization is handled on GitHub's own site, never by entering your password in this app.

The current account is shown dynamically next to the model picker. If you explicitly supply `GH_TOKEN`, `GITHUB_TOKEN`, or `COPILOT_GITHUB_TOKEN`, it must belong to the user running the app; the runtime may prefer it over cached CLI credentials. No tokens are bundled or committed. Do not share a running single-user instance or its `.copilot-home` credentials between users.

## MCP and skills: configured automatically for this app

You do **not** need to manually register a Power BI MCP server in your personal Copilot configuration or install a Fabric plugin bundle to run this app. The repository includes its required skills, and `src/agent.js` attaches them and the MCP server to each review/fix session through the Copilot SDK.

| Component | Configuration and scope |
|---|---|
| Power BI authoring MCP | Server name `powerbi-modeling`, hosted at `https://api.fabric.microsoft.com/v1/mcp/powerbi/authoring`. The app supplies your signed-in Fabric token for model inspection and DAX queries. `PBI_MCP_URL` can override the endpoint; no override is needed normally. |
| [`semantic-model-review`](skills/semantic-model-review/) | Bundled procedures for checklist evidence, TMDL inspection, Best Practice Analyzer rules, memory/performance analysis, DAX best practices, and question-to-DAX validation. |
| [`powerbi-modeling`](skills/powerbi-modeling/) | Bundled Power BI/Fabric semantic-model guidance and references for star schemas, relationships, DAX, performance, and security roles. |
| Session safeguards | The app limits the available tools and applies its review permission guard. Generic authoring examples in a skill do not authorize changes to the live model; fixes operate on an in-memory copy. |

**This is app-scoped setup, not a global Copilot installation.** It does not install the entire Fabric skills ecosystem (Spark, Warehouse, pipelines, administration, etc.) or the optional Microsoft Learn MCP server. Those are not required by this semantic-model checklist. The local SDK can read your existing Copilot configuration for authentication, but the app explicitly supplies the tools and skills it needs.

At startup, preflight checks Copilot authentication, the available model list, both skill files, and MCP endpoint reachability. The UI displays configuration problems. You can inspect the same non-secret status in PowerShell while the server is running:

```powershell
Invoke-RestMethod http://localhost:3000/api/copilot/status |
  Select-Object ready, mode, auth, skills, mcp, problems |
  ConvertTo-Json -Depth 6
```

Expect `ready: true`, authenticated Copilot, both skills marked `found: true`, and `mcp.reachable: true`. MCP reachability alone is not proof of authorized model access: complete Microsoft sign-in and run a check against a model you can access. A missing Copilot login, missing skill, or unreachable MCP is surfaced explicitly rather than treated as a successful review.

## Rayfin versions

The hosted GitHub Copilot experiment is preserved on **`feat/fabric-hosted-copilot`**, not deleted or promoted to `main`. Its runtime and model loading worked in Fabric, but the complete GitHub authorization/checklist/report flow was not validated. It is **not the recommended version**.

The **Foundry edition is implemented on `feat/rayfin-foundry`**. Rayfin hosts the same UI, authentication, caller-scoped review records and functions. Five `smc-native-*` agents use **Foundry's Microsoft Copilot harness and real versioned Power BI/Fabric Skills**, including explicit BPA, model-storage/memory and performance procedures. These are native Skill resources, not `load_skill` function declarations.

Reviewer agents also have an authenticated, approval-gated native Power BI MCP connection. Its separate Foundry identity is not silently granted customer-model access: Help is allowed, and actual read-only model queries use the app's authenticated, GUID-pinned MCP bridge. Analyzer procedures do not pretend to be canonical notebook/VertiPaq/Desktop executors: the rows that the published checklist words as notebook or desktop work (Best Practice Analyzer, Memory Analyzer, Performance Analyzer, the Data Agent SDK and diagnostics logs) are reworded here to say that the agent does them, and the Best Practice Analyzer finding states which rules it assessed. The harness preview does not support Foundry Memory stores; durable review state stays isolated by caller in Rayfin.

The model, DAX and Prep for AI reviewers additionally have a real `microsoft-learn-semantic-models` Skill and the public **Microsoft Learn MCP**. They retrieve first-party semantic-model/Data Agent best practices, Prep for AI and DAX guidance, with approved generic queries, canonical article URLs and citations. No customer model content is permitted in public searches. Prompt/reasoning optimization remains gated: the portal's full Agent Optimizer currently excludes Copilot-harness agents.

**Per-user access.** The app signs you in to Microsoft by itself with the Fabric account you are already using (an Entra sign-in app registration created by the deployment script; no button, pop-up, account chooser or second login). It first tries silently; otherwise a tab's page goes to Microsoft and straight back, and inside the Fabric frame it links to the app's own tab. It then lists the **workspaces and semantic models that *you* can see** and lets you pick a **workspace → semantic model → optional Data Agent**; every model read and DAX query runs with that user's own token, never the app owner's. Opening the app always starts on the pickers: your last review is only offered as **Resume last review**, never shown as already loaded. **One thing needs a tenant administrator, once:** Microsoft cannot sign anyone in silently until the sign-in app has been approved (run the deployment with `--grant-admin-consent`, or approve the printed admin-consent URL); until then each user sees Microsoft's one-time permission screen. Each flagged finding gets a **Done** checkbox for remediation sign-off, and a gated **final approval** step records the *Approved for Copilot* and *Copilot and Microsoft's MCP tools* decisions (the first is a manual attestation; the second can be requested through an undocumented Power BI endpoint that has no read-back, so the app never calls it verified). See [what is and is not verified](docs/foundry-rayfin.md#user-sign-in-scoped-selection-remediation-sign-off-and-final-approval).

**No manual checks.** Every line of the checklist is executed by an agent, and a `manual` verdict is rejected by the engine. The agents read the Prep for AI settings (AI instructions, verified answers, AI data schema) from the semantic model definition, scan the workspace's reports for report-level measures, read the Data Agent definition and the workspace's Git connection, and run the queries themselves. What no agent can reach (Copilot's trigger matcher, the Data Agent's diagnostics logs, deployment pipelines) is simulated or reported as a stated limit instead of being handed to a person: see [Every check is run by an agent](docs/foundry-rayfin.md#every-check-is-run-by-an-agent).

**Orchestration.** Foundry Workflows are not used: Microsoft is retiring them on 1 December 2026, and the review needs client-executed tools that run with the user's token. See [Orchestration: why not a Foundry workflow](docs/foundry-rayfin.md#orchestration-why-not-a-foundry-workflow).

See the **[complete Foundry/Rayfin guide](docs/foundry-rayfin.md)** for prerequisites, one-command deployment, identities, usage, recovery, costs and validation boundaries. No GitHub Copilot runtime or local API is used by that deployed edition. The legacy `npm run deploy` command is **not** its deployment command.

Validation results, including the parts that could not be exercised (the hand-back of the Microsoft sign-in after the one-time consent), are recorded in [validation evidence](docs/foundry-rayfin.md#validation-evidence-2026-10-31).

## Getting started (screenshots)

Start the local app, open http://localhost:3000, and follow these steps.

> Screenshots were regenerated from the current UI using sample data and mocked identity/model responses (no customer model). They illustrate the guide, not successful live sign-in. Codes shown are examples; yours will differ.

### 1. Sign in with Microsoft
Click **Sign in with Microsoft** (optionally type your tenant ID, domain or email). The app shows a one-time code: open <https://login.microsoft.com/device>, enter it and sign in with the account that has access to the model. Review the permissions shown by Microsoft; the app's read-only guard does not limit the permissions granted by the sign-in itself.

![Microsoft sign-in](docs/img/01-sign-in-microsoft.png)

### 2. Pick the model and paste the semantic model URL
By default the agent uses your existing local GitHub Copilot login, so **no additional GitHub sign-in is needed when that login is usable**. Choose the LLM in the dropdown, paste the URL, then **Load model** or **Run full checklist**.

![Main page](docs/img/02-main-page.png)

### 3. (Optional) Use your own GitHub account
Click **Sign in with a different GitHub account**.
- **Run on your own machine:** a browser tab opens on GitHub's own authorization page; just approve it.
- **Remote API (legacy):** the CLI uses a device code instead. GitHub may require account sign-in before showing <https://github.com/login/device>. This is not the recommended local workflow.

![Optional local GitHub browser sign-in](docs/img/03-sign-in-github-code.png)

### 4. Read the results
Each checklist item gets a status and a one-line finding. Click a row for details.

![Results](docs/img/04-results.png)

The drawer explains the finding in plain language with **What to do** steps; technical details are collapsed.

![Details](docs/img/05-details-what-to-do.png)

### 5. Preview a fix
On fixable findings, **Preview fix** shows a colored diff of the change on an in-memory copy. Download it as `.patch` or ZIP. Your model is never modified.

![Fix preview](docs/img/06-preview-fix-diff.png)

### 6. Full report
**Open full report** gives a shareable page with a verdict and the top actions.

![Full report](docs/img/07-full-report.png)

(Regenerate screenshots with `node scripts/screenshots.js`.)

## How it works

- `src/agent.js`: one Copilot session per checklist section with (1) the Power BI authoring MCP, (2) read-only TMDL tools, (3) the `semantic-model-review` and `powerbi-modeling` skills in `skills/`, (4) a specific prompt per item (`src/prompts.js`). Each item gets a verdict (`pass | warn | fail | manual | not_applicable`), a one-line finding, "What to do" bullets and collapsed technical details. A final session writes the executive summary.
- `src/fixes.js`: the **Preview fix** agent edits an in-memory copy of the model files; the app renders the diff, the `.patch` and the ZIP.
- `src/copilotEnv.js`, `src/githubAuth.js`, `src/auth.js`: Copilot identity and model selection, GitHub sign-in, Microsoft sign-in.
- `src/server.js` + `public/index.html`: the local Express/Copilot edition with live progress (SSE), CORS allow-list, and the single-page UI.
- `rayfin-app/`: the independent Foundry-backed Fabric App. [`infra/`](infra/) and [`scripts/deploy-foundry.mjs`](scripts/deploy-foundry.mjs) provision and configure its backend. The local release on `main` remains separate.

## Local validation (2026-10-31)

- **Node 24.22.1:** all **65 automated tests** passed (14 local engine/auth/skill-reference tests and 51 legacy frontend tests). Frontend build, typecheck, and lint passed.
- The missing upstream RLS skill reference was restored. A regression test now checks all bundled local Markdown references; identity tests verify that the default configuration contains no fixed token and that explicit user credentials select that user's token.
- A clean GitHub clone passed the documented `npm ci`, all 14 local tests, and a real cached-user Copilot check with inherited GitHub token variables removed; 17 models were available.
- The real local Copilot runtime authenticated with the test operator's existing login, listed **17 models**, found both bundled skills, and reached the Power BI MCP. This account is test evidence, not application configuration. The normal Microsoft signed-out gate returned HTTP 401; invalid model URLs and unavailable model selections returned HTTP 400.
- A separate SDK check removed `GH_TOKEN`, `GITHUB_TOKEN`, and `COPILOT_GITHUB_TOKEN` from its own process environment and confirmed the test operator's cached CLI login (`authType: user`). The running server may prefer an inherited token when one is present; no token value was printed or copied into the repository.
- The supplied **ManufacturingOps** model completed all **57 applicable checks** through the local API, including live MCP/DAX execution, and generated an executive summary plus HTML and Markdown reports. Results: **15 pass, 16 warning, 5 fail, 19 manual, 2 not applicable**. Failures describe model issues; manual findings require unavailable UI settings or team input. There were no missing-verdict or infrastructure-error fallback findings.
- Browser testing covered model entry/loading, a single-item run, a selected-item run, finding details, and copy-only fix preview. The downloaded ZIP contained 26 model files; its unified patch changed six summarization settings across four files. The live source-definition fingerprint was unchanged. The completed report displayed ManufacturingOps with no unrun placeholders.
- The full baseline review used a separate localhost instance with **`AUTH_MODE=az`** and an existing Azure CLI account. Subsequently, the test user completed the **normal Microsoft sign-in** in the local UI, and a real model-description check succeeded through that app session without `AUTH_MODE=az`.
- The release audit tightened the MCP guard: `ExecuteXmla` and other `Execute*` operations are rejected, and exact `Execute` is permitted only on the DAX query tool. Regression tests cover these cases even when a tool claims to be read-only; a live DAX correctness check also completed with the stricter guard.
- These checks do not prove first-time GitHub account setup or administrator consent in a new tenant. No patch was applied to the source, and no cloud deployment was changed.

## Known limitations

- **Single user per instance**: the Microsoft and GitHub sign-ins are one server-side session each, and runs live in memory. Do not share one instance between people (see `docs/deployment.md` for the multi-user path).
- Reading the definition needs **Read + Write** permission on the model; system-generated "Usage Metrics" models are not supported.
- **Local edition:** the shared guidance still tells the agent that Prep for AI settings (AI schema, verified answers, instructions) may not be visible and to answer `manual`. They are in the definition (`Copilot/` parts), and the Foundry edition reads them and no longer allows `manual` at all: see [`docs/foundry-rayfin.md`](docs/foundry-rayfin.md#every-check-is-run-by-an-agent).
- First-time GitHub account setup and new-tenant administrator consent are not proven by reusing an existing account. Automated sign-in tests use mocked transports; the normal Microsoft app sign-in was separately verified with the test user's existing account.
- The Docker image has not been built here.

## CLI and local checks

```powershell
npm test
node scripts/run.js "<model url>" report.md
node scripts/run-items.js "<model url>" i64,i09
```

For a local integration test using an **already authenticated Azure CLI account**, start a separate test instance with `$env:AUTH_MODE='az'; $env:PORT='3001'; npm start`. This uses that Azure CLI account for Fabric access and does **not** exercise the UI's Microsoft device-code sign-in. Remove those variables or use a new terminal for normal use. Do not deploy this test mode or expose the single-user API to other people.

More: [`docs/ux-and-fix-preview.md`](docs/ux-and-fix-preview.md) (UX and fix-preview brief), [`docs/deployment.md`](docs/deployment.md), [`docs/rayfin.md`](docs/rayfin.md).
