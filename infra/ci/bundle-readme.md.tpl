# Changes for the semantic model "{{MODEL_NAME}}"

Prepared on {{CREATED_DATE}} by the Semantic Model Checklist app: {{CHANGE_SUMMARY}}, in {{FILE_COUNT}} files.

> **This ZIP does not change your model.** The live model changes only when you apply the changes, and every way of applying them takes a backup first.

## What is in this ZIP

| Path | What it is |
|---|---|
| `PR-BODY.md` | The text for the pull request: what changes, why, how risky, how to go back. |
| `COMMIT-MESSAGE.txt` | The message of the commit with the changes. Its first line is also the title of the pull request. |
| `change-set.json` | The change set in machine-readable form. It holds the fingerprint of the model the changes were prepared on, so the pipeline can tell whether the model has changed since. |
| `patch/changes.patch` | The same changes as a unified diff, with paths relative to the model folder. |
| `proposed/{{FOLDER}}/` | The whole model folder as it should be after the changes. |
| `baseline/{{FOLDER}}/` | The whole model folder as it was when the changes were prepared. This is your backup. |
| `apply-bundle.ps1`, `apply-bundle.sh` | Put the changes on a new branch of your repository and open a pull request (PowerShell; bash for macOS, Linux and Git Bash). |
| `.smc/` | The pipeline kit: the tool that applies a change to Fabric, and templates for GitHub Actions and Azure Pipelines. Start with `.smc/README.md`. |

## Way 1: pull request and pipeline (recommended)

The pull request shows every change to your colleagues, and a pipeline with its own identity and an approval step applies it. The app itself never writes to your model.

1. Clone the repository that holds the model, or will hold it. Make sure its working tree is clean.
2. Look at what the script would do. This changes nothing:
   - PowerShell: `./apply-bundle.ps1 -Repo C:\src\my-models -DryRun`
   - bash: `./apply-bundle.sh --repo ~/src/my-models --dry-run`
3. Run it again without `-DryRun` (`--dry-run`). It creates a branch with up to three commits (the baseline, the changes, the pipeline kit), pushes it and opens a pull request with `gh`. Add `-NoPr` (`--no-pr`) when you do not use GitHub: it stops after the push, and you open the pull request yourself with `PR-BODY.md` as its description.
   - `-ModelFolder` (`--model-folder`) says where the model folder is when it is not at the top of the repository, for example `models/{{FOLDER}}`.
   - `-Branch` (`--branch`) and `-Base` (`--base`) choose the name of the new branch and the branch it starts from.
4. Set up the pipeline once (`.smc/README.md`: service principal, variables, approval), review the pull request and merge it. The pipeline backs up the live model, checks that it has not changed since these changes were prepared, applies the changes, reads the model back and compares it.

The script never deletes anything outside the model folder, never pushes with force and never touches another branch.

If Windows refuses to run the PowerShell script because it is not digitally signed, unblock it once: `Unblock-File ./apply-bundle.ps1`.

## Way 2: Fabric Git integration

If the workspace is connected to a Git repository: commit the workspace to Git first, so that the baseline is in the history. Then copy the contents of `proposed/{{FOLDER}}` over the model folder in your repository, commit on a branch, open a pull request, merge it, and choose **Update from Git** in the workspace.

## Way 3: by hand

Make the changes listed in `PR-BODY.md` yourself, in Tabular Editor or in the model view of the Power BI service. Or, in your repository, apply the patch: `git apply --directory "<model folder>" patch/changes.patch`. Make a copy of the model first, for example with `node .smc/model-ci.mjs backup --workspace <workspace id> --model <model name> --out backups`.

## Going back

- **Pipeline:** run the **Apply semantic model** workflow with the mode `restore` and `ref` set to the commit that holds the version you want, for example the baseline commit of the pull request.
- **Your computer:** `node .smc/model-ci.mjs restore --workspace <workspace id> --folder baseline/{{FOLDER}}` (sign in first with `az login`).
- **Fabric Git integration:** revert the commit in Git, then choose **Update from Git**.

A backup holds the model definition only. It does not hold the data, the permissions, the members of security roles, the refresh schedule or the reports that use the model.

## Facts about this bundle

- Model: {{MODEL_NAME}}
- Prepared: {{CREATED_AT}}
- Fingerprint of the model before the changes: `{{BASE_FINGERPRINT}}`
- Fingerprint of the model after the changes: `{{PROPOSED_FINGERPRINT}}`
