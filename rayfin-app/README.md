# Foundry-backed Semantic Model Checklist Fabric App

This npm workspace hosts the checklist UI and trusted backend in Microsoft Fabric / Rayfin. Five Microsoft Foundry agents replace the local GitHub Copilot runtime.

**Start with the [deployment and usage guide](../docs/foundry-rayfin.md).** It explains prerequisites, Azure infrastructure, authentication, deployment, review/report/fix workflows, recovery and validation boundaries. The local Copilot edition remains separate on `main`; `npm start` at the repository root does not run this backend.

## Workspace

| Path | Purpose |
|---|---|
| `packages/frontend` | React checklist UI, Foundry readiness, bounded review execution, report and copy-only fix dialogs |
| `packages/functions` | Nine typed Fabric functions, Foundry tool loop, constrained Power BI MCP adapter, report/fix engine |
| `packages/data` | Caller-scoped `ReviewRun`, `ReviewFinding` and `AgentArtifact` entities |
| `packages/shared` | Browser-safe record contracts |
| `rayfin/rayfin.yml` | Protected hosting, Fabric authentication, data and application-authenticated functions |
| `scripts/sync-hosted-resources.mjs` | Builds the embedded checklist/skill resources and shared engine files |
| `../infra` | Foundry Bicep and agent definitions |
| `../scripts/deploy-foundry.mjs` | Azure, agents and Rayfin deployment orchestration |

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
