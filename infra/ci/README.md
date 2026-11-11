# Pipeline kit for semantic models

This kit lets your own pipeline apply a change that the Semantic Model Checklist app prepared for a Fabric semantic model. The app itself stays read-only: it hands you a pull request, and this kit does the writing, with its own identity, an approval, a backup, a check before and a check after.

Everything the kit does is also available on your own computer, with the same tool: `node .smc/model-ci.mjs` (Node.js 20 or newer, nothing to install).

- [What the kit does, and what it never does](#what-the-kit-does-and-what-it-never-does)
- [How a change flows](#how-a-change-flows)
- [Set-up on GitHub](#set-up-on-github)
- [Set-up on Azure DevOps](#set-up-on-azure-devops)
- [Day to day: verify, apply, restore](#day-to-day-verify-apply-restore)
- [The tool and its options](#the-tool-and-its-options)
- [What is not covered](#what-is-not-covered)
- [Troubleshooting](#troubleshooting)

## What the kit does, and what it never does

| It does | It never |
|---|---|
| Changes **one** semantic model per run, in **one** workspace that you name in a repository variable. | Creates a model, a report or any other item. |
| Looks the model up by its id, or by its exact name, and stops when there is none or more than one with that name. | Deletes a model. Applying a folder that lacks a file the live model has is refused, so a folder that is out of date cannot wipe settings (for example the AI settings of Copilot). |
| Saves a backup of the live model before it writes, reads the backup back from disk, and stops when it cannot. | Takes the target workspace from the pull request: it comes only from the repository variable. |
| Checks that the live model is still the one the change was prepared on (a fingerprint), and stops when it is not. | Stores a secret: the pipeline signs in with OpenID Connect (workload identity federation), so there is no password or key to leak. |
| Writes the model, reads it back and compares it with the folder. If the comparison fails it puts the backup back and compares again. | Prints a token, or puts one on a command line. |
| Waits for an approval before anything reaches Fabric (a GitHub environment, or an Azure DevOps environment). | Runs on a pull request, or on a branch other than the default one, with write access. |

## How a change flows

1. In the app, you choose the changes (the **Improve** page) and download the bundle, a ZIP.
2. You run `apply-bundle.ps1` (or `apply-bundle.sh`) from the bundle. It creates a branch in your repository with up to three commits: **Baseline** (the model as it was), **the changes**, and, the first time, **the pipeline kit** (this folder and the workflow). It pushes the branch and opens a pull request.
3. People review the pull request. The description lists every change, its route and its risk.
4. When the pull request is merged into the default branch, the workflow **Apply semantic model** starts. It waits for the approval of the environment.
5. After the approval it backs up the live model (kept as a run artifact for 90 days), checks the fingerprint, applies the folder, reads the model back and compares it. The summary of the run shows each step.
6. To go back, run the same workflow with the mode `restore` and an older commit. See [Day to day](#day-to-day-verify-apply-restore).

A team that already has its own Fabric CI/CD does not need this kit: the pull request is all it needs.

## Set-up on GitHub

You need: a Fabric workspace on a capacity (Fabric or Premium), admin rights to create an app registration in Microsoft Entra ID, a Fabric administrator for one tenant setting, and admin rights on the repository. **Use a private repository:** the backups hold model definitions (measures, queries, names of sources), and run artifacts of a public repository can be downloaded by everyone.

### 1. A service principal that can sign in from GitHub without a secret

Replace `OWNER/REPO` with your repository. The environment name `fabric` is the default. If you use another one, set the repository variable `SMC_ENVIRONMENT` and use that name in the subject.

```bash
az login
APP_ID=$(az ad app create --display-name "smc-semantic-model-pipeline" --query appId -o tsv)
az ad sp create --id "$APP_ID"
cat > credential.json <<'EOF'
{
  "name": "github-environment-fabric",
  "issuer": "https://token.actions.githubusercontent.com",
  "subject": "repo:OWNER/REPO:environment:fabric",
  "audiences": ["api://AzureADTokenExchange"]
}
EOF
az ad app federated-credential create --id "$APP_ID" --parameters credential.json
echo "AZURE_CLIENT_ID=$APP_ID"
az account show --query tenantId -o tsv   # AZURE_TENANT_ID
```

The principal needs **no role on any Azure subscription**. The subject `repo:OWNER/REPO:environment:fabric` means that only a run that went through the environment `fabric` can sign in: that is how the approval protects Fabric. Delete `credential.json` afterwards.

### 2. The tenant setting

A Fabric administrator opens **Admin portal > Tenant settings > Developer settings** and turns on **Service principals can use Fabric APIs**, for a security group that holds the principal (not for the whole organisation).

### 3. Access to one workspace

In the workspace, **Manage access > Add people or groups**, add the principal (search for `smc-semantic-model-pipeline`, or add the security group) with the role **Contributor**. Give it no access to any other workspace: this is what limits the blast radius of the pipeline.

### 4. Repository variables

**Settings > Secrets and variables > Actions > Variables** (variables, not secrets):

| Variable | Value |
|---|---|
| `AZURE_CLIENT_ID` | The application (client) id printed above. |
| `AZURE_TENANT_ID` | Your Microsoft Entra tenant id. |
| `FABRIC_WORKSPACE_ID` | The id of the workspace (in its URL: `.../groups/<id>/...`). The only target of the pipeline. |
| `FABRIC_MODEL_ID` | Optional. The id of the semantic model (in its URL). When set, no other model can be changed, whatever the folder says. |
| `SMC_ENVIRONMENT` | Optional. The environment name, if it is not `fabric`. |

### 5. The environment with the approval

**Settings > Environments > New environment**, named `fabric` (create it *before* the first run: GitHub creates a missing environment without any protection):

- **Required reviewers**: the people who may let a change reach the live model (not only the author of the change).
- **Deployment branches and tags**: *Selected branches*, only your default branch.
- Optionally **Wait timer** and **Prevent self-review**.

### 6. Branch protection for the default branch

**Settings > Branches > Add rule** (or a ruleset) for the default branch: require a pull request with at least one approval, require review from code owners, and do not allow bypassing. Add a `CODEOWNERS` file so that `**/*.SemanticModel/**` and `.smc/**` and `.github/workflows/**` need review by the people who own the model. Anyone who can change the workflow, or `.smc`, can change what the pipeline does.

### 7. Install the workflow

The pull request that `apply-bundle` prepares contains the workflow as `.github/workflows/apply-semantic-model.yml` (a copy of `.smc/github/apply-semantic-model.yml`) when the repository is on GitHub. If you set up by hand, copy that file. The actions are pinned by major version (`actions/checkout@v4`, `actions/setup-node@v4`, `actions/upload-artifact@v4`, `azure/login@v2`); for the highest assurance, pin them by commit SHA and let Dependabot update them.

### 8. The first run: verify

Before the first merge, run the workflow by hand: **Actions > Apply semantic model > Run workflow**, mode `verify`. It signs in, reads the live model and compares it with the folder in the repository. A first `verify` shows that the identity, the tenant setting and the workspace access all work, and it changes nothing.

## Set-up on Azure DevOps

The file `.smc/azure-pipelines/apply-semantic-model.yml` does the same with Azure Pipelines. Copy it to your repository (for example `azure-pipelines/apply-semantic-model.yml`), then:

1. **Service connection**: *Project settings > Service connections > New > Azure Resource Manager > Workload identity federation*. Create it for the service principal of step 1 above (the wizard may ask for a subscription: choose any, the principal needs no role on it). Note its name.
2. **Variables** of the pipeline (plain variables): `SMC_SERVICE_CONNECTION` (the name of the service connection), `FABRIC_WORKSPACE_ID`, and optionally `FABRIC_MODEL_ID`.
3. **Environment**: *Pipelines > Environments > New*, named `fabric`, then *Approvals and checks > Approvals* with the people who may let a change reach the live model. Restrict the environment to the pipeline, and in the service connection allow only this pipeline.
4. **Pipeline**: *Pipelines > New pipeline > Azure Repos Git > Existing Azure Pipelines YAML file*.
5. **Branch policy** on the default branch: require a pull request, a reviewer, and a successful build when you have one.
6. The default branch is `main` in the trigger and in `smcDefaultBranch`: change both if yours differs. Set the retention of runs to 90 days (*Project settings > Settings*) if you want the backups kept as long as on GitHub.

Treat the Azure Pipelines template as a starting point: run it first in the mode `verify`.

## Day to day: verify, apply, restore

**Apply** happens when a pull request that changes a `*.SemanticModel` folder is merged into the default branch. The run waits for the approval, then applies. Exactly one model folder may change per run; if a push changes two, the run stops before anything is read from Fabric, and you start it by hand with the folder named.

**Verify** (by hand: *Run workflow*, mode `verify`) compares the live model with the repository. It is the way to find out that somebody changed the model in the service after the last pipeline run (the run fails with exit code 2 and tells you). Put it on a schedule if you like: add a `schedule:` trigger to the workflow.

**Restore** (by hand: mode `restore`, `ref` = the commit, tag or branch that holds the version to put back, for example the **Baseline** commit of a pull request) puts the live model back to the content of that folder. It backs up the current state first (as `before-restore`), writes, reads back and requires the model to be identical to the folder. A restore removes files that the live model has and the old folder does not have: that is what going back means. Check the diff of the two commits first.

**From a backup artifact**, on your computer: download the artifact of the run, unzip it, and run

```bash
az login
node .smc/model-ci.mjs restore --workspace <workspace id> --folder <unzipped>/<timestamp>-before-apply/<Model>.SemanticModel
```

Each backup is a folder `<timestamp>-<reason>` with the model folder (`<Name>.SemanticModel`, the layout of Power BI Desktop projects and of Fabric Git integration) and a `manifest.json` that lists every file with its SHA-256. The tool checks the manifest before it restores from such a folder. Next to the backup folders it keeps one small file for each apply or restore, `<timestamp>-apply-operation.json` or `<timestamp>-restore-operation.json`, with the steps and messages of that run (no model content).

## The tool and its options

```text
node .smc/model-ci.mjs <command> [options]

  backup    Save the live model as a folder (a backup) and a manifest.
  verify    Compare the live model with a folder, or with a fingerprint. Exit code 2 when they differ.
  apply     Make the live model equal to a folder: backup, check, write, read back, compare, roll back on failure.
  restore   Put the live model back to the content of a folder (a backup, or an older version from Git).
  detect    Find the one model folder a run is about (the pipeline templates use it).

Options
  --workspace <id>          The Fabric workspace, a GUID. Required, except for detect.
  --model <id|name>         The semantic model: its id, or its exact name. A name must match exactly one model.
                            Optional when the folder has a .platform file (its displayName is used). A model is never created.
  --folder <dir>            A model folder (<Name>.SemanticModel). For detect: the folder the request names.
  --backup-dir <dir>        Where backups are saved. Default: ./smc-backups.   (--out is the same option)
  --base-fingerprint <hex>  apply, verify: the fingerprint of the model the change was prepared on.
  --change-set <file>       apply: a change-set.json; its base fingerprint is used when the folder is the proposed model of that change set.
  --dry-run                 apply, restore: read and report; nothing is written, nothing is saved.
  --source <dir>            detect: the checkout to look in. Default: .
  --from <sha> --to <sha>   detect: the commits a push changed.
  --json                    Print one JSON object instead of the report (progress goes to stderr).
  --help                    Print this text.
```

**Exit codes:** `0` done (or nothing to do), `1` failure (including a failed run that was rolled back), `2` the live model differs from what was expected: `verify` found a difference, or `apply` refused because the model changed since the change set was prepared.

**Token:** the tool uses the environment variable `FABRIC_TOKEN` when it is set, and otherwise asks the Azure CLI (`az account get-access-token --resource https://api.fabric.microsoft.com`). The token is never printed and never put on a command line. On your computer, `az login` is enough.

**Files that are not part of the model** are left out when a folder is read and are never sent to Fabric or removed from a folder: `.gitignore`, `.gitattributes`, `.pbi/localSettings.json`, `.pbi/cache.abf`, `.DS_Store`, `Thumbs.db` and `desktop.ini`. Links (symbolic links, junctions) inside a model folder are refused.

## What is not covered

- **Data.** The tool replaces the definition of the model. It does not refresh it, copy data, or change partitions' data. A change set from the app never contains partition or source changes (they are blocked), but the pipeline applies whatever is in the folder you merge: review the pull request.
- **Permissions and security.** Workspace and item permissions, **members of security roles**, sensitivity labels, endorsement and the **refresh schedule** are not part of the definition and are neither backed up nor restored. After the first run on a model that uses row-level security, check that the role members are unchanged.
- **Reports and other items** that use the model: a rename of a table, column or measure can break them. The app marks renames and DAX changes as needing review for this reason.
- **A workspace connected to Git.** When the workspace is connected to Git, a change applied by the pipeline makes the workspace differ from its branch: sync the branch afterwards (or use the Fabric Git integration instead of this kit, which is Way 2 in the guide of the bundle).
- **Line endings on your own computer.** Fabric stores TMDL with LF. A Windows checkout can have CRLF (the Git setting `core.autocrlf`): the tool then sends CRLF, Fabric rewrites it, and the check after the write accepts that difference. The check against changes made since the change was prepared is skipped in that case, because the folder is no longer byte for byte the proposal (the tool says so). The pipeline runs on Linux and is not affected; on your computer, check the model folder out with LF.
- **More than one model per run**, other item types than semantic models, and workspaces other than the one in the variable.

## Troubleshooting

| What you see | Why, and what to do |
|---|---|
| `Set the repository variable ...` | A variable is missing or is not a GUID. Set it as in [Repository variables](#4-repository-variables). |
| The run waits and nothing happens | The environment waits for an approval. Open the run and review the deployment. |
| `AADSTS700213` or `No matching federated identity record found` when signing in | The subject of the federated credential does not match. It must be `repo:OWNER/REPO:environment:fabric` (or your environment name), exactly, with the right case. |
| `AADSTS700016` or `Application ... was not found` | `AZURE_CLIENT_ID` or `AZURE_TENANT_ID` is wrong. |
| The tool says it could not get a token | In a pipeline: the sign-in step did not run or failed. On your computer: run `az login`, or set `FABRIC_TOKEN`. |
| `401` or "did not accept" from Fabric | The token has expired or is for another resource. Sign in again. |
| `403` or "Read and Write permission are needed" | The principal is not a Contributor of the workspace, or **Service principals can use Fabric APIs** is off for its group. Check steps 2 and 3. |
| `404` or "was not found" | `FABRIC_WORKSPACE_ID` or `FABRIC_MODEL_ID` is wrong, or the principal cannot see the workspace. |
| `429` or "try again" | Fabric is limiting the calls. The tool waits for the time Fabric asks for. Run it again later. |
| "More than one model folder" | The push changed two models. Run the workflow by hand with `model_folder` set. |
| "No semantic model named ..." or "More than one semantic model is named ..." | The name in `.platform` is not the name of exactly one model in the workspace. Set `FABRIC_MODEL_ID`, or fix `displayName` in `.platform`. |
| "The folder says the model is called ..." | The model was renamed after the folder was exported. Update `displayName` in the folder's `.platform` file. |
| "The model changed since the proposal was made" (exit code 2) | Somebody changed the live model after the bundle was prepared. Nothing was written. Export the changes again from the app, or run `verify` to see what is different. |
| "The folder is missing N files that the live model has" | The folder is older than the live model (for example the AI settings of Copilot were added in the service). Nothing was written. Export the model again into the folder, or add the files. The tool does not remove parts of a model when it applies. |
| "... so the model was rolled back" (for a restore: "... returned to the state it had before") | The model did not read back as expected, so the backup was put back and compared. Nothing is lost. Read the message of the run for what differed, and check the backup artifact. |
| "The model could not be restored automatically" | The change did not read back as expected, and putting the backup back did not work either, so the model may be partly changed. The message names the backup folder: run `restore` with it (`--folder`), then `verify`. Do not run `apply` again before that. |
| "The update did not finish in time" | Fabric is still working on it. Do not run anything else yet: check the model in Fabric, then run `verify`. |
| `ERR_MODULE_NOT_FOUND` | The files of `.smc` are not together. Keep `model-ci.mjs`, `definition-apply.mjs` and `fingerprint.mjs` in the same folder. |

If a run fails after it saved a backup, the backup is in the artifact of the run (`semantic-model-backup-...`) and on the runner's `backups` folder. Nothing in this kit deletes a backup.
