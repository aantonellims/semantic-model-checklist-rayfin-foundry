# Semantic Model Checklist Agent for Fabric Apps (Rayfin) and Microsoft Foundry

**Run the whole [Semantic Model Data Agent Checklist](https://github.com/microsoft/fabric-toolbox/blob/main/samples/data_agent_checklist_notebooks/Semantic%20Model%20Data%20Agent%20Checklist.md) on a Power BI / Fabric semantic model with Microsoft Foundry agents, turn the findings into exact, reviewable changes, and test the model with business questions before you enable Copilot. It runs in your own Fabric workspace as a Rayfin app, and a Fabric notebook deploys it.**

[Introduction](#introduction) · [Architecture](#architecture) · [Prerequisites](#prerequisites) · [Deploy](#deploy-it-in-your-tenant) · [Getting started](docs/getting-started.md) · [Demo models](#try-it-on-the-demo-models) · [What you get](#what-you-get) · [The agents](#the-agents) · [Documentation](#documentation) · [Known limits](#known-limits)

## Introduction

Paste a Power BI / Fabric semantic model and let **Microsoft Foundry agents** run the whole checklist
against a snapshot of the model, with live read-only queries where needed. Agents attempt the applicable checks and report execution
errors and evidence limits; a person must review the findings. Two more pages help prepare the model for Copilot:
**Improve** turns the findings into exact, reviewable changes (with a backup, and a way back), and **Evaluate** asks a simulated AI assistant
10 to 40 generated business questions (25 by default, at the complexity levels you choose) and scores the answers against reference queries or user-approved expected answers.

The app is hosted entirely in Fabric as a **Rayfin** app. People sign in with the Microsoft account they already use in Fabric,
see only the workspaces and models their own account can see, and need no local server and no GitHub Copilot subscription.
No Azure compute is created: on the Azure side there is one resource group, with a Microsoft Foundry account, project and model deployment.

![A finished review of the 61 checks of a sample sales model: 41 pass, 8 warn, no failure, 12 not applicable, no error; then the Copilot readiness card: Can be enabled, with caveats, 47.5 of 50 from the checks alone (High), where the points come from (showstoppers 28.8 of 30, the evaluation not run yet, important checks 14.2 of 15, nice to have 4.5 of 5), what is worth a look, and the six showstoppers that apply](docs/img/rayfin-27-review-readiness.png)

<sub>Pictures of the app's own pages, taken on 2026-12-05 by the repository's end-to-end journey ([`scripts/e2e.mjs`](scripts/e2e.mjs)): the pages and functions of `main` on its local rig (only the Microsoft sign-in is replaced, by the Azure CLI's), the real Foundry agents of a deployment on the default model (`gpt-6.1-terra`, see [docs/deployment.md](docs/deployment.md#model-and-quota)) and the real Power BI service, on a sample sales model without a Data Agent. They are cut out of the pages, not retouched; the pickers, which list a person's own workspaces, are left out. More in [docs/usage.md](docs/usage.md).</sub>

> **Preview services.** Rayfin (Fabric Apps) and the Foundry Microsoft Copilot harness are preview features. This repository pins the
> versions it was built and verified with, and its deployment script checks what it publishes. Behavior can still change upstream.

## Architecture

<img src="docs/img/architecture.svg" alt="People sign in with Microsoft Entra ID to the checklist app, a Rayfin item in a Fabric workspace (a web site, functions and a SQL database). Its functions read the semantic models that a person chooses, read-only and with that person's own token, and run 8 agents in a Microsoft Foundry project, with a model deployment and 9 Skills, using a service principal. Improve can export changes to your own pipeline. A deployment notebook creates all of it.">

| Component | Role |
| --- | --- |
| <img src="docs/img/icons/rayfin-app.svg" width="22" alt=""> **Checklist app** (a Rayfin item in your workspace) | The web site (the Review, Improve and Evaluate pages), the functions (the checklist engine, the scoring, the calls to the agents) and the SQL database of the reviews, kept apart per person by row-level policies |
| <img src="docs/img/icons/foundry.svg" width="22" alt=""> **Microsoft Foundry project** | A model deployment (`gpt-6.1-terra` by default) and [eight agents](#the-agents) on the Microsoft Copilot harness, with nine versioned Skills and Microsoft Learn for grounding |
| <img src="docs/img/icons/entra-app-registrations.svg" width="22" alt=""> **Two Microsoft Entra app registrations** | The sign-in app (single page, no secret) and the service principal that the functions call Foundry with |
| <img src="docs/img/icons/semantic-model.svg" width="22" alt=""> <img src="docs/img/icons/data-agent.svg" width="22" alt=""> **Your semantic models** (and, optionally, a Data Agent) | Read by the functions with the signed-in person's own token, and written only if you deploy with `--model-writes enabled` |
| <img src="docs/img/icons/notebook.svg" width="22" alt=""> **Deployment notebook** | Creates all of the above and verifies it, and runs again to update it |

**Your permissions, not the app's.** Every model read and query uses the signed-in user's own token. There is no shared service
identity that can see customer models.

**Read-only unless you say otherwise.** The agents never write to a model. By default neither does the app: a change is prepared
on a copy, shown as a diff, and exported. Only a deployment made with `--model-writes enabled` lets the Improve page apply a change
itself, with the user's own token, after a verified backup and a typed confirmation.

More detail, including every identity and what it can reach: [docs/architecture.md](docs/architecture.md).

## Prerequisites

**Check these before you deploy.** Most failures come from a missing right or setting, and the preflight checks them all, but only after you waited for it.

| You need | Details |
| --- | --- |
| <img src="docs/img/icons/fabric.svg" width="22" alt=""> **A Fabric capacity that is running** | An **active** Fabric capacity (F2 or larger, trial, or P1+) on which you can create workspaces and Rayfin apps, with Fabric Apps (Rayfin) available in your tenant. A paused capacity makes the app unreachable |
| <img src="docs/img/icons/power-bi.svg" width="22" alt=""> **One Fabric tenant setting**, turned on by a Fabric administrator | **Users can use the Power BI Model Context Protocol server endpoint**, for the people who will use the app. The deployment cannot check this |
| <img src="docs/img/icons/foundry.svg" width="22" alt=""> **An Azure subscription where you are Owner** | Or Contributor plus User Access Administrator: the deployment creates a resource group, a Foundry account, a model deployment and role assignments |
| <img src="docs/img/icons/foundry-models.svg" width="22" alt=""> **Model quota** | **About 600** (thousand tokens per minute) of `gpt-6.1-terra` **GlobalStandard** in the region (default Sweden Central); with less free, the deployment takes what is free, **300 at least**. [Model and quota](#model-and-quota) below says what that is based on and what to do when there is less |
| <img src="docs/img/icons/entra-app-registrations.svg" width="22" alt=""> **The right to create app registrations in Microsoft Entra** | For example the *Application Developer* role. Two are created. You do not need to be an administrator to deploy; [one approval](#approve-the-sign-in-once-a-tenant-administrator) does need one |
| <img src="docs/img/icons/notebook.svg" width="22" alt=""> **For the notebook: a Fabric workspace to import it into, with internet access** | The notebook downloads Node.js, the Azure CLI, azd and npm packages, and signs you in at login.microsoftonline.com with a device code. It does not work if outbound access of the workspace is blocked ([the addresses to allow](docs/deploy-from-notebook.md#what-you-need)) |
| **Read access to this repository** (it is private for now) | For the notebook, its zip (**Code**, **Download ZIP**). For a terminal, a GitHub sign-in on that machine, such as `gh auth login` or Git Credential Manager, so that `git clone` works |
| **For a terminal only: the tools** | [Node.js](https://nodejs.org) 20, 22 or 24 LTS (a newer one works, with a warning) · [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) 2.50+ · [Azure Developer CLI (azd)](https://learn.microsoft.com/azure/developer/azure-developer-cli/install-azd) **1.37 or newer** · Git |
| <img src="docs/img/icons/users.svg" width="22" alt=""> **App users** | A Fabric account that can run the app, and **Read + Write** on each semantic model they review (Fabric's *Get definition* requires it). The app writes to a model only if the deployment enabled it (`--model-writes enabled`) and the user confirms, and then with their own permission |

Cost: you pay the **Fabric capacity** and the **Foundry model usage**, and nothing else ([Costs and security](#costs-and-security-in-one-paragraph)).

### Model and quota

The agents run on **`gpt-6.1-terra`** (GlobalStandard): every journey of the [validation notes](docs/validation.md#model-and-quota-measured-2026-11-22) since 12 November ran on it, and on the same 13 checks it needed about half the time of `gpt-5.4` with no stalled response. `gpt-5.4` is the fallback for a region or subscription with no quota for it (`--model gpt-5.4`). You can choose another model, and how hard the model thinks before it answers, when you deploy: `--model`, `--model-version` and `--reasoning-effort` on step 1, or the parameters `model`, `model_version` and `reasoning_effort` of the notebook. The effort is optional: the default is the model's own, and `low` is a quicker and cheaper option with a risk ([below](#speed-and-cost-the-steps-in-parallel-and-a-lower-reasoning-effort-as-an-option)). [Which to choose, and what was measured](docs/deployment.md#which-model-and-which-effort).

| What | Thousand tokens per minute |
|---|---:|
| A full run of one model (Review, Evaluate, Improve): average | about 250 |
| Its busiest minutes | 400 to 550 (one minute reached 930) |
| **Asked for by default** | **600** |
| Least that is accepted without a choice of yours (the deployment takes what is free, down to this) | 300 |
| Each further person running at the same time | about 250 more |

Quota costs nothing to hold: tokens are billed as they are used. When the model deployment is out of tokens for a moment, a step waits and repeats itself. With a small quota, or several people at once, a step can still end with *out of capacity for the moment*: run the check again, or raise the capacity (`--model-capacity <n>` on step 1, which changes the deployment in place; give the same number on later runs of step 1). In a load test of the agents alone, a deployment of 300 failed about half of the runs when about 700 were asked of it, and a deployment of 600 none ([measurements](docs/validation.md#model-and-quota-measured-2026-11-22), [other models and what to do](docs/deployment.md#model-and-quota)). Check what is free with `az cognitiveservices usage list --location swedencentral -o table`.

### Speed and cost: the steps in parallel, and a lower reasoning effort as an option

A review of the 61 checks of a demo model on `gpt-6.1-terra`, measured on deployed apps (2026-11-24; [measurements](docs/validation.md#against-main-the-choice-of-the-parameters-and-a-fresh-deployment-2026-11-24-third-round-branch-featfaster-review)):

| Setup | Time | Model cost |
|---|---:|---:|
| One step at a time, the model's own effort (what the app did before) | 22 to 26 min | $1.7 to $1.9 |
| **The default: three steps at the same time, the model's own effort** | **9 to 10 min** | **$1.65 to $2.07** |
| Option: three steps at the same time and the effort `low` | 5 to 6 min | $1.27 to $1.70 |

- **Three steps at the same time is the default, and it does not change what a review says beyond the spread between two reviews.** On the generic model the verdicts of the reviews at three steps differed from those at one step no more than two reviews of one setting differ from each other (only 10 of the 61 checks changed at all among 13 reviews, each between neighbouring levels, and the showstoppers and the readiness card stayed the same). On the AI ready model the card depends on whether the agent tries the combination of filters that breaks one showstopper (`i57`, the key measures): it failed in 4 of 16 reviews, 2 of the 9 at one step and 2 of the 3 at three steps, each time on a real imprecision of that model, so three steps neither show nor rule out an effect there ([measurements](docs/validation.md#the-defaults-as-shipped-and-a-last-comparison-with-main-2026-11-24-evening-branch-featfaster-review)). The Improve page prepares its proposals three at a time in the same way. When the model deployment runs out of tokens the page runs one step fewer by itself, and if Power BI blocks your account choose one step at a time (**Steps at the same time** under the buttons, [Open the app](#open-the-app)).
- **The reasoning effort `low` is an option for a quicker and cheaper review**: about 40 % less time and about 20 % less cost on the demo models (a large model: 13 to 25 % less cost, in about the same time), with the readiness verdict of `main`'s own review in every run made at `low`. Choose it when you deploy: `--reasoning-effort low` on step 1 (or `node scripts/deploy-agents.mjs --environment <name> --reasoning-effort low` to change the agents of a deployment), or `reasoning_effort = "low"` in the notebook; `default` goes back, and a rerun that does not mention it keeps the level that is deployed.
- **The risk of `low`, which is why it is not the default.** On the AI ready model the runs at `low` flagged fewer checks than the runs at the model's own effort (4.7 `warn` or `fail` on average in three runs, against 7.3 in four; a failing check in none of the three runs at `low` and in three of the four at the model's own effort), mostly among the checks that call for judgement about the instructions and the questions of a model (`i24`, `i31`, `i32`, `i37`, `i67`, `i70`) and the one that runs the key measures (`i57`), where the model's own effort more often named a real, subtle imprecision. **`i57` is a showstopper**: it failed in two of the four runs at the model's own effort, each time on an imprecision of a time-intelligence measure that the agent reproduced, and the card said *Not ready yet*; at `low` it failed in none of the three and the card said what `main`'s review says (*Can be enabled, with caveats*). That is the kind of finding a lower effort can miss. Seven runs cannot separate it from the spread between two runs of one setting (`i57` also failed in 2 of the 8 reviews of the same model made before this branch, on 2026-11-20 and 21, each time on a different imprecision), so it is neither proven nor ruled out. The proposals of Improve and the evaluation came out as good at `low`, and on the generic model the verdicts were `main`'s. Only the two demo models and one large model were measured. A missed finding costs more than the few cents a review saves, so **keep the default for the review that decides whether a model is approved for Copilot**, use `low` for the repeated runs while you fix a model or to save cost, and the first time run both on a model of yours and compare ([what to choose, and what was measured](docs/deployment.md#which-model-and-which-effort)).

## Deploy it in your tenant

Two ways to run the same two scripts, [`scripts/provision.mjs`](scripts/provision.mjs) (step 1: Azure, Microsoft Entra, Microsoft Foundry) and then [`scripts/deploy-rayfin.mjs`](scripts/deploy-rayfin.mjs) (step 2: the Fabric app, created and deployed by the Rayfin CLI, `rayfin up`): from a **Fabric notebook**, which needs nothing installed on your computer (recommended), or from a **terminal**. Every step is safe to run again: each one finds what exists and continues.

### Deploy in 5 steps from a Fabric notebook (recommended)

You deploy with a notebook, and need nothing on your computer. **[The detailed guide: Deploy from a Fabric notebook](docs/deploy-from-notebook.md).**

1. **Check the [prerequisites](#prerequisites).**
2. **Get the project and the notebook.** On the GitHub page of this repository choose **Code**, **Download ZIP**, and keep the zip. Unzip a copy and import `deploy/Deploy_Semantic_Model_Checklist.ipynb` into a Fabric workspace (**Import**, **Notebook**), then open its **Resources** pane, open the menu of the **Built-in** folder (the **...** that appears when you point at its row), choose **Upload files** and pick the original zip, without unzipping it. A public repository needs no zip: the notebook downloads it.
3. **Choose what to deploy** in the second cell of the notebook:

   | Parameter | Value |
   | --- | --- |
   | `mode` | `"check"` first: it creates nothing, and says what to fix. Then `"deploy"` |
   | `subscription_id` | The Azure subscription that will hold the Foundry resources |
   | `source_zip` | `"builtin/<the name of your zip>"` for a private repository; blank downloads a public one from GitHub |
   | `reasoning_effort` | Blank is **`"default"`**, the model's own effort, which every validation ran with. **`"low"` is an option for a quicker and cheaper review** (about 40 % less time and 20 % less cost on the demo models) with a risk: it may be more lenient on the checks that call for judgement ([what it does, and the risk](#speed-and-cost-the-steps-in-parallel-and-a-lower-reasoning-effort-as-an-option)). Not every model takes an effort with the agents: the deployment says so at once and the run stops ([which to choose](docs/deployment.md#which-model-and-which-effort)) |
   | more | `environment`, `location`, `model`, `model_version`, `model_capacity`, `fabric_capacity_name`, `workspace_name`, `model_writes`, `grant_admin_consent`, `build_demo_models` and others, all optional: [the parameters](docs/deploy-from-notebook.md#the-parameters) |

4. **Run all cells.** When the sign-in cell shows a code, open the address it gives, enter the code and sign in with your account, answering any security prompt that your account needs (the code lasts 15 minutes). Read the result of the check, set `mode = "deploy"` and run all cells again: a first deployment takes about 15 to 30 minutes (14 in the test, on an F2 capacity), and the tab has to stay open.
5. **Open the app** at the address that the last cell prints, and have a tenant administrator [approve the sign-in](#approve-the-sign-in-once-a-tenant-administrator) once, so that nobody sees Microsoft's consent screen. If the page stays blank for more than a minute or two the first time, reload it once.

To update, upload the new zip (or set `ref`) and run the notebook again with the same parameters; to remove a deployment, see [Update, move, remove](#update-move-remove).

> **Status of the notebook.** It runs the same two scripts that the terminal route has validated end to end. It was tried in Fabric, in a browser, in two rounds: from the zip download to the app, then **every mode** (`selftest`, `check`, a deployment again from a new session, `update-agents` and the removal), with the whole app run page by page on that deployment. [What was tested, and what was not](docs/deploy-from-notebook.md#what-was-tested).

### Or deploy from a terminal

Use a terminal when you have Node.js, the Azure CLI and azd (or can install them) and you deploy often, run several environments, want your own names for the Azure resources, an existing workspace or another model, or will want to update only the agents or remove the deployment later: the scripts keep the state of each environment in your clone, and a notebook session does not.

```powershell
git clone https://github.com/aantonellims/semantic-model-checklist-rayfin-foundry.git
cd semantic-model-checklist-rayfin-foundry
az login          # the account that has the Azure, Entra and Fabric access above; add --tenant <tenant id> if you have several
```

If you use several Azure accounts on this machine, `az account show` has to be the one that owns your subscription: the preflight below stops, with the one command that fixes it (`az account set --subscription <id>`), when it is not, instead of looking at the wrong tenant.

```powershell
node scripts/preflight.mjs   --subscription <subscription-id>     # reads only; says what to fix, for both steps

node scripts/provision.mjs   --subscription <subscription-id>     # step 1: Azure + Microsoft Foundry + the Entra service principal
node scripts/deploy-rayfin.mjs                                    # step 2: the Fabric app, created and deployed with rayfin up
```

`npm run preflight -- --subscription <id>`, `npm run provision -- --subscription <id>` and `npm run deploy:rayfin` do the same, and `node scripts/deploy.mjs --subscription <id>` runs both steps in one command.
Each script runs the prerequisite checks of its own half first and stops before creating anything if one fails. Step 2 ends with a check of the deployment (see [Check a deployment](docs/deployment.md#check-a-deployment));
a problem it finds is the script's exit code.

- **Step 1** takes `--azd-path <path to azd 1.37 or newer>` if the `azd` on your PATH is older, `--location`, `--model`, `--model-version`, `--reasoning-effort <level>`, `--model-capacity` and `--environment <name>` (default `smchecklist`).
- **Step 2** reads what step 1 recorded in `infra/.deployment/<environment>/state.json`, so it needs no subscription; give it the same `--environment` as step 1.
  If your Fabric account can use more than one active capacity, the script asks which one when you run it in a terminal; to choose without being asked, add `--capacity-name <name>` or `--capacity-id <guid>`.
  To use a workspace you already have, add `--workspace-id <guid>`. Add `--model-writes enabled` to let the Improve page apply changes itself (off by default).
- **Names.** Everything is named from `--environment` unless you say otherwise: the resource group, the Foundry account and project, the model deployment, the Entra app registrations, the workspace and the app item each have an option, checked before anything is created ([Choosing names and the capacity](docs/deployment.md#choosing-names-and-the-capacity)). What each phase creates: [What the deployment creates](docs/deployment.md#what-the-deployment-creates).

State is saved under `infra/.deployment/<environment>/state.json` (git-ignored). **It contains the service principal's client secret:
do not commit, share or attach it.** Keep it if you want to redeploy or tear down later.

### The deployment plan

One phase at a time, from a clean machine to a working app. Every phase is safe to repeat: the scripts find what exists and continue.

| # | Phase | What happens | Who can do it | About | Safe to repeat |
|---|---|---|---|---|---|
| 0 | **Get ready** | The tools (terminal only), an Azure subscription you own, a Fabric capacity that is running, permission to create Microsoft Entra app registrations ([prerequisites](#prerequisites)) | You | 10 min | n/a |
| 1 | **Check** | `node scripts/preflight.mjs --subscription <id>` reads only and says what to fix, for both steps (notebook: `mode = "check"`) | Anyone who can sign in | 1 min | yes |
| 2 | **Provision** | `node scripts/provision.mjs --subscription <id>`: the Microsoft Foundry account, project and model deployment, the Entra service principal that calls the agents, the Skills and the eight agents | Owner of the subscription; can create app registrations | 12 to 20 min | yes |
| 3 | **Deploy the app** | `node scripts/deploy-rayfin.mjs`: the Fabric workspace and the Rayfin app (UI, database, authentication, functions), the sign-in app registration, the secrets, and a check of the result | Can create a workspace and a Rayfin app on the capacity | 7 to 8 min | yes |
| 4 | **Approve the sign-in** | A tenant administrator approves the delegated Power BI scopes once, so that nobody sees Microsoft's consent screen ([how](#approve-the-sign-in-once-a-tenant-administrator)) | Global, Privileged Role or Cloud Application Administrator | 2 min | n/a |
| 5 | **Open and verify** | Open the link the script printed and wait for *Microsoft Foundry agents ready*; `node scripts/smoke.mjs` checks the deployment again | Anyone with access to the app | 5 min | yes |
| 6 | **Try it** | Two demo semantic models of the same business, one generic and one prepared for AI, to see what the app says about each ([Try it on the demo models](#try-it-on-the-demo-models)) | Can create a workspace on the capacity | 25 min, then the reviews | yes |

Phases 1 to 3 are what the notebook runs for you: `mode = "check"` is phase 1, and `mode = "deploy"` runs phases 1 to 3 in one go.

### Approve the sign-in once (a tenant administrator)

The sign-in app asks for delegated Power BI permissions. Until they are approved for the organisation, **each user sees Microsoft's
one-time permission screen** (inside Fabric the app then asks them to open it in its own tab). To remove that prompt for everyone, have a
Global Administrator, Privileged Role Administrator or Cloud Application Administrator either:

- run step 2 again with `--grant-admin-consent` (`node scripts/deploy-rayfin.mjs --grant-admin-consent`, or `grant_admin_consent = True` in the notebook; it is never done unless you ask), or
- open the admin-consent URL the script printed.

Approval only pre-authorises the listed scopes: every user still gets exactly their own access.

### Open the app

**New to the app?** [Getting started](docs/getting-started.md) takes you through a first review step by step: what to do in which order, what you see, and when you are done.

The notebook's last cell, or the end of the script, gives the Fabric link to the app, after the result of the check of the deployed app. Sign in, wait for **Microsoft Foundry agents ready**, pick a workspace and a semantic
model (and optionally a Data Agent), then **Load model** and **Run full checklist**. A full review takes about **10 minutes** for the 61 checks of a demo model on `gpt-6.1-terra` with the three steps at the same time that the page runs by default (22 to 26 minutes one step at a time; 5 to 6 minutes with the [reasoning effort `low`](#speed-and-cost-the-steps-in-parallel-and-a-lower-reasoning-effort-as-an-option), an option with a risk), about **12 minutes for a large model** (44 tables, 270 measures) and **8½ minutes at `low` for all 79 checks of a model with its Data Agent** (68 minutes one step at a time on an earlier build), and about $1.7 to $2.1 of model deployment ($2.3 for the large one; $1.3 to $1.7 at `low`), and
needs the browser tab to stay open; **Resume** continues one that was interrupted. Three choices under the buttons change it: **Checks to run** leaves out the important or the nice-to-have checks (the showstoppers always run, and the score is read out of what ran); **Steps at the same time** runs several backend steps together (three by default, one to four: in the measured reviews three steps took 9 to 10 minutes against 22 to 26 for one step, with the same verdicts within the spread between two runs and no error; a model deployment that runs out of tokens makes the page run one step fewer by itself, and a large model needs more to hold three steps, see [Model and quota](docs/deployment.md#model-and-quota) and [docs/usage.md](docs/usage.md#run-a-review); the Improve page's **Propose all quick wins** prepares as many proposals at the same time, three at most: 32 to 34 proposals in about 9½ minutes at the model's own effort, 5 to 7 minutes at `low`, against 16 to 18 minutes one at a time); and **Reuse conversations** (off by default) lets the quick checks of one agent go on in one conversation, which cost a fifth to two fifths less for those checks on the deployed agents and nothing that could be measured over a whole review ([measurements](docs/validation.md#the-review-on-the-deployed-app-steps-at-the-same-time-reused-conversations-and-the-reasoning-effort-2026-11-23-branch-featfaster-review)). When the checks are done, the **Copilot readiness** card says whether the model can be enabled, with a score and the showstoppers that decide it, and the **Next steps** card offers the tabs: **Improve** to turn the findings into changes and **Evaluate** to test the model with business questions; then comes the
**Final approval** at the end of **Review**, before you make the model available to Copilot. See [docs/usage.md](docs/usage.md).

**Run one review and one evaluation at a time with an account.** Power BI blocks a caller that asks too often; two reviews or two evaluations of one account at once, and even a review followed soon by an evaluation, can trigger it (so can the steps of one review that run at the same time, three by default: if your account gets blocked, choose one step at a time; it happened twice in the measured reviews, after an hour or more of heavy use of one account, and the app went on with the checks it could read), and the block can last well beyond the two minutes that its message gives (half an hour to several hours were measured). While only the MCP endpoint is blocked the app sends its queries through the REST API and goes on ([Known limits](#known-limits)); an evaluation that meets a block that stops everything stops there and can be continued later ([Troubleshooting](docs/troubleshooting.md)).

## Try it on the demo models

Two semantic models of the same made-up retailer, built from the same synthetic data, show what the app says about a model that has grown on its own and about one that was prepared for AI:

```powershell
node scripts/demo-models.mjs --dry-run                              # reads only: says what a real run would do
node scripts/demo-models.mjs --capacity "<your capacity name>"      # creates a workspace "SMC Demo - Aurora Retail" and both models
```

From the notebook, set `build_demo_models = True` (and `demo_workspace_name` to name the workspace) and run all cells again with `mode = "deploy"`: the same script runs after the deployment, on the capacity that the app's workspace is on, and took about 95 seconds in the test. If it fails, the deployment is not affected: the summary still gives the address of the app and says that the demo models were not built.

Open the app, choose that workspace and **Aurora Retail - Generic**, **Load model** and **Run full checklist** (about 10 minutes), then the same for **Aurora Retail - AI Ready**. On the generic one, open **Improve**, propose the quick wins and apply what fits, then **Evaluate** it again: the score moves with the model, and each step says why. The AI ready model comes with a small report, **Aurora Retail - AI Ready Overview**, to make its verified answers from: Power BI makes them only from a visual, in its own screens, so about ten minutes by hand in the report (the steps and the phrases are in [Demo models](docs/demo-models.md#the-report-and-the-verified-answers)) give the review something real to assess in that part of the checklist. What to expect, and how it was measured on the deployed app, is in [Demo models](docs/demo-models.md) and in [the validation notes](docs/validation.md). The script never resumes, pauses or changes a capacity, and creates nothing outside the workspace it makes.

## What you get

The pictures are of the app's own pages, on one run of the end-to-end journey on a sample sales model (2026-12-05: see the note under the first picture of this page).

**1. The checklist, run by agents.** Microsoft's published checklist plus three sections added here: **DAX Best Practices**, **Question-to-DAX Validation**
and **AI Readiness** (the prerequisites that Microsoft Learn's
[best practices for Data Agent](https://learn.microsoft.com/en-us/fabric/data-science/semantic-model-best-practices) name). 61 checks apply to any model; 18 more apply when you also paste
the URL of an existing Data Agent. **Prep for AI is included**: AI instructions, the AI data schema and the example prompts are read from the model definition, and the verified
answers from Power BI's own export of them (the definition does not return the ones created in Power BI). What only you can configure
there is **drafted** for you to paste, never written. **Every finding has a route**: *the app can fix it*, *you configure it in Prep data for AI*, *you configure it in Power BI Desktop* (synonyms),
*it is a Data Agent setting*, *it is changed in the Power BI service*, or *it is a process*, so you always see who can act on it.

**2. Copilot readiness: you do not need 100 %.** The review ends with a verdict and a score out of 100, so that a long
list of findings does not worry anyone. A few checks are **showstoppers**, and they are the basics: clear names and descriptions, the AI data
schema, measures that return the right numbers, queries that run. They are worth fixing first, but **nothing ever blocks the approval**: enabling the model is your decision.
A **star schema is strongly recommended, never required**; every other check is **important** or **nice to have**, and only moves the score. The checks alone earn up to 50 of the 100 points
(until you evaluate, the score is shown **out of 50**, so an untested model is not called low), and the evaluation the other 50.
**A warning earns what is already in place** (*93 % in place*), so a model whose descriptions are nearly all written is not scored like one that has not started. [Copilot readiness](docs/readiness.md) explains the verdicts, the score and the showstoppers.

![Readiness by category: each section of the checklist with the share of its points that its checks earn, its band, its verdicts and its points, from Semantic Model Optimization (99 %, High) to Verified Answers (50 %, Low: the model has no verified answers yet); AI Readiness does not apply to this model](docs/img/rayfin-28-readiness-by-category.png)

**3. Improve: exact changes, with their risk.** The improver agent makes exact edits to a copy of the model's definition. The app replays them itself, grades every
change as **safe**, **needs review** or **blocked** (never applied), and shows the diff. **A fix has to be a change of the kind the
check asks for**: when nothing safe of that kind exists the card says *No automatic fix* and why, instead of offering a change that does not address the check.
You can **export** the change for your own pipeline (a pull request and a GitHub Actions or Azure Pipelines workflow with approval, backup, drift check and restore), or, if the
deployment allows it, **back up and apply** it directly and **restore** any backup afterwards. **A change that needs review can break
reports**, so the page reads the reports of the model's workspace on request, with your own sign-in and without writing to them, and says
under each such change which of them use what it changes.

![A proposal of the Improve page, graded Safe and selected for you: the check it answers (questions the model cannot answer well), what it adds (a Gross Sales measure), how it answers the check, what the owner still has to decide, and what it changes, with the exact changes one click away](docs/img/rayfin-31-improve-proposal.png)

**4. Evaluate: would an AI assistant answer real questions?** A question writer can suggest an editable business context from model metadata, then draft questions and reference DAX.
Review the context and DAX yourself, or provide and approve fixed expected answers instead. A separate agent answers without seeing
the expected answers, and a deterministic comparator scores it. Generated DAX is not independent validation; fixed answers can become
stale after data refresh. The result is a simulation, not a Copilot or Data Agent certification.

![The Evaluate page: 95 % confidence (High), 22 of 25 questions passed completely, what to fix first, the breakdown by difficulty, category and subject area, and the answers that need attention first: two partial answers (no Year Quarter column) and one where the assistant asked which reading was meant](docs/img/rayfin-32-evaluate-results.png)

**5. Final approval for Copilot.** The last step of the Review page, always available. It shows the
latest evaluation first, and what is worth knowing before you approve; none of it stops you. Then two
settings of the model, each confirmed separately and recorded with who confirmed it and when: **Approved for Copilot** and **Copilot and
Microsoft's MCP tools**. Power BI offers no way to read either back, so the app links to the model's settings page, where you turn them
on, and never calls them verified (see [Known limits](#known-limits)).

<sub>The pictures of this page are of one run of the journey on the same model: its review, three proposals and its evaluation. [docs/usage.md](docs/usage.md) has more, among them pictures of earlier versions of the pages, which say so.</sub>

## The agents

Eight agents run on Foundry's managed **Microsoft Copilot harness**, with nine versioned Skills and Microsoft Learn for grounding, and **none of them can write to a model**: the reviewers read the model definition and run read-only DAX through the Power BI MCP; the improver and the fix author only edit a copy, and the app replays and grades what they record. A failed execution is not an assessment. How they are published, their tools and their limits: [docs/architecture.md](docs/architecture.md#native-agents-and-real-skills). In your Foundry project they are named `smc-native-` followed by the name below.

| Agent | What it does |
| --- | --- |
| <img src="docs/img/icons/foundry-agent-service.svg" width="22" alt=""> **`model-reviewer`** | Judges **Semantic Model Optimization** and **AI Data Schema**: star schema, naming, descriptions, synonyms, hidden fields, the memory footprint (from storage statistics) and which tables and columns a Data Agent should see |
| <img src="docs/img/icons/foundry-agent-service.svg" width="22" alt=""> **`dax-reviewer`** | Judges **DAX Best Practices** and **Question-to-DAX Validation**: every measure against the DAX patterns, then realistic business questions with their DAX, **run read-only** on the model and compared |
| <img src="docs/img/icons/foundry-agent-service.svg" width="22" alt=""> **`prepai-reviewer`** | Judges **Verified Answers** and **AI Instructions** and, when you give a Data Agent, **Data Agent Configuration** and **Testing and Validation** |
| <img src="docs/img/icons/foundry-agent-service.svg" width="22" alt=""> **`summarizer`** | Writes the executive summary of the report from the recorded findings only: it has no access to the model |
| <img src="docs/img/icons/foundry-agent-service.svg" width="22" alt=""> **`fix-author`** | Prepares the fix of one finding (**Preview fix**) as a diff on a copy of the definition, or a paste-ready draft for a setting that only you can configure |
| <img src="docs/img/icons/foundry-agent-service.svg" width="22" alt=""> **`improver`** | Makes the exact edits of the **Improve** page on a copy of the definition; the app replays them and grades their risk |
| <img src="docs/img/icons/foundry-agent-service.svg" width="22" alt=""> **`question-writer`** | Writes the business questions of the **Evaluate** page, each with a reference query that it has run, and can suggest the business context from the model |
| <img src="docs/img/icons/foundry-agent-service.svg" width="22" alt=""> **`evaluator`** | Plays the AI assistant: it sees only what the model exposes to AI and answers each question **blind**, with at most eight queries; a deterministic comparator, not an agent, scores the answer |

## Update, move, remove

| I want to | Run |
|---|---|
| Update from the notebook | Upload the new zip (or set `ref`) and run the notebook again with the same parameters. In the same session the state is kept; in a new one, step 1 finds what exists and adds a new client secret ([Update and remove](docs/deploy-from-notebook.md#update-and-remove)) |
| Redeploy after pulling new code | `node scripts/provision.mjs --subscription <id>` then `node scripts/deploy-rayfin.mjs` (or `node scripts/deploy.mjs --subscription <id>`), with the options you used before (the recorded workspace, Skill versions and secrets are reused) |
| Update only the app, not Azure or the agents | `node scripts/deploy-rayfin.mjs --environment <environment>` |
| Update only the agents | `node scripts/deploy-agents.mjs --environment <environment>` (add `--azd-path <azd 1.37 or newer>` if the `azd` on your PATH is older) |
| Check that a deployment still works | `node scripts/smoke.mjs --environment <environment>` |
| Run a second environment | use another `--environment <name>` in both steps **and** another workspace |
| See what would be deleted | `node scripts/teardown.mjs --environment <environment>` |
| Delete everything the deployment created | `node scripts/teardown.mjs --environment <environment> --yes` (add `--delete-workspace` to remove the workspace it created) |

Teardown deletes the app item in Fabric, the resource group (and purges the soft-deleted Foundry account) and the two app
registrations, and checks each resource against what the deployment recorded first. It never deletes your semantic models, other
workspaces, capacities or the subscription. It reads the state of the deployment, so from a notebook it works only in the session that deployed, which ends after about 20 minutes without a cell running: remove a deployment that you only wanted to try in the same sitting. All options: [docs/deployment.md](docs/deployment.md).

## Costs and security in one paragraph

You pay for the **Fabric capacity** (keep it running while people use the app; a paused capacity makes the app unreachable, and in a Microsoft-managed tenant an automation can suspend it every night, so resume it before a demonstration) and for
**Foundry model usage** (a full review of one model makes several hundred model calls and costs about **$1.7 to $2.1** with the default model and settings, and about $1.3 to $1.7 with the optional reasoning effort `low` ([Speed and cost](#speed-and-cost-the-steps-in-parallel-and-a-lower-reasoning-effort-as-an-option)), most of it in the checks that run live queries; a proposal and an evaluation of 25 questions make some dozens of calls each; the page tells how many tokens a run counted, and [docs/deployment.md](docs/deployment.md#costs) has the prices, the measurements and what lowers the cost). Set Azure budgets: model capacity is a rate
limit, not a spending limit. The Foundry account is Entra-only, the service principal can only call the Foundry project, tokens of users
are passed per call and never stored or logged, review records are isolated per user by row-level policies, and the agents' tools cannot write to a model:
the code replays the edits an agent recorded, and writes only when the deployment enabled it (`--model-writes`), with the user's own token, after a verified backup.
[docs/architecture.md](docs/architecture.md) lists every identity and what it can reach, and [docs/data-handling.md](docs/data-handling.md) says what the app stores, what the agents receive, where it is processed and how to delete it.

## Documentation

| | |
|---|---|
| [docs/getting-started.md](docs/getting-started.md) | **Start here to use the app**: a first review step by step, from loading a model to turning Copilot on, with what to do in which order and when you are done |
| [docs/deployment.md](docs/deployment.md) | Prerequisites in depth, every option, redeploying, environments, secrets, teardown |
| [docs/deploy-from-notebook.md](docs/deploy-from-notebook.md) | The same deployment from a Fabric notebook, for someone with a browser and no machine to install tools on: parameters, modes, permissions, what was tested |
| [docs/usage.md](docs/usage.md) | Using the app: Review, Improve, Evaluate, the final approval, results, recovery from interruptions |
| [docs/readiness.md](docs/readiness.md) | Copilot readiness: which checks are showstoppers, which are less mandatory, how the score and the verdict are worked out |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Symptoms and fixes |
| [docs/architecture.md](docs/architecture.md) | Identities, agents and Skills, MCP, Prep for AI, routes, Improve and Evaluate, reliability |
| [docs/data-handling.md](docs/data-handling.md) | What the app stores, what the agents receive, where it is processed, who can read it, how to delete it |
| [infra/ci/README.md](infra/ci/README.md) | The CI/CD kit that an Improve export carries: backup, verify, apply and restore with GitHub Actions or Azure Pipelines |
| [docs/validation.md](docs/validation.md) | How it is tested, what was verified live, and what was not |
| [docs/known-issues.md](docs/known-issues.md) | What is known about this version and not fixed in it, what you see, and what to do |
| [docs/acceptance-checklist.md](docs/acceptance-checklist.md) | Reset and re-check the demo copy, click by click: the six UI steps of the 1.0.0 acceptance, done for 1.0.1, with what each should show |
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
                         build-deploy-notebook.mjs (generates the notebook of deploy/ from deploy/notebook/deploy.cells.py),
                         build-architecture-diagram.mjs (generates docs/img/architecture.svg from the agent manifest, the app's secrets and the default model)
deploy/                  Deploy_Semantic_Model_Checklist.ipynb (the deployment from a Fabric notebook; generated, see docs/deploy-from-notebook.md), notebook/deploy.cells.py (its source)
infra/                   main.bicep + modules (Foundry), foundry-native/ (Skills, agent manifest), agents/ (instructions, tool schemas),
                         ci/ (the pipeline templates that an Improve export carries)
rayfin-app/              the Rayfin app: packages/frontend (React), functions (engine, agents client), data, shared
  packages/functions/
    src/core/            the checklist engine shared code (prompts, Fabric client, fixes, reports, change sets, the apply machine, the evaluation comparator)
    resources/           the bundled checklist, the repository Skills and the CI kit, embedded into the functions at build time
test/                    tests of the deployment scripts
docs/                    guides; img/ holds the screenshots, architecture.svg and icons/ (the official Microsoft icons, with their notice)
```

## Develop and test

```powershell
npm run install:app               # once: installs the Rayfin app's dependencies (a few minutes: it downloads about 750 packages)
npm test                          # the tests of the deployment scripts (Node's test runner); a few of them load code of the app, so install it first
npm run test:app                  # frontend and functions tests
cd rayfin-app; npm run typecheck; npm run lint; npm run build
node scripts/coverage.mjs         # regenerates docs/task-coverage.md (needs npm run functions:build first; a test fails when it is out of date)
node scripts/check-upstream.mjs   # compares the bundled checklist.md with Microsoft's (needs npm run functions:build first; item ids are positions in it)
node scripts/build-deploy-notebook.mjs         # regenerates the deployment notebook from deploy/notebook/deploy.cells.py (a test fails when it is out of date)
node scripts/build-architecture-diagram.mjs    # regenerates docs/img/architecture.svg (a test fails when it is out of date)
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
  read-only DAX through the REST query API instead, so the checks and the evaluation go on. The REST API answers no storage or dependency function and gives no engine time, so the memory check (`i03`)
  then judges the size from row counts, the timing checks (`i07`, `i74`) pass a query whose request time is under a second and otherwise say that the speed could not be measured (the request time
  includes the service's own overhead), and the dependency checks (`i18`, `i19`) read the DAX of the definition; the verified
  answers (which only the MCP server exports) are reported as "could not be read" by the verified-answers check (`i24`), which, like the other checks about them, is then not applicable: none of these limits counts against the model. Run one review at a time with
  the same account: parallel reviews are what triggers the block. See [Troubleshooting](docs/troubleshooting.md#in-the-app).
- The experimental **Apply automatically** of *Copilot and Microsoft's MCP tools* does not work from the deployed app: Power BI answers the app's own sign-in with HTTP 401 (on 2026-11-18 the same request was accepted
  with the Azure CLI's token, and the portal then showed the setting on), so the app says so, and you turn the setting on in the model's settings page and confirm it in the app. See
  [docs/architecture.md](docs/architecture.md#user-sign-in-scoped-selection-remediation-sign-off-and-final-approval).
- The platform pieces are previews, so agent stalls and database or authentication failures can occur. The app retries and preserves
  received unsaved results in the current browser tab, but an extended outage or closing the tab can still require checks to be re-run.
- Deployed and exercised from Windows. The tests of the scripts run in CI on Node.js 20, 22 and 24 on Linux and Windows, and on 24 on macOS, but a live deployment from
  macOS or Linux has not been run.
- The complete list of what was and was not verified live is in [docs/validation.md](docs/validation.md#not-verified), and what is known about this version and
  not fixed in it (a borderline check that can change between two reviews, a fix that an agent can write two ways) is in [docs/known-issues.md](docs/known-issues.md).

## License and third-party material

[MIT](LICENSE) for this repository's own code. The Rayfin application template under `rayfin-app/` is © Microsoft Corporation
(MIT, see [rayfin-app/LICENSE](rayfin-app/LICENSE)). The Skill packages under `infra/foundry-native/` keep their original licenses;
sources and adaptations are listed in [infra/foundry-native/SKILL-PROVENANCE.md](infra/foundry-native/SKILL-PROVENANCE.md).

## Support

This is a solution accelerator, provided as is. Questions and problems: open an issue on the GitHub repository of the project.

The Microsoft Fabric, Microsoft Foundry and Microsoft Entra icons are the official icons of Microsoft, used here only to document an architecture, under [their terms](docs/img/icons/NOTICE.md).
