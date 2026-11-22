# Semantic Model Checklist Agent for Fabric Apps (Rayfin) and Microsoft Foundry

Paste a Power BI / Fabric semantic model and let **Microsoft Foundry agents** run the whole
[Semantic Model Data Agent Checklist](https://github.com/microsoft/fabric-toolbox/blob/main/samples/data_agent_checklist_notebooks/Semantic%20Model%20Data%20Agent%20Checklist.md)
against a snapshot of the model, with live read-only queries where needed. Agents attempt the applicable checks and report execution
errors and evidence limits; a person must review the findings. Two more pages help prepare the model for Copilot:
**Improve** turns the findings into exact, reviewable changes (with a backup, and a way back), and **Evaluate** asks a simulated AI assistant
10 to 40 generated business questions (25 by default, at the complexity levels you choose) and scores the answers against reference queries or user-approved expected answers.

The app is hosted entirely in Fabric as a **Rayfin** app. People sign in with the Microsoft account they already use in Fabric,
see only the workspaces and models their own account can see, and need no local server and no GitHub Copilot subscription.

![A finished review of 61 checks in the deployed app: the four steps, the Review, Improve and Evaluate tabs, the verdict bar and the Copilot readiness card: the verdict (Not ready yet, 56 %), where its points come from, and the six showstoppers that apply, three that fail and three that only have a warning, each with why it matters](docs/img/rayfin-02-results-and-signoff.png)

<sub>Screenshots of the deployed app, opened the way a person opens it (in its item page in Fabric), taken on 2026-11-19 on a real review of the public `ManufacturingOps` sample model of the Fabric Data Agent workshop, with the real Foundry agents (this deployment ran on the default model, `gpt-6.1-terra`, see [docs/deployment.md](docs/deployment.md#model-and-quota)). They are cut out of the pages, not retouched. More in [docs/usage.md](docs/usage.md).</sub>

> **Preview services.** Rayfin (Fabric Apps) and the Foundry Microsoft Copilot harness are preview features. This repository pins the
> versions it was built and verified with, and its deployment script checks what it publishes. Behavior can still change upstream.

## What it does

- **Checklist.** Microsoft's published checklist plus three sections added here: **DAX Best Practices**, **Question-to-DAX Validation**
  and **AI Readiness** (the prerequisites that Microsoft Learn's
  [best practices for Data Agent](https://learn.microsoft.com/en-us/fabric/data-science/semantic-model-best-practices) name: the Q&A
  setting for value indexing, descriptive titles on report visuals). 61 checks apply to any model; 18 more apply when you also paste
  the URL of an existing Data Agent.
- **Agents.** Eight Foundry agents (Microsoft Copilot harness, nine versioned Skills, Microsoft Learn MCP for grounding): the reviewers
  read the model definition, run read-only DAX through the Power BI authoring MCP, and attempt the applicable checks; the improver
  proposes changes, and a question writer and an evaluator run the evaluation. A failed execution is not an assessment.
- **Prep for AI included.** AI instructions, the AI data schema and the example prompts are read from the model definition, and the verified
  answers from Power BI's own export of them (the definition does not return the ones created in Power BI); report-level
  measures, the Data Agent definition and the workspace's Git connection are collected for the agents. What only you can configure
  there (AI instructions, the AI data schema, verified answers, the Q&A setting) is **drafted** for you to paste, never written.
- **Every finding has a route.** *The app can fix it*, *you configure it in Prep data for AI*, *it is a Data Agent setting*, *it is
  changed in the Power BI service*, or *it is a process*. The route is part of the finding, so you always see who can act on it.
- **Improve.** The improver agent makes exact edits to a copy of the model's definition. The app replays them itself, grades every
  change as **safe**, **needs review** or **blocked** (never applied), and shows the diff. **A fix has to be a change of the kind the
  check asks for** (descriptions for *Add descriptions*, relationships and keys for the star schema, DAX for the DAX checks): the
  proposal says how it answers the check, edits the check does not cover are left out, and when nothing safe of that kind exists the
  card says *No automatic fix* and why, instead of offering a change that does not address the check. You can **export** the change for your own
  pipeline (a pull request and a GitHub Actions or Azure Pipelines workflow with approval, backup, drift check and restore), or, if the
  deployment allows it, **back up and apply** it directly and **restore** any backup afterwards. Review previews and Improve share the
  same saved proposal; changes to its model, finding or business context require a new proposal. **A change that needs review can break
  reports**, so the page reads the reports of the model's workspace on request, with your own sign-in and without writing to them, and says
  under each such change which of them use what it changes (and what it cannot see: reports elsewhere). The top of the page explains,
  in four steps, how to work with it: safe changes first, the others one at a time, and a test on a copy before you apply.
- **Evaluate.** A question writer can suggest an editable business context from model metadata, then draft questions and reference DAX.
  Review the context and DAX yourself, or provide and approve fixed expected answers instead. A separate agent answers without seeing
  the expected answers, and a deterministic comparator scores it. Generated DAX is not independent validation; fixed answers can become
  stale after data refresh. The result is a simulation, not a Copilot or Data Agent certification.
- **Copilot readiness: you do not need 100 %, and you do not need to restructure the model.** The review ends with a verdict and a score out of 100, so that a long
  list of findings does not worry anyone. A few checks are **showstoppers**, and they are the basics: clear names and descriptions (what Copilot reads first), the AI data
  schema, measures that return the right numbers, queries that run. They are worth fixing first, but **nothing ever blocks the approval**: enabling the model is your decision.
  A **star schema is strongly recommended, never required**: many models answer well without one, and the evaluation shows whether yours does. Every other check is
  **important** or **nice to have**: it moves the score but never stops you, and a nice-to-have check is never shown as a failure. The checks alone earn up to 50 of the 100 points
  (until you evaluate, the score is shown **out of 50**, so an untested model is not called low), and the evaluation (10 to 40 questions, at the levels of complexity you choose) the other 50.
  **A warning earns what is already in place**: a check about things that can be counted (descriptions, names, data types, measures) says how many already meet the criterion
  (*93 % in place*) and earns that much of its points (counting only adds points: a warning is never worth less than the half it always earned), so a model whose descriptions are nearly all written is not scored like one that has not started.
  *Ready to enable*, *Can be enabled, with caveats*, *Almost ready* (a few showstoppers left, and the model answers its test questions well) and *Not ready yet* say where you
  stand, and why; while a showstopper fails the score is held below High, never lower than it earned, and the card says what fixing each showstopper is worth. See [Copilot readiness](docs/readiness.md).
- **Final approval for Copilot.** The last step of the Review page, always available. It shows the
  latest evaluation first, and what is worth knowing before you approve (a showstopper that still fails, an evaluation that is missing, out of date or low); none of it stops you. Then two
  settings of the model, each confirmed separately and recorded with who confirmed it and when: **Approved for Copilot** and **Copilot and
  Microsoft's MCP tools**. Power BI offers no way to read either back, so the app links to the model's settings page, where you turn them
  on, and never calls them verified. (The experimental *Apply automatically* for the second one is refused by Power BI when the app calls
  it, so the manual route is the one to use; see [Known limits](#known-limits).)
- **Your permissions, not the app's.** Every model read and query uses the signed-in user's own token. There is no shared service
  identity that can see customer models.
- **Read-only unless you say otherwise.** The agents never write to a model. By default neither does the app: a change is prepared
  on a copy, shown as a diff, and exported. Only a deployment made with `--model-writes enabled` lets the Improve page apply a change
  itself, with the user's own token, after a verified backup and a typed confirmation.

**Three pages, one review.** *Review* runs the checklist and keeps the sign-off; *Improve* turns findings into exact changes with their risk, then exports them for your pipeline or, when enabled, applies them after a backup; *Evaluate* tests the model with generated business questions (25 by default) before the final approval. When the checks are done, the **Next steps** card offers **Open Improve** and **Open Evaluate**, and the results of an evaluation lead back to Improve with **What to fix first**.

![The Copilot readiness card after the three showstoppers that failed were checked and marked done: Can be enabled, with caveats, 67 % (Medium), what is worth a look, and each showstopper with the note that it was marked done and not re-verified](docs/img/rayfin-17-readiness-with-caveats.png)

![The Improve page: a change that needs review with the exact diff and how it answers the check, the legend of the risks, and the Apply bar](docs/img/rayfin-07-improve-proposals.png)

![The Evaluate page: the confidence (97 %), the breakdown by difficulty, category and subject area, and the questions that need attention first, with the reason](docs/img/rayfin-15-evaluate-results.png)

![The final approval once the three showstoppers were marked done (the version before 2026-11-20): the readiness (67 %, can be enabled, with caveats) and the acknowledgement it asked for, the evaluation, then the two Copilot settings with the link to the model's settings page and the steps to follow. Today the approval is always available, and the acknowledgement is a note, "Worth knowing before you approve"](docs/img/rayfin-03-final-approval.png)

<sub>The same real review as above, and its evaluation. The readiness card and the final approval were taken after the review's three failing showstoppers were marked done in the app (the marks were taken back afterwards); the first picture of this page shows the review as it is. The numbers are those of the checks of that day: they were recalibrated the same night (a model prepared for AI is now judged on what the AI can use, see [docs/validation.md](docs/validation.md#a-model-prepared-for-ai-was-judged-worse-than-the-one-it-came-from-2026-11-19-branch-fixreview-ai-scope)), and the same model now gives 38 % before its evaluation, with two failing showstoppers in place of three. **The wording of the cards in these pictures is also that of that day**: a failing showstopper "stops the final approval" there, whereas today **nothing stops the approval** (the card says "Nothing stops you from enabling this model", and the approval is always available). More in [docs/usage.md](docs/usage.md).</sub>

How it fits together:

```mermaid
flowchart LR
  user([User in Fabric]) -->|Microsoft sign-in| app[Rayfin app<br/>UI + functions + database]
  app -->|user's own token| fabric[(Fabric / Power BI<br/>model definition, read-only DAX,<br/>changes only if enabled)]
  app -->|service principal| agents[Foundry agents<br/>Copilot harness + Skills]
  agents -->|calls back| app
  agents --> learn[Microsoft Learn MCP]
  app -.->|export| ci[Your pipeline<br/>pull request + CI/CD]
```

More detail, including the identity boundaries: [docs/architecture.md](docs/architecture.md).

## Deploy it in your tenant

Two commands, in this order. Both are safe to run again: every step is idempotent.

| Step | Command | What it does |
|---|---|---|
| **1. Provision** | `node scripts/provision.mjs --subscription <id>` | Everything outside Fabric: the **Microsoft Foundry** account, project and model deployment in a new Azure resource group, the Entra service principal that calls the agents, and the Foundry Skills, Power BI MCP connection and eight agents. |
| **2. Deploy the app** | `node scripts/deploy-rayfin.mjs` | The Fabric app, created and deployed by the **Rayfin CLI** (`rayfin up`): workspace, protected UI, database, authentication and functions. Then what `rayfin up` cannot do for you: the app's Microsoft sign-in registration and its secrets, taken from what step 1 recorded. Add `--model-writes enabled` to let the Improve page apply changes itself (off by default). |

`node scripts/deploy.mjs --subscription <id>` runs both steps in one command.

### The deployment plan

One phase at a time, from a clean machine to a working app. Every phase is safe to repeat: the scripts find what exists and continue.

| # | Phase | What happens | Who can do it | About | Safe to repeat |
|---|---|---|---|---|---|
| 0 | **Get ready** | The tools, an Azure subscription you own, a Fabric capacity that is running, permission to create Microsoft Entra app registrations ([what you need](#1-what-you-need)) | You | 10 min | n/a |
| 1 | **Check** | `node scripts/preflight.mjs --subscription <id>` reads only and says what to fix, for both steps | Anyone who can sign in | 1 min | yes |
| 2 | **Provision** | `node scripts/provision.mjs --subscription <id>`: the Microsoft Foundry account, project and model deployment, the Entra service principal that calls the agents, the Skills and the eight agents | Owner of the subscription; can create app registrations | 12 to 20 min | yes |
| 3 | **Deploy the app** | `node scripts/deploy-rayfin.mjs`: the Fabric workspace and the Rayfin app (UI, database, authentication, functions), the sign-in app registration, the secrets, and a check of the result | Can create a workspace and a Rayfin app on the capacity | 7 to 8 min | yes |
| 4 | **Approve the sign-in** | A tenant administrator approves the delegated Power BI scopes once, so that nobody sees Microsoft's consent screen ([step 4](#4-approve-the-sign-in-once-a-tenant-administrator)) | Global, Privileged Role or Cloud Application Administrator | 2 min | n/a |
| 5 | **Open and verify** | Open the link the script printed and wait for *Microsoft Foundry agents ready*; `node scripts/smoke.mjs` checks the deployment again | Anyone with access to the app | 5 min | yes |
| 6 | **Try it** | Two demo semantic models of the same business, one generic and one prepared for AI, to see what the app says about each ([Try it on the demo models](#try-it-on-the-demo-models)) | Can create a workspace on the capacity | 25 min, then the reviews | yes |

**Two ways to run phases 1 to 3.** From a terminal, with the commands below, on a machine that has Node.js, the Azure CLI and azd. Or from a **Fabric notebook** that installs them in its own session, downloads this repository, signs you in with a device code and runs the same two scripts ([Deploy from a Fabric notebook](#deploy-from-a-fabric-notebook)). The notebook is for someone who has a browser and a Fabric workspace and no machine to install anything on; the terminal is for deploying often, several environments, your own names for the Azure resources, or removing a deployment later (the notebook keeps no state between sessions).

**What it costs.** The Fabric capacity (keep it running while people use the app), and the Foundry model usage: a review of a model makes several hundred model calls, an evaluation of 25 questions some dozens ([Costs](docs/deployment.md#costs)). Set Azure budgets: model capacity is a rate limit, not a spending limit.

**Run one review and one evaluation at a time with an account.** Power BI blocks a caller that asks too often; two reviews or two evaluations of one account at once, and even a review followed soon by an evaluation, can trigger it, and the block can last well beyond the two minutes that its message gives (half an hour to several hours were measured). While only the MCP endpoint is blocked the app sends its queries through the REST API and goes on ([Known limits](#known-limits)); an evaluation that meets a block that stops everything stops there and can be continued later ([Troubleshooting](docs/troubleshooting.md)).

### 1. What you need

| | Requirement |
|---|---|
| **Tools** | [Node.js](https://nodejs.org) 20, 22 or 24 LTS (a newer one works, with a warning) · [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) 2.50+ · [Azure Developer CLI (azd)](https://learn.microsoft.com/azure/developer/azure-developer-cli/install-azd) **1.37 or newer** · Git |
| **GitHub** | Read access to this repository (it is private for now) and a GitHub sign-in on this machine, such as `gh auth login` or Git Credential Manager, so that `git clone` works. |
| **Azure** | A subscription where you are **Owner** (or Contributor plus User Access Administrator): the deployment creates a resource group, a Foundry account, a model deployment and role assignments. |
| **Model quota** | **About 600** (thousand tokens per minute) of `gpt-6.1-terra` **GlobalStandard** in the region (default Sweden Central); with less free, the deployment takes what is free, **300 at least**. Check with `az cognitiveservices usage list --location swedencentral -o table`. [Model and quota](#model-and-quota) below says what that is based on and what to do when there is less. |
| **Microsoft Entra** | Permission to create app registrations (for example the *Application Developer* role). Two are created. You do not need to be an administrator to deploy; step 4 covers the one approval that does need one. |
| **Fabric** | An **active** Fabric capacity (F2 or larger, trial, or P1+) on which you can create workspaces and Rayfin apps, with Fabric Apps (Rayfin) available in your tenant. |
| **Tenant setting** | A Fabric administrator turns on **Users can use the Power BI Model Context Protocol server endpoint** for the people who will use the app. The deployment cannot check this. |
| **App users** | A Fabric account that can run the app, and **Read + Write** on each semantic model they review (Fabric's *Get definition* requires it). The app writes to a model only if the deployment enabled it (`--model-writes enabled`) and the user confirms, and then with their own permission. |

#### Model and quota

The agents run on **`gpt-6.1-terra`** (GlobalStandard): every journey of the [validation notes](docs/validation.md#model-and-quota-measured-2026-11-22) since 12 November ran on it, and on the same 13 checks it needed about half the time of `gpt-5.4` with no stalled response. `gpt-5.4` is the fallback for a region or subscription with no quota for it (`--model gpt-5.4`).

| What | Thousand tokens per minute |
|---|---:|
| A full run of one model (Review, Evaluate, Improve): average | about 250 |
| Its busiest minutes | 400 to 550 (one minute reached 930) |
| **Asked for by default** | **600** |
| Least that is accepted without a choice of yours (the deployment takes what is free, down to this) | 300 |
| Each further person running at the same time | about 250 more |

Quota costs nothing to hold: tokens are billed as they are used. When the model deployment is out of tokens for a moment, a step waits and repeats itself. With a small quota, or several people at once, a step can still end with *out of capacity for the moment*: run the check again, or raise the capacity (`--model-capacity <n>` on step 1, which changes the deployment in place; give the same number on later runs of step 1). In a load test of the agents alone, a deployment of 300 failed about half of the runs when about 700 were asked of it, and a deployment of 600 none ([measurements](docs/validation.md#model-and-quota-measured-2026-11-22), [other models and what to do](docs/deployment.md#model-and-quota)).

### 2. Get the code and sign in

```powershell
git clone https://github.com/aantonellims/semantic-model-checklist-rayfin-foundry.git
cd semantic-model-checklist-rayfin-foundry
az login          # the account that has the Azure, Entra and Fabric access above; add --tenant <tenant id> if you have several
```

If you use several Azure accounts on this machine, `az account show` has to be the one that owns your subscription: the preflight below stops, with the one command that fixes it (`az account set --subscription <id>`), when it is not, instead of looking at the wrong tenant.

### 3. Check, provision, deploy

```powershell
node scripts/preflight.mjs   --subscription <subscription-id>     # reads only; says what to fix, for both steps

node scripts/provision.mjs   --subscription <subscription-id>     # step 1: Azure + Microsoft Foundry + the Entra service principal
node scripts/deploy-rayfin.mjs                                    # step 2: the Fabric app, created and deployed with rayfin up
```

`npm run preflight -- --subscription <id>`, `npm run provision -- --subscription <id>` and `npm run deploy:rayfin` do the same.
Each script runs the prerequisite checks of its own half first and stops before creating anything if one fails. Step 2 ends with a check of the deployment (see [Check a deployment](docs/deployment.md#check-a-deployment));
a problem it finds is the script's exit code. It can ask the deployed app itself only after a one-time `az login --scope …`, and says so in a warning until then. The address of a new app can take a few minutes
to start answering, and connections to it can time out for a minute or two: the check asks again several times, and if the address has not answered by then it says so in a warning; open the link a few minutes later, or run the check again.

- **Step 1** takes `--azd-path <path to azd 1.37 or newer>` if the `azd` on your PATH is older, `--location`, `--model-capacity` and `--environment <name>` (default `smchecklist`). It also takes the names of what it creates (see below).
- **Step 2** reads what step 1 recorded in `infra/.deployment/<environment>/state.json`, so it needs no subscription; give it the same `--environment` as step 1.
  If your Fabric account can use more than one active capacity, the script asks which one when you run it in a terminal; to choose without being asked, add `--capacity-name <name>` or `--capacity-id <guid>`.
  The preflight only reads and never asks, so it stops and lists the capacities until you give it the same option.
  To use a workspace you already have, add `--workspace-id <guid>`; `--workspace-name <name>` names the one it creates.
- **One command instead of two:** `node scripts/deploy.mjs --subscription <id>` takes the options of both steps and runs them in order.

**Choose your own names.** Everything is named from `--environment` unless you say otherwise, so you can leave all of this out. Each option is optional, and the default applies when you do not give it.

| What | Option | Default |
|---|---|---|
| Azure resource group (teardown deletes all of it) | `--resource-group <name>` | `rg-<environment>-foundry` |
| Microsoft Foundry account (starts its endpoint address, so unique across Azure) | `--foundry-name <name>` | `aif-<environment>-<suffix>` |
| Foundry project | `--foundry-project <name>` | `<environment>-project` |
| Model deployment the agents use | `--model-deployment <name>` | `checklist-gpt-61-terra` |
| Model, version and quota | `--model`, `--model-version`, `--model-capacity` | `gpt-6.1-terra`, `2026-10-26`, `600` (or what is free, 300 at least). `--model gpt-5.4` is the fallback; the models the README names need no `--model-version` |
| Azure region | `--location <region>` | `swedencentral` |
| Microsoft Entra app registration (the sign-in app adds `-signin`) | `--service-principal <name>` | `sp-<environment>-rayfin` |
| Fabric capacity for a new workspace | `--capacity-name <name>` or `--capacity-id <guid>` | the only active one; with several, you are asked |
| Fabric workspace | `--workspace-name <name>`, or `--workspace-id <guid>` for one you have | `Semantic Model Checklist` |
| Rayfin app item | `--item-name <name>` | `semantic-model-checklist-foundry` |
| Whether the Improve page may write to a model (step 2) | `--model-writes enabled` or `disabled` | `disabled` |

The names are checked before anything is created, a Foundry name that is already taken and a resource group that belongs to someone else are refused, and a name you chose is kept for the reruns of that environment.
[docs/deployment.md](docs/deployment.md#choosing-names-and-the-capacity) has the rules and an example.

On a clean machine step 1 takes **12 to 20 minutes** (Azure and Entra about 3, the Foundry Skills and agents the rest) and step 2 **7 to 8** (the app's dependencies and the
Rayfin deployment; about 5 when the dependencies are already installed); a rerun that changes nothing takes a few minutes. Each script prints what it does.

| Step | Phase | What is created |
|---|---|---|
| | Preflight | Nothing: Node, Azure CLI, sign-in, subscription, quota and azd (step 1), the Fabric capacity (step 2) are checked. |
| 1 | Azure | A resource group `rg-<environment>-foundry` with a Microsoft Foundry account, project and model deployment, and role assignments ([infra/main.bicep](infra/main.bicep)). Entra-only access: no API keys exist. |
| 1 | Entra | An app registration `sp-<environment>-rayfin` (a service principal the Rayfin functions use to call the agents). |
| 1 | Foundry | Nine versioned Skills, an authenticated Power BI MCP connection and eight Copilot-harness agents, through `azd` ([scripts/deploy-agents.mjs](scripts/deploy-agents.mjs)). azd runs in its own profile inside this repository, signed in as your Azure CLI account, so your global azd settings are untouched. |
| 2 | Fabric | A workspace "Semantic Model Checklist" on your capacity, then the Rayfin app, created and deployed by `rayfin up` (the script prints the exact commands): protected UI, database, authentication and functions. |
| 2 | Entra | A second app registration `sp-<environment>-rayfin-signin`, a single-page app with delegated Power BI scopes, so each user signs in with their own account. No secret and no implicit grant. It needs the hosting URL that `rayfin up` reports, which is why it comes after it. |
| 2 | Secrets | The Foundry endpoint, model deployment, service principal, sign-in client id and the `MODEL_WRITES` setting (`disabled` unless you asked for `--model-writes enabled`) are stored as Rayfin secrets with `rayfin secret set`. Values are never printed, except `MODEL_WRITES`, which is not sensitive. |
| 2 | Check | Nothing is changed. The Azure, Entra and Fabric resources are looked at again, the hosted UI is shown to refuse a caller who is not signed in, and the names of the secrets the app holds are compared with the ones it declares (values are never read). When your Azure CLI sign-in carries the `Item.Execute.All` permission (one `az login --scope`, see [Check a deployment](docs/deployment.md#check-a-deployment)), **it also opens a session on the deployed app** and calls two read-only functions: that shows that the app's database answers and that it can reach the Foundry agents. Without that permission the check says so, as a warning, and nothing fails ([`node scripts/smoke.mjs`](scripts/smoke.mjs)). |

State is saved under `infra/.deployment/<environment>/state.json` (git-ignored). **It contains the service principal's client secret:
do not commit, share or attach it.** Keep it if you want to redeploy or tear down later.

### 4. Approve the sign-in once (a tenant administrator)

The sign-in app asks for delegated Power BI permissions. Until they are approved for the organisation, **each user sees Microsoft's
one-time permission screen** (inside Fabric the app then asks them to open it in its own tab). To remove that prompt for everyone, have a
Global Administrator, Privileged Role Administrator or Cloud Application Administrator either:

- run step 2 again with `--grant-admin-consent` (`node scripts/deploy-rayfin.mjs --grant-admin-consent`; it is never done unless you ask), or
- open the admin-consent URL the script printed.

Approval only pre-authorises the listed scopes: every user still gets exactly their own access.

### 5. Open the app

The script ends with the Fabric link to the app, after the result of the check of the deployed app. Sign in, wait for **Microsoft Foundry agents ready**, pick a workspace and a semantic
model (and optionally a Data Agent), then **Load model** and **Run full checklist**. A full review takes about 20 to 40 minutes on a small model (22 minutes for the 61 checks of a demo model on `gpt-6.1-terra`, 30 and 39 minutes for the `ManufacturingOps` sample, 68 minutes for all 79 checks), longer on a large one, and
needs the browser tab to stay open; **Resume** continues one that was interrupted. When the checks are done, the **Copilot readiness** card says whether the model can be enabled, with a score and the showstoppers that decide it, and the **Next steps** card offers the tabs: **Improve** to turn the findings into changes and **Evaluate** to test the model with business questions; then comes the
**Final approval** at the end of **Review**, before you make the model available to Copilot. See [docs/usage.md](docs/usage.md).

### Deploy from a Fabric notebook

If you have a browser and a Fabric workspace but no machine to install tools on, import [`deploy/Deploy_Semantic_Model_Checklist.ipynb`](deploy/Deploy_Semantic_Model_Checklist.ipynb) into a Fabric workspace, fill the parameter cell and select **Run all**. It installs Node.js, the Azure CLI and azd in its own session, downloads this repository, signs you in to Azure with a device code and runs `provision.mjs` and `deploy-rayfin.mjs`, the same two scripts as above. Start with `mode = "check"` (it creates nothing), then set `mode = "deploy"`. The guide has the parameters, what each mode does, the permissions, the addresses to allow when your tenant restricts outbound traffic, and what was and was not tested: [Deploy from a Fabric notebook](docs/deploy-from-notebook.md).

## Try it on the demo models

Two semantic models of the same made-up retailer, built from the same synthetic data, show what the app says about a model that has grown on its own and about one that was prepared for AI:

```powershell
node scripts/demo-models.mjs --dry-run                              # reads only: says what a real run would do
node scripts/demo-models.mjs --capacity "<your capacity name>"      # creates a workspace "SMC Demo - Aurora Retail" and both models
```

Open the app, choose that workspace and **Aurora Retail - Generic**, **Load model** and **Run full checklist** (about 25 minutes), then the same for **Aurora Retail - AI Ready**. On the generic one, open **Improve**, propose the quick wins and apply what fits, then **Evaluate** it again: the score moves with the model, and each step says why. The AI ready model comes with a small report, **Aurora Retail - AI Ready Overview**, to make its verified answers from: Power BI makes them only from a visual, in its own screens, so about ten minutes by hand in the report (the steps and the phrases are in [Demo models](docs/demo-models.md#the-report-and-the-verified-answers)) give the review something real to assess in that part of the checklist. What to expect, and how it was measured on the deployed app, is in [Demo models](docs/demo-models.md) and in [the validation notes](docs/validation.md). The script never resumes, pauses or changes a capacity, and creates nothing outside the workspace it makes.

## Update, move, remove

| I want to | Run |
|---|---|
| Redeploy after pulling new code | `node scripts/provision.mjs --subscription <id>` then `node scripts/deploy-rayfin.mjs` (or `node scripts/deploy.mjs --subscription <id>`), with the options you used before (the recorded workspace, Skill versions and secrets are reused) |
| Update only the app, not Azure or the agents | `node scripts/deploy-rayfin.mjs --environment <environment>` |
| Update only the agents | `node scripts/deploy-agents.mjs --environment <environment>` (add `--azd-path <azd 1.37 or newer>` if the `azd` on your PATH is older) |
| Check that a deployment still works | `node scripts/smoke.mjs --environment <environment>` |
| Run a second environment | use another `--environment <name>` in both steps **and** another workspace |
| See what would be deleted | `node scripts/teardown.mjs --environment <environment>` |
| Delete everything the deployment created | `node scripts/teardown.mjs --environment <environment> --yes` (add `--delete-workspace` to remove the workspace it created) |

Teardown deletes the app item in Fabric, the resource group (and purges the soft-deleted Foundry account) and the two app
registrations, and checks each resource against what the deployment recorded first. It never deletes your semantic models, other
workspaces, capacities or the subscription. All options: [docs/deployment.md](docs/deployment.md).

## Costs and security in one paragraph

You pay for the **Fabric capacity** (keep it running while people use the app; a paused capacity makes the app unreachable, and in a Microsoft-managed tenant an automation can suspend it every night, so resume it before a demonstration) and for
**Foundry model usage** (a full review of one model makes several hundred model calls; a proposal and an evaluation of 25 questions make some dozens each). Set Azure budgets: model capacity is a rate
limit, not a spending limit. The Foundry account is Entra-only, the service principal can only call the Foundry project, tokens of users
are passed per call and never stored or logged, review records are isolated per user by row-level policies, and the agents' tools cannot write to a model:
the code replays the edits an agent recorded, and writes only when the deployment enabled it (`--model-writes`), with the user's own token, after a verified backup.
[docs/architecture.md](docs/architecture.md) lists every identity and what it can reach.

## Documentation

| | |
|---|---|
| [docs/deployment.md](docs/deployment.md) | Prerequisites in depth, every option, redeploying, environments, secrets, teardown |
| [docs/deploy-from-notebook.md](docs/deploy-from-notebook.md) | The same deployment from a Fabric notebook, for someone with a browser and no machine to install tools on: parameters, modes, permissions, what was tested |
| [docs/usage.md](docs/usage.md) | Using the app: Review, Improve, Evaluate, the final approval, results, recovery from interruptions |
| [docs/readiness.md](docs/readiness.md) | Copilot readiness: which checks are showstoppers, which are less mandatory, how the score and the verdict are worked out |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Symptoms and fixes |
| [docs/architecture.md](docs/architecture.md) | Identities, agents and Skills, MCP, Prep for AI, routes, Improve and Evaluate, reliability |
| [infra/ci/README.md](infra/ci/README.md) | The CI/CD kit that an Improve export carries: backup, verify, apply and restore with GitHub Actions or Azure Pipelines |
| [docs/validation.md](docs/validation.md) | How it is tested, what was verified live, and what was not |
| [docs/task-coverage.md](docs/task-coverage.md) | How each check is verified, with which evidence, and the limit its finding states (generated, tested) |
| [docs/demo-models.md](docs/demo-models.md) | The two demo semantic models of Aurora Retail (one generic, one prepared for AI), their data, what each is meant to show, the report and verified answers of the second, and how to rebuild them |

## Repository layout

```text
scripts/                 provision.mjs (step 1: Azure, Entra, Foundry), deploy-rayfin.mjs (step 2: the app, with rayfin up), deploy.mjs (both steps),
                         preflight.mjs, smoke.mjs (checks a deployment), acceptance.mjs (follows this README from a fresh clone), teardown.mjs,
                         deploy-agents.mjs, review.mjs, coverage.mjs (generates docs/task-coverage.md), check-upstream.mjs (compares the checklist with Microsoft's),
                         model-ci.mjs (the pipeline tool that an Improve export carries: backup, verify, apply, restore),
                         e2e.mjs (the end-to-end journey through Review, Improve, Evaluate and the final approval for Copilot in a real browser; its parts are in e2e/), e2e-sample.mjs (a self-contained copy of a model for it),
                         demo-models.mjs (two demo semantic models from the same synthetic data, one generic and one prepared for AI, and the report that the verified answers of the second are made from; its parts are in demo/),
                         build-deploy-notebook.mjs (generates the notebook of deploy/ from deploy/notebook/deploy.cells.py)
deploy/                  Deploy_Semantic_Model_Checklist.ipynb (the deployment from a Fabric notebook; generated, see docs/deploy-from-notebook.md), notebook/deploy.cells.py (its source)
infra/                   main.bicep + modules (Foundry), foundry-native/ (Skills, agent manifest), agents/ (instructions, tool schemas),
                         ci/ (the pipeline templates that an Improve export carries)
rayfin-app/              the Rayfin app: packages/frontend (React), functions (engine, agents client), data, shared
  packages/functions/
    src/core/            the checklist engine shared code (prompts, Fabric client, fixes, reports, change sets, the apply machine, the evaluation comparator)
    resources/           the bundled checklist, the repository Skills and the CI kit, embedded into the functions at build time
test/                    tests of the deployment scripts
docs/                    guides
```

## Develop and test

```powershell
npm test                          # deployment scripts (Node's test runner, no dependencies)
npm run install:app               # once: installs the Rayfin app's dependencies
npm run test:app                  # frontend and functions tests
cd rayfin-app; npm run typecheck; npm run lint; npm run build
node scripts/coverage.mjs         # regenerates docs/task-coverage.md (needs npm run functions:build first; a test fails when it is out of date)
node scripts/check-upstream.mjs   # compares the bundled checklist.md with Microsoft's (needs npm run functions:build first; item ids are positions in it)
npm run acceptance -- --subscription <id>    # maintainers: follows this README from a fresh clone, checks, tears down (about 30 minutes, real resources)
node scripts/e2e.mjs --workspace "<workspace name>" --model "<model name>"    # a person's whole journey (Review, Improve, Evaluate) on a real model, in a real browser (about an hour; real agents); on a copy you own, --phases review,improve,evaluate,approve --apply "<model name>" adds the final approval, checked in the Fabric portal
```

Continuous integration runs the same commands ([.github/workflows/ci.yml](.github/workflows/ci.yml)), except the last two, which need a cloud. It reads the
commands from this README, so a README that no longer matches the scripts fails there first; see [docs/validation.md](docs/validation.md#following-the-readme-as-written).
To run checks against a deployed environment from your machine without the browser, see `scripts/review.mjs` in the same guide; for the browser, the whole journey and what it needs, see
[the end-to-end journey](docs/validation.md#the-end-to-end-journey-through-the-pages).

## Known limits

- Some checks cannot be completed by any agent and say so in their finding: Copilot's trigger matcher for verified answers is
  **simulated**, the Data Agent diagnostics logs are not available to an app, deployment pipelines cannot be read with the
  scopes this app asks for, and reports in other workspaces cannot be listed. These are reported as stated limits, not handed to a person.
  The phrasing check (`i76`) shows how ambiguous the model's wording is: the agent writes the phrasings and the DAX itself, so it does not
  measure how much the real Data Agent varies from one attempt to the next. The Q&A check (`i78`) is not applicable to a model prepared with the
  Copilot tooling experience (the service makes the Q&A switch unavailable there) and has to be re-assessed when Microsoft documents the setting
  that replaces Q&A (its retirement is announced for February 2027).
- The agents query a model through the Power BI MCP server. For a model in a workspace on a Premium per user capacity it answered "(401) Unauthorized" in the one test made, while the REST
  query API answered: the live checks of the Review then report that live access was refused, and Evaluate cannot write questions that can be answered. Use a model in a workspace on a Fabric
  capacity; a shared (Pro) capacity was not tried. See [the end-to-end journey](docs/validation.md#the-end-to-end-journey-through-the-pages).
- Power BI can block one account's requests to its MCP server (HTTP 429, `RequestBlocked`) for half an hour to several hours; scaling the capacity did not end a block. While it lasts the app sends the
  read-only DAX through the REST query API instead, so the checks and the evaluation go on, but the checks of the memory (`i03`), the timings (`i07`, `i74`) and the dependencies (`i18`, `i19`)
  are less reliable (the REST API answers no storage or dependency function and gives no engine time) and the verified answers (which only the MCP server exports) are reported as "could not be read". See [Troubleshooting](docs/troubleshooting.md#in-the-app).
- The experimental **Apply automatically** of *Copilot and Microsoft's MCP tools* does not work from the deployed app: Power BI answers the app's own sign-in with HTTP 401 (on 2026-11-18 the same request was accepted
  with the Azure CLI's token, and the portal then showed the setting on), so the app says so, and you turn the setting on in the model's settings page and confirm it in the app. See
  [docs/architecture.md](docs/architecture.md#user-sign-in-scoped-selection-remediation-sign-off-and-final-approval).
- The platform pieces are previews, so agent stalls and database or authentication failures can occur. The app retries and preserves
  received unsaved results in the current browser tab, but an extended outage or closing the tab can still require checks to be re-run.
- Deployed and exercised from Windows. The tests of the scripts run in CI on Node.js 20, 22 and 24 on Linux and Windows, and on 24 on macOS, but a live deployment from
  macOS or Linux has not been run.
- The complete list of what was and was not verified live is in [docs/validation.md](docs/validation.md#not-verified).

## License and third-party material

[MIT](LICENSE) for this repository's own code. The Rayfin application template under `rayfin-app/` is © Microsoft Corporation
(MIT, see [rayfin-app/LICENSE](rayfin-app/LICENSE)). The Skill packages under `infra/foundry-native/` keep their original licenses;
sources and adaptations are listed in [infra/foundry-native/SKILL-PROVENANCE.md](infra/foundry-native/SKILL-PROVENANCE.md).
