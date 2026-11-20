Improves the semantic model **{{MODEL_NAME}}**: {{CHANGE_SUMMARY}}.

> **Opening this pull request does not change the live model.** The model changes only after this pull request is merged and the pipeline of this repository has run and been approved.

## What changes

{{CHANGES_TABLE}}

{{REVIEW_SECTION}}## Files

{{FILES_LIST}}

{{SKIPPED_SECTION}}## How this was checked

- The Semantic Model Checklist app proposed every change on a copy of the model taken on {{CREATED_AT}}, and sorted each changed line by risk: **safe** (descriptions, formats, visibility), **needs review** (DAX, names, relationships) or **blocked** (data sources, security roles, whole files). Blocked changes are never put in a bundle.
- Before it writes anything, the pipeline compares the live model with the one these changes were prepared on (fingerprint `{{BASE_FINGERPRINT}}`) and stops if somebody has changed it since.
- The pipeline saves a backup of the live model, applies the changes, reads the model back and compares it with this folder. If the comparison fails, it puts the backup back.

## Before you merge

- [ ] I read the changes above, and the ones that need review in particular.
- [ ] I know which reports use the names that change. The lists above cover only the reports of the model's workspace that the app could read; the lineage view of the workspace shows the others.
- [ ] The pipeline is set up as `.smc/README.md` describes: variables, service principal, and an approval for the deployment environment.
- [ ] The people who use this model know which names or numbers may change.

## How to restore

The model as it was is kept in Git: in the first commit of this pull request, or already on the base branch when the repository held it. To go back, run the **Apply semantic model** workflow with the mode `restore` and `ref` set to the commit that holds the version you want, or run `node .smc/model-ci.mjs restore --workspace <workspace id> --folder <model folder>` on your computer. The pipeline also keeps a backup of the live model with every run, for 90 days.

A backup holds the model definition only. It does not hold the data, the permissions, the members of security roles or the refresh schedule.
