# Deployment guide

The [README](../README.md) has the short path. This page is the reference: what is created, every option, how to redeploy, and how to remove it.

## What the deployment creates

| Where | What | Name | Removed by teardown |
|---|---|---|---|
| Azure | Resource group | `rg-<environment>-foundry` (tags `workload=semantic-model-checklist`, `environment=<environment>`) | yes |
| Azure | Microsoft Foundry account, project, model deployment, role assignments | `aif-<environment>-<suffix>`, `<environment>-project`, `checklist-<model>` | yes (with the resource group; the soft-deleted account is purged) |
| Foundry | Nine versioned Skills, the `smc-powerbi-readonly` MCP connection, five agents `smc-native-*` | inside the project | yes (with the project) |
| Microsoft Entra | App registration for the Foundry service principal, with a client secret valid for one year | `sp-<environment>-rayfin` | yes |
| Microsoft Entra | Single-page-app registration users sign in with (no secret, no implicit grant) | `sp-<environment>-rayfin-signin` | yes |
| Fabric | Workspace (unless you pass `--workspace-id`) | `Semantic Model Checklist` | only with `--delete-workspace` |
| Fabric | The Rayfin app item: protected static UI, SQL database, authentication, functions | `semantic-model-checklist-foundry` | yes |
| Rayfin | Secrets `FOUNDRY_PROJECT_ENDPOINT`, `FOUNDRY_MODEL_DEPLOYMENT`, `FOUNDRY_TENANT_ID`, `FOUNDRY_CLIENT_ID`, `FOUNDRY_CLIENT_SECRET`, `USER_AUTH_CLIENT_ID` | in the app item | yes (with the item) |

The deployment never changes the semantic models you review, never grants anyone access to a workspace, never changes tenant settings,
and never gives consent unless you pass `--grant-admin-consent`.

## Prerequisites in depth

### Tools

| Tool | Version | Why | Check |
|---|---|---|---|
| Node.js | 20, 22 or 24 (LTS) | The scripts and the Rayfin CLI. The Rayfin CLI declares these lines in its `engines`; a newer line (such as 26) is accepted with a warning from the preflight, and anything older is refused. | `node --version` |
| Azure CLI | 2.50+ | Azure deployment, Entra app registrations, tokens for Fabric and Foundry | `az version` |
| Azure Developer CLI | **1.37+** | Registers the Skills and publishes the Copilot-harness agents. Older versions silently omit the harness; the script refuses to accept that. | `azd version` |
| Git | any | to clone | |

`azd` needs no manual setup. The script gives it a private profile in `infra/.deployment/azd` (git-ignored), signs it in with your Azure CLI
account (`auth.useAzCliAuth`) and installs the two extensions it needs (`azure.ai.agents`, `azure.ai.skills`). Your global azd
configuration and sign-in are not touched. Set `AZD_CONFIG_DIR` yourself if you want it elsewhere. If the `azd` on PATH is older than
1.37 and you cannot upgrade it, download a release from [Azure/azure-dev](https://github.com/Azure/azure-dev/releases) and pass `--azd-path <executable>`.

### Permissions

- **Azure subscription:** Owner, or Contributor plus User Access Administrator. The Bicep template creates the resource group and the role
  assignments *Azure AI User* for you and for the service principal.
- **Microsoft Entra:** permission to create app registrations (for example the *Application Developer* role) and their enterprise applications.
  The service principal gets no Azure role other than *Azure AI User* on the Foundry account and no Fabric access.
- **Fabric:** you can create a workspace on the capacity and deploy a Rayfin app into it (an Admin or Member of the workspace). Fabric Apps (Rayfin)
  must be available in your tenant.
- **Each user of the app:** a Fabric account that can run the app, **Read + Write** on every semantic model they review (Fabric's *Get definition*
  requires it, although the app never writes to the model), and the same on a Data Agent if they select one.

### Capacity and quota

- The Fabric capacity must be **Active**. Rayfin runs on F2 or larger, a trial capacity, or P1+. Power BI Embedded (A) and Premium Per User cannot host it.
  With neither `--capacity-id` nor `--workspace-id`, the script uses your only active capacity, or stops and lists them.
- Model quota is checked for the chosen region: the default is 500 (thousand tokens per minute) of `gpt-5.4` GlobalStandard in Sweden Central.
  If you have less, pass `--model-capacity <n>` (the preflight tells you the free amount) or another `--location`. One checklist item uses roughly 100K tokens, so very
  small capacities make reviews slow or throttled.

### Tenant settings

A Fabric administrator must enable **Users can use the Power BI Model Context Protocol server endpoint** for the app's users: the agents query models through the
hosted Power BI authoring MCP with the user's own identity. The deployment cannot read this setting.

## Running the deployment

```powershell
node scripts/preflight.mjs --subscription <subscription-id>
node scripts/deploy.mjs    --subscription <subscription-id> [options]
```

`deploy.mjs` runs the preflight itself (`--skip-preflight` to bypass) and stops before creating anything if a check fails. Every failing check
prints the command that fixes it. `--what-if` previews the Azure part only (no Entra application, secret, role assignment or Fabric item is created).

### Options

| Option | Default | Meaning |
|---|---|---|
| `--subscription <id>` | required | Azure subscription that hosts the Foundry resources. Always explicit, so nothing is billed to a subscription by accident. |
| `--capacity-id <guid>` | the only active capacity | Fabric capacity on which a **new** workspace is created. |
| `--workspace-id <guid>` | the workspace recorded for the environment | Deploy into an existing workspace. It must have a capacity. |
| `--workspace-name <name>` | `Semantic Model Checklist` | Workspace to create, or reuse when one with exactly this name exists. |
| `--item-name <name>` | `semantic-model-checklist-foundry`, or the name recorded | Name of the Rayfin app item in the workspace. |
| `--environment <name>` | `smchecklist` | 3-20 lowercase letters or digits; prefixes every Azure and Entra name and selects the state folder. One environment per workspace. |
| `--location <region>` | `swedencentral` | Azure region of the Foundry resources. |
| `--model`, `--model-version`, `--model-capacity` | `gpt-5.4`, `2026-03-05`, `500` | Model, version and capacity (thousand tokens per minute). |
| `--service-principal <name>` | `sp-<environment>-rayfin` | Name of the Foundry app registration; the sign-in app is `<name>-signin`. |
| `--azd-path <path>` | `azd` on PATH | azd executable, 1.37+. |
| `--skip-azure`, `--skip-agents`, `--skip-rayfin` | | Skip a phase. Skipping Rayfin also skips the sign-in registration, whose redirect URI is the hosting origin. |
| `--skip-signin` | | Do not create or update the sign-in app registration; the app then cannot sign users in until you configure one. |
| `--grant-admin-consent` | off | Approve the sign-in app's delegated Power BI scopes for the whole tenant (needs a Global Administrator, Privileged Role Administrator or Cloud Application Administrator). |
| `--rayfin-login` | off | Use your own `rayfin login` session. By default the Rayfin CLI is authenticated with your Azure CLI sign-in. |
| `--skip-preflight` | | Do not run the prerequisite checks. |
| `--what-if` | | Preview Azure only. |

### What each phase does

1. **Preflight** reads only. It checks Node.js, Azure CLI, sign-in, subscription, whether you can read app registrations, model quota, azd, and the Fabric capacity or workspace.
2. **Azure** creates (or updates) the Entra service principal, then deploys [`infra/main.bicep`](../infra/main.bicep) at subscription scope.
3. **Foundry** ([`scripts/deploy-agents.mjs`](../scripts/deploy-agents.mjs)) prepares azd's private profile, then, with azd, registers each Skill package (a changed
   package becomes a new immutable version; an unchanged one keeps its recorded version), creates the Power BI MCP connection and publishes the five agents. Each agent
   is verified after publishing: the Copilot harness, the pinned Skill versions, no harness built-in tool enabled, and the MCP policy. Nothing is ever deleted here.
4. **Fabric and Rayfin** resolve the workspace, preview with `rayfin up --dry-run`, then deploy the app (this installs the app's dependencies with `npm ci` the first time).
5. **Sign-in** creates or repairs the single-page-app registration for the hosting origin the previous step reported, resolving the Power BI scope ids from your tenant.
6. **Secrets** are set through standard input, so values never appear on a command line or in the output.

### Re-running

Every phase is idempotent, and state is reused: run the same command again to update. Without `--workspace-id` or `--capacity-id`, a rerun uses the workspace recorded for the environment. A recorded environment cannot be reused with another subscription.
`rayfin up` adds the app's hosting URL to `allowedRedirectUris` in the tracked `rayfin-app/rayfin/rayfin.yml`; the script puts that file back afterwards, so your working tree stays clean (the next deployment adds the URL again). To change code
only: `--skip-azure --skip-agents`. To change agent instructions or Skills only: `node scripts/deploy-agents.mjs --environment <name>` (`--agent <key>` for one agent,
`--skip-skills` to reuse registered Skill versions, `--republish` to publish agents whose definition did not change, `--render-only` to regenerate the local declarations without cloud writes).
An agent whose rendered definition is unchanged is not published again (publishing takes about a minute per agent); the published agent is still verified.

### Where state lives

| File | Contains | Notes |
|---|---|---|
| `infra/.deployment/<environment>/state.json` | Azure outputs, the service principal **client secret**, the sign-in app, the Skill versions and hashes, the Rayfin item and workspace | Mode 0600 where the OS supports it. Back it up privately; never commit or share it. |
| `infra/.deployment/azd/` | azd's private profile (sign-in cache, extensions) | |
| `infra/foundry-native/smc-native-model-reviewer/.azure/<environment>-native/` | azd environment values | |
| `rayfin-app/rayfin/.deployments.json`, `.env`, `.temp/` | Rayfin's own record of the deployment | |

All of these are in `.gitignore`. Losing `state.json` does not lose the deployment: re-running creates a new client secret for the existing app registration and reuses everything else.

## After the deployment

### Approve the sign-in (once, a tenant administrator)

Until the sign-in app's delegated Power BI permissions are approved for the organisation, every user sees Microsoft's one-time consent screen, and inside the Fabric portal the app asks them
to open it in its own tab (Microsoft cannot show a page inside a frame). After approval the app signs users in silently with the account they already use in Fabric.
Rerun with `--grant-admin-consent`, or open the URL the script printed: `https://login.microsoftonline.com/<tenant id>/adminconsent?client_id=<sign-in client id>`.
The approval pre-authorises the listed scopes; each user still has exactly their own permissions.

### Verify

1. Open the link the script printed. You should see **Microsoft Foundry agents ready**, the model deployment name and five agents.
2. Pick a model you can edit, **Load model**, and run a few checks (select rows, then **Run selected**). Findings should appear within a couple of minutes.
3. In the Azure portal, the resource group `rg-<environment>-foundry` has the Foundry account and project; in the Foundry portal the project shows the `smc-native-*` agents with the *Microsoft Copilot harness*.

## Operations

### Rotate the Foundry client secret (expires after one year)

Remove `"clientSecret"` from the `servicePrincipal` object in `infra/.deployment/<environment>/state.json` and run the full deployment command again: a new secret is added to the same app
registration and the Rayfin secret is updated. Delete the old secret in the Entra admin center once the app works.

### Change the model, region or capacity

Use another `--model`, `--model-version`, `--model-capacity` (same region) and rerun. A different `--location` creates new Azure resources in that region for the same environment name's resource group,
so prefer a new `--environment`.

### The app is unreachable or loading fails with a capacity message

The Fabric capacity is paused (state **Inactive**). Resume it in the Azure portal. The app and the models it reads are unavailable while it is paused.

### Several environments

Each `--environment` has its own state, Azure resources and Entra registrations. Give each its own Fabric workspace as well: two environments deploying the same app name into one workspace would overwrite each other.

## Remove everything

```powershell
node scripts/teardown.mjs --environment <environment>          # preview: prints the plan, deletes nothing
node scripts/teardown.mjs --environment <environment> --yes    # delete
```

| Option | Effect |
|---|---|
| `--delete-workspace` | Also delete the Fabric workspace, but only when the deployment created it. By default only the app item inside is deleted, because anything else you put in that workspace would be lost with it. |
| `--skip-azure`, `--skip-entra`, `--skip-fabric` | Keep that part. The local state is then kept too. |
| `--keep-state` | Keep the local state (it holds the client secret) even after a full teardown. |

Order: the Fabric app item (Rayfin removes the app's SQL database and functions items with it; any item with the same name and one of those types that is still left is deleted too), then the workspace when asked,
the Azure resource group followed by the purge of the soft-deleted Foundry account (it keeps its name and quota otherwise), then both app registrations.
Before each deletion the resource is checked against what the deployment recorded (resource group tags, app registration names); a mismatch is refused. A resource that is already gone counts as done, so a failed
teardown can simply be run again. The local state is removed only after a complete, successful teardown.

## Costs

- **Fabric capacity:** billed while it runs, whether or not anyone uses the app. Pause it when you do not need the app.
- **Foundry model usage:** billed per token. A full review of one model makes several hundred model calls. Set an Azure budget and alerts on the resource group;
  `--model-capacity` limits the rate, not the spend.
- **Azure resources without usage cost:** the Foundry account and project, role assignments and app registrations.

## Non-interactive deployments

The script works from the Azure CLI's current sign-in, so a pipeline that signs in with `az login --service-principal` is the natural way to automate it. That path has **not** been tested: Fabric must allow
service principals to use its APIs, the principal needs the same Azure and Entra permissions as above, and the Rayfin CLI is authenticated with an Azure CLI token for the Fabric API.
