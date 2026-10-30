# Semantic Model Checklist Agent

Paste a Power BI / Fabric semantic model URL. A GitHub Copilot agent runs Microsoft's semantic-model readiness checklist, DAX best-practice checks, and question-to-DAX validation. It gathers evidence through the Power BI authoring MCP, produces recommendations, and previews proposed TMDL fixes **without modifying the semantic model**.

## Deploy to Rayfin (Fabric App)

**Preview branch:** the native Fabric implementation is on `feat/fabric-hosted-copilot` while signed-in end-to-end validation is pending. The commands below select that branch; `main` still contains the earlier deployment.

The web interface **and the Copilot runtime run in Fabric**. You do not need a local agent server, an Azure Web App, an API URL, or `ALLOWED_ORIGINS`.

**Prerequisites:** Node 24 LTS, Git, access to this private repository, and permission to create items in a Fabric workspace on an active supported capacity. The app owner needs access to the models being reviewed. Each reviewer needs a GitHub account with GitHub Copilot.

```powershell
git clone --branch feat/fabric-hosted-copilot https://github.com/aantonellims/semantic-model-checklist-agent.git
cd semantic-model-checklist-agent
npm install
npm run deploy -- --workspace-id <workspace-guid>
```

Replace `<workspace-guid>` with your workspace ID from its Fabric URL. To create a workspace on an existing capacity instead:

```powershell
npm run deploy -- --capacity-id <capacity-guid>
```

The deploy command installs the project-local Rayfin CLI, builds the app, deploys its UI and owner-scoped database, generates an app-owned encryption key, and packages the **Linux Copilot runtime and server-side functions**. The first deployment downloads native runtime packages and can take several minutes.

Open the **Fabric portal link** printed at the end. Once deployment finishes, you can close the terminal. **Nothing needs to keep running on your computer.**

Use `npm run deploy` rather than plain `npx rayfin up` for this app: Rayfin's default JavaScript bundle does not include Copilot's native files. The wrapper performs the additional native-runtime packaging automatically.

To deploy an update, run the same command with the same workspace ID. It updates the existing `semantic-model-checklist-agent` item.

## Use the hosted app

1. **Open the app in Fabric.** Complete Microsoft sign-in if requested. No separate Microsoft device-code login is needed inside the checklist UI.
2. **Click Sign in with GitHub.** The app displays a one-time code and a link to [github.com/login/device](https://github.com/login/device). Enter the code shown in your own app and approve GitHub's authorization. The authorization identifies **GitHub Copilot CLI**, because that official CLI performs sign-in on the server. Never enter your GitHub password into this app. No PAT, OAuth application registration, or manually configured GitHub secret is required.
3. **Choose the agent's LLM** from the list available to your Copilot account.
4. **Paste the semantic model URL and click Load model.** `/datasets/`, `/semanticmodels/`, and `/modeling/` URLs are supported.
5. **Run full checklist**, a section, selected checks, or an individual check. Keep the app tab open while it schedules successive batches. Completed findings are saved in Fabric and restored after reloading.
6. **Open a finding** for its **What to do** actions and collapsible technical evidence. **Preview fix** is offered only for findings that can be addressed in TMDL; download the `.patch` or model-copy ZIP to review separately.
7. **Open full report** to read the recommendations and download HTML or Markdown. An executive summary is generated after every applicable check has a result; earlier reports are explicitly marked partial.

Hosted GitHub sign-in attempts are time-bounded. Complete authorization promptly; if it expires, start sign-in again. Sign-ins are encrypted and usable for eight hours. **Sign out of GitHub** removes the stored profile for that session.

> **Identity boundary:** Fabric model access uses the **Fabric app owner's permissions**, not automatically the visiting user's permissions. Keep the app private or share it only with people authorized to use that access. Stored sign-ins and review records are separately scoped to their signed-in app user.

### Optional Data Agent checks

The app focuses on the semantic model, DAX, and Prep for AI. Only provide an **existing Data Agent URL** if you also want its configuration and validation checks. Those sections are excluded when the URL is empty.

### Output examples

These sample-data screenshots illustrate the earlier local interface's finding/report content; the hosted interface has been rebuilt to use Fabric functions.

![Results table example](docs/img/04-results.png)

![Finding details and actions example](docs/img/05-details-what-to-do.png)

![Proposed fix diff example](docs/img/06-preview-fix-diff.png)

![Full report example](docs/img/07-full-report.png)

## How it works

- **Checklist:** Microsoft's [Semantic Model Data Agent Checklist](https://github.com/microsoft/fabric-toolbox/blob/main/samples/data_agent_checklist_notebooks/Semantic%20Model%20Data%20Agent%20Checklist.md), plus DAX Best Practices and Question-to-DAX Validation in `checklist-extra.md`.
- **Agent setup:** the deployed package includes the `semantic-model-review` and `powerbi-modeling` skills, item-specific guidance, and the hosted Power BI authoring MCP. It does not depend on a developer machine's Copilot configuration.
- **Bounded execution:** each Fabric function invocation reviews at most three items from one section. Long-running Express/SSE connections are not required.
- **Persistence:** owner-scoped Rayfin entities store runs, findings, and definition snapshots. GitHub profiles are encrypted with an app-owned key held in Rayfin secrets; the key is never embedded in the frontend.
- **Read-only source model:** the agent's MCP permission guard rejects model mutations. Fix previews edit only an in-memory definition copy. This app has no function that applies a patch to the live model.

## Validation status and limits

- The deploy wrapper successfully deployed the app and native functions to a temporary Fabric workspace and verified both Copilot runtime startup and CLI device-login command availability on Linux x64 / Node 24. This does **not** prove GitHub authorization.
- A fresh clone passed the build, all 76 automated tests on Node 24, and deployment. Deployment reused an existing authoring access token; first-time Rayfin login has **not** been validated.
- Fabric portal sign-in and hosted initialization with all 57 applicable checks are verified. The live test exposed a JSON-output decoding bug, which is fixed and redeployed. GitHub authorization and the ManufacturingOps review, report, and fix-preview flow remain **unverified**. Do not treat initialization as a completed end-to-end validation.
- The live session-insert blocker is resolved: the backend now normalizes managed Fabric subjects to Rayfin's canonical user ID without relaxing row-level policies. An actual app sign-in inserted its record and advanced to a CLI-issued device code. **User approval on GitHub, model execution, and report/fix-preview validation are still pending.**
- CUA verified the supplied **ManufacturingOps** URL loads successfully in the hosted UI and saves its definition snapshot in Fabric. CUA also reached GitHub device activation as `aantonellims`; submission/authorization is awaiting explicit user consent. The checklist itself has not executed.
- Reading the model definition requires **Read + Write** permission even though the review does not modify it. System-generated Usage Metrics models are not supported.
- Fabric functions have a 250-second invocation ceiling. Individual slow checks can time out and must be rerun; the UI preserves completed findings.
- The hosted definition snapshot is limited to eight million characters. Review records remain in the app's database until removed with the deployment.
- Some Prep for AI settings are not exposed through the definition or MCP. Findings that cannot be verified are reported as `manual`, not guessed.
- Native packaging is pinned to Rayfin CLI **1.36.2** and Linux x64/glibc. The deploy adapter rejects an unverified CLI version rather than silently packaging an incompatible runtime.

See [Rayfin architecture and deployment](docs/rayfin.md) and [the UX/fix-preview brief](docs/ux-and-fix-preview.md).

## Run locally (optional)

The original single-user Express interface remains available for development. It is not required by the hosted Fabric app.

```powershell
npm install
npm start
```

Open `http://localhost:3000`. This local mode uses its own Microsoft/GitHub sign-in flow and does not provide the hosted app's persistent sessions.

Checks for contributors:

```powershell
npm test
cd rayfin-app
npm ci
npm run typecheck
npm run lint
npm test
npm run test:functions
```
