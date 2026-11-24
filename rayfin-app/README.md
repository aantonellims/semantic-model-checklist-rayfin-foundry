# Foundry-backed Semantic Model Checklist Fabric App

This npm workspace is the checklist app that runs in Microsoft Fabric as a Rayfin item: the web site, the functions (the checklist engine and the calls to the agents) and the database entities. The scripts at the root of the repository deploy it; you do not deploy it by hand.

Eight Microsoft Foundry agents run on the managed Microsoft Copilot harness, with nine versioned Skills and approval-gated native MCP ([the agents](../README.md#the-agents)). The three reviewers have Microsoft Learn grounding for Prep for AI, semantic modeling and DAX.

Users sign in with their own Microsoft account and choose a workspace, semantic model and optional Data Agent from lists Fabric filters to their own access; model reads and read-only DAX use that user's token. Flagged findings have a **Done** checkbox, and the final step of the Review page records the Copilot approval decisions (it is always available: it informs, it does not block). The app writes to a model only when the deployment was made with `--model-writes enabled`. See the architecture guide for the exact identity boundary and what could not be verified.

**Start with the [README at the root of the repository](../README.md)**, then [docs/deployment.md](../docs/deployment.md) (prerequisites, every option, redeploying), [docs/usage.md](../docs/usage.md) (using the app) and [docs/architecture.md](../docs/architecture.md) (identities, agents, what the app can reach).

## Workspace

| Path | Purpose |
|---|---|
| `packages/frontend` | React checklist UI: Microsoft sign-in (MSAL), user-scoped pickers, bounded review execution, Done sign-off, final approval, report and copy-only fix dialogs |
| `packages/functions` | Typed Fabric functions, native conversation/tool loop with stall recovery, user-token validation and pickers, sign-off/approval, constrained Power BI MCP adapter, report/fix engine |
| `packages/data` | Caller-scoped entities (each row belongs to the signed-in user): `ReviewRun`, `ReviewFinding`, `AgentArtifact`, `ReviewSignoff`, `ReviewApproval`, `EvalRun`, `ModelBackup` and `ModelChange` |
| `packages/shared` | Browser-safe record contracts |
| `rayfin/rayfin.yml` | Protected hosting, Fabric authentication, data and application-authenticated functions, secret names |
| `scripts/sync-hosted-resources.mjs` | Builds the embedded checklist/skill resources and shared engine files |
| `../infra` | Foundry Bicep, native azd project, real Skill packages and per-role agent definitions |
| `../scripts/provision.mjs`, `../scripts/deploy-rayfin.mjs` | Step 1 (Azure, Microsoft Foundry, the agents, the Entra service principal) and step 2 (the Fabric app, the sign-in registration, the secrets); `../scripts/deploy.mjs` runs both |

Data-modeling and functions capabilities are already applied. Do not scaffold a second project or reapply starter files over this app.

## Commands

Run these from this directory, serially:

```powershell
npm ci
npm run typecheck
npm run build
npm run lint
npm test
npm run validate:functions
```

`npm test` includes frontend **and** functions tests. `npm run test:frontend` and `npm run test:functions` provide focused checks. The production build does not replace the separate type-check gate.

For development, use the installed Rayfin guidance under `.agents/skills/rayfin/` and the version-matched docs in `node_modules/@microsoft/`. Function type generation is owned by the supported development host, not manual edits to `packages/functions/src/types.ts`. A development function host needs its own working Core Tools/storage prerequisites and an approved backend; it is not proof of the deployed app's behavior.

Deploy using the repository-level scripts and your own subscription/workspace IDs, as described in the [README](../README.md#deploy-it-in-your-tenant). Never commit deployment state, client secrets, tokens, generated local settings, or a development operator's hosting URL.

Native Power BI MCP Help and curated public Microsoft Learn queries/article fetches are approved; customer-model operations through the separate Foundry identity are denied until explicitly approved and configured. Public Learn requests cannot include customer content or arbitrary URLs. Live checks use the app's read-only MCP bridge with the **signed-in user's** token. The agents only edit a copy of a model's definition: the app replays and grades their edits, and writes to a model only when the deployment enabled it. Conversation context is not long-term memory; the selected harness preview does not support Foundry Memory stores.
