# Acceptance checklist: the UI steps left from the 1.0.0 acceptance

The release acceptance of 1.0.0 ran in the deployed app, in Edge, on the copy **Sample Sales QA (acceptance)** of the workspace
**SMC Scratch AI** ([Validation](validation.md)). The Windows session of the machine that drove it locked before the last steps, so these are
left for a person at the screen. They take under 30 minutes, most of it waiting. Work only on that copy, never on an original model.

**Before you start.** Resume the Fabric capacity of the two workspaces in the Azure portal (in the maintainers' lab it is suspended after each
acceptance and every night), sign in to Fabric in Edge, and open the app: workspace **SMC Checklist Feature AI** > **semantic-model-checklist-foundry**.

## 1. The version line

1. In the app's ribbon (top right), select **Refresh**.
2. In the banner, the card *Microsoft Foundry agents ready* ends with **Version** and seven characters.

Expected: the first seven characters of the last commit of `main` (`git log -1 --format=%h origin/main`), the commit tagged `v1.0.0`.

## 2. The score with the evaluation

1. Select **Resume last review** (the review of **Sample Sales QA (acceptance)** started on 6 December 2026).
2. On the **Review** tab, read the card **Copilot readiness**.

Expected: *Can be enabled, with caveats* or better; the score is now **of 100** (the checks gave 49.6 of 50, and the two evaluations of
6 December read 100 % on 25 questions); the row **Evaluation** shows its points. Note the score.

## 3. Final approval

1. On the **Review** tab, section **Final approval – Copilot readiness**, select **Open model settings** (a new tab opens the model's settings).
2. Expand **Q&A and Copilot** (it can read *Copilot*): turn on **Approved for Copilot**, then **Apply**.
3. Expand **Copilot and Microsoft's MCP tools** (it can read *Model Context Protocol*): turn it on, then **Apply**.
4. Back in the app, select **I enabled this setting** under each of the two settings.
5. Read the notes under *Worth knowing before you approve*.
6. On the **Review** tab, select **Run section** on **Verified Answers**.

Expected: each setting says who confirmed it and when; the notes say that nothing stops the approval and name the open caveats (the warning of
`i37` on the example query, the synonyms of `i10`). The Verified Answers checks either give verdicts (Power BI exported the answers) or say
*could not be assessed in this run* (Power BI refused the export): never a verdict about answers that could not be read.

## 4. The full report

1. On the **Review** tab, select **Open full report**, then **Download Markdown** and **Download HTML**.
2. Open both files.

Expected: the same verdict, score, counts (pass, warn, fail, not applicable), category points and findings as the pages, and the two settings
of step 3 as confirmed.

## 5. An earlier review

1. Select **Change model**, choose **SMC Scratch AI** > **Sample Sales QA (acceptance)**; in the list of earlier reviews of the model, select
   **Resume** next to one that is not the newest (for example the one of 16:30 UTC).

Expected: it shows its own findings and score (not those of the newest review), its Improve page marks its proposals out of date, and nothing
can be applied from it to the model as it is now. Return to the newest review (**Resume last review**).

## 6. Restore the first backup, then turn the settings off

1. On the **Improve** tab, section **Backups**, on the row marked **First backup** (6 December 2026, 19:12 UTC, version `20b981d278db`),
   select **Restore this backup**, type the model's name, and confirm.
2. In the model's settings, turn **Approved for Copilot** off and **Apply**; turn **Copilot and Microsoft's MCP tools** off and **Apply**.

Expected: the change log says *Restored the backup … Checks affected: …*; the Review page counts fewer than 61 checks assessed and offers
**Resume remaining checks** (every check run since the backup is out of date). The app reads the model back and compares every file with the
backup; the copy is then the cleaned demo copy again (no Prep data for AI: the file `cultures/en-US.tmdl` is gone), ready for the next
demonstration.

When you are done, suspend the capacity again.
