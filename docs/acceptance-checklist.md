# Acceptance checklist: reset and re-check the demo copy

**Done.** These six steps were the part of the release acceptance of 1.0.0 that needed a person at the screen. They all passed in the deployed
app on 7 December 2026, in Edge, with a person at the machine, and the one defect they found was fixed in 1.0.1 ([Validation](validation.md#the-acceptance-completed-with-a-person-at-the-machine-and-v101-2026-12-07-prs-73-and-74)).

The page stays as the script to **re-check** the demo copy on a new version and to **reset** it after a demonstration. It takes about
30 minutes, most of it waiting. Work only on the copy **Sample Sales QA (acceptance)** of the workspace **SMC Scratch AI**, never on an
original model.

**Before you start.** Resume the Fabric capacity of the two workspaces in the Azure portal (in the maintainers' lab it is suspended after each
acceptance and every night), sign in to Fabric in Edge, and open the app: workspace **SMC Checklist Feature AI** > **semantic-model-checklist-foundry**.

## 1. The version line

1. In the app's ribbon (top right), select **Refresh**.
2. In the banner, the card *Microsoft Foundry agents ready* ends with **Version** and seven characters.

Expected: the first seven characters of the last commit of `main` (`git log -1 --format=%h origin/main`), the commit of the latest release tag.

## 2. The score with the evaluation

1. Select **Resume last review** (the review of **Sample Sales QA (acceptance)**).
2. On the **Review** tab, read the card **Copilot readiness**.

Expected, after a demonstration that went through Improve, Prep data for AI and Evaluate: *Ready to enable*, **99.6 of 100** (the checks give
49.6 of 50 and the evaluation, 100 % on the 25 questions, 50 of 50); the row **Evaluation** shows its points; the card lists what each check gained
since the review was first complete. On a copy that was just reset (step 6), the card says *Finish the review* instead: select **Resume remaining
checks** first. The review of 6 December found then what a demonstration starts from: a failing showstopper (`i57`) holding the score at 39 of 50.

## 3. Final approval

1. On the **Review** tab, section **Final approval – Copilot readiness**, select **Open model settings** (a new tab opens the model's settings).
2. Expand **Approved for Copilot**: tick **Approved for Copilot**, then **Apply**.
3. Expand **Explore and AI access**: tick **Copilot and Microsoft's MCP tools** (leave **Explore** as it is), then **Apply**. If it is already
   ticked, leave it.
4. Back in the app, select **I enabled this setting** under each of the two settings, then **Confirm**.
5. Read the notes of the panel.
6. On the **Review** tab, select **Run section** on **Verified Answers**.

Expected: each setting says who confirmed it and when (*Confirmed manually by …*). When nothing is left to warn about, the panel says *Every check
has a result and no showstopper fails* with the readiness and the evaluation; otherwise it lists what is worth knowing before you approve. The
Verified Answers checks either give verdicts (Power BI exported the answers) or say *could not be assessed in this run* (Power BI refused the
export, as on 7 December): never a verdict about answers that could not be read.

## 4. The full report

1. On the **Review** tab, select **Open full report**, then **Download Markdown** and **Download HTML**.
2. Open both files.

Expected: the same verdict, score, counts (pass, warn, fail, not applicable), category points and findings as the pages, and the two settings
of step 3 as confirmed.

## 5. Another review

The app keeps one review per model, its newest ([Getting started](getting-started.md)).

1. Reload the app (**Refresh** in the ribbon). The start page offers **Resume last review** and, under **Reviews of other models**, the newest
   review of each other model.
2. Select **Resume** next to another model, for example *Sample Sales*. Read it; apply nothing (it is an original model).
3. Reload the app again and select **Resume last review**.

Expected: the other review shows its own model, findings, score, proposals, backups and change log. **Last review** is still the acceptance copy,
and it comes back as it was: its score, its two confirmations, its backups and its change log.

## 6. Reset: restore the first backup, then turn the settings off

1. On the **Improve** tab, section **Backups**, on the row marked **First backup** (6 December 2026, 19:12 UTC, version `20b981d278db`),
   select **Restore this backup**, type the model's name, and confirm.
2. In the model's settings, untick **Approved for Copilot** and **Apply**; untick **Copilot and Microsoft's MCP tools** and **Apply**.

Expected: the steps of the restore end with *The model was restored from the backup and checked*, a backup of the state before the restore is
added, and the change log says *Restored the backup … Checks affected: …*. The Review page counts fewer than 61 checks assessed (3 on 7 December:
the checks that ran before the backup keep their result) and offers **Resume remaining checks**: every check run since the backup is out of date.
The card says the score is provisional and lists none of those checks as a loss, and Evaluate is out of date. The app reads the model back and
compares every file with the backup; the copy is then the cleaned demo copy again (12 files, no Prep data for AI: the file `cultures/en-US.tmdl`
is gone). The approval panel still shows the two confirmations of step 3, since the app cannot read the settings back ([Known issues](known-issues.md)).

When you are done, suspend the capacity again.