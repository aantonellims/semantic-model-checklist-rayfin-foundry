# Deployment guide

The [README](../README.md) has the short path and [the deployment plan](../README.md#the-deployment-plan), phase by phase. This page is the reference: what is created, every option, how to redeploy, and how to remove it. To deploy without installing anything on a machine, use [a Fabric notebook](deploy-from-notebook.md); to see the app on two models of the same business, build [the demo models](demo-models.md).

## What the deployment creates

| Step | Where | What | Name | Removed by teardown |
|---|---|---|---|---|
| 1 | Azure | Resource group | `rg-<environment>-foundry` (tags `workload=semantic-model-checklist`, `environment=<environment>`), or `--resource-group` | yes |
| 1 | Azure | Microsoft Foundry account, project, model deployment, role assignments | `aif-<environment>-<suffix>`, `<environment>-project`, `checklist-<model>`, or `--foundry-name`, `--foundry-project`, `--model-deployment` | yes (with the resource group; the soft-deleted account is purged) |
| 1 | Microsoft Entra | App registration for the Foundry service principal, with a client secret valid for one year | `sp-<environment>-rayfin`, or `--service-principal` | yes |
| 1 | Foundry | Nine versioned Skills, the `smc-powerbi-readonly` MCP connection, eight agents `smc-native-*` (the reviewers, the summary writer, and the improver, question writer and evaluator of the Improve and Evaluate pages) | inside the project | yes (with the project) |
| 2 | Fabric | Workspace (unless you pass `--workspace-id`) | `Semantic Model Checklist`, or `--workspace-name` | only with `--delete-workspace` |
| 2 | Fabric | The Rayfin app item, created and deployed by `rayfin up`: protected static UI, SQL database, authentication, functions | `semantic-model-checklist-foundry`, or `--item-name` | yes |
| 2 | Microsoft Entra | Single-page-app registration users sign in with (no secret, no implicit grant) | `<service principal name>-signin`, by default `sp-<environment>-rayfin-signin` | yes |
| 2 | Rayfin | Secrets `FOUNDRY_PROJECT_ENDPOINT`, `FOUNDRY_MODEL_DEPLOYMENT`, `FOUNDRY_TENANT_ID`, `FOUNDRY_CLIENT_ID`, `FOUNDRY_CLIENT_SECRET`, `USER_AUTH_CLIENT_ID`, and `MODEL_WRITES` (`enabled` or `disabled`: whether the Improve page may write to a model; `disabled` unless you pass `--model-writes enabled`) | in the app item | yes (with the item) |

The deployment never changes the semantic models you review, never grants anyone access to a workspace, never changes tenant settings,
and never gives consent unless you pass `--grant-admin-consent`. What the app itself may do to a model is a setting of the deployment, `--model-writes`, which is off
unless you turn it on ([below](#letting-the-improve-page-write-to-a-model)).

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
  requires it; the app itself writes to a model only when you turned on [`--model-writes`](#letting-the-improve-page-write-to-a-model)), and the same on a Data Agent if they select one.

### Capacity and quota

- The Fabric capacity must be **Active**. Rayfin runs on F2 or larger, a trial capacity, or P1+. Power BI Embedded (A) and Premium Per User cannot host it.
  With none of `--capacity-name`, `--capacity-id` and `--workspace-id`, the script uses your only active capacity; with several, it asks which one when it is run in a terminal, and otherwise
  (a pipeline) stops and lists them. The preflight only reads and never asks, so with several active capacities it also stops and lists them until you give it the same `--capacity-name` or `--capacity-id`.
- Model quota is checked for the chosen region: the default is 500 (thousand tokens per minute) of `gpt-5.4` GlobalStandard in Sweden Central.
  If you have less, pass `--model-capacity <n>` (the preflight tells you the free amount) or another `--location`. One checklist item uses roughly 100K tokens, so very
  small capacities make reviews slow or throttled.

### Tenant settings

A Fabric administrator must enable **Users can use the Power BI Model Context Protocol server endpoint** for the app's users: the agents query models through the
hosted Power BI authoring MCP with the user's own identity. The deployment cannot read this setting.

## Running the deployment

The deployment has two steps. Step 1 provisions everything outside Fabric, and step 2 creates and deploys the Fabric app with the Rayfin CLI.
Each is one command, and `deploy.mjs` runs both:

```powershell
node scripts/preflight.mjs     --subscription <subscription-id>              # reads only; the checks of both steps
node scripts/provision.mjs     --subscription <subscription-id> [options]    # step 1: Azure, Microsoft Entra, Microsoft Foundry
node scripts/deploy-rayfin.mjs [--environment <name>] [options]              # step 2: the Fabric app, with rayfin up
node scripts/deploy.mjs        --subscription <subscription-id> [options]    # both steps, in order
```

Each script runs the preflight of its own half (`--skip-preflight` to bypass) and stops before creating anything if a check fails. Every failing check
prints the command that fixes it. `--what-if` previews the Azure part only (no Entra application, secret, role assignment or Fabric item is created).

Step 2 takes the Foundry endpoint, the model deployment and the service principal from what step 1 recorded for the same `--environment` in
`infra/.deployment/<environment>/state.json`, so it needs no subscription. Run on its own for an environment that step 1 has not provisioned, it stops
at once, says so, and lists the environments that are recorded. Each script refuses the other step's options and names the script that takes them.

### The plan at a glance, and the two ways to run it

[The deployment plan](../README.md#the-deployment-plan) in the README lists the phases in order (get ready, check, provision, deploy the app, approve the sign-in, open and verify, try it), who can do each and how long it takes.
Phases 1 to 3 can be run from a terminal, as above, or from a **Fabric notebook** that installs Node.js, the Azure CLI and azd in its own session, downloads this repository, signs you in with a device code and runs the same scripts.
The notebook has a mode that creates nothing (`check`), one that deploys, one that brings only the Foundry Skills and agents up to date and a self-test, and it can build the demo models at the end; it never removes anything:
[Deploy from a Fabric notebook](deploy-from-notebook.md). It keeps no state between sessions, so use the terminal when you deploy often, run several environments or want to remove a deployment later.

### Options

| Option | Default | Step | Meaning |
|---|---|---|---|
| `--subscription <id>` | required | 1 (2: optional) | Azure subscription that hosts the Foundry resources. Always explicit in step 1, so nothing is billed to a subscription by accident. Step 2 reads it from the recorded state, and checks it when given. |
| `--capacity-id <guid>` | the only active capacity | 2 | Fabric capacity on which a **new** workspace is created, by id. |
| `--capacity-name <name>` | the only active capacity | 2 | The same, by the name of the capacity (the case of the letters does not matter). Not together with `--capacity-id`. With neither, and several active capacities, a terminal is asked which. |
| `--workspace-id <guid>` | the workspace recorded for the environment | 2 | Deploy into an existing workspace. It must have a capacity. |
| `--workspace-name <name>` | `Semantic Model Checklist` | 2 | Workspace to create, or reuse when one with exactly this name exists. |
| `--item-name <name>` | `semantic-model-checklist-foundry`, or the name recorded | 2 | Name of the Rayfin app item in the workspace. |
| `--model-writes <enabled\|disabled>` | the value recorded for the environment, else `disabled` | 2 | Whether the Improve page may write approved changes to a semantic model, after a backup (the `MODEL_WRITES` secret). Anything but the two words is refused before anything is done. It is recorded, so a rerun without the option keeps it. See [Letting the Improve page write to a model](#letting-the-improve-page-write-to-a-model). |
| `--environment <name>` | `smchecklist` | both | 3-20 lowercase letters or digits; prefixes every Azure and Entra name and selects the state folder. One environment per workspace. Give step 2 the one of step 1. |
| `--location <region>` | `swedencentral` | 1 | Azure region of the Foundry resources. |
| `--model`, `--model-version`, `--model-capacity` | `gpt-5.4`, `2026-03-05`, `500` | 1 | Model, version and capacity (thousand tokens per minute). |
| `--model-deployment <name>` | `checklist-<model>`, for example `checklist-gpt-54` | 1 | Name of the model deployment the agents use. |
| `--resource-group <name>` | `rg-<environment>-foundry` | 1 | Azure resource group to create. Teardown deletes all of it, so it must be one only this deployment uses. |
| `--foundry-name <name>` | `aif-<environment>-<suffix>` | 1 | Microsoft Foundry account. It is the first part of the endpoint address, so it must be unique across Azure. |
| `--foundry-project <name>` | `<environment>-project` | 1 | Microsoft Foundry project. |
| `--service-principal <name>` | `sp-<environment>-rayfin`, or the name recorded | 1 | Name of the Foundry app registration; the sign-in app is `<name>-signin`. Step 2 takes the name from the recorded state. |
| `--azd-path <path>` | `azd` on PATH | 1 | azd executable, 1.37+. |
| `--skip-azure`, `--skip-agents` | | 1 | Skip the Azure resources and the service principal, or the Skills, MCP connection and agents. |
| `--skip-rayfin` | | `deploy.mjs` only | Skip step 2. Skipping Rayfin also skips the sign-in registration, whose redirect URI is the hosting origin. `provision.mjs` is the same without the flag. |
| `--skip-signin` | | 2 | Do not create or update the sign-in app registration; the app then cannot sign users in until you configure one. |
| `--skip-smoke` | | 2 | Do not check the deployed app at the end of step 2 (`node scripts/smoke.mjs` runs on its own, too). |
| `--grant-admin-consent` | off | 2 | Approve the sign-in app's delegated Power BI scopes for the whole tenant (needs a Global Administrator, Privileged Role Administrator or Cloud Application Administrator). |
| `--rayfin-login` | off | 2 | Use your own `rayfin login` session. By default the Rayfin CLI is authenticated with your Azure CLI sign-in. |
| `--skip-preflight` | | both | Do not run the prerequisite checks. |
| `--what-if` | | 1 | Preview Azure only. |

### Choosing names and the capacity

Everything is named from `--environment` unless you say otherwise, so most deployments need none of the options below. They are for naming conventions, and for a tenant with
several Fabric capacities. Each one is optional.

```powershell
# Step 1: your own names for the Azure resources
node scripts/provision.mjs --subscription <subscription-id> --environment contoso --resource-group rg-contoso-checklist --foundry-name contoso-checklist-ai --foundry-project checklist --model-deployment checklist-model

# Step 2: the capacity, by name, and the name of the workspace that is created on it
node scripts/deploy-rayfin.mjs --environment contoso --capacity-name "Contoso F8" --workspace-name "Contoso Model Checklist"
```

- **A name you choose is kept.** Step 1 records it with the environment, so a rerun without the option uses it again. Another resource group, Foundry account or project for the
  same environment is refused before anything is created, because it would build a second set beside the first: use another `--environment`, or remove the first with
  `node scripts/teardown.mjs --environment <name>`. A different `--model-deployment` is allowed (it is another deployment in the same account), as a different `--model` always was.
- **Names are checked first.** A resource group takes up to 90 letters, digits and `-` `_` `.` `(` `)`, and does not end with a period; a Foundry account 2 to 64 lowercase letters, digits
  and hyphens, starting and ending with a letter or digit; a Foundry project 2 to 64 letters, digits, `-` and `_`; a model deployment 2 to 64 letters, digits, `.` `_` and `-`.
  The preflight then asks Azure whether a Foundry name you chose is free: it is the first part of the endpoint address, so it must be unique across Azure, and an account that was
  deleted in the last 48 hours still holds its name until it is purged (teardown purges it); an account of this environment that is already there is recognised as its own. A resource group you chose
  that already exists and is not this environment's own is refused, because teardown deletes the whole group with everything in it. The deployment itself makes the same check
  before it creates anything, so `--skip-preflight` does not get around it, and a group it cannot read is refused as well.
- **The capacity** only matters when a workspace is created. `--capacity-name` and `--capacity-id` name the same thing (give one); with neither, and with several active capacities,
  the script asks which one when it runs in a terminal, before it creates anything. A rerun uses the workspace recorded for the environment and asks nothing.
- **The workspace** named by `--workspace-name` is reused when one with exactly that name exists, and created otherwise. `--workspace-id` uses a workspace you already have.
- **What cannot be chosen:** the names of the eight agents (`smc-native-*`), of the Skills and of the Power BI MCP connection. The app looks the agents up by these names.

### Letting the Improve page write to a model

By default the app only reads. The Improve page proposes changes to a copy of a model, shows them as a diff, and exports them as a bundle for your own pipeline (CI/CD) or for a pull request; it cannot change a model.
`--model-writes` is the setting that lets it do more. It is a choice of step 2 and is stored as the Rayfin secret `MODEL_WRITES`. Its value, `enabled` or `disabled`, is not sensitive, so the summary at the end of the step prints it.

```powershell
node scripts/deploy-rayfin.mjs --environment <name> --model-writes enabled     # the Improve page may apply approved changes itself
node scripts/deploy-rayfin.mjs --environment <name> --model-writes disabled    # back to proposing and exporting only
```

- **`disabled` (the default).** The app never writes to a semantic model. Proposals, diffs, drafts, backups you download and the export for CI/CD all work.
- **`enabled`.** The Improve page also offers **Back up and apply**. The user selects the changes and types the model's name to confirm; the app saves a backup of the model's definition, writes the changes with the
  signed-in user's own token (so Fabric's permissions still decide who may change a model: **Read + Write** on the model), reads the model back to check it, and puts the backup back when the check fails.
  Use it for a development or demonstration environment; for models that matter, export the change to your pipeline instead.
- **It is kept.** The choice is recorded with the environment (`modelWrites` in `infra/.deployment/<environment>/state.json`), before anything is deployed, so a rerun without the option keeps it and a run that stopped early does not lose it.
  A value in that file that is not one of the two words is read as `disabled`. Give the option again to change it: step 2 runs again as a whole, like any rerun of it.
- **An environment deployed before the setting existed** has no `MODEL_WRITES` secret yet. The check ([Check a deployment](#check-a-deployment)) says that the app lacks it; run step 2 again to set it (to `disabled`, unless you pass `--model-writes enabled`).
- **`--skip-rayfin`** skips step 2 and so the setting; `deploy.mjs` says so when you also give `--model-writes`.

### What each phase does

Step 1, `provision.mjs`:

1. **Preflight** reads only. It checks Node.js, Azure CLI, sign-in, subscription, whether you can read app registrations, model quota and azd.
2. **Azure** creates (or updates) the Entra service principal, then deploys [`infra/main.bicep`](../infra/main.bicep) at subscription scope.
3. **Foundry** ([`scripts/deploy-agents.mjs`](../scripts/deploy-agents.mjs)) prepares azd's private profile, then, with azd, registers each Skill package (a changed
   package becomes a new immutable version; an unchanged one keeps its recorded version), creates the Power BI MCP connection and publishes the eight agents. Each agent
   is verified after publishing: the Copilot harness, the pinned Skill versions, no harness built-in tool enabled, and the MCP policy. Nothing is ever deleted here.

Step 2, `deploy-rayfin.mjs`:

1. **Preflight** reads only. It checks Node.js, Azure CLI, sign-in, subscription, Fabric access and the Fabric capacity or workspace.
2. **Fabric and Rayfin** resolve the workspace, preview with `rayfin up --dry-run`, then run `rayfin up`, which creates and deploys the app (this installs the app's dependencies with `npm ci` the first time).
3. **Sign-in** creates or repairs the single-page-app registration for the hosting origin the previous step reported, resolving the Power BI scope ids from your tenant.
4. **Secrets** are set with `rayfin secret set`, through standard input, so values never appear on a command line or in the output. `MODEL_WRITES` is set with them (`disabled` unless you chose otherwise), and the summary says what it is set to.
5. **Check** runs [`scripts/smoke.mjs`](../scripts/smoke.mjs) (see [Check a deployment](#check-a-deployment)) and prints its result before the way into the app. A problem it finds is the exit code of the script, so a pipeline stops on it.

### Running the Rayfin step by hand

`deploy-rayfin.mjs` is a thin layer around the Rayfin CLI, which does the creating and deploying, and it prints each Rayfin command before it runs it. The same
commands by hand, from `rayfin-app/`:

```powershell
cd rayfin-app
npm ci                                  # once
npx rayfin login                        # your own Rayfin sign-in (the script uses your Azure CLI sign-in instead)
npx rayfin up --dry-run --workspace-id <workspace guid> --item-name semantic-model-checklist-foundry    # validates and resolves the workspace
npx rayfin up --yes     --workspace-id <workspace guid> --item-name semantic-model-checklist-foundry    # creates and deploys the Fabric app
```

`rayfin up` creates the app item with its SQL database and functions, deploys the UI, and reports the hosting URL. It does not do the two things the app needs
before it works, and that is all the rest of the script is for:

1. **The sign-in registration.** The browser signs each user in with an Entra single-page-app registration whose redirect URIs include the hosting origin that `rayfin up`
   has just reported, so it can only be created or updated afterwards (and it needs the Power BI scope ids of your tenant).
2. **The seven secrets.** `npx rayfin secret set <NAME> --stdin` for each name in [`rayfin.yml`](../rayfin-app/rayfin/rayfin.yml), with the values step 1 recorded (and `disabled`, or `enabled`, for `MODEL_WRITES`: see [Letting the Improve page write to a model](#letting-the-improve-page-write-to-a-model)).

Prefer the script: it also records the workspace and item for teardown and puts back the file that `rayfin up` edits.

### Re-running

Every phase is idempotent, and state is reused: run the same command again to update. Without `--workspace-id`, `--capacity-name` or `--capacity-id`, a rerun of step 2 uses the workspace recorded for the environment. A recorded environment cannot be reused with another subscription.
`rayfin up` adds the app's hosting URL to `allowedRedirectUris` in the tracked `rayfin-app/rayfin/rayfin.yml`; the script puts that file back afterwards, so your working tree stays clean (the next deployment adds the URL again). To change code
only: run step 2 (`node scripts/deploy-rayfin.mjs --environment <name>`). To change agent instructions or Skills only: `node scripts/deploy-agents.mjs --environment <name>` (`--agent <key>` for one agent,
`--skip-skills` to reuse registered Skill versions, `--republish` to publish agents whose definition did not change, `--render-only` to regenerate the local declarations without cloud writes).
An agent whose rendered definition is unchanged is not published again (publishing takes about a minute per agent); the published agent is still verified.

**An environment deployed before the Improve and Evaluate pages existed** does not have the agents they use (`smc-native-improver`, `smc-native-question-writer` and `smc-native-evaluator`). An app from this version says
`Missing Foundry agents` until they are published, and `smoke.mjs` reports the same (agent names are per Foundry project, so this is needed once for each environment). Bring the environment up to date in this order, with the same `--environment`:

```powershell
node scripts/deploy-agents.mjs --environment <name>     # publishes the new agents (about a minute each), publishes the older ones again only if their definition changed, and verifies them all
node scripts/deploy-rayfin.mjs --environment <name>     # deploys the matching app and sets the new MODEL_WRITES secret (disabled unless you pass --model-writes enabled)
node scripts/smoke.mjs --environment <name>             # checks that the app finds every agent of the manifest and holds every secret it declares
```

The scripts also guard against a change of tenant. The Azure CLI keeps one sign-in for every terminal of your user, and an `az login` to another account, in this terminal or in another one, makes that account the default for all of them: every az command that is not given `--subscription`, and every Fabric or Microsoft Graph token, then goes to the other tenant, which answers "not found" for things that exist. The deployment scripts select the subscription of the deployment (`az account set`, which changes the default subscription of your Azure CLI, as they always did) when they start, before the capacity question and the preflight, so a default subscription elsewhere does not matter at that point. They then compare the tenant with the one recorded for the environment after each long step and before anything is requested from Fabric, Microsoft Graph or the Rayfin CLI (before a workspace is looked up; before one is created, with the token that creates it already taken, so that a workspace that is created is the checked tenant's; before one that was only looked up is recorded; before the Rayfin token, before the sign-in app and before each write to Microsoft Graph), and stop, with the command that fixes it, if it changed. When a long step (the Azure deployment, the agents, the Rayfin step) fails, the tenant is compared once more: if it changed, that is what is reported, with the first lines of the failure under it, instead of the "not found" or "could not authenticate" that the other tenant answered. `teardown.mjs`, `smoke.mjs`, `deploy-agents.mjs` run on its own and `preflight.mjs` run on its own select nothing, because they work with the sign-in you have, so they make the comparison when they start (the preflight compares the tenant of the subscription it is asked about with that of the default subscription, and stops before it looks at Microsoft Entra and Fabric in the wrong one: it was seen listing twenty capacities of another tenant as the ones to choose from); teardown makes it again before each step after the first, since one step takes minutes. Run what the message prints, then the same command again: `az account set --subscription <id>` selects the environment's subscription again (an `az login` adds an account and does not remove the earlier one, so this needs no browser), or `az login --tenant <tenant id>` when `az account list` no longer shows it.

**If other tools on your machine sign in to Azure while you deploy, give the deployment a profile of its own.** The Azure CLI reads its sign-in from the folder in the `AZURE_CONFIG_DIR` environment variable (by default `~/.azure`), and every command the scripts start inherits it, so a terminal that has its own folder cannot be changed by an `az login` elsewhere. In the terminal you run the scripts from, before anything else (PowerShell shown; `export AZURE_CONFIG_DIR=…` in a POSIX shell):

```powershell
$env:AZURE_CONFIG_DIR = "$HOME\.azure-smc"      # a folder of your choice, empty at first: the Azure CLI keeps its sign-in there
az login --tenant <tenant id>                    # once; the sign-in lives in that folder only
az account set --subscription <subscription id>
```

Use that same terminal for every step, the check and the teardown. The second half of the [first end-user run](validation.md#a-fresh-clone-followed-as-an-end-user-and-what-it-showed-2026-11-04) (step 2, the approval, the check, the browser run and the teardown) was done this way, with a copy of the profile after another account had signed in, and so was all of the [second one](validation.md#a-second-fresh-deployment-and-a-preflight-that-looked-at-the-wrong-tenant-2026-11-04-evening), step 1 included (it also runs azd and publishes the agents: the code hands the variable on to azd and to every other command it starts, and step 1 finished at the first try).

### Where state lives

| File | Contains | Notes |
|---|---|---|
| `infra/.deployment/<environment>/state.json` | Azure outputs, the service principal **client secret**, the sign-in app, the Skill versions and hashes, the Rayfin item and workspace, and the model-writes choice (`modelWrites`) | Mode 0600 where the OS supports it. Back it up privately; never commit or share it. |
| `infra/.deployment/azd/` | azd's private profile (sign-in cache, extensions) | |
| `infra/foundry-native/smc-native-model-reviewer/.azure/<environment>-native/` | azd environment values | |
| `rayfin-app/rayfin/.deployments.json`, `.env`, `.temp/` | Rayfin's own record of the deployment | |

All of these are in `.gitignore`. Losing `state.json` does not lose the deployment: re-running creates a new client secret for the existing app registration and reuses everything else.

## After the deployment

### Approve the sign-in (once, a tenant administrator)

Until the sign-in app's delegated Power BI permissions are approved for the organisation, every user sees Microsoft's one-time consent screen, and inside the Fabric portal the app asks them
to open it in its own tab (Microsoft cannot show a page inside a frame). After approval the app signs users in silently with the account they already use in Fabric.
Rerun step 2 with `--grant-admin-consent` (`node scripts/deploy-rayfin.mjs --grant-admin-consent`), or open the URL the script printed: `https://login.microsoftonline.com/<tenant id>/adminconsent?client_id=<sign-in client id>`.
The approval pre-authorises the listed scopes; each user still has exactly their own permissions.

### Check a deployment

```powershell
node scripts/smoke.mjs --environment <environment>              # changes nothing; --skip-app looks at the cloud resources only
```

Step 2 runs it at the end, and you can run it again at any time, for example before a demonstration or after the capacity was paused. It reads
`infra/.deployment/<environment>/state.json` and checks, with your own sign-ins:

| Check | What it looks at |
|---|---|
| Azure CLI tenant | Printed only when it fails: the Azure CLI is signed in to another tenant than the one the environment was provisioned in (an `az login` since). Nothing else is checked then, because every other check would look in the wrong place; the fix is the `az account set --subscription …` (or `az login --tenant …`) it prints. |
| Azure resource group, Foundry account, model deployment | They exist, are tagged for this deployment and finished provisioning; the account accepts no API keys. |
| Agent identity, its secret | The service principal holds the *Foundry User* role on the account; its client secret is valid (a warning a month before it expires). |
| Sign-in app, tenant consent | The registration is a secretless single-page app for the hosting origin with the Power BI permissions the app asks for. Whether a tenant administrator has approved them (a warning when not: README, step 4). |
| Fabric items, capacity | The app, its SQL database and its functions are in the workspace, on an active capacity. A paused capacity is named, and the checks that would only repeat that are not run. |
| App hosting, Rayfin secrets | The hosted UI refuses a caller who is not signed in. The address of the app is behind Azure Front Door: **a new one can take several minutes to start answering, and connections to it have been seen to time out for a minute or two even for an address that had answered before** (the cause is not established), so a network error is asked again several times. For 15 minutes after a deployment an address that still does not answer is reported as a warning, not a failure; later it is a failure. An answer of HTTP 429 with Fabric's capacity text (`CapacityLimitExceeded`) is a failure of its own kind: the capacity is over its limits and refuses the page of the app, and the check says so instead of advising step 2 again ([troubleshooting](troubleshooting.md)). The app holds every secret its [`rayfin.yml`](../rayfin-app/rayfin/rayfin.yml) declares: the names are listed with the Rayfin CLI of `rayfin-app` (a value is never read). A secret that is missing is a failure; being unable to look (the Rayfin project of `rayfin-app` is set to another app, or the CLI is not installed) is a warning. |
| App sign-in, app state, Foundry agents | **The app itself is asked**, when your Azure CLI sign-in carries the `Item.Execute.All` permission (see below). It is exchanged for a session on the app (the exchange the Fabric portal makes for a user, with the Rayfin SDK installed in `rayfin-app`), then two read-only functions are called: `getHostedState` reads the app's database and configuration (the checklist, the sign-in app it is configured with), and `foundryStatus` asks the app whether its eight Foundry agents are ready, which shows that the secrets reached the functions and that they can reach Foundry. The number of agents it must find is the number the manifest ([`agents.json`](../infra/foundry-native/agents.json)) lists, so it follows the manifest. The session is ended afterwards. |

A failure prints the command that fixes it. A call to the app that fails while it is still starting is repeated for a couple of minutes, and a refusal is not. A read from Microsoft Graph that fails for a moment is asked again twice (a refusal, a "not found" and a bad request are not), and a command that fails is reported with what it said, not only that it failed.

**Asking the app needs one interactive sign-in.** The app only accepts a token that carries the `Item.Execute.All` (or `AppBackend.Execute.All`) permission, and the Azure CLI's ordinary sign-in does not have it. Until you
have signed in once with it, the check says so in a **warning** (nothing fails, and the rest of the check has run) and prints the command, which opens a browser, if your tenant lets the Azure CLI ask for that permission:

```powershell
az login --scope https://analysis.windows.net/powerbi/api/Item.Execute.All
```

If no session can be opened even then, that is a warning that skips the last two checks, not a failure:
open the app in a browser instead. What the check cannot do is sign a person in from a browser: [validation.md](validation.md#a-ten-minute-browser-check) lists what to look at, once, on a new environment.

### Verify

After step 1, before the app exists: the resource group `rg-<environment>-foundry` in the Azure portal has the Foundry account and project, and the Foundry portal shows the eight `smc-native-*` agents
with the *Microsoft Copilot harness*. A check of the agents without the app: `node scripts/review.mjs "<semantic model URL>" i01,i09 --foundry-service-principal --environment <environment>` (see [validation](validation.md)).

After step 2: the [check above](#check-a-deployment) has already looked at everything but a person. Then:

1. Open the link the script printed. You should see **Microsoft Foundry agents ready**, the model deployment name and eight agents. (A brand-new app can need several minutes before its address answers, and the page does not load until it does:
   wait, then run the [check](#check-a-deployment) again.)
2. Pick a model you can edit, **Load model**, and run a few checks (select rows, then **Run selected**). Findings should appear within a couple of minutes.
3. To see what the app says about a model that has grown on its own and about one that was prepared for AI, build [the demo models](demo-models.md) (`node scripts/demo-models.mjs --capacity "<your capacity>"`, or `build_demo_models` in the notebook) and review both. Run one review and one evaluation at a time with an account: two at once can make Power BI block the caller for a couple of minutes ([troubleshooting](troubleshooting.md)).

To prove that this guide and the README work as written, from nothing, see [Following the README as written](validation.md#following-the-readme-as-written).

## Operations

### Rotate the Foundry client secret (expires after one year)

Remove `"clientSecret"` from the `servicePrincipal` object in `infra/.deployment/<environment>/state.json`, then run step 1 again (`node scripts/provision.mjs --subscription <id> --environment <environment> --skip-agents`):
a new secret is added to the same app registration and recorded. Run step 2 (`node scripts/deploy-rayfin.mjs --environment <environment>`) to update the Rayfin secret. Delete the old secret in the Entra admin center once the app works.

### Change the model, region or capacity

Use another `--model`, `--model-version`, `--model-capacity` (same region) and rerun step 1, then step 2 (the Rayfin secrets carry the deployment name). Step 1 adds the new deployment and **publishes again every agent that is not on it**
(what an agent runs on is read from what is published, not from the rendered definition, which only holds a placeholder for the model, so the agents do change; `node scripts/deploy-agents.mjs --environment <name>` does the same on its own). The old deployment stays, and keeps its quota, until you delete it.
A different `--location` creates new Azure resources in that region for the same environment name's resource group,
so prefer a new `--environment`.

**Which model.** The default is `gpt-5.4`: it is what a fresh deployment from the README is checked with ([the last run](validation.md#the-readme-followed-as-written-on-the-final-build-2026-11-21): the deployment, the smoke check and two real checks through its agents). The journeys of the validation notes since 12 November, the final build included, ran on `gpt-6.1-terra`, which is also the measured answer when steps run out of their 190 seconds (a review that ends with "Some checks could not finish" although the model deployment shows no throttling):
`--model gpt-6.1-terra --model-version 2026-10-26 --model-capacity 300` (GlobalStandard; about 300 thousand tokens a minute is ample, one check uses roughly 100 thousand tokens). On the same 13 checks it needed about half the time and had no stalled response; `gpt-6.1-sol`, `gpt-6-luna` and `gpt-5.5` are slower per call and were not taken further
(the table, the other agents and what was not verified are in [Which model for the agents](validation.md#which-model-for-the-agents)). More quota does not make a call faster: the quota was never reached. Which model a subscription can use depends on its quota in the region, and the preflight checks the one you choose.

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
