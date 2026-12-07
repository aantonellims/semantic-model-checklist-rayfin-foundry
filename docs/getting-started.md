# Getting started: your first review, step by step

This guide takes you through a first review of one semantic model, in the order the app works in: from loading the model to turning Copilot on and
asking it questions. Each step says what to select, what you see and what you decide. Allow an hour or two for a first model: the agents do most of the
work, and your part is to read and decide. The app never changes your model unless you apply a change yourself and confirm it.

[Using the app](usage.md) describes every page in detail, and [Copilot readiness](readiness.md) explains the score. To install the app in your tenant,
see [Deploy it in your tenant](../README.md#deploy-it-in-your-tenant); to try it first on two sample models, see [Try it on the demo models](../README.md#try-it-on-the-demo-models).

## Before you start

| You need | Why |
|---|---|
| The link to the app (whoever deployed it has it), or the app item in its Fabric workspace | The app runs in Fabric: you sign in with the account you already use there. |
| The app's Fabric capacity running, not paused | A paused capacity makes the app unreachable. |
| **Read and Write** permission on the model (for example **Contributor** in its workspace) | The app downloads the model's definition to review it, and Fabric allows that only with write permission. Reviewing writes nothing. |
| A model that holds data: refreshed at least once since it was published | The checks of the values (the key measures, the test questions, the speed) and an evaluation need data. A model that was never refreshed is still reviewed: the app says so, runs the checks that read the definition and waits for a refresh for the others. |
| The tenant setting **Users can use the Power BI Model Context Protocol server endpoint (preview)** turned on for you, by a Fabric administrator | The agents run their read-only queries through it, and it gives the app the model's verified answers. |
| A browser tab that you leave open while the agents work | The open tab drives the review and the evaluation. |
| Optional: a Fabric Data Agent built on this model | It adds 18 checks about the Data Agent. |

## The journey at a glance

The app shows the same path. The Review page has a step bar at the top (*Choose a model*, *Run the checks*, *Fix and sign off*, *Approve for Copilot*),
and the Improve and Evaluate pages show their own four steps.

| | Step | Where | Your part | Time |
|---|---|---|---|---|
| 1 | [Choose your model](#1-choose-your-model) | Review | Pick a workspace and a model | 1 min |
| 2 | [Run the checklist](#2-run-the-checklist) | Review | Start it and keep the tab open | about 10 min |
| 3 | [Read the verdict first](#3-read-the-verdict-first) | Review: the **Copilot readiness** card | See where the model stands | 5 min |
| 4 | [Go through the findings](#4-go-through-the-findings) | Review: the sections | Decide, finding by finding | 15 to 30 min |
| 5 | [Improve the model](#5-improve-the-model) | Improve | Propose, read, then apply or export | 15 to 30 min |
| 6 | [Check the result](#6-check-the-result) | Improve, then Review | Run the affected checks again | 2 to 5 min |
| 7 | [Test it with questions](#7-test-it-with-questions) | Evaluate | Write, review and run test questions | about 20 min |
| 8 | [Give the final approval](#8-give-the-final-approval) | Review, at the bottom | Turn two settings on in Power BI | 5 min |
| 9 | [Use the model with Copilot and MCP](#9-use-the-model-with-copilot-and-mcp) | Power BI, your AI tools | Ask the questions your users ask | |

The usual order is the one above: review, improve, check, then test with questions, so that the evaluation scores the model you are about to approve.
You can also run an evaluation before improving, to have a baseline to compare with.

## 1. Choose your model

1. Open the app. It signs you in with your Fabric account: there is nothing to type. Wait until the header says **Microsoft Foundry agents ready**.
   The first time, Microsoft may ask you to approve the app's permissions, or the app may ask you to open it in its own tab ([details](usage.md#run-a-review)).
2. Choose a **workspace**, then a **semantic model** (the search boxes help). Leave the Data Agent on **No Data Agent** unless you have one built on this model.
   You only see the workspaces and models that your own account can see.
3. Select **Load model**. If the page then says that the model **holds no data yet**, it was never refreshed since it was published: open it in Fabric
   (the link is in the notice), select **Refresh now**, and carry on. The checks that read the definition run either way; the ones that need data say
   *Not run* until the refresh, and **Retry failed checks** runs them afterwards.

Coming back to a review later? Select **Resume last review**, or **Resume** next to another model, instead of **Load model**: **Load model** always
starts a new review.

## 2. Run the checklist

1. Select **Run full checklist**. The agents run the 61 checks that apply to any model (79 with a Data Agent), three steps at a time. A review takes
   about 10 minutes, a little more for a large model.
2. The first time, leave the options under the buttons as they are: **Checks to run** (all of them), **Steps at the same time** (three) and
   **Reuse conversations** (off).
3. Keep the tab open, and come back to it now and then: a browser can put a background tab to sleep, which pauses the review until the tab is shown again.
   If the review stops, the page offers to carry on: **Resume remaining checks**, or **Reconnect and resume** when your Fabric session ended. After a
   closed tab, open the app, choose **Resume last review**, then **Resume remaining checks**. What was already checked is kept.

Run one review or one evaluation at a time with your account: Power BI can block an account that sends too many requests at once.

## 3. Read the verdict first

When the checks finish, start with the **Copilot readiness** card, before the list of findings:

- **The verdict**: *Ready to enable*, *Can be enabled, with caveats*, *Almost ready*, *Not ready yet* or *Finish the review*.
- **The score**. Until you run an evaluation, the score is **out of 50**: what the checks alone can earn. The evaluation earns the other 50, and the
  score is then **out of 100**. It is *High* from 80 % of what can be earned (40 of 50 before an evaluation) and *Medium* from 60 %.
- **The showstoppers**: the few checks that decide whether Copilot's answers can be trusted (clear names and descriptions, the AI data schema,
  measures that return the right numbers, queries that run). While one fails, the score stays below *High* (39 of 50 at most, or 79 %).
- **Readiness by category**, under the card: each section of the checklist with the share of its points it earns (*High*, *Medium* or *Low*), its
  verdicts and its points. It shows where the points are lost; **Checks** takes you to that section.

**You do not need 100 %, and nothing ever blocks the approval**: enabling the model is your decision, and the card tells you what is worth fixing first.
Once every check has a result, the **Next steps** card offers **Open Improve** and **Open Evaluate**.

## 4. Go through the findings

The checks are grouped in sections (*Semantic Model Optimization*, *DAX Best Practices*, *AI Data Schema* and others). Within each section the rows are
ordered by what they cost the score, the most first, and every warning and failure shows that cost (**+0.5 pts**). Start with the showstoppers.

For each finding:

1. **Open it** (select its title) to read **What to do** and the evidence that the agent found in your model.
2. **Look at its route badge**, which says who can make the change:

   | Badge | What you do |
   |---|---|
   | **App can fix** | **Preview fix** shows the change, made on a copy of the model, read-only. To apply it or export it, select **Apply or export in Improve**: the Improve page opens on the same proposal ([step 5](#5-improve-the-model)). |
   | **You configure in Prep data for AI** | **Draft it** gives you the text to paste and the steps to follow in Power BI (AI instructions, the AI data schema, verified answers). The app never writes these settings. |
   | **You configure in Power BI Desktop** | Synonyms. **Draft it** gives you the terms, object by object, to type in the **Synonyms** box of the Properties pane in Power BI Desktop's Model view: Prep data for AI has no synonyms editor. The app never writes them. |
   | **Data Agent setting**, **Power BI service only** or **Process** | The finding says where and how to make the change; the app cannot make it. |

3. **Decide**, in the **Done / keep** column:
   - **Done**: you fixed it yourself, in Power BI or by pasting a draft.
   - **Keep as is**: you read the finding and decide to leave the model as it is, for example a star schema that is not worth rebuilding.

   Both count the check as handled: its chip turns green (**+0.5 pts counted**) and the score moves. A showstopper that still fails earns at least half of its points until a run confirms the fix.
4. **Not sure about a result?** Select **Re-run** on its row: two runs can disagree on a borderline check.

A **star schema** is strongly recommended, never required: if your model answers correctly without one, keep it as it is. [Done, or keep as is](readiness.md#done-or-keep-as-is)
and [What each check is worth](readiness.md#what-each-check-is-worth-and-the-order-of-the-rows) say more.

## 5. Improve the model

Open the **Improve** tab, or select **Apply or export in Improve** under a fix you previewed on the Review page. The Review page shows what is wrong
and what a fix looks like; the Improve page is the one place where a change is applied or exported. Its four steps are at the top of the page:

1. **Tell the agent about your model** (optional, a few lines): what the model is for, and the words your users use. The proposals follow them.
2. **Plan**: the findings that need action, in the order of the Review page. Select **Propose all quick wins** (about 10 minutes for some thirty
   proposals), or **Propose** on one finding (one to three minutes). The agent works on a copy: nothing is written to your model.
3. **Read each proposal**: what it changes, *How this answers the check*, and the exact changes. Each proposal has a label:
   - **Safe**: descriptions, visibility, formats and new measures. Reports keep working. Apply these first, together.
   - **Needs review**: DAX, names or relationships, which can change the numbers or break the reports that use them. Select
     **Check which reports use this model**, read which visuals would change, and take these one at a time.
   - **Blocked**: roles, data sources, relationships that filter in both directions or many-to-many, and protected files. The app never changes them; make that change yourself.
4. **Apply**, with the bar at the bottom of the page:
   - **Export for CI/CD** downloads the change with scripts that open a pull request, so that your pipeline applies it.
   - **Back up and apply**, when your administrator turned it on, saves a backup, writes the change with your own permissions, checks the result (every
     file, and that no measure became invalid in Fabric) and puts the backup back by itself if anything is wrong. You confirm by typing the model's name.
   - **Restore this backup**, under **Backups**, puts any earlier version of the model back.

When two proposals change the same objects, apply one, then select **Propose again** on the others: they say *Proposal is out of date*.
Improve never edits a report: after a rename, update the reports that use the old name. More in [How to work with the Improve page](usage.md#how-to-work-with-the-improve-page).

## 6. Check the result

After an apply, select **Re-run the affected checks** in its result. The findings and the score follow the model: a fixed failure becomes a pass, or a
warning that says what is left. When the change rewrote a measure, the checks of its values that named it (the totals under slicers, the test
questions) are run again too, so that none of them keeps reporting what was fixed. Until they finish, the progress shows them as *to run again* and the
score is provisional.

If you saved a draft in Power BI (in Prep data for AI: the AI instructions, the AI data schema or the example prompts), open **Improve** and choose
**Reload the model**: the review reads the settings you saved, and **Re-run the affected checks** runs the checks that read them. A **Re-run** on the
Review page alone would judge the model as it was loaded. Any other change made outside the app needs a new review (**Load model**). A check that you
ticked **Done** says *Not re-verified* until a run confirms it.

Apply the model changes first and paste the drafts after: an apply makes the drafts *out of date*, and **Propose all quick wins** refreshes them on
the new version. Several AI-instruction drafts go into the one *Add AI instructions* box (10,000 characters at most), so paste them one after the
other. In the Power BI service, **Prep data for AI** is on the ribbon of the model's page in **Editing** mode only (switch *Viewing* to *Editing* at
the top right); saving the AI data schema takes a few minutes. Switch back to *Viewing* when you are done.

## 7. Test it with questions

Open the **Evaluate** tab. A separate agent plays the AI assistant: it sees only what the model shows to AI, answers business questions without
seeing the expected answers, and a fixed comparison scores each answer.

1. **Write the test questions.** Write a short **Business context**, or select **Suggest context from model** and check its assumptions. Keep 25
   questions and the complexity levels the first time, and select **Generate 25 questions** (about 4 minutes). You can also **Add my own question**
   or **Import CSV**.
2. **Review.** Read each question and its expected answer; edit or delete the ones that a real user would not ask. Then select **Continue to step 3**.
3. **Run the evaluation.** Select **Run evaluation**, at the end of the page. The page says how long it takes (about a minute per question, two at a
   time); keep the tab open. If the run stops, **Continue the evaluation** carries on where it stopped.
4. **Results.** The confidence (*High* from 80 %), the results by difficulty, category and subject area, and **What to fix first**, with a way back to
   the Improve page.

An evaluation counts for the version of the model that it tested: after you change the model, run the questions again. It is a simulation that finds
gaps, not a certification by Copilot.

## 8. Give the final approval

At the bottom of the **Review** page, **Final approval – Copilot readiness** is always available:

1. Read **Worth knowing before you approve**: what is still open (a showstopper that fails, an evaluation that is missing or out of date). None of it
   stops you.
2. **Approved for Copilot.** Select **Open model settings**, open the **Approved for Copilot** section, tick the box and select **Apply** there. Back in
   the app, select **I enabled this setting**.
3. **Copilot and Microsoft's MCP tools.** On the same settings page, under **Explore and AI access**, turn the setting on and select **Apply**. Back in
   the app, select **I enabled this setting**. Leave **Apply automatically** aside: Power BI refuses it from the app.
4. Select **Open full report** (HTML or Markdown) to share the findings, your decisions and the approval with the people who own the model.

The app records who confirmed each setting, and when. Power BI offers no way to read these settings back, so check them on the model's settings page.

## 9. Use the model with Copilot and MCP

- **Copilot in Power BI.** Open the [standalone Copilot](https://learn.microsoft.com/power-bi/explore-reports/copilot-chat-with-data-standalone) of
  Power BI, or the Copilot pane of a report, attach the model with **+** if Copilot does not find it, and ask the questions your users ask. Once the
  model is approved for Copilot, its answers no longer carry the warning that they might be of low quality. Copilot can show how it arrived at an
  answer: check that it used the measures you expect.
- **AI agents through MCP.** With **Copilot and Microsoft's MCP tools** on, the people who can read the model, not only its editors, can use Copilot, a
  Data Agent and Microsoft's MCP tools on it. An MCP client such as GitHub Copilot in Visual Studio Code then queries the model with each person's
  own permissions (Build permission on the model, and the tenant setting above): see the [Fabric IQ MCP server](https://learn.microsoft.com/fabric/iq/connectors/fabric-iq-mcp),
  which Microsoft recommends for this, or the [Power BI MCP server](https://learn.microsoft.com/power-bi/developer/mcp/remote-mcp-server-get-started).

Two things seen in testing:

- Copilot can repeat the answer it gave to the same question before you changed the model. To see the effect of a fix, ask the question in new words.
- Copilot reads *today* or *right now* as today's date. If your data ends earlier, name the period or the date.

## When are you done?

- No showstopper fails, or you decided about each one that does, with a reason you can explain.
- The last evaluation tested the current version of the model, and scored 80 % or more.
- **Approved for Copilot** and **Copilot and Microsoft's MCP tools** are on, and confirmed in the app.
- The report is exported and shared with the people who own the model.

Review the model again after a significant change (new tables or measures, a new data source): **Load model** starts a new review.

## Good to know

- **Your model is safe.** A review reads the model and runs read-only queries, with your own sign-in. Nothing is written unless you apply a change and
  type the model's name, and every apply starts with a backup and checks its result.
- **Two reviews can differ a little**: about one point of 50, on borderline checks. **Re-run** settles a check, and an evaluation tests the answers themselves
  ([How steady the score is](readiness.md#how-steady-the-score-is-between-two-runs)).
- **What it costs.** A full review uses about $1.7 to $2.1 of Foundry model usage with the default settings, and a proposal or an evaluation much less
  ([Costs and security](../README.md#costs-and-security-in-one-paragraph)).
- **Where your work is kept.** Reviews, proposals and evaluations are saved for your account: **Resume last review** brings back your newest review, and
  **Resume** next to another model brings back the newest review of that model.
- **Something went wrong?** See [Results and recovery](usage.md#results-and-recovery) and [Troubleshooting](troubleshooting.md).
- **What the app stores** and what the agents receive: [Data handling](data-handling.md).

## When you show it to someone

Say these limits up front; each one is visible in the pages:

- **The checks are judged by AI agents**, from the model's definition and read-only queries. A borderline check can differ between two reviews of the same
  model (about one point of 50: in testing, `i77` passed once and warned once on the meaning of *Digital*); **Re-run** settles it.
- **The score is a guide, not a certificate.** It is held below *High* while a showstopper fails, and the card then says what the fixes earned underneath.
  Nothing blocks the approval.
- **Evaluate is a simulation.** A separate agent plays the AI assistant with what the model shows to AI, and a fixed comparison grades its answers
  against expected answers frozen from DAX: it finds gaps, it is not Copilot, and it scores the version of the model it tested. The comparison is
  strict: a wrong number, period or direction of a change, a wrong top N, or a question asked back when the model had what it needed earns nothing.
- **Some checks may not be scored in a run.** The verified answers are read through Power BI's MCP endpoint only: when Power BI blocks that export,
  their checks say *could not be assessed in this run* and count neither way.
- **Proposals are proposals.** A scope, an AI data schema that leaves a field out (customer names, say) or a default for an ambiguous word is the
  agent's draft for the owner to confirm, and a change that needs review (DAX, a marked date table) can change numbers in reports.
- **Some settings stay in Power BI.** Prep data for AI is pasted by you, synonyms are typed in Power BI Desktop, and the two approval settings are
  turned on in the model's settings page: Power BI cannot report them back, so the app records who confirmed them.
- **What is known and not fixed** in this version (a borderline check that can change between two reviews, a fix that an agent can write two
  ways) is listed in [Known issues](known-issues.md), with what you see and what to do.
