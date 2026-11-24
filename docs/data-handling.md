# Data handling

What the checklist app stores, what its agents receive, where that is processed, who can read it and how to remove it. This page describes the code of this repository; it is not a compliance statement. Rayfin (Fabric Apps) and the Foundry Microsoft Copilot harness are previews, so have your own security team check it against your requirements.

## At a glance

| Question | Answer |
|---|---|
| Who runs it? | You. No service is operated by the authors of this repository: the app runs in your Fabric workspace (its web site, functions and SQL database), and the agents run in one Azure resource group of your subscription (a Microsoft Foundry account, project and model deployment). Both call Microsoft services (Fabric, Power BI, Foundry, Microsoft Learn). |
| Whose access reads a model? | The signed-in person's own. The model definition and every read-only DAX query use that person's Microsoft token, so the app sees what that person can see. The Foundry service principal can only call the Foundry project; it has no access to your models. |
| What do the agents receive? | The model definition, the results of the read-only queries they run, the Data Agent's definition when you give one, and the business context you type. [Details](#what-the-agents-receive). |
| Where is it processed? | By the model deployment in your Foundry account. The default deployment type is **Global Standard**: data at rest stays in the Azure geography of the account, but prompts and responses **may be processed in any Azure region**. [Details](#where-it-is-processed). |
| What is stored? | Reviews, findings, a compressed copy of the model definition, proposals, backups, evaluation questions and results, and approval records, in the app's database in your workspace. [Details](#what-the-app-stores). |
| Who can read the stored records? | Other users of the app cannot (every record belongs to its owner). People who administer the workspace or the Azure resources can reach what those roles reach. [Details](#who-can-read-it). |
| How long is it kept? | Until you delete it. Nothing expires on its own. |
| How do I delete it? | The Evaluate page deletes the evaluation data of a review; removing the deployment deletes everything. [Details](#removing-data). |
| Does the app send telemetry? | No analytics or telemetry library is in the code of the app. The Rayfin tools that deploy it have their own settings (see the Rayfin documentation). |
| What if the text of a model tries to steer the agents? | It can mislead them, and the agents have almost nothing to misuse: no web, file or code tools, no write access, and a person confirms every change. [Details](#hostile-content-in-a-model). |

## What the agents receive

The agents never touch a model themselves: the functions of the app run their tool calls, with the signed-in person's token, and hand the results back. So the model deployment receives, as prompts and tool results:

- the definition of the model (tables, columns, measures, relationships, descriptions, AI instructions and the other files of the definition) and, when you give one, the definition of the Data Agent;
- the results of the read-only DAX queries that the reviewers run, which are values from your data (totals, and rows when a check needs them);
- the business context that you type on the Improve and Evaluate pages; for Evaluate, the questions that the writer drafts, the results of the reference queries that it runs, and the queries and results of the simulated assistant (which sees only what the model exposes to AI, and runs at most eight queries per question);
- nothing else about you: the person's name and object ID are used only in the records of the app and are never part of a prompt.

The reviewers can also look up public Microsoft Learn articles. Those requests cannot carry customer content or arbitrary URLs.

## Where it is processed

The model deployment lives in your Foundry account, in the subscription and region that you chose (Sweden Central by default). The deployment type is **Global Standard** (`modelSkuName` in [`infra/main.bicep`](../infra/main.bicep)). For that type Microsoft says that [data stored at rest remains in the designated Azure geography, while inferencing data may be processed in any Azure region](https://learn.microsoft.com/azure/foundry/foundry-models/concepts/deployment-types). How prompts and completions are handled is described in [Data, privacy, and security for Foundry Models sold by Azure](https://learn.microsoft.com/azure/foundry/responsible-ai/openai/data-privacy).

If your policy requires processing inside a data zone or an Azure geography, deploy with a **Data Zone** or **Standard** deployment type instead: change `modelSkuName` in `infra/main.bicep` before step 1, with a model and a region that offer that type. **This was not tested.** The deployment scripts have no option for it, their quota check looks at Global Standard, and every measurement in this repository was made on Global Standard.

The Foundry agent service keeps the agents' conversations in your Foundry project. Their retention is that service's, so read its documentation, and use the Azure roles of the resource group to decide who can open them.

## Hostile content in a model

The agents read text that other people wrote: the names, descriptions, expressions and AI instructions of a model, and the instructions of a Data Agent. Text like that can try to steer an agent (prompt injection), and no filter rules it out. What limits the damage:

- **The agents have few tools.** Every harness built-in tool is disabled, including file reading, and the deployment script refuses to publish an agent with one enabled. A reviewer can read the saved snapshot of the model, run read-only DAX through the app's bridge with the signed-in person's token, and use the approved MCP tools (Power BI MCP help and public Microsoft Learn, whose requests cannot carry customer content or arbitrary URLs). The summarizer cannot reach a model at all, and the evaluator sees only what the model exposes to AI. The tools reach only those places, and none of them fetches an arbitrary address ([the agents and their tools](architecture.md#native-agents-and-real-skills)).
- **Nothing an agent returns is trusted.** A finding is shown as text: raw HTML is escaped, only `http` and `https` links are kept, and remote images are not loaded. A proposal of the improver is a list of edits that the app replays and grades itself; changes to roles, data sources, partitions and protected files are *blocked* and never applied, and nothing is applied without the person's own confirmation, after a diff and a verified backup.
- **What is left.** A model can still mislead an agent: a finding can be worded to look reassuring, or a proposal made to look harmless. Read the exact changes of every proposal before you apply it, try them on a copy when the model is not yours, and treat the review of a model you did not write as a reading aid, not as a verdict.

## What the app stores

The app keeps its records in its own SQL database, in the Fabric workspace that holds the app. Each record carries its owner, the signed-in person.

| Record | What it holds |
|---|---|
| Reviews and findings | The model's name and address, the Data Agent's address, and for every check its verdict, headline, evidence and recommendation. The evidence can quote names, expressions and values from your model. |
| Snapshots | A compressed copy of the model definition (and of the Data Agent definition) taken when a review is prepared, which the agents and the app read instead of reading Fabric again; the summary of the review; the verified answers that Power BI exports. |
| Improve | The business context you typed, every proposal with its exact changes, **a backup of the model definition taken before each apply** (so that a restore is possible), and the record of what was applied, restored or exported, with the name of the person. |
| Evaluate | The questions (written by the assistant or edited by you), their reference queries and results (up to 100 rows each), the answers of the simulated assistant, and the history of the runs. |
| Sign-off and approval | The *Done* marks and the confirmations of the final approval, with the name and object ID of the person who made them. |
| Diagnostics | The heartbeat of each step of a review: check ids, stage names and timings, never model content. |

## Who can read it

- **Other users of the app.** The data policies of the app let a person read only their own records (`claims.sub.eq(row.owner_id)` in [`rayfin-app/packages/data/src`](../rayfin-app/packages/data/src)), and the app's functions check that a run belongs to the person who asks. The policy is applied by the Rayfin data layer, and the tests of this repository replace that layer with stand-ins, so **check it on your deployment with a second account**: step 8 of [the ten-minute browser check](validation.md#a-ten-minute-browser-check).
- **People who administer things.** Row-level policies separate the users of the app; they do not stop someone with a role on the workspace, or on the Azure resource group, from reaching what that role reaches. Keep those roles to the people who run the app.
- **Sign-in tokens.** The token a person signs in with is held in the browser's session storage (it ends with the browser session) and sent with each call. The app checks its claims (audience, tenant, app, expiry, user) and forwards it only to Fabric and Power BI, which verify it. It is never stored in the database or written to a log. Who owns a record comes from the platform's own sign-in, not from the claims of that token.
- **The Foundry service principal's secret.** It is held as a secret of the app, and in `infra/.deployment/<environment>/state.json` on the machine that deployed (git-ignored: do not commit, share or attach it). The notebook never prints it. A rerun of step 1 adds a new secret to the app registration; remove the old ones in Microsoft Entra when you no longer need them.
- **The browser.** Results that the server has not saved yet wait in the tab's session storage; the two choices of the Review page (steps at the same time, reuse of conversations) are kept in local storage.

## Removing data

- **The evaluation data of a review**: the **Evaluate** page, *Delete my evaluation data*. It deletes the questions, the results of every run and the run history of that review, and leaves the Review page and its findings alone.
- **Everything**: `node scripts/teardown.mjs --environment <environment> --yes` deletes the app item in Fabric (its web site, functions and database), the resource group (the Foundry account, its project and deployment, and the agents' conversations) and the two app registrations. It never deletes your semantic models. See [Update, move, remove](../README.md#update-move-remove).
- **What cannot be deleted one by one**: there is no page to delete a single review, proposal or backup, and nothing expires on its own, so records stay until the app is removed.
- **Your machine**: `reports/`, `.e2e/` and `.demo/` (the output of some scripts) are git-ignored and can be deleted at any time.
