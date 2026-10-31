# Foundry-backed Semantic Model Checklist Fabric App

This npm workspace hosts the checklist UI and trusted backend in Microsoft Fabric / Rayfin. Five Microsoft Foundry agents use the managed Microsoft Copilot harness, nine real versioned Skills and approval-gated native MCP, replacing the local GitHub Copilot runtime. The three reviewers have Microsoft Learn grounding for Prep for AI, semantic modeling and DAX.

Users sign in with their own Microsoft account and choose a workspace, semantic model and optional Data Agent from lists Fabric filters to their own access; model reads and read-only DAX use that user's token. Flagged findings have a **Done** checkbox, and a gated final step records the Copilot approval decisions. See the guide for the exact identity boundary and what could not be verified.

**Start with the [deployment and usage guide](../docs/foundry-rayfin.md).** It explains prerequisites, Azure infrastructure, authentication, deployment, review/report/fix workflows, recovery and validation boundaries. The local Copilot edition remains separate on `main`; `npm start` at the repository root does not run this backend.

## Workspace

| Path | Purpose |
|---|---|
| `packages/frontend` | React checklist UI: Microsoft sign-in (MSAL), user-scoped pickers, bounded review execution, Done sign-off, final approval, report and copy-only fix dialogs |
| `packages/functions` | Typed Fabric functions, native conversation/tool loop with stall recovery, user-token validation and pickers, sign-off/approval, constrained Power BI MCP adapter, report/fix engine |
| `packages/data` | Caller-scoped `ReviewRun`, `ReviewFinding`, `AgentArtifact`, `ReviewSignoff` and `ReviewApproval` entities |
| `packages/shared` | Browser-safe record contracts |
| `rayfin/rayfin.yml` | Protected hosting, Fabric authentication, data and application-authenticated functions, secret names |
| `scripts/sync-hosted-resources.mjs` | Builds the embedded checklist/skill resources and shared engine files |
| `../infra` | Foundry Bicep, native azd project, real Skill packages and per-role agent definitions |
| `../scripts/deploy-foundry.mjs` | Azure, agents, Rayfin and Entra sign-in registration orchestration |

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

Deploy using the repository-level script and your own subscription/workspace IDs, as described in the guide. Never commit deployment state, client secrets, tokens, generated local settings, or a development operator's hosting URL.

Native Power BI MCP Help and curated public Microsoft Learn queries/article fetches are approved; customer-model operations through the separate Foundry identity are denied until explicitly approved and configured. Public Learn requests cannot include customer content or arbitrary URLs. Live checks use the app's read-only MCP bridge with the **signed-in user's** token. Fixes remain copy-only. Conversation context is not long-term memory; the selected harness preview does not support Foundry Memory stores.
