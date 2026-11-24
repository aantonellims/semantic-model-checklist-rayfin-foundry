# Deploy from a Fabric notebook

This is the recommended way to deploy, and **it needs nothing installed on your computer**: a Fabric notebook,
[`deploy/Deploy_Semantic_Model_Checklist.ipynb`](../deploy/Deploy_Semantic_Model_Checklist.ipynb), that you import into a Fabric workspace, set up in one cell and run with **Run all**.
It installs what it needs in its own session, takes the project from a zip that you uploaded to the notebook (or downloads it from GitHub), signs you in to Azure with a device code, and runs the same
two scripts as the terminal route: `scripts/provision.mjs` (step 1: Azure, Microsoft Entra, Microsoft Foundry) and `scripts/deploy-rayfin.mjs` (step 2: the Fabric app).
It does not re-implement them, so what [deployment.md](deployment.md) says about what each step creates still holds. The idea, and the way it takes the project and
updates it by running again, follow the deployment notebook of FUAM (Fabric Unified Admin Monitoring, in Microsoft's fabric-toolbox). The [README](../README.md#deploy-it-in-your-tenant) shows the five steps;
the [deployment guide](deployment.md) is the reference for the terminal route.

## When to use it, and when to use the terminal

| Use the notebook when | Use the terminal when |
|---|---|
| You have a browser and a Fabric workspace, but no machine with Node.js, the Azure CLI and azd, or you do not want to install them. | You have those tools, or can install them, and you deploy often. |
| You want a deployment that can be handed over: one cell of parameters, then Run all. | You run several environments: your clone keeps the state of each. |
| You are happy with the options in the table below. | You need an option the notebook does not have: your own names for the Azure resources and the app item, a workspace you pick by id, another model. |
| | You will want to remove the deployment, or update only the agents, later: both read the state that the first run recorded, and a notebook session does not keep it ([Update and remove](#update-and-remove)). |

## What you need

- **A Fabric workspace on a capacity**, where you can create a notebook. The notebook uses the Python runtime, not Spark, and needs no lakehouse. The self-test ran on the default size (2 vCores, 16 GB of memory); a
  deployment was not tried on any size. Use a standard session: Microsoft notes that reading and writing a relative path, which is how the uploaded zip is named, does not work in a high concurrency session.
- **Permissions of the person who signs in**, the same as for the terminal route: Owner of the Azure subscription (or Contributor with User Access Administrator), permission to
  create Microsoft Entra app registrations, and an active Fabric capacity on which they can create a workspace and a Rayfin app. See [Permissions](deployment.md#permissions)
  and [Capacity and quota](deployment.md#capacity-and-quota). A tenant administrator turns on the Fabric tenant setting described in [Tenant settings](deployment.md#tenant-settings),
  and approves the app's sign-in once ([step 5](#steps)).
- **Outbound internet access from the notebook session.** If your tenant restricts outbound traffic from workspaces (outbound access protection, managed private endpoints),
  allow these addresses: `api.github.com` and `codeload.github.com` (the project, only when it is downloaded and not uploaded as a zip), `nodejs.org` (Node.js), `pypi.org` and `files.pythonhosted.org` (the Azure CLI, installed with pip),
  `azuresdkartifacts.z5.web.core.windows.net` (azd), `ms-feed-25.pkgs.visualstudio.com` (the npm packages of the Rayfin app, which the deployment installs), `login.microsoftonline.com`,
  `management.azure.com`, `graph.microsoft.com` and `api.fabric.microsoft.com` (Microsoft), and the Foundry endpoint that the deployment creates. The first cell that does something tests
  each address and names those it cannot reach.
- **The project.** For a public repository nothing: the notebook downloads it. For a private one (this repository is private for now), the zip that GitHub makes of it (**Code**, **Download ZIP**, which needs read access to the
  repository), uploaded to the Resources of the notebook (up to 100 MB a file; the project is about 7 MB). A GitHub token kept in an Azure Key Vault secret is the other way ([Security](#security)).
- **Model quota** in the region, as for the terminal route. The check says how much is free.

## Steps

1. **Check what you need** ([above](#what-you-need)).
2. **Get the notebook and the project.** On the GitHub page of the repository choose **Code**, **Download ZIP**, keep the zip, and unzip a copy to take `deploy/Deploy_Semantic_Model_Checklist.ipynb` out of it (or download that
   file alone with **Raw**; it is the same file). In Fabric, open a workspace that is on a capacity, choose **Import**, **Notebook**, **From this computer**, and select the file. It opens as a Python notebook. In the
   left pane choose **Resources**, then **Built-in**, and **Upload** the zip (do not unzip it). A public repository needs no zip. A zip in a lakehouse also works: add that lakehouse to the notebook as its default one and give the path
   `/lakehouse/default/Files/<name>.zip`.
3. **Set the parameters.** Edit the second cell, the one with the parameters ([the table below](#the-parameters)). The first time, leave `mode = "check"` and fill in `subscription_id`, and for a private repository
   `source_zip = "builtin/<the name of the zip>"`.
4. **Select Run all.** The notebook checks the parameters, tests the network, unpacks the project, installs the tools it lacks (a few minutes the first time, mostly the Azure CLI),
   and then asks you to sign in: a box with an address and a code appears in the output. Open the address in a browser, enter the code and sign in with the account described above.
   The code is valid for about 15 minutes, and the cell waits. The check prints the same list as `node scripts/preflight.mjs`, then a preview of the Azure part; each line that fails says how to fix it, and nothing is
   created in this mode. When the check is clean, set `mode = "deploy"` and select **Run all** again. It runs the checks of both steps, then step 1 (about 12 to 20 minutes), then step 2 (about 7 to 8 minutes), and shows
   the output of the scripts as it comes. Keep the tab open. If a step fails, the notebook stops there with that script's own message; fix the cause and run again, which continues where it stopped.
5. **Read the summary and approve the sign-in.** The last cell gives the address of the app and the workspace, then what the deployment script printed at its end, including the address that a tenant
   administrator opens once to approve the app's sign-in (or `grant_admin_consent = True` for an administrator who runs the notebook). The reasons are in [Approve the sign-in](deployment.md#approve-the-sign-in-once-a-tenant-administrator).

## The parameters

| Parameter | Default | What it is | Passed to the scripts as |
|---|---|---|---|
| `mode` | `"check"` | `"check"`, `"deploy"`, `"update-agents"` or `"selftest"`. See [the modes](#the-modes). | |
| `subscription_id` | blank | The Azure subscription that will hold the Foundry resources. Needed by `check` (without it the Azure preview is skipped) and by `deploy`. | `--subscription` |
| `source_zip` | blank | Where the project comes from. Blank means the GitHub download of `repo` at `ref`. A zip that you uploaded to the Resources of the notebook is `"builtin/<name>.zip"` (a relative path, and `./builtin/<name>.zip` is the same); a zip in the default lakehouse of the notebook is `"/lakehouse/default/Files/<name>.zip"`; an `https` address also works (a mirror, a release asset). The zip that GitHub makes with **Code**, **Download ZIP** is the one to upload; it is told apart from another version by its content, so running again with the same zip keeps the unpacked project. No GitHub token is involved. | |
| `repo` | the project's repository | `owner/name` of the repository to download when `source_zip` is blank. A fork can be used. | |
| `ref` | `"main"` | A branch, a tag or a commit, for the GitHub download. A new commit replaces the downloaded project in the session and keeps its deployment state. | |
| `github_token_secret` | blank | The Azure Key Vault secret URL of a GitHub token, for a private repository that you download instead of uploading its zip, such as `https://<vault>.vault.azure.net/secrets/<name>`. Blank means an anonymous download. | |
| `environment` | `"smchecklist"` | 3 to 20 lowercase letters or digits. Every name the deployment creates starts from it, and it selects the state. | `--environment` |
| `location` | `"swedencentral"` | The Azure region of the Foundry resources. | `--location` |
| `model` | blank | The model of the deployment that the agents use. Blank means `gpt-6.1-terra`, which every validated journey ran on. `gpt-6.1-sol` and `gpt-5.4` are known by name (`gpt-6.2-sol` too, and it does not run with the agents); any other model of your region needs `model_version` too. Which to choose, and what each was measured to do: [Which model and which effort](deployment.md#which-model-and-which-effort). | `--model` |
| `model_version` | blank | The version of the model. Blank means the version of the model that the scripts know by name; another model needs it (`az cognitiveservices model list --location <location> -o table` lists what Azure offers). | `--model-version` |
| `reasoning_effort` | blank | How much the model thinks before it answers: `default`, `low`, `none`, `minimal`, `medium`, `high` or `xhigh`. Blank is `default`, the model's own effort, which every validation ran with. `low` is an option for a review about 40 % quicker and 20 % cheaper (see [Which model and which effort](deployment.md#which-model-and-which-effort)) **with a risk**: on the AI ready demo model the runs at `low` flagged fewer checks than the runs at the model's own effort, mostly the checks that call for judgement and, in two of four runs at the model's own effort, a showstopper (the key measures return correct results) that none of three runs at `low` failed, which seven runs could not tell from the spread between two runs of one setting; keep the default for the review that decides whether a model is approved. The level is written into every agent, and a model that cannot use it with the agents is found out when the first agent is published (the run stops and says which model refuses it). Passed by `deploy` and by `update-agents`, and kept by the runs that leave it blank. | `--reasoning-effort` |
| `model_capacity` | blank | Thousand tokens per minute of the model deployment. Blank means 600, or what is free when that is less (300 at least; the check says what is free), and a number sets it exactly and is never lowered. [Model and quota](deployment.md#model-and-quota). | `--model-capacity` |
| `fabric_capacity_name` | blank | The Fabric capacity on which the workspace is created. Blank means the only active capacity you can use; with several, the run stops and lists them, and you set this. The demo models, when asked for, are built on the same capacity: the one you name or, when this is blank, the one that the app's workspace is on. | `--capacity-name`, and `--capacity` (blank: `--capacity-id`) of the demo-models script |
| `workspace_name` | blank | The Fabric workspace that the app is deployed into. Blank means `Semantic Model Checklist`. A workspace of that name that exists is **used as it is** (the app item is added to it or, when one of that name is there already, updated), so give another name for a second environment, or whenever that name is already taken in your tenant. | `--workspace-name` |
| `model_writes` | `"disabled"` | `"enabled"` lets the Improve page apply approved changes to a model, after a backup ([Letting the Improve page write to a model](deployment.md#letting-the-improve-page-write-to-a-model)). It is passed on every run, so it is what the run sets. | `--model-writes` |
| `grant_admin_consent` | `False` | `True` approves the app's sign-in permissions for the whole tenant. It needs a Global Administrator, Privileged Role Administrator or Cloud Application Administrator. | `--grant-admin-consent` |
| `build_demo_models` | `False` | `True` also builds the two demo semantic models of the repository (the fictional retailer Aurora Retail, one model built generically and one prepared for AI) after a deployment, with the repository's demo-models script (`demo-models.mjs` in its `scripts` folder), when the downloaded version of the repository has it. Without the script the cell says so and does nothing. It applies to `mode = "deploy"` only. The account that signs in creates the workspace and becomes its Admin; nobody else is added. The models are an extra: when they fail, the deployment is complete, so the cell ends with a warning, not an error, and the summary still gives the address of the app and says what stopped them. | |
| `demo_workspace_name` | blank | The workspace of the demo models. Blank means the default name of the demo-models script (`SMC Demo - Aurora Retail`). The script creates the workspace when it does not exist, on the capacity of the deployment (see `fabric_capacity_name`), and uses one that exists as it is. | `--workspace-name` of the demo-models script |
| `tenant_id` | blank | The tenant to sign in to. Blank means the tenant of the account that signs in. | `az login --tenant` |
| `sp_client_id_secret`, `sp_client_secret_secret` | blank | Advanced. Key Vault secret URLs that hold the client id and the client secret of a service principal. With both and `tenant_id`, the notebook signs in with it and asks nobody ([Signing in without a device code](#signing-in-without-a-device-code)). | |

A parameter that is blank leaves its option out, so the default of the script applies. Names that the terminal route lets you choose (the resource group, the Foundry account and project,
the service principal and the app item) are not parameters: the notebook uses the defaults of [deployment.md](deployment.md#options).

When the notebook is run by a pipeline, a schedule or the job API, Fabric overrides these values by name, because the second cell is tagged as the parameters cell.

## The modes

| `mode` | What it does | Creates something |
|---|---|---|
| `check` | Runs `node scripts/preflight.mjs` (the prerequisite checks of both steps) and `node scripts/provision.mjs --what-if` (a preview of the Azure part). Ends with an error when either finds a problem, so that the failure is visible. | No |
| `deploy` | Runs the preflight, then step 1, then step 2, with the parameters. Stops at the first step that fails. Then, when `build_demo_models` is True, the demo models. | Yes |
| `update-agents` | Runs `node scripts/deploy-agents.mjs`: only the Foundry Skills and agents. It needs the state of a deployment made in the same session, and says so when there is none. | Yes |
| `selftest` | Needs no sign-in. Installs the tools, downloads the project, starts every script with `--help`, starts a device-code sign-in only to see that a code is issued, and shows a report: the runtime, the versions, what was found and the seconds each step took. The way the run ends is the verdict: a pass inside Fabric ends the run with the report as its exit value (`notebookutils.notebook.exit`), so a job completes; a problem, or a run outside Fabric, ends it with an error whose message is the report, so a job fails. | No |

## What the notebook does, in order

1. **Parameters and session.** Checks every parameter (a wrong one stops the run before anything is done), keeps the Azure CLI's sign-in in a temporary folder of the session, prints the runtime
   (Python, CPU, memory, disk) and tests the addresses listed above.
2. **The project.** Takes the zip from `source_zip` (a zip uploaded to the Resources of the notebook, a file of a lakehouse, or an address), or, when that is blank, downloads the repository at `ref` as a zip
   through the GitHub API, like FUAM's notebook, and unpacks it to a folder of the session. The GitHub token, if there is one, is read with `notebookutils` and sent to `api.github.com` only. A zip is known by the
   commit in the name of its folder (GitHub's API) or, for the zip of **Download ZIP** whose folder is named after the branch, by a hash of its content: the same version again keeps the folder, its deployment state
   and its installed dependencies. The notebook does not run `npm ci`: `scripts/deploy-rayfin.mjs` installs the app's dependencies itself, on the first run.
3. **The tools.** Uses a Node.js of line 20, 22 or 24, an Azure CLI of 2.50 or newer and an azd of 1.37 or newer when the session has them. Otherwise it installs them in a folder of the session, without
   administrator rights: Node.js from the portable archive of nodejs.org (its SHA-256 checked against nodejs.org's list), the Azure CLI with pip into a virtual environment of its own, azd from the
   archive that `https://aka.ms/install-azd.sh` also uses. A rerun in the same session reuses them.
4. **Sign in.** `az login --use-device-code`, with the code shown in a box. Then `az account set` for the subscription. azd has no sign-in of its own: `scripts/deploy-agents.mjs` configures it, in a profile inside
   the project folder, to use the Azure CLI account, so your own azd settings are not touched.
5. **The mode.** Runs the scripts of [the table above](#the-modes), with their output shown line by line as it arrives. A token that a tool might print is hidden.
6. **Demo models, if asked.** Only after a deployment (`build_demo_models = True` and `mode = "deploy"`), and only when the downloaded repository has the demo-models script. The cell starts the script with `--help`
   and passes only the options that its usage text names: `--capacity "<fabric_capacity_name>"` when that parameter is set and, when it is blank, `--capacity-id` of the capacity that the app's workspace is on (the cell reads it
   from Fabric with the Azure CLI; the script alone counts every active capacity, including the Premium Per User capacity that each PPU user can see, so it would stop and list them; when the capacity cannot be read,
   nothing is passed and the script chooses), and `--workspace-name "<demo_workspace_name>"` when that one is set. A version of the script that has no such option is run without it, and the output
   says so. Before it starts the script, the cell says which workspace and which two models it is going to build, and that the account that is signed in creates the workspace and becomes its Admin: nobody else is added
   (the script's own `--admin-id` and `--admin-group-id` are not parameters), and a workspace that exists is used as it is. The script builds, refreshes and checks the models itself; its guide in the repository,
   `docs/demo-models.md`, says what it creates and checks. If the script fails, the cell shows a warning with the first line of its error, not an error, so that the summary (step 7) still runs: it gives the address of the app,
   says that the demo models were not built and how to try again (`do_demo_models(p)` in a new cell of the same session).
7. **Summary.** The address of the app, the workspace, the approval of the sign-in, where the state is kept, and how to update and remove.

## Update and remove

**Update.** Run the notebook again with the same parameters and `mode = "deploy"`. Every step of the scripts is safe to run again, and an update is a rerun, as in [Re-running](deployment.md#re-running).
Set `ref` to the branch, tag or commit you want. In the same session, a rerun keeps the downloaded project and its state when the commit is the same, and carries the state over when it is another.
In a new session nothing is kept: step 1 then finds what exists by its name and adds a new client secret to the existing app registration, as [Where state lives](deployment.md#where-state-lives) describes for a lost state
file, and step 2 uses the workspace of that name and updates the same app item with `rayfin up`. That was tried ([What was tested](#what-was-tested)): it also showed that the model deployment was taken for a new one and lowered
to what the quota had left beside it, which the preflight now avoids by looking for the deployment in Azure and keeping its capacity. `mode = "update-agents"` changes only the Foundry Skills and agents (an agent whose content did not change is not
published again) and works only in the session that deployed.

**Remove.** The notebook never removes anything. To remove a deployment, run this in a new cell of the same notebook, in the session that deployed, with the environment you used:

```python
run(["node", "scripts/teardown.mjs", "--environment", "smchecklist", "--yes"], "teardown", cwd=REPO_DIR)
```

It is the command `node scripts/teardown.mjs --environment <environment> --yes`, which [Remove everything](deployment.md#remove-everything) describes (without `--yes` it only prints what it would delete; `--delete-workspace` also deletes the Fabric workspace, but only one
that the deployment itself created, so a workspace that a rerun found by its name is kept). It was tried in the session that had deployed (2026-11-22): the plan listed the app, the Azure resource group with the Foundry account and the two app registrations
and deleted nothing; the run then deleted the app, the resource group **and purged the soft-deleted Foundry account**, deleted the two app registrations and removed the local record, and a check afterwards found no resource group, no soft-deleted account and no app registration
or service principal of the environment. It reads the state
file, so it works only while the session that deployed is still alive: a session ends after about 20 minutes without a cell running (the one of the test ended 18 minutes after its last cell, and its state went with it), so remove a
deployment that you only wanted to try in the same sitting. After that, remove the deployment from a terminal, or by hand: the resource group `rg-<environment>-foundry` (and purge the soft-deleted Foundry account: `az cognitiveservices account list-deleted`
shows it, then `az cognitiveservices account purge --name <account> --resource-group rg-<environment>-foundry --location <location>`), the two app registrations `sp-<environment>-rayfin` and `sp-<environment>-rayfin-signin`, and the app item in
the Fabric workspace (or the whole workspace, when the deployment created it for the app). This hand removal was done for the test deployment, and a check afterwards found nothing of it left.

## Signing in without a device code

A tenant that blocks the device-code flow, or a run that nobody attends, can sign in with a service principal. Put its client id and its client secret in two Azure Key Vault secrets that the person who runs the notebook
can read, and set `sp_client_id_secret`, `sp_client_secret_secret` and `tenant_id` to their addresses and the tenant. The notebook then runs `az login --service-principal`, without showing the command, and asks nobody. The
service principal needs the same Azure and Microsoft Entra rights as a person (creating app registrations needs Microsoft Graph application permissions), and your Fabric tenant has to let service principals use the Fabric APIs.
This path was **not** tested, and the terminal route's [Non-interactive deployments](deployment.md#non-interactive-deployments) has the same warning.

## Security

- **Tokens and secrets are not printed.** The notebook shows no token, and hides the shape of a token (a JSON web token, a `Bearer` value) in the output of every command it runs. A Key Vault address is shown as the name of its
  secret; the value is read, used and dropped. The command that signs in with a service principal is not shown.
- **The device code** lets whoever enters it sign in as themselves to the session that asked for it: enter it only for yourself, and only for a code that the notebook printed to you.
- **State stays in the session.** The deployment state, `infra/.deployment/<environment>/state.json`, holds the client secret of the Foundry service principal, and the Azure CLI's sign-in cache holds refresh tokens. Both live in
  a temporary folder of the session, and are gone when it ends. The notebook never prints the state file; its summary reads only the fields that are safe to show. The secrets the app needs are kept as Rayfin secrets by step 2, as in the
  terminal route. Anyone who can open the session while it runs, or run code in the notebook, has what it has: keep the workspace to the people who may deploy.
- **The zip of a private repository** holds no secret of its own, but it is the code of the project: upload it only to a workspace whose members may read it, and delete it from the Resources when the deployment is done. It needs no
  GitHub token, which is why it is the way to start with.
- **A GitHub token for a private fork** is a secret too. Keep it in Azure Key Vault, with the least access that works (a fine-grained token that can only read this repository), and give the secret's address in `github_token_secret`. It
  is read with `notebookutils.credentials.getSecret`, held in memory, and sent only to `api.github.com`; `source_zip` never receives it.
- **Downloads are checked where a check exists:** Node.js against the SHA-256 list of nodejs.org. The Azure CLI comes from PyPI and azd from Microsoft's release archive over HTTPS; neither has a published checksum that the notebook checks.
- **Administrator consent is never given unless you set `grant_admin_consent`.**

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The first cell lists addresses as "NOT reachable" | The workspace cannot open outbound connections. Allow the addresses in [What you need](#what-you-need), or deploy from a terminal. |
| `GitHub does not have ... or the repository is private` | The repository is private or `repo` and `ref` are wrong. For a private repository, upload its zip to the Resources of the notebook and set `source_zip = "builtin/<name>.zip"` (no token needed), or set `github_token_secret` to a Key Vault secret that holds a token that can read it. |
| `GitHub refused the download` | The limit on anonymous downloads from your network is used up. Upload the zip and set `source_zip`, or set `github_token_secret`; a token raises the limit. |
| `source_zip is not a zip that this session can see` | The path does not name a file. A zip uploaded to the Resources is `builtin/<name>.zip`, with the name exactly as the Resources pane shows it; a zip in a lakehouse is `/lakehouse/default/Files/<name>.zip`, and the lakehouse has to be the default one of the notebook (restart the session after pinning it). A high concurrency session cannot read a relative path (Microsoft's note on notebook resources): use a standard session. |
| `Key Vault secrets can be read only inside a Fabric notebook` | The notebook ran outside Fabric. `github_token_secret` and the service principal secrets need `notebookutils`. |
| The cell stops with "The device code was not used to finish the sign-in within 15 minutes" (the last line of the Azure CLI is `AADSTS70016`, "Authorization is pending"), or `az login` stopped | Nobody finished the sign-in in time. Run the sign-in cell again (or select **Run all**), open the address, enter the code at once and complete every prompt that follows: when your account needs a multi-factor, passkey or Windows Hello prompt, it opens on the computer where you opened the page, and the sign-in waits for you there. |
| The sign-in is refused by a policy | Your tenant may block the device-code flow for this account. Use [the service principal sign-in](#signing-in-without-a-device-code), or deploy from a terminal. |
| `Node.js download` or `nodejs.org` is not reachable | Allow `nodejs.org`, or start the session from an environment that already has Node.js 20, 22 or 24 (the notebook uses it when it is there). |
| `pip install azure-cli` fails | Look at the end of the output it shows. A blocked `pypi.org` or `files.pythonhosted.org` is the usual cause; a package index mirror set in the environment is the next. Then run again: it continues from the folder it made. |
| The Azure CLI is installed but "too old" or "not working" | Remove the folder the cell names (or stop the session so that it starts empty) and run again. |
| `No space left on device`, or the session runs out of memory during `npm ci` or the Rayfin build | The session's disk or memory is too small. The first cell prints the free disk and the memory; use a larger Python runtime for the notebook. |
| The cell stops with `... did not finish within ... seconds`, or the session ends in the middle of a deployment | A notebook session has a time limit and an idle limit. Run the notebook again: every step of the scripts is safe to run again and continues where it stopped. Keep the tab open during a deployment. |
| Step 2 stops and lists Fabric capacities | More than one active capacity can be used. Set `fabric_capacity_name` to one of the names listed. The check mode finds this before step 1 starts. |
| The demo step stops and lists Fabric capacities | The capacity of the deployment could not be read, the workspace of the demo models has to be created, and no capacity is named while several are active (a Premium Per User capacity counts as one). Set `fabric_capacity_name` to the capacity of the deployment and run `do_demo_models(p)` in a new cell, or run again. A capacity that is not active is refused: the script never resumes one. |
| The summary says `Demo models: NOT built` | The deployment is complete and the app works. Only the optional demo step failed: its output, in section 6, says why. Fix that, then run `do_demo_models(p)` in a new cell of the same session, or run the notebook again. |
| The demo step says that the usage text of the script "does not mention --capacity" | The downloaded version of the demo-models script is older than the notebook expects, or its usage text could not be read. The script was run without the option, and chose the capacity itself. Use a newer `ref`. |
| The check fails on model quota | `model_capacity` is more than the free quota in `location`. The line says the free amount: use it, another `location`, or ask for more quota. |
| The app item shows a blank page with a spinner for more than a minute or two the first time you open it | Reload the page once. In the test the page stayed blank for more than three minutes after the first opening, and the app showed within 30 seconds of a reload. |
| `update-agents needs the state that step 1 recorded` | The session has no state: it is a new session. Use `mode = "deploy"`, which brings the agents, the Skills and the app up to date. |
| The scripts' own errors | They are the terminal route's errors: see [troubleshooting.md](troubleshooting.md). |

## What was tested

Tested while writing this page (2026-11-20), and what it showed:

- **The tests of the repository** (`npm test`): the notebook is valid nbformat 4 with the Fabric metadata, every cell is Python, no cell holds a secret, the committed notebook is what the generator produces, the helpers
  that cannot be tried without Fabric (versions, Node.js archive selection, Key Vault addresses, hiding of tokens, the command runner, keeping the state across a rerun) behave as intended, and every option the notebook
  passes is accepted by the parser of the script that receives it, with the effect the parameter names. The demo step is tested against a stub of the demo-models script (options passed only when they are set and the
  usage text names them, an older script that lacks `--capacity`, a script whose usage text cannot be read, a repository without the script) and against the real usage text and argument parser of `demo-models.mjs`.
- **On a Windows ARM64 computer, with Python 3.12:** all cells, run in one namespace as a kernel would, in `selftest` mode (the tools were found, not installed; the project was unpacked from a zip made like the one that GitHub's
  **Code**, **Download ZIP** makes, whose folder is named after the branch, so its version is a hash of the zip, `zip-<hash>`; every script started with `--help`; a device-code sign-in was started and stopped), and in `check` mode
  against a real subscription (the preflight and the Azure preview ran and created nothing; on 2026-11-22 the only problem it reported was that every Fabric capacity of that tenant was paused, and the preview listed the resource group,
  the Foundry account, project and model deployment, and one role assignment).
- **In Fabric:** the self-test, run as a job in a demo workspace. It passed: the tools were installed in 55 s together, the project was downloaded and unpacked in 1 s, the five scripts started, and Microsoft Entra
  issued a device code. [The Fabric self-test](#the-fabric-self-test) has the numbers.
- **In Fabric, the five steps of the README, from the zip to the app (2026-11-22, an F2 capacity, a browser driven by a test tool).** A person answered the Windows security prompt of the sign-in and clicked **Accept** on the approval
  page; the rest was done by the tool.
  - The zip was downloaded with **Code**, **Download ZIP** (7.9 MB); a workspace was created in the portal; the notebook was imported from the zip (**Import**, **Notebook**, **From this computer**); and the zip was uploaded to the
    **Built-in** folder of the **Resources** pane with **Upload files** in the menu of that folder (a dialog says that a file has to be under 100 MB, **Next** opens the file picker). It appeared as `builtin/<name>.zip`. The tool
    reached the menu with the keyboard, because its button shows only while the pointer is over the row.
  - The parameters (`mode = "check"`, `subscription_id`, `source_zip = "builtin/<name>.zip"`, `environment`, `workspace_name`) were set through Fabric's REST API, not typed into the cell: typing into the cell editor with the
    test tool was not reliable.
  - **Run all**, in the Python 3.12 session (2 vCPU, 15.6 GB): all 11 addresses answered (1.4 s), the project was found as `builtin/<name>.zip` and unpacked (629 files, 0.7 s), Node.js 24.22.3 (3.2 s), the Azure CLI 2.93.0 (50.3 s)
    and azd 1.39.1 (2.0 s) were installed, and the sign-in cell printed its code. The code was entered on Microsoft's page, the account chosen and the Windows security prompt answered: the notebook was signed in 146 s after the code
    was shown. (A first attempt, in which nobody answered that prompt, ended after 15 minutes with `AADSTS70016`, "Authorization is pending": that is why the notebook now says that the code expired and what to do.)
  - `mode = "check"` ended with "Ready to deploy" and the Azure preview, and created nothing.
  - `mode = "deploy"`, with `build_demo_models = True`: the preflight, step 1 (the Foundry account, project and model deployment, the Skills and the eight agents), then step 2 (`npm ci`, `rayfin up`, the sign-in app registration,
    the secrets and the check of the deployment): about 14 minutes in all. The check found no problem and two warnings, both expected at that point: the tenant had not approved the sign-in yet, and the app itself was not asked
    (the Azure CLI sign-in does not carry the `Item.Execute.All` permission that the app asks for).
  - **The demo step then failed, and the summary was not reached** (the two defects below). The notebook of the item was replaced by the fixed one, through Fabric's REST API, and run again in the same session: the deployment,
    which found everything in place, took about 3 minutes, the demo models 95 s (both models built on the F2 capacity, refreshed and verified, and the small report), and the summary gave the address of the app.
  - The approval address was opened and accepted by a person. Read back from Microsoft Graph, the grant was for all users and the six Power BI scopes, and the check of the rerun said that the tenant-wide approval is in place.
  - The app, opened from the link of the summary, showed **Microsoft Foundry agents ready**, `checklist-gpt-61-terra`, 8 agents; signed the account in with no consent screen; and listed its workspaces, the demo workspace and
    both models among them. **Load model** on **Aurora Retail - Generic** stored a review of it: read from the app's database, one review with the status `ready` and 180 parts of the model definition. One call to the
    `smc-native-model-reviewer` agent from a terminal, through the harness endpoint that the app uses and with the signed-in user's token, answered in 12 s (9,130 tokens in, 5 out). The first opening of the app item in the Fabric
    portal stayed blank for more than three minutes and showed the app after one reload.
  - **Two defects were found and fixed.** The demo step passed no capacity, and the demo-models script counts every active capacity, including the Premium Per User capacity that the account sees next to its Fabric capacity, so it
    stopped with "2 of the 7 capacities that this account can see are Active, so the script cannot choose": the notebook now passes the capacity that the deployment's workspace is on. And that failure ended **Run all**
    before the summary that gives the address of the app: a failed demo step is now a warning, and the summary says so.
- **In Fabric, the whole notebook in a fresh session** (the same notebook item run as a job, `mode = "selftest"`, 2026-11-22, F2). It passed, in 107 s. The project came from `builtin/<name>.zip`: the zip that had been put into
  the Resources in the first session was still there, so the Resources belong to the notebook and not to a session, which is what the instructions rest on. The tools were installed (Node.js 3.3 s, Azure CLI 50.3 s, azd 1.8 s) and
  the five scripts started. A cell that is not in the repository also did, without any sign-in, what the second script does first: `npm ci` in `rayfin-app` took 20 s, the Rayfin CLI 1.36.2 started, and `npm run build:fabric`,
  the build that `rayfin up` runs, took 21 s. The app's dependencies and its build therefore work in a notebook session, with about 17 GB of disk left. The notebook was then put back exactly as the zip has it (no test cell,
  no lakehouse, only the zip in the Resources) and run again as a job in a fresh session: it completed, in 81 s, which is how a passed self-test ends.

- **In Fabric, every mode of the notebook, then the whole app on that deployment (2026-11-22, an F32 capacity; the details and the numbers are in [the validation notes](validation.md#every-notebook-mode-and-the-whole-app-on-a-fresh-deployment-2026-11-22-f32)).** The zip was in the Files of a lakehouse (`source_zip = /lakehouse/default/Files/<name>.zip`).
  - `selftest`, run as a job in a fresh session: 96 s. `check`: the first code expired unanswered, after 15 minutes, and the notebook said so and what to do; the second was answered, 565 s after it was shown, by a person at the keyboard
    (this tenant asks for a passkey that a headless browser cannot give), and the check ended clean, with the preview of the Azure part and nothing created.
  - The first deployment of the round was made from a terminal with the same two scripts, because of that passkey. A transient failure of azd stopped it at one agent, which led to a retry in the script
    ([#36](https://github.com/aantonellims/semantic-model-checklist-rayfin-foundry/pull/36)).
  - `mode = "deploy"` **in a new session**, with `model_writes` changed from `enabled` to `disabled` and the demo models asked for: 11 minutes. Step 1 found everything by its name and added a client secret to the existing app registration; step 2
    used the workspace of that name, **updated the same app item** with `rayfin up`, left the sign-in app and the tenant approval as they were, and set the seven secrets (`MODEL_WRITES` now `disabled`); the demo models were updated in place
    (the same item ids), refreshed and checked in 49 s. It also lowered the model deployment from 600 to 507: the preflight had taken the deployment for a new one. That is fixed
    ([#37](https://github.com/aantonellims/semantic-model-checklist-rayfin-foundry/pull/37)): without the local record the preflight looks for the deployment in Azure and keeps its capacity.
  - `mode = "update-agents"` in the same session: the eight agents were reported unchanged and not published again, and `scripts/smoke.mjs` (in a cell that is not in the repository) ended with exit code 0 and its one expected warning.
    A deployment from a zip of another version in that session carried the state over and updated the app in place.
  - **The removal from the notebook**: in the session that had deployed, a cell with `node scripts/teardown.mjs --environment smcfull --yes --delete-workspace`, after one without `--yes` that only printed the plan. It deleted the app, the Azure resource group
    and, with it, the soft-deleted Foundry account (purged), the two app registrations and the local record; a check from outside found nothing of the environment left (no resource group, no soft-deleted account, no app registration or service principal).
    It kept the workspace, because the deployment had not created it (the rerun found it by its name); the workspace was deleted by hand.
  - The app, on that deployment, page by page: **Review** (8 of 8 steps, 61 of 61 checks), **Evaluate** (17 of 17 steps, 89 % on 25 questions), **Improve** with its apply (18 of 18 steps, 11 files changed and read back from Fabric, and the exported ZIP applied
    with its own kit), **Evaluate** again on the improved model, the **final approval** in the Fabric portal (23 of 23 steps once the journey's own step was fixed, [#38](https://github.com/aantonellims/semantic-model-checklist-rayfin-foundry/pull/38)), and the AI ready model's Review and Evaluate
    (20 of 20 steps, 100 %). Evaluate fell to 60 % on the improved model, which was an effect in the app, not in the deployment, and is fixed ([#39](https://github.com/aantonellims/semantic-model-checklist-rayfin-foundry/pull/39)): the same questions scored 89 % again.

**Not tested**, and why:

- A **download from GitHub in the notebook**: the repository is private. The zip routes were tried instead: the Resources of the notebook (the earlier round) and the Files of a lakehouse (this one).
- The **service principal sign-in**, and a **GitHub token read from Azure Key Vault** (`github_token_secret`): no Key Vault was available. The self-test downloaded the private repository through `source_zip` instead.
- A **first deployment from the notebook** was not repeated in this round (the first deployment of the round came from a terminal, for the passkey); the earlier round made one from the notebook, in about 14 minutes on an F2 capacity.
- The tool installation on **macOS or Windows**: the notebook installs tools on Linux only, the system of Fabric notebooks. On another system it uses the tools it finds.

## The Fabric self-test

The generated notebook was imported as a notebook item into a demo workspace on an F64 capacity and run as a job (`POST .../jobs/instances?jobType=RunNotebook`) with `mode = "selftest"`. The repository is
private, so the job was given `source_zip`: the short-lived address that GitHub's API redirects an authorised request to (it expires within minutes). The download was therefore the real one, from GitHub, of
the real repository, without a token in the notebook.

The final run, on 2026-11-20, completed. The job took 87 s from start to end, of which about 28 s were the Python session starting and the run ending; the steps of the notebook took 59 s:

| | What the run found |
|---|---|
| Runtime | The Fabric Python runtime (the job's Livy session says `jupyter1.0`; no Spark): Python 3.12.12, Linux x86_64, 2 vCPU, 15.6 GB of memory. `/tmp`, where the notebook works, is a disk (overlay) with 20 GB free, not memory, and programs can run from it. |
| Network | All 11 addresses of the first cell answered, in 1.3 s. |
| Project | Unpacked from the zip of GitHub: commit 8db1664, 5.3 MB zip, 567 files, 11.2 MB unpacked, 0.9 s. |
| Node.js | Not in the runtime. v24.22.3 downloaded from nodejs.org and checked against its checksum: 3.3 s. |
| Azure CLI | Not in the runtime. 2.93.0 installed with pip into a virtual environment: 49.8 s. |
| azd | Not in the runtime. 1.39.1 downloaded: 1.7 s. |
| Scripts | `--help` of `preflight`, `provision`, `deploy-rayfin`, `deploy-agents` and `deploy` all ended with exit code 0 (0.2 s in all). |
| Sign-in | A device-code sign-in was started and stopped: Microsoft Entra issued a code, 0.3 s. |

What the run showed about reading a result back from a job, which is why the self-test ends the way it does:

- The failure message of a notebook job in the Python runtime is generic: `System_Cancelled_Session_Statements_Failed`, "System cancelled the Spark session due to statement execution failures". It does not carry
  the text of the error, so a self-test that raises an error cannot hand its report back in `failureReason.message`.
- Microsoft documents an `exitValue` in the job instance for a notebook that ends with `notebookutils.notebook.exit(...)`. The run did end that way and the job completed, but the job instance had no
  `exitValue`.
- What a job does give is its status. The self-test therefore lets the way it ends be the verdict: a pass ends the run (the job completes), a problem raises an error (the job fails). The report itself is in the
  output of the run, which you see in the notebook, or in the snapshot of the run in the Monitoring hub.
- To read the report back for this test, the test harness put one extra cell first in the notebook item that was run. The cell is not in the repository; it copies what the notebook prints and how it ends into a
  cell at the end of that notebook item, which the harness then read. The other cells are those of the committed notebook.

Not shown by this run: an install on a machine that is slower than the test's, and a runtime where `/tmp` is small. The first cell prints the free disk and the memory so that a failure there is recognised.

The notebook was changed after this run: the demo step now passes `--capacity` and `--workspace-name` to the demo-models script, and there is a new parameter, `demo_workspace_name`. The self-test ends before that step, so the
demo step is covered by the tests described above and, since 2026-11-22, by a real run in Fabric. The self-test was run again in Fabric on 2026-11-22, in a fresh session of an F2 capacity ([What was tested](#what-was-tested)).

## Building the notebook

The notebook is generated, so that a change is readable in a review. The source is [`deploy/notebook/deploy.cells.py`](../deploy/notebook/deploy.cells.py), Python in the "percent" format (`# %%` starts a code cell,
`# %% [markdown]` a text cell, `# %% tags=["parameters"]` the parameters cell), and [`scripts/build-deploy-notebook.mjs`](../scripts/build-deploy-notebook.mjs) turns it into the notebook:

```powershell
node scripts/build-deploy-notebook.mjs            # writes deploy/Deploy_Semantic_Model_Checklist.ipynb
node scripts/build-deploy-notebook.mjs --check    # changes nothing; fails when the committed notebook is not what the source produces
```

Edit the source, build, and commit both. `npm test` runs the same check. A code cell either only defines things (imports, constants, functions) or only does things; the tests import the first kind.
