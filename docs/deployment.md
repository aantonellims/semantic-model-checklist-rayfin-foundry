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
- Model quota is checked for the chosen region: by default **600** (thousand tokens per minute) of `gpt-6.1-terra` GlobalStandard in Sweden Central. With less free, the deployment
  takes what is free, down to **300**, and the preflight says so; below that it stops and names the ways out (more quota in the Azure portal, another `--location`, or the older `gpt-5.4`).
  A capacity you give with `--model-capacity <n>` is never changed. What the numbers are based on, and what happens with less, is in [Model and quota](#model-and-quota).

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
Phases 1 to 3 can be run from a **Fabric notebook** (the recommended way: nothing to install on your computer), which installs Node.js, the Azure CLI and azd in its own session, takes this repository from a zip that you upload to it (or downloads it), signs you in with a device code and runs the same scripts, or from a terminal, as above.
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
| `--model`, `--model-version`, `--model-capacity` | `gpt-6.1-terra`, `2026-10-26`, `600` (or what is free, 300 at least) | 1 | Model, version and capacity (thousand tokens per minute). `--model` alone is enough for `gpt-6.1-terra`, `gpt-5.4`, `gpt-6.2-sol` and `gpt-6.1-sol` (`gpt-6.2-sol` does not run with the agents, see [Which model and which effort](#which-model-and-which-effort)); any other model needs `--model-version`. A capacity you give is never lowered; see [Model and quota](#model-and-quota). |
| `--reasoning-effort <level>` | the level that is deployed, else `default` | 1 | How much the model thinks before it answers: `default` (the model's own, the default), `low` (an option: a review about 40 % quicker and 20 % cheaper, and possibly more lenient on the checks that call for judgement), `none`, `minimal`, `medium`, `high` or `xhigh`. The level is written into every agent (`default` writes nothing). The service takes any level, and any model, for an agent, and a model that cannot be used with the agents fails every check (*Unsupported parameter: 'reasoning.effort' is not supported with this model*; `gpt-6.2-sol` is one), so **the first agent that a run publishes is asked for one trivial answer**: when the model refuses, the run stops, naming the model and what to do (with a level, that agent is first published again without it, to say whether it is the level or the model). It is kept by the reruns that do not mention it, so an effort chosen once is not undone by an update; a deployment that never recorded one keeps the model's own. See [Which model and which effort](#which-model-and-which-effort). |
| `--model-deployment <name>` | `checklist-<model>`, for example `checklist-gpt-61-terra` | 1 | Name of the model deployment the agents use. |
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

**A version can add an optional column to the database, and going back to an older one is then refused.** *Checks to run* added `scope` to the table of reviews (`ReviewRuns`: the checks a review was asked to cover; a review without it covers all of them). Step 2 applies it: `rayfin up` adds the column and nothing that is stored changes, so updating to a newer version needs nothing else. The other way round, Rayfin refuses to deploy an older version over a database that already has the column (*Performing Drop column 'scope' from table 'ReviewRuns' migration would result in data loss but force mode is not enabled*), because the older schema would drop it. To go back on purpose, run the Rayfin CLI by hand with `--force` (`rayfin up --yes --force --workspace-id <workspace> --item-name <item>` in `rayfin-app/`, with `RAYFIN_TOKEN` set to a Fabric token of your Azure CLI sign-in, `az account get-access-token --resource https://api.fabric.microsoft.com --query accessToken -o tsv`, or after your own `rayfin login`): the column and what it held are dropped, and the reviews, their verdicts and the proposals are kept. This was done once, in the lab, to deploy `main` over the feature environment for the comparison in the [validation notes](validation.md).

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
| Sign-in app, tenant consent | The registration is a secretless single-page app for the hosting origin with the Power BI permissions the app asks for. Whether a tenant administrator has approved them (a warning when not: README, "Approve the sign-in once"). |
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

**Which model, and how hard it thinks.** See [Which model and which effort](#which-model-and-which-effort) below, and [Model and quota](#model-and-quota) for the capacity.

### Which model and which effort

You choose both when you deploy and can change either later by running step 1 again, which publishes again every agent that is not on what you asked. In the notebook they are the parameters `model`, `model_version` and `reasoning_effort` of the first cell ([Deploy from a Fabric notebook](deploy-from-notebook.md)); in a terminal they are options of step 1:

```powershell
node scripts/provision.mjs --subscription <subscription-id> --model gpt-6.1-terra --reasoning-effort low   # the effort is optional: left out, the agents think as the model does by default
```

With neither you get `gpt-6.1-terra` at **the model's own effort**, which every validation ran with. `--reasoning-effort low` is an option for a quicker and cheaper review, with a risk that the table below states. The **effort** is how much the model thinks before it answers. It is one level for all eight agents and is written into the definition of each, because the agent service refuses to set it per request (*Not allowed when agent is specified*). A rerun that does not mention it keeps the level that is deployed, and `--reasoning-effort default` takes it out again. **A model that cannot be used with the agents is found out at once.** The agent service takes any model deployment and any level for an agent, and only a run of the agent shows that the harness and the model do not go together. The first agent that a run publishes is therefore asked for one trivial answer, and when the model refuses a parameter that the agents send (the harness reports *400 Unsupported parameter: 'reasoning.effort' is not supported with this model*, which is what `gpt-6.2-sol` does, see below) the run stops with the name of the model. With a level, that agent is first published again without it and asked again, to tell a model that does not take the level (the run says so, and what to do: `--reasoning-effort default` or another level) from a model that cannot be used with the agents at all (choose another `--model`); the other agents are left as they were. If the probe cannot be made (a role that is missing, a time-out) it says so and goes on: then start a review soon, and when every check fails at once with that message, the model cannot be used.

**What to choose.**

| You want | Model | Effort | What is known |
|---|---|---|---|
| **The default**: the model's own effort | `gpt-6.1-terra` | `default` (nothing to choose) | What every journey since 12 November ran with, on both demo models, and what `main` runs. A review of the 61 checks of a demo model with the three steps at the same time that the page runs by default: **8 min 49 s to 10 min 18 s for $1.65 to $2.07** (four reviews, the last one with the defaults as they ship: [third round](validation.md#against-main-the-choice-of-the-parameters-and-a-fresh-deployment-2026-11-24-third-round-branch-featfaster-review), [the defaults as shipped](validation.md#the-defaults-as-shipped-and-a-last-comparison-with-main-2026-11-24-evening-branch-featfaster-review)); one step at a time, as `main` does, 22 to 26 minutes for $1.7 to $1.9. A large model (44 tables, 270 measures): 12 min 19 s for $2.30. |
| A quicker and cheaper review (**an option**, with a risk) | `gpt-6.1-terra` | `low` | Measured on the deployed app with all eight agents at `low` and three steps at the same time: a review of 61 checks in **5 min 02 s to 6 min 17 s for $1.27 to $1.70** ($1.45 on average, eight reviews on the two demo models) against 8 min 49 s to 10 min 18 s and $1.65 to $2.07 at the model's own effort: **about 40 % less time and about 20 % less cost**. With two steps: 7 min 48 s for $1.19 against 12 min 19 s for $1.71 (37 % quicker, 30 % cheaper). The readiness verdict at `low` was the one of `main` in every run (*Not ready yet* on the generic model, *Can be enabled, with caveats* on the AI ready one), and the whole journey (review, Improve with its apply, Evaluate, final approval) passed with every agent at `low`, with an evaluation of 98 % (89 % at the model's own level in the second round; 90 to 97 % against 97 % in the third: an evaluation moves by a question or two between runs) ([validation notes](validation.md#the-review-on-the-deployed-app-steps-at-the-same-time-reused-conversations-and-the-reasoning-effort-2026-11-23-branch-featfaster-review), [second round](validation.md#a-faster-review-the-second-round-2026-11-24-branch-featfaster-review)). On the reviewer agent alone, in the lab: 16 % less cost and 29 % less time per step, the same verdict on all 14 checks in 20 runs. **Against `main` run again in the same lab** ([third round](validation.md#against-main-the-choice-of-the-parameters-and-a-fresh-deployment-2026-11-24-third-round-branch-featfaster-review)): a review of the generic model in 6 min 17 s against 25 min 11 s for $1.35 to $1.37 against about $1.9, Improve's quick wins in 5 to 7 minutes against 18, the whole journey in 28 to 30 minutes against 60 (that of `main` met the end of the browser session after 55 minutes), the same showstoppers failing and an evaluation of 90 to 97 % against 97 %. **A large model** (44 tables, 270 measures): $1.73 to $1.99 against $2.30 at the model's own effort, in about the same time (11½ to 14 minutes against 12). **The risk:** on the AI ready model the runs at `low` flagged fewer checks than the runs at the model's own effort (4.7 `warn` or `fail` on average in three runs against 7.3 in four; a failing check in none of the three runs at `low` and in three of the four at the model's own effort), mostly in the checks that call for judgement about the instructions and the questions of a model (`i24`, `i31`, `i32`, `i37`, `i67`, `i70`), where the finding names a real, subtle imprecision (*the to-date endpoint is misleading for selected historical periods*) that the model's own effort noticed more often, and in `i57` (the key measures return correct results), **a showstopper**: two of the four runs at the model's own effort failed it, each time on a time-intelligence measure that returns the wrong value or BLANK in some combination of filters, which the agent reproduced, and said *Not ready yet*; none of the three at `low` did, and each said *Can be enabled, with caveats*, as `main`'s review does. That is the kind of finding a lower effort can miss. Seven runs cannot tell it from the spread between two runs of one setting (`i57` also failed in 2 of the 8 reviews of the same model made before this branch, on 2026-11-20 and 21, each time on a different imprecision), so it is neither proven nor ruled out. **How to use it:** `low` for the repeated runs while you fix a model, or to save cost; **the default for the review that decides whether a model is approved for Copilot**, where a missed finding costs more than the few cents a review saves. The first time, run both on a model of yours and compare. Only two small demo models and one large one were measured, each phase a few times. |
| Another model of your region | `--model <name> --model-version <version>` | start with `default` | Not measured: run a review and an evaluation and compare them with the figures here. **A model can refuse the agents altogether**: `gpt-6.2-sol` (measured on 2026-11-23) answers the Responses API when it is called directly, and refuses what the Copilot harness sends (*400 Unsupported parameter: 'reasoning.effort' is not supported with this model*) with and without a level in the agent, so the first review failed on every check within seconds; step 1 now finds that out when the first agent is published. |
| No quota for the default in your region | `gpt-5.4` | `default` | A separate quota; about twice the time of the default on 13 checks ([Model and quota](#model-and-quota)). |

`none` and `high` are not recommended: `none` is quicker and cheaper but turned the verdict of `i19` from pass to warn in every run, and `high` costs 18 % more and takes 24 % longer than `default` without a better result (the verdicts it moved were each in one run of four, which is the spread that `default` has itself). **`minimal` is refused by `gpt-6.1-terra`**: the API lists `none`, `low`, `medium`, `high`, `xhigh` and `max` as the levels it takes (measured on 2026-11-24), so step 1 stops at the first agent and says which level to use instead. `xhigh` was not tried, and `max` is accepted by the model and not by the scripts.

**Cheaper models, measured on one call (2026-11-24).** The one-call benchmark of the table above (one reviewer prompt of 14,000 tokens with three checks, four trials per model interleaved so that the time of day affects all alike, Sweden Central, Global Standard) was run again with the cheaper models that the account offers, on the three checks that `gpt-6.1-terra` at `low` answers *warn, fail, warn* in four trials of four. Per million tokens (input, cached input, output):

| Model and effort | Price | Median time of a call | Verdicts of the three checks, trial by trial |
|---|---|---:|---|
| `gpt-6.1-terra`, `low` (the reference of this benchmark) | 1.00, 0.05, 5.00 | 7.4 s | *warn, fail, warn* ×4 |
| `gpt-5.4-nano`, its own (no thinking) | 0.20, 0.02, 1.25 | 6.8 s | the third check moved among *warn*, *pass* and *fail* in two series of four |
| `gpt-5.6-luna`, `low` | 0.20, 0.02, 1.20 | 6.5 s | *pass, fail, warn* ×4: the first check is one level more lenient every time |
| `gpt-6-luna`, `low` | 0.10, 0.01, 0.50 | 12.6 s | three different answers in four trials |
| `gpt-6-luna`, `none` | 0.10, 0.01, 0.50 | 5.8 s | *pass, warn, warn* ×4: the same, more lenient, answer as `gpt-5.4` gives |
| `gpt-6-luna`, its own | 0.10, 0.01, 0.50 | 20.3 s | a different answer in each trial |

A model that is four to ten times cheaper per token is a different reviewer if it answers differently from the one that every journey was measured on: a lenient one (*pass* where `gpt-6.1-terra` says *warn*) and an unstable one (a different verdict from one trial to the next) both change the score of a model, and the second cannot be told from noise in one review. None was taken further than this call; to try one, deploy it with `--model` and compare a review and an evaluation with the figures here ([Model and quota](#model-and-quota)). `minimal` is refused by `gpt-6.1-terra`, `gpt-5.6-luna` and `gpt-6-luna`.

**Reasoning effort, measured (2026-11-23).** The model reviewer agent of the app, deployed on `gpt-6.1-terra` with each effort in turn, ran the five steps A, B, C, D and I (14 checks) four times each on one small lab model, with live queries answered "not available" so that every run did the same work. Costs are at the public prices of the model (input 1.00, cached input 0.05, output 5.00 US dollars per million tokens); the tokens that the model thinks with are billed as output. (This is the lab measurement of one agent; the one on the deployed app, with all eight agents, is in the second row of the table above.)

| Effort | Cost of a step | Time of a step | Output tokens (of them thinking) | Verdicts against `default` |
|---|---:|---:|---:|---|
| `none` | $0.044 | 22 s | 1,376 (0) | `i19` pass → warn in 4 of 4 runs; the rest the same |
| `low` | $0.042 | 27 s | 1,571 (419) | the same on all 14 checks |
| `default` | $0.049 | 38 s | 2,453 (1,149) | the reference: `i05` and `i09` went from warn to pass in 1 of 4 runs |
| `medium` | $0.049 | 40 s | 2,418 (1,062) | the same |
| `high` | $0.059 | 47 s | 3,516 (2,059) | `i01` warn → fail in 1 run, `i19` pass → warn in 1 run |

The text of the findings is as long at every level (the evidence of a finding is 527 to 625 characters), so the saving is in the thinking, not in what the report says. A step costs a few cents either way, and the whole review costs a few dollars: the saving is real money for a team that runs reviews often, and a faster review for everyone. Why `low` is not the default: it changes how every agent works, the runs at `low` flagged fewer checks than the runs at the model's own effort on the AI ready model (the risk in the table above), it was measured on two small demo models and one large one only, and the model's own effort is what every earlier validation ran with. To use `low` in your deployments pass it once (`--reasoning-effort low`; the reruns keep it); to change what a deployment that is told nothing does, set `UNASKED_REASONING_EFFORT` in `scripts/lib/model.mjs` (and change the words of the notebook and of these guides).

**Your own model.** A model of your region that is offered as Global Standard can be tried: `--model <name> --model-version <version>` (`az cognitiveservices model list --location <region> -o table` lists the models with their versions and retirement dates), and `--model-capacity <n>` when the default quota is not free. A model that answers one call faster has not been shown to review as well, so run a review and an evaluation on a model you know before you rely on it, and compare the verdicts and the score with the ones in [the validation notes](validation.md#a-faster-review-steps-at-the-same-time-and-checks-to-run-2026-11-23-branch-featfaster-review). The app does not mix models: all eight agents share one deployment ([Model and quota](#model-and-quota)).

### Model and quota

**The default.** `gpt-6.1-terra` (version `2026-10-26`, GlobalStandard) with 600 thousand tokens a minute. Every journey of the validation notes since 12 November ran on it, and on the same 13 checks of one model it needed about half the time of `gpt-5.4` with no stalled response ([Which model for the agents](validation.md#which-model-for-the-agents)). The one-call comparison of 2026-11-22 (one 14,000-token reviewer prompt, three interleaved trials per model, each model in its own deployment of one account; [the table](validation.md#model-and-quota-measured-2026-11-22)) is the other evidence:

| Model | Version | Retires (Azure, listed 2026-11-22) | One call | What is known |
|---|---|---|---:|---|
| `gpt-6.1-terra` (default) | `2026-10-26` | 2027-10-26 | 7.3 s | Every journey since 12 November; the final build on both demo models. |
| `gpt-5.4` (fallback) | `2026-03-05` | 2027-09-02 | 7.3 s | Every journey before that, and the README acceptance run; about twice the time on 13 checks, and one stalled response. |
| `gpt-6.2-sol` | `2026-11-17` | 2027-11-17 | 5.3 s | The fastest call, with the same three verdicts in each trial. **Does not run with the agents** (measured on the app, 2026-11-23): the model refuses what the Copilot harness sends (*400 Unsupported parameter: 'reasoning.effort' is not supported with this model*), with and without a reasoning effort in the agent, and every check of the first review ended in an error within seconds. Not taken further; a later version of the model or of the harness may change that. |
| `gpt-6.1-sol` | `2026-09-29` | 2028-03-11 | 11.5 s | Slower per call; not taken further. |

A retirement date is what `az cognitiveservices model list --location <region> -o table` shows for the model; look before you rely on one, and plan the move to a newer model before the date of the one you use. To try another model for the whole app: `node scripts/provision.mjs --subscription <id> --model gpt-6.1-sol` (the version of the four models above is known), then step 2, as in [Change the model, region or capacity](#change-the-model-region-or-capacity), and run a review and an evaluation before you rely on it: a model that answers one call faster has not been shown to review as well, and a model may not run with the agents at all (`gpt-6.2-sol`; step 1 stops when the first agent it publishes cannot answer).

**One model for all eight agents.** Each agent definition has its own `model`, so the agents could run on different deployments (for example a fast one for the summary and a stronger one for the reviewers), but the app does not do it. The calls of the models that were tried differ by seconds, while a step has 190 seconds and is limited by its rounds and by stalls; the slower reasoning models (`gpt-5.5` 46 s, `gpt-6-luna` 16 s, `gpt-6.1-sol` 12 s per call) cost more than a step can spare; and every extra deployment needs its own quota, template, record, preflight check and teardown. A mix would also need a full journey for each combination, which was not run. The simpler choice is one deployment that every agent shares.

**Quota (thousand tokens per minute, TPM).** Measured on the final build on both demo models (the metrics of the Foundry account, one-minute totals):

| | Generic demo model | AI ready demo model |
|---|---:|---:|
| Model calls | 487 | 290 |
| Tokens | 14.2 million | 7.1 million |
| Average of the minutes in use | 273 | 215 |
| 95th percentile | 544 | 400 |
| Busiest minute | 934 | 401 |
| Most calls in one minute | 23 | 26 |

A call costs 25 to 29 thousand tokens on average; even a call with almost no input costs about 16 thousand (the instructions, Skills and tool definitions of the agent). The review alone is much lighter than the whole journey (a review of one model peaked near 84 thousand on `gpt-5.4`), so the figure to plan with is the whole journey: Review, Evaluate and Improve. The deployment asks for **600** and takes what is free down to **300** (below that even the average of a journey does not fit). A deployment served up to about 1.1 times its capacity in a minute before it refused calls (about 330 on a deployment of 300, about 700 on one of 600). Each further person who runs a journey at the same time adds about 250. Quota costs nothing to hold, tokens are billed as used, and `--model-capacity` limits the rate, not the spend. **A large model asks for more.** A review of a model of 44 tables and 270 measures on a deployment of 893 had two runs turned away at three steps, about three minutes in (the page ran two steps for the rest of the review and said so, nothing failed), although the account's metrics counted 640 thousand tokens in its busiest minute and no HTTP 429; on a deployment of 1,500 the same review held three steps to the end (its busiest minute counted 996 thousand tokens) and took 2 min 16 s less ([validation notes](validation.md#against-main-the-choice-of-the-parameters-and-a-fresh-deployment-2026-11-24-third-round-branch-featfaster-review)). For a large model give the deployment more than 893 (1,500 held three steps in the one run made), or choose two steps on the Review page.

**Steps at the same time.** The Review page runs **three** backend steps at the same time by default (**Steps at the same time** under the buttons: one to four), each one a conversation with the model, so what a review asks of the deployment is a multiple of what one step asks. Measured on the deployed app, on the 61 checks of a demo model (the metrics of the Foundry account, one-minute totals of input and output tokens, [validation notes](validation.md#the-review-on-the-deployed-app-steps-at-the-same-time-reused-conversations-and-the-reasoning-effort-2026-11-23-branch-featfaster-review)): **one step at a time** counted 4.4 million tokens in 22 minutes (a median of 173 thousand a minute with calls, 342 thousand in the busiest minute); **two steps on a deployment of 600** counted 4.3 million in 12 minutes (a median of 274 thousand, 631 thousand in the busiest minute) and **no call was refused**, the deployment accepting a little more than its capacity in a minute before it refuses a call. Three steps ask for more, and so did the measured review: at `low`, with three steps, the median minute with calls counted 408 thousand tokens and the busiest 714 thousand, and **no call was refused** by a deployment of 600 (a gain over two steps of 29 % of the time, and the default now: no block was seen in the reviews at three steps, which were run three times on the two demo models, and the page runs one step fewer by itself when the deployment refuses a call). At the model's own effort, which is the default, the same three steps spread a similar number of tokens over a longer time (4.0 to 5.4 million input tokens in 9 to 10 minutes, against 3.0 to 4.5 million in 5 to 6 minutes at `low`), so they ask less in a minute: the review of the last run, made with the defaults as they ship on a deployment of 600, held its three steps to the end in 8 min 49 s, and none of the traces of its steps recorded a rate limit. The default of 600 serves three steps in these measurements, and the Improve page's **Propose all quick wins** at three proposals at a time on a deployment of 893 (33 proposals in 5 minutes at `low`; its busiest minute counted 2.3 million tokens, most of them read from the cache, and no call was refused). **On a deployment of 600 three proposals at a time were turned away after eight at `low`** (*rate limit exceeded*): a proposal reads about 200 thousand input tokens, three times the load of a review step. The page prepares one proposal fewer at the same time when that happens and asks again for the one that was turned away, so the default works on a deployment of 600 and runs faster on a larger one; at the model's own effort the proposals come slower and the load is lighter, and the last run had one call of 34 turned away (asked again; the 33 proposals were ready in 9 min 30 s); four steps, measured once at `low`, took 5 min 17 s against 5 min 32 s to 6 min 17 s for three and cost $1.49 against $1.29 to $1.37, so three stay the default ([validation notes](validation.md#against-main-the-choice-of-the-parameters-and-a-fresh-deployment-2026-11-24-third-round-branch-featfaster-review)), and a higher capacity serves more ([below](#model-and-quota)). With **Reuse conversations** the same two-step review counted 4.9 million tokens, because every call reads its whole conversation again from the cache (billed at a twentieth), and its busiest minute reached 797 thousand: reusing conversations asks more of the quota and did not lower the cost of the review. When the deployment turns a run away for lack of tokens, the page runs one step fewer for the rest of that run and says so at its end; a higher capacity is what lets it keep the number it started with. Power BI is the other limit: it blocks an account that asks too often, and several steps ask it that many times as often ([Known limits](../README.md#known-limits)); no block was seen in the first measured reviews, and in two of the later ones (2026-11-24) the review met one after an hour and more of reviews, evaluations and proposals from the same account (the queries of the verified answers were refused, so the checks that read them ended as *could not be read* and the rest of the review went on).

**What happens when the capacity is too small.** The model deployment answers a call it has no tokens for with HTTP 429, and the Foundry agent service does not repeat it: the run *fails* with `rate_limit_exceeded`. The app repeats such a run itself: it waits 4 seconds (then 8, 12, 16, 20 and 24, each with up to half as much again, so that parallel runs do not come back together), starts again in a new conversation from what is already recorded, and does so at most six times and only while the step has time left for it. A run that has already called application tools and has no way to continue from what they recorded is not repeated, so that nothing is done twice. When the repeats are used up the step ends with *The model deployment is out of capacity for the moment (rate limit exceeded)*, its finished results are kept, and running the check again after a minute is the answer; if it keeps happening, raise the capacity. Load test of the agents alone, with no Fabric capacity and no semantic model involved (the summarizer agent, which has no tools; 24 runs a minute for 3 or 4 minutes; [details](validation.md#model-and-quota-measured-2026-11-22)):

| Deployment | Asked of it | Result |
|---|---:|---|
| 300, the harness alone (no repeat) | about 390 TPM | 72 of 72 completed, median 9 s |
| 300, the harness alone (no repeat) | about 1,080 TPM | 27 of 72 completed, 44 failed with `rate_limit_exceeded`, 1 lost connection |
| 300, through the app (with repeats) | about 1,080 TPM | 38 of 72 completed (median 60 s); the others ran out of the step's time or of repeats |
| 300, through the app (with repeats) | about 700 TPM | 49 of 96 completed |
| 600, through the app (with repeats) | about 700 TPM | 96 of 96 completed, none repeated, median 13 s |

So repeating rescues a short burst and cannot make a deployment serve more than it has: a capacity below what the journey asks for in its busiest minutes (400 to 550, now and then 900) shows up as slower steps and steps that have to be run again. The test sends runs at a fixed rate whether or not the earlier ones have finished, while a real journey waits for its answers and slows down when the deployment does, so its demand is lower than a fixed rate of the same size; that is why 300 is called the least that works, not the amount to choose.

**Change it later.** Rerun step 1 with `--model-capacity <n>`: the deployment is updated in place (add `--skip-agents` to leave the agents alone). A rerun without the option keeps the capacity that is deployed, so that a capacity that was lowered to the quota that was free is not raised again by itself, and one that was deployed with the full 600 is not lowered to what is left of the quota besides it. The capacity comes from the record of the deployment on the machine or, when there is none (a new notebook session, another machine), from Azure: the preflight looks for the deployment by its name in the resource group of the environment, and counts its quota as free for the run. If you change the capacity in the Azure portal instead, give the same number to the later runs of step 1, which would otherwise set the recorded one again. When there is no quota in the region, ask for more under Quotas in the Azure portal, choose another `--location` (the model is not offered everywhere: `az cognitiveservices usage list --location <region> -o table` lists what is), or use `--model gpt-5.4`, whose quota is a separate one.

**An environment deployed before 2026-11-22** runs `gpt-5.4`. Step 1 run again adds the deployment of the new default beside it (it needs quota of its own, which the preflight checks), moves every agent to it, and says so; the old deployment keeps its quota until you delete it. To stay on the old model, run step 1 again with `--model gpt-5.4`; the deployment it recorded is kept.

**What was not verified.** The journeys of the first rounds ran at a capacity of 893. A deployment of 600 was run through a whole journey on a fresh environment (2026-11-24: 52 steps passed; the 359 calls of Improve's quick wins at three at a time were answered and none refused, where the same step had been turned away on a deployment of 600 in two earlier journeys: once it stopped, before the page stepped down, and once the page stepped down and finished), and a whole journey at the defaults as they ship (the model's own effort, three steps at the same time, a deployment of 600) ran in 35 min 48 s ([validation notes](validation.md#the-defaults-as-shipped-and-a-last-comparison-with-main-2026-11-24-evening-branch-featfaster-review)), and a review at three steps ran at full speed on a deployment of 300 (135 calls, none refused), which then prepared the 33 proposals of Improve's quick wins in 13 min 19 s: two proposals were turned away at once and the page prepared the rest one at a time. Not run: Evaluate and the final approval on a deployment of 300, and a deployment that several people use at the same time. `gpt-6.2-sol` was measured on one call, and then through the app, where it did not run (the table above).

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

**What a review costs, and how to see it.** With the default model (`gpt-6.1-terra`, Global Standard, Sweden Central: **$1.00 per million input tokens, $0.05 for input read from the prompt cache, $5.00 per million output tokens**, public prices of 2026-11-23) a step of three quick checks cost **about $0.04** (30 thousand tokens paid in full, 53 thousand read from the cache, 2 thousand written; eight steps, three runs each, on the Manufacturing demo model). **A whole review of the 61 checks of a model without a Data Agent, measured on the deployed app, cost $1.65 to $2.07 at the defaults** (the agents at the model's own reasoning effort, three steps at the same time: four runs on the two demo models; 4.0 to 5.4 million input tokens, 70 to 74 % of them read from the cache, and 78 to 87 thousand output tokens; [Which model and which effort](#which-model-and-which-effort)), **$1.27 to $1.70 with the optional effort `low`** ($1.45 on average, eight runs; 3.0 to 4.5 million input tokens, 67 to 71 % of them read from the cache, and 40 to 52 thousand output tokens; $1.19 with two steps; two runs of one setting differ by up to a third); **a large model** (44 tables, 270 measures) cost $2.30 at the model's own effort and $1.73 to $1.99 at `low`, and the 79 checks of a model with a Data Agent about $1.69 at `low`; a review again after Improve costs about the same again, and an evaluation and the proposals of Improve are separate (the 33 proposals of the generic model counted 6.8 million input tokens and 35 thousand output tokens, about $2.5 if the share read from the cache is like a review's). The cost of a step is mostly the input of its model calls: the agent's definition (9 K tokens) and the review Skill (5.5 K) are read again by every new conversation, and a new conversation gets nothing from an earlier one. What the app does about it: **Reuse conversations** on the Review page (off by default) lets the quick steps of one agent go on in one conversation, which cost 19 to 39 % less for those steps in the measurements and **nothing measurable over a whole review** ([evidence](validation.md#the-review-on-the-deployed-app-steps-at-the-same-time-reused-conversations-and-the-reasoning-effort-2026-11-23-branch-featfaster-review), which also says which smaller savings were tried and left out; the cost section there has the lab measurements). The page says what a run counted when it ends (input tokens, the share read from the cache, output tokens): **multiply them by the prices of your model** (cached input at its own price), which is the way to see what a review of *your* model costs and to compare two runs. Per million tokens (input, cached input, output): `gpt-6.1-terra` 1.00, 0.05, 5.00; `gpt-6.2-sol` 2.00, 0.10, 10.00; `gpt-6.1-sol` 2.00, 0.10, 10.00; `gpt-6-sol` 2.00, 0.20, 10.00; `gpt-6-luna` 0.10, 0.01, 0.50 (Global Standard, short context, Sweden Central; other regions, long context and other kinds of deployment have other prices: <https://azure.microsoft.com/pricing/details/cognitive-services/openai-service/>). A cheaper model lowers the cost by that factor if it needs as many tokens, and whether it reviews as well was measured on one call only: [Which model and which effort](#which-model-and-which-effort) says what that showed, and none was taken to a whole review; see [Model and quota](#model-and-quota) for what is known of the models that were tried.

## Non-interactive deployments

The script works from the Azure CLI's current sign-in, so a pipeline that signs in with `az login --service-principal` is the natural way to automate it. That path has **not** been tested: Fabric must allow
service principals to use its APIs, the principal needs the same Azure and Entra permissions as above, and the Rayfin CLI is authenticated with an Azure CLI token for the Fabric API.
