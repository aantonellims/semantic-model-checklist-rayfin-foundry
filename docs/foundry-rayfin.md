# Foundry edition: deploy and use in Fabric Apps / Rayfin

The `feat/rayfin-foundry` branch hosts the checklist app entirely in Fabric, with **Microsoft Foundry agents instead of GitHub Copilot**. App users need a Microsoft Fabric sign-in and permission to execute the app, not a local server or Copilot subscription.

The local Copilot edition remains on `main`. The local screenshots in the repository README illustrate the shared checklist, details, diff and report workflow; they are not screenshots proving this Foundry deployment.

## Architecture and identity boundary

```text
Authenticated browser
  -> Rayfin functions
       -> caller-scoped review records in the Rayfin database
       -> Foundry prompt agents (dedicated Entra service principal)
            -> function tools, executed by the Rayfin backend
                 -> bundled TMDL snapshot and skills
                 -> hosted Power BI Authoring MCP (Fabric app OWNER identity)
```

| Identity | Used for | Important boundary |
|---|---|---|
| Signed-in app user | Calling functions and reading/writing that user's review records | Database row-level policies isolate review records by user. |
| Fabric app item owner | Reading semantic model definitions, optional Data Agent definitions and executing read-only model queries | External model access is **not** on behalf of the invoking app user. Share the app only with trusted reviewers who may use the owner's model access. |
| Dedicated Foundry service principal | Running the five Foundry agents | Receives Azure AI User on the Foundry account; it is not granted access to the Fabric model workspace. |

The five agents are `smc-model-reviewer`, `smc-dax-reviewer`, `smc-prepai-reviewer`, `smc-summarizer` and `smc-fix-author`. Agent definitions, instructions, skill catalog and function schemas are under [`infra/agents`](../infra/agents/).

Both `semantic-model-review` and `powerbi-modeling` ship with the app. Reviewer instructions embed the former; `load_skill` and `read_skill_reference` provide progressive access to the remaining guidance. The build embeds resources into the function bundle, so deployment does not depend on files on the builder's machine.

**MCP is deliberately behind the backend's constrained `run_dax` tool**, not an unrestricted authoring toolbox exposed to the language model. The adapter only connects to the selected model, lists databases to verify its GUID, and calls the DAX tool's exact `Execute` operation. It never exposes refresh, cache clearing, model changes, XMLA writes, impersonation, or another data source. This also avoids the legacy `executeQueries` REST endpoint, which does not support `INFO.*` queries.

## Prerequisites

- Node.js **24 LTS**, Git, Azure CLI, and access to the Rayfin preview packages. The app pins Rayfin **1.36.2**. Registry credentials belong in your own credential store/configuration, never in the repository.
- An Azure subscription with permission to deploy resource groups, Foundry resources/models and role assignments, plus permission to create an Entra app registration and service principal.
- Model availability and sufficient quota in the chosen region. Defaults are `gpt-5.4`, version `2026-03-05`, GlobalStandard, Sweden Central, **500 thousand tokens/minute**. Availability and quota vary by subscription.
- A Fabric capacity and permission to create/use the target workspace and AppBackend. Keep the capacity running while the app is in use.
- For the app owner: **Read + Write** to download the semantic model definition, and the permissions/capacity required by the hosted Power BI MCP for queries. An administrator must enable **Users can use the Power BI Model Context Protocol server endpoint**.
- If an existing Data Agent is supplied, the app owner also needs permission to read its definition.

The automation assumes the Azure CLI account can access the intended Azure subscription and Fabric tenant. It does not silently grant source workspace access, change tenant settings, obtain administrator consent, or disable authentication. Resolve these prerequisites with the appropriate administrator first.

## Deploy

Check out the Foundry branch and install its workspace dependencies:

```powershell
git checkout feat/rayfin-foundry
Set-Location rayfin-app
npm ci
Set-Location ..
az login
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
3. Creates or versions the five prompt agents. Unchanged definitions are reused by hash.
4. Resolves/creates the Fabric workspace, previews Rayfin operations, then deploys its database schema, protected UI, authentication and functions.
5. Sets the five `FOUNDRY_*` secrets through CLI standard input, without printing values, and emits the Fabric portal link.

Per-environment state lives under `infra/.deployment/<environment>/state.json` and is git-ignored. **It contains the client secret.** Restrict its filesystem access and retain it securely for idempotent redeployments. Never commit, attach or share it. Rayfin also records deployment-specific URLs and public configuration in its ignored project state.

Useful deployment options:

| Option | Purpose |
|---|---|
| `--environment <name>` | Separate deployment state and Azure resource names; 3-20 lowercase letters/digits. Use a separate target workspace for a separate environment. |
| `--location`, `--model`, `--model-version`, `--model-capacity` | Select a supported deployment and quota allocation. |
| `--skip-azure` | Reuse recorded Azure resources; update agents and Rayfin. |
| `--skip-agents` | Leave existing agent definitions unchanged. |
| `--skip-rayfin` | Update the Azure/agent backend without redeploying the app. |

For code-only app updates, pass the same subscription and workspace with `--skip-azure --skip-agents`. For agent changes, leave `--skip-agents` off. A recorded environment cannot be silently reused with a different subscription.

Verify the deployment from `rayfin-app` using `npx rayfin up status --json` with your normal Rayfin login. Management health alone does not prove model access; complete the browser checks below.

## Use the app

1. Open the **hosting URL emitted by deployment** (or open the app from its Fabric workspace) and sign in with Microsoft.
2. Wait for **Microsoft Foundry agents ready**, the configured model deployment, and five agents.
3. Paste your semantic model URL, optionally an existing Fabric Data Agent URL, and select **Load model**.
4. Run one row, a selection, a section, or **Run full checklist**. Without a Data Agent URL, there are **57 applicable checks**; the two Data-Agent-only sections are excluded.
5. Open findings for **What to do** and technical evidence. **Open full report** offers HTML and Markdown downloads.
6. On supported findings, **Preview fix** generates a diff on a copy. Download the patch and model-copy ZIP for independent review. **Nothing is applied to the live model.**

The app runs batches of at most three items within Fabric's 250-second function ceiling. Reviewer/fix-agent budgets are 190 seconds, leaving time for database work. Full reviews take multiple batches, and token throttling or a cold MCP connection can extend the overall time.

Summaries and fix proposals use the saved review/snapshot and do not request a live Fabric resource token. A fix agent cannot run live DAX or write to the source; only preparation and review functions bind the Fabric audience.

Question preparation (`i70`) runs first and saves the exact questions and DAX. Checks `i71`-`i75` reuse that set instead of inventing new questions. Regenerating it invalidates dependent findings, which must be rerun.

### Results and recovery

- `pass`, `warn`, `fail`, `manual`, and `not_applicable` are assessments of the model or checklist requirement.
- `error` means the execution did not finish. It is **not** counted as a manual or completed assessment, and an executive summary cannot claim completion while errors remain.
- **Resume remaining checks** skips successful saved assessments. **Retry failed checks** targets execution errors.
- **Stop after current batch** preserves completed findings. **Generate summary** retries only the summary if the checks completed but summary generation failed.
- Reloading restores the signed-in user's saved review. **Reload app** also retries initialization/health failures. Changing a model or Data Agent URL disables execution until **Load model** is used again.

Some checklist items are genuinely manual: report-scoped measures, team processes and Prep for AI settings not exposed by APIs. The app must say **not visible / needs verification**, not invent a failure or a successful check. The BPA and memory items run equivalent read-only checks; the app does not create or execute the upstream notebooks. It reports available server query timing, not fabricated cold-cache or trace timings.

## Troubleshooting

| Symptom | Action |
|---|---|
| Foundry credentials/model/agents not ready | Inspect the named configuration error, Azure AI User assignment and deployed `FOUNDRY_*` secrets. Rerun the appropriate deployment phase. Never paste secrets into chat or logs. |
| Model definition denied | Verify the URL, app owner's tenant and Read + Write access. System-generated usage metrics models are not supported. |
| MCP connection/query denied | Check the tenant MCP setting, source capacity and app owner's access. The adapter refuses a connection that resolves to another model GUID. |
| Rate limit / timeout | Wait for quota recovery and use **Retry failed checks**. Completed findings stay saved. |
| Browser returns to Microsoft sign-in | Reauthenticate in the app. Do not disable protected hosting or reuse another person's credentials. |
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

`npm test` includes frontend **and** functions tests. The generated `packages/functions/src/types.ts` must be refreshed by the supported `rayfin dev functions apply`/development-host workflow, never hand-edited.

From the repository root, `npm test` also covers shared/local behavior and deployment preview safety. A direct Foundry-engine harness can exercise a few items or the full model checklist with the deploying user's own Azure CLI identity:

```powershell
node scripts\run-foundry.mjs "<semantic-model-url>" i09,i13
node scripts\run-foundry.mjs "<semantic-model-url>" all --summary --report-dir "<private-report-folder>"
```

The harness uses the same compiled engine, deployed agents, skills and hosted MCP adapter. It verifies source-definition fingerprints before/after and can export reports, but **does not validate Rayfin authentication, owner-token bindings, database persistence or browser behavior**.

Before calling a deployment end-to-end verified, test in the actual app: sign-in, model load, all applicable checks, matching counters/rows, reload persistence, executive summary, both report formats, and a real copy-only patch/ZIP. Verify the source definition is unchanged. Record permission/sign-in blockers rather than claiming that mocks or a management health check prove this flow.

## Validation evidence (2026-10-31)

- **117 automated tests passed:** 64 frontend, 35 functions and 18 shared/local/deployment tests. Type checking, production build, lint and the nine-function contract validator passed. The supported development host regenerated the function contract.
- **ManufacturingOps live engine review:** 57 of 57 applicable items produced verdicts in about **28 minutes**: 10 pass, 17 warning, 9 fail, 19 manual, 2 not applicable. Model failures are recommendations, not application execution failures. Ten saved business-question queries ran; independent recalculations and measured server timings were recorded.
- Both exported reports contained **57 findings**, with no unrun placeholders. The executive summary was generated from those findings.
- A separate real fix preview authenticated as the **deployed Foundry service principal**, verified all five agents, changed three files on a copy, and produced a **26-file ZIP**. Patch application and every ZIP entry were checked against that copy.
- Fresh source-definition reads before/after the review and fix preview had the same fingerprint. No patch was applied to the live model.
- The exact Rayfin-packaged function entry loaded successfully in local test mode. Its generated metadata declared the Fabric audience only for model preparation and review, not report/summary/copy-only fix functions. Rayfin management health and deployment succeeded.

**Remaining validation boundary:** the deployed browser session expired. Reauthentication required approval that was unavailable, so no sign-in was automated or bypassed. The documented direct SDK exchange also refused the default Azure CLI token because it lacks delegated `Item.Execute.All`. Consequently, the post-fix signed-in Rayfin UI, its actual owner-token bindings and end-to-end database/browser flow are **not yet certified**, and new signed-in Foundry UI screenshots have not been captured. The direct live engine tests do not replace those checks.

## Costs and lifecycle

Fabric capacity, Foundry model usage and any associated services incur charges. A full checklist invokes multiple agents and live queries. Set appropriate Azure budgets and monitor usage/quota; token capacity is not a spending limit.

The deployment script does **not** delete resources. Decommissioning the app, database, Foundry resource group and Entra application is a separate, explicitly approved operation. Do not remove the source model workspace or an unrelated capacity when cleaning up this app.

References: [Power BI Authoring MCP](https://learn.microsoft.com/power-bi/developer/mcp/power-bi-authoring-mcp), [executeQueries limitations](https://learn.microsoft.com/rest/api/power-bi/datasets/execute-queries), [Foundry agent runtime](https://learn.microsoft.com/azure/ai-foundry/agents/concepts/runtime-components?view=foundry).
