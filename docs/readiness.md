# Copilot readiness: what must be right, and what only makes it better

A review ends with dozens of findings, and most real models start with many of them open. **You do not need 100 % to enable a model for Copilot, and you do not
need to restructure it.** The app separates the few checks that must be right from the many that only make the answers better, and turns everything it knows into
one number, the **readiness score**, with a verdict next to it. This page explains the kinds of checks, the verdicts and how the score is worked out, and lists
every check that is a showstopper, strongly recommended or nice to have, with the reason.

## In short

- A **showstopper** is a check that, when it fails, makes Copilot give wrong or misleading answers without any warning. There are ten in the checklist (eight when
  no Data Agent is chosen), and they are the basics: **clear names and descriptions** (what Copilot reads first), the **AI data schema**, **measures and queries that
  work**, and, when you use a Data Agent or verified answers, that these agree with the model. They are worth fixing first, but **nothing ever blocks the approval**:
  enabling the model for Copilot is always your decision, and the app only tells you what is worth knowing before you take it.
- A **star schema is strongly recommended, never required.** It gives the most reliable numbers, but many models answer well without one and restructuring a model
  takes time: the evaluation shows whether your model needs it. It fails only when relationships give wrong or missing answers, and when the change is not worth it,
  **Keep as is** counts it as handled.
- Every warning and failure can be ticked **Done** (fixed) or **Keep as is** (read, and left as it is): both count the check as handled in the score.
- Every other check is **important** (it improves accuracy, speed or trust) or **nice to have** (polish, or only useful in some setups). They move the score,
  and you improve them in the order that suits you.
- The **evaluation** (the Evaluate tab) is the other half of the confidence: it shows how a simulated assistant answers real questions on your model.
  The checks alone give **up to 50 points**; the evaluation brings the score to 100. Until you have evaluated, the score is shown **out of 50** and judged against that, so a model is not called low for not having been tested.
  You choose how many questions are asked (10, 15, 25 or 40) and which levels of complexity (simple, medium, complex, very complex).
- The score is **a guide, not a certificate**. It says how much evidence there is that the model will do well; the judgement stays with the person who owns it.

## Why so few must-haves

A review should never feel like an exam: a long list of red items before a person has even started is how a good initiative dies. So a check is a showstopper only when
two things are true: Copilot cannot be trusted while it fails, and a person can put it right without rebuilding anything. The names and the descriptions are the model:
they are what Copilot reads, they are quick to write, and the **Improve** tab proposes the descriptions for you (a safe change) and better names (a change that needs review,
because a rename can break a report: the page says which reports use the old name). A star schema is the opposite: it is the most reliable structure, but turning a
model into one can take days, and a model that is not one can still answer well, as the evaluation shows. So it is **strongly recommended** and nothing more.

## The kinds of checks

| Kind | What it means | Blocks the final approval? | Where it counts |
|---|---|---|---|
| **Showstopper** | If it fails, answers are wrong or misleading and nobody notices. Most are the checks the checklist marks critical; this edition also requires the names and the descriptions of the model. | Never; it is worth fixing first | 30 points |
| **Important** | Improves how accurate, fast and trustworthy the answers are. A few are **strongly recommended**: worth doing early, never required. | No | 15 points |
| **Nice to have** | Polish, a way of working, or only useful in some setups. | No | 5 points |

Every row of the Review page shows its kind: *Showstopper* in red, *Strongly recommended* in blue, *Nice to have* in grey, nothing for the other *important* checks. The tier of each of
the 79 checks is in the *Tier* column of [the task coverage](task-coverage.md#items).

## The verdicts

| Verdict | When | Final approval |
|---|---|---|
| **Finish the review** | A check has no result yet, or could not finish. The score is provisional. | Available |
| **Almost ready** | A showstopper fails and you have not marked it done, **but** every check has a result, the latest evaluation of the current model scored 80 % or more and no more than two showstoppers stand in the way. The card says how the model did on its test questions, which showstoppers are left and what fixing them is worth. | Available |
| **Not ready yet** | A showstopper fails and you have not marked it done, and the evaluation is missing, out of date or below 80 %, or more than two showstoppers fail. | Available |
| **Can be enabled, with caveats** | No showstopper stops you, but something is worth a look: a showstopper has a warning, one is cleared only because you marked it done, the evaluation is missing, out of date or below 80 %, checks were skipped by choice, or the score is below 80. The caveats are listed. | Available |
| **Ready to enable** | Every showstopper passes (or does not apply), the evaluation of the current model scored 80 % or more, no check was skipped by choice, and the score is 80 or more. | Available |

*Almost ready* is a way of saying *Not ready yet* that does not hide what is good (the server calls both `blocked`): the approval stays available in both. A model whose test questions are
answered correctly nine times in ten, and that has one showstopper left, is not in the same place as one that has not been tested and has four, and the card says so. Before the model has been
tested with questions, the card shows the score **out of 50** (the checks earn up to 50 of the 100 points) and says that the evaluation adds the rest.

![The card of a sample sales model before its evaluation (2026-12-05): Can be enabled, with caveats, 47.5 of 50 from the checks alone (High); the evaluation is worth the other 50 points, and what is worth a look says so; one showstopper (i57) has a warning that does not stop you and is worth about 1.3 points](img/rayfin-27-review-readiness.png)

<sub>The other pictures of this page are of earlier reviews, taken on 2026-11-19 and 2026-11-20 with the weights of that day: the showstoppers were worth 45 points and the evaluation 35, where they are worth 30 and 50 today ([The score](#the-score)), so their numbers are not what the same reviews give now. What they show of the verdicts still holds; where one says that a showstopper stops the approval, that is the wording of that day: none does today.</sub>

![The card of a model prepared for AI that answered its test questions well (a picture of 2026-11-20, from a scratch copy of ManufacturingOpsAIReady on a Premium Per User capacity, reviewed and evaluated through a local rig with the real Foundry agents: no Fabric capacity was running to deploy the app to): Almost ready, 71 % (Medium); it leads with the 96 % of the evaluation, says, in the words of that day, that one showstopper still stops the final approval (today's card says that it is worth fixing first: nothing stops the approval) and what putting it right would lift the score to, and lists each showstopper with what it is worth](img/rayfin-24-readiness-almost-ready.png)

A failing showstopper is mentioned even while the review is still running, so you can start on it. Marking a failing showstopper done is your own
statement that you fixed or checked it: the app counts it as cleared for the approval, keeps it as a caveat and says it was not re-verified. Run the check
again to turn it into a pass.

On the real review of the public `ManufacturingOps` sample model (61 checks without a Data Agent: 12 pass, 27 warn, 12 fail, 10 not applicable; an evaluation of 97 %),
six showstoppers apply: three fail (`i17`, `i57` and `i71`) and three only have a warning (the names `i08`, the descriptions `i09` and `i70`). The star schema (`i01`) has a
warning too, and it is only labelled *Strongly recommended*: it takes no part in the verdict. The card says **Not ready yet** and the score is 56 %:

![The Copilot readiness card of that review: Not ready yet, 56 % (Low), how the points are earned, the warnings of i08, i09 and i70 and the three showstoppers that fail, each with why it matters and a button to open its finding](img/rayfin-16-readiness-not-ready.png)

After those three were checked and marked done, the same card says **Can be enabled, with caveats**. The score is 67 % (Medium), and could not be above 79 whatever the rest, because a showstopper that is
cleared only by a tick earns half of its points, and the card says so:

![The same card after the three showstoppers were marked done: Can be enabled, with caveats, 67 % (Medium); each of them says that it fails, that it was marked done and that it was not re-verified](img/rayfin-17-readiness-with-caveats.png)

<sub>Both pictures are of the real review, taken on 2026-11-19 in the deployed app. The marks that were made for the second one were taken back after the capture.</sub>

A model can be enabled and still score **Low**, when little has been tested yet (no evaluation, most of the important checks open): the card then says that the score is low
and there is little evidence that Copilot will answer well, and the final approval says it too. The verdict is about what stops you, the score about how much evidence there is,
and the decision stays yours. This is the card of the same review before its evaluation was run, with the three showstoppers that fail marked done:

![The card of that review before its evaluation: Can be enabled, with caveats, 33 % (Low); the lead says that the score is low and why, and the caveats list what is missing, first of all the evaluation](img/rayfin-20-readiness-low-score.png)

## The score

The score has 100 points, earned in four parts:

| Part | Points | What earns them |
|---|---:|---|
| **Showstoppers** | 30 | The share of the showstoppers that apply and pass. A pass earns its whole share; a warning or a failure earns what is already in place when the check counted it ([below](#a-warning-earns-what-is-already-in-place)), and otherwise half for a warning and nothing for a failure; a warning that you marked done or kept as it is earns its whole share, and a failure that you marked done or kept as it is earns at least half, until a run confirms it ([below](#done-or-keep-as-is)). |
| **Evaluation** | 50 | The confidence of the latest evaluation of the current model (a score of 90 % earns 45 points). An evaluation made before the model changed earns nothing. |
| **Important checks** | 15 | The same share, over the important checks; a warning or a failure that you marked done or kept as it is earns its whole share. |
| **Nice-to-have checks** | 5 | The same share, over the nice-to-have checks, with the same rule for what you marked done or kept as it is. |

The checks together can earn **50 points**. While no evaluation counts, the card shows the score **out of 50** and judges the band against that (30 of 50 is *Medium*, 40 of 50 is *High*), so a model that
has not been tested is not called low for that. The caps below keep their share of it: a failing showstopper holds the checks at **39 of 50** (79 % of 50), so *High* never sits next to *Not ready yet*
before an evaluation either. The evaluation is the other 50 points.

A check that does not apply to the model is left out, and a check that has no result yet earns nothing. A finding that you marked done, or kept as it is, counts as
handled ([below](#done-or-keep-as-is)). The bands are the ones of the Evaluate tab: **High** from 80, **Medium** from 60, **Low** below 60. The score is shown with
**one decimal** (38.3 of 50, 79.4 %), so that a change of half a point shows, and the band and the caps below judge that number: 39.6 of 50 is *Medium*, never a rounded 40.
Three rules keep the number honest:

- While a showstopper still fails, the score is **held at 79** at most (**39 of 50** while no evaluation counts), so a high number never sits next to *Not ready yet* or *Almost ready*. It is never held lower than the points that were
  earned: a model whose test questions are answered correctly nine times in ten is not shown as *Low* because one fix is open. (Before 2026-11-20 it was held at 59, and a model that answered 90 % of its questions
  correctly showed 59 % *Low*.)
- While a showstopper that still fails counts as handled only because you marked it done or kept it as it is, or while the last evaluation is below its threshold (80 %), the score is **held at 79** at most as well: your word lets you go ahead, and a
  low evaluation is a caveat, but neither takes the score into High.
- A score below the maximum is never rounded up to it: its decimal stops at 49.9 of 50 (or 99.9 %), and the whole number that pages built before the decimal show stops at 49 (or 99 %). An evaluation below its threshold is never written as the threshold ("79.6 %", not "80 %, below the 80 % threshold").

While a showstopper fails, the card also says what fixing it is worth: each showstopper that applies is worth the same share of the 30 points (5 points of 30 when six apply), and the
score the model would have once they pass is shown. The showstoppers are listed with the ones that fail first.

**A held score still shows what every fix earns.** While the number is held, the card says **what holds it** (the failing showstopper by its id) and **the points earned underneath**:
"Held at 39 of 50 while a showstopper fails (i57). Underneath, the points earned are 43.2 of 50". The first time a review has a result for every check, the app keeps what each check earned then,
and from then on the card lists **what each check gained or lost since**, on the scale of the score ("+0.2 i11", "+0.3 i65"), with the total. So a series of fixes that leaves the number at
39, 39 and 39 reads as 42.7, 42.9 and 43.2 underneath, check by check, until the showstopper is put right and the score shows them. A fix that made another check worse shows as a loss. A decision
(*Done* or *Keep as is*) is not a fix: it is counted by its own line ("Your decisions count as handled…"), never as a gain. A check that has no result now (it runs again after an apply, a
restore or a reload changed the model) neither gained nor lost anything: it is left out of the list until it has a result, and the card says that the score is provisional meanwhile. The
exported report says the same under *Copilot readiness*.

Two examples, for a review of 61 checks without a Data Agent (six of the eight showstoppers apply: a model without verified answers or a Data Agent has nothing for `i22` and `i25` to compare):

- All six showstoppers pass, the evaluation scores 90 %, and half of the important and nice-to-have checks pass or warn: 30 + 45 + 7.5 + 2.5 = 85, shown
  as **85 % (High), Ready to enable**, although many items are still open.
- The same model with one failing showstopper: 25 + 45 + 7.5 + 2.5 = 80 points, held at **79 % (Medium), Almost ready**: the model answers nine questions in ten, one showstopper stands in the way,
  and putting it right would lift the score to about 85 %. Marked done, the showstopper earns half and the model **can be enabled, with caveats**; once a run makes it pass, it is **85 % (High), Ready to enable**.
- Before any evaluation, the same checks earn 30 + 7.5 + 2.5 = 40 points when all six showstoppers pass: shown as **40 of 50**, which is *High* for the checks alone. With one failing showstopper they earn
  25 + 7.5 + 2.5 = 35 points. A model whose other checks are all in place would earn 25 + 15 + 5 = 45 points, and is shown as **39 of 50 (Medium)**: the showstopper keeps it out of *High* until it passes.

Without an evaluation the most a model can earn is 50 points: the app says so, and **Evaluate** is the way to the rest. After a change to the model (an
apply from Improve, or a reload after your pipeline), the old evaluation stops counting until the questions are run again.

### Done, or keep as is

Every warning and failure has two ticks in the **Done / keep** column of the Review page, and one of them at most can be ticked:

- **Done**: you fixed it, or checked it yourself. The row says *Not re-verified* until a run confirms it.
- **Keep as is**: you read the finding and decide to leave the model as it is, because the change is not worth it for you (restructuring a model into a star schema,
  say). The finding stays on the page, so that everyone can see what was decided, and the exported report lists it as *Kept as it is*, with the date.

Both count the check as **handled**: it earns its whole share of the points, and a showstopper with a warning is no longer listed as worth a look. One thing is kept
apart: a **showstopper that still fails** is about wrong answers, so it earns at least half of its share, and the score stays below High (79 %, or 39 of 50) until a run
confirms it, whichever tick you chose. The card says how many points your decisions add ("Your decisions count as handled: 1 finding kept as it is adds 0.5 points to the
score"), so it is always clear how much of the score is evidence and how much is your word. A tick is made against a verdict: a run that changes the verdict takes it back,
and you decide again. Nothing here is required: the final approval never waits for a tick.

### What each check is worth, and the order of the rows

Every warning and failure on the Review page shows what it costs the score, next to its verdict (**+0.5 pts**): what fixing it, marking it done or keeping it as it is
would add. Once you decide, the chip turns green and says what your decision added (**+0.5 pts counted**); a showstopper that still fails says that the rest comes when a
run confirms it. Within each section the rows are **ordered by what they cost the score**, from the most to the least, then by what they weigh, then in the order of the
checklist; a decision never moves a row, so it stays under your pointer. The section header says so ("ordered by what each check costs the score"). Each figure is rounded to
a tenth of a point, so the figures of a review add up to what the score is missing only to within a few tenths (12.3 against 12.0 on a review with 26 open findings).

What a check weighs follows from its kind: the 30 points of the showstoppers are shared by the showstoppers that apply (about 4 to 5 points each), the 15 points of the
important checks by about thirty of them (about 0.5 each), and the 5 points of the nice-to-have checks by the rest (about 0.3 each). That is deliberate: the star schema is
one important check, worth about half a point, because many models answer well without one and a model should not lose much for a structure that nobody will rebuild. Keeping
it as it is therefore adds at most half a point. When the structure does give wrong answers, the cost is where the wrong answers are: the key measures (`i57`), a showstopper,
which holds the score below High until it passes. If you keep the structure, take the tables whose filters do not reach the facts out of the AI data schema (Prep data for AI)
or fix the relationship, so that Copilot cannot give those wrong answers, and run that check again.

### The score of each category

Under the readiness card, **Readiness by category** shows each section of the checklist (*Semantic Model Optimization*, *DAX Best Practices*, *AI Data Schema* and the
others) with the share of its points that its checks earn, in the bands of the score (**High** from 80 %, **Medium** from 60 %), its verdicts ("5 pass · 2 warn · 1 fail")
and its points ("3.6 of 4.5 pts"). Every check counts in its category with what it weighs in the score and what it earns (a decision counts as it does in the score), so the
categories add up to the score of the checks: the shares are added up unrounded and the categories are rounded together, so that their points add up to the 50 points of
the checks and to what the card says they earned (rounding each check's share to a tenth first made them add up to 51 on a model with 27 important checks). The card shows
where the points are lost at a glance, and **Checks** goes to that section. A section with no check that counts says *Not scored: its checks do not apply here, or could not
be assessed in this run* (the verified answers when Power BI would not export them, say: its checks say which), and earns and costs nothing.

### How steady the score is between two runs

An AI agent assesses each check, so two reviews of the same model can differ a little. It was measured on five complete reviews of the same model (61 checks, no change to the model between them):
the checks score moved by **1.2 points of 50** (standard deviation; 37.4 to 40.3 before the cap above), the verdict and the failing showstopper were the same in all five, and **7 of the 61 checks** changed status at least
once, always the borderline ones (a warning that was a pass in another run, or the reverse). The counts that agents give about what is in place ("7 of 12 key measures") move more than the counts that the application measures itself,
which is why the descriptions (`i09`) are counted by the application and are identical from run to run. Use a row's **Re-run** to settle a borderline check, and use **Evaluate** for the half of the score
that tests the answers instead of reading the model. The experiment is in [the validation notes](validation.md#how-steady-the-score-is-between-two-runs-and-a-band-that-said-high-next-to-not-ready-yet-2026-11-20-night-branch-featreview-stability).

### A warning earns what is already in place

A check used to be a pass, a warning or a failure, and a warning was worth half whatever it was about: a model whose descriptions were all written but four looked as far from
done as one that had written half. A warning or a failure about things that can be counted (tables, columns, measures, relationships, queries, rules) now also says **how
many of them already meet the criterion**, and the score follows it:

| The check says | It earns, of its share of the points |
|---|---|
| **Pass** | All of it. |
| **Warning** that counted what is in place | What is in place, **between half and 95 %**: 90 % in place earns 90 %, 70 % earns 70 %, and a warning that counted little still earns its half. Only a pass earns all of it, so finishing the last of it is still worth something. |
| **Warning** that counted nothing (a judgement about wording, structure or a setting) | Half, as before. |
| **Failure** that counted what is in place | What is in place, **up to 45 %**: a failure is the status that says that most of it is not. |
| **Failure** that counted nothing | Nothing, as before. |

**Counting only ever adds points.** The verdict already says how serious a problem is, and a count can disagree with it: when the queries of an agent fail, a warning that means "could not be
verified" may count "0 of 8 measures verified". A count that took points off for that would punish a model for a fault of the tooling, so a warning is never worth less than the half it always earned,
a failure never less than nothing, and a review that counted nothing (or was saved before this existed) scores as it always did. The count only lifts a check that is mostly in place. The three
states are therefore: *not done* (a failure, up to 45 %), *partly done* (a warning, half) and *almost done* (a warning that is mostly in place, up to 95 %).

What was counted is shown: a small *92 % in place* next to the verdict of every check that has it, the counts in the details of the finding (*In place: tables 7 of 8, columns 51 of 52, measures 21 of 23 (92 %).
This check earns 92 % of its points.*) and in the exported report, and the readiness card says how far along the open checks of each kind are (*already in place: 88 % on average in the 3 open checks that measure it*).
A check that counts several kinds of objects takes the average of them, so that a small kind (the tables) weighs as much as a big one (the columns).

![Five rows of the Review page of a real model: the names pass; the descriptions, a showstopper, is a warning that is 92 % in place; the synonyms 65 %; the row labels 0 %; the default summarization 67 %](img/rayfin-26-progress-credit.png)

<sub>Rows of the Review page of the deployed app, on `ManufacturingOpsAIReady` (read only), taken on 2026-11-20. The chip says how much is in place; the verdict still says what is worth putting right.</sub>

The agents count, and the app holds them to it where it can. For the descriptions (`i09`) the application counts the in-scope tables, columns and measures and the ones that have a
description at all, and the agent must report tables, columns and measures with exactly those numbers of objects, and no more `done` than have a description: it takes off the descriptions it
judges empty, copied from the name, or contradicted by the model. A warning that says that everything is in place is a pass, so it is sent back, and so is a count that cannot be true. A
review saved before this existed has no counts and scores as it did.

A description check where every table is described, 81 of 83 columns and 33 of 41 measures (four have none, four say something the model contradicts) is 93 % in place: it earns 93 % of its share
(3.5 points of 3.75 when eight showstoppers apply) where a plain warning earned half (1.9).

## The showstoppers

Eight of these are marked critical in the checklist: five by Microsoft's own markers (`i17`, `i22`, `i25`, `i39`, `i44`) and three in the extra sections this edition adds
(`i57`, `i70`, `i71`). This edition also requires the names (`i08`) and the descriptions (`i09`) of the model, which the checklist does not mark, because they are what
Copilot reads first and the quickest things to put right. Each is shown with its reason on the Review page and in the report. The checks about a Data Agent (`i22`, `i39`, `i44`)
only apply when a Data Agent was chosen, and `i22` and `i25` are not applicable when there is nothing to compare or no verified answer.

| Check | Why it is worth fixing first |
|---|---|
| i08 Use clear, business-friendly names for tables, columns and measures | Copilot reads names literally. It cannot tell what TR_AMT or CustName stand for, so it picks the wrong field, or none. |
| i09 Add descriptions to tables, columns and measures | Descriptions are what Copilot reads to tell similar fields apart and to know what a measure means. Without them it guesses from the name. |
| i17 Select only relevant tables, columns and measures (AI data schema) | It decides which tables, columns and measures Copilot can use. Technical, duplicate or irrelevant fields in it make wrong picks likely. |
| i22 The tables selected in the Data Agent match the AI data schema | The Data Agent and Prep for AI must expose the same tables, or the agent answers from objects the model owner left out. |
| i25 Verified answers have 5 to 7 complete trigger questions | A verified answer returns a fixed answer when a question matches. Weak trigger questions bring back the wrong answer, or none. |
| i39 Select the same tables in the Data Agent as in Prep for AI | The Data Agent must select the tables prepared in Prep for AI; a mismatch makes it query objects nobody prepared. |
| i44 No model-specific instructions at Data Agent level | Model-specific rules at Data Agent level conflict with the model's own AI instructions and apply to every source. |
| i57 Measures return correct results | If key measures return errors, unexpected blanks or inverted logic, every answer built on them is wrong. |
| i70 Realistic business questions can be written from the model | If realistic business questions cannot even be written from the model, Copilot will not be able to answer them either. |
| i71 The queries behind those questions run and return plausible values | The queries behind realistic questions have to run and return plausible values; errors and empty results are what people would see. |

Three checks that the checklist or earlier editions marked critical are **not** showstoppers now: the speed pattern *Avoid FILTER over entire tables* (`i58`), which is a
performance rule, *The Q&A setting is on* (`i78`), a setting that does not apply to a model prepared with the Copilot tooling experience (the service makes the switch unavailable), that Microsoft is retiring (announced for February 2027) and that the app often cannot read, and the star schema
(`i01`), which is strongly recommended.

**The AI data schema when none was saved.** Copilot then uses every field that is visible in the model (the hidden ones are excluded from it), so `i17` judges those:
a model whose visible fields are already business fields gets a **warning** (save a selection that matches the scope, so that what the model gains later is not given to the
AI unless someone chooses it), and it **fails** only when technical or helper fields (keys, ids, audit or sort columns, helper measures) are visible and nothing keeps them
from the AI. The dependencies of the selected measures (`i18`, an important check) are a warning at most: the engine computes a measure whatever the selection, and the advice
is to select its dependencies in the AI data schema, where a field can be selected while it stays hidden in reports. `i17` never counts such a dependency as a technical field,
so following the advice of `i18` does not make `i17` warn.

## Strongly recommended, never required

An **important** check can be strongly recommended: it is worth doing early, it has a blue label of its own, and it never stops the approval or holds the verdict back.
There is one today. The checklist marks it critical; this edition does not, because many models answer well without it, restructuring a model is the one change that cannot
be made in an afternoon, and the evaluation says whether yours needs it.

| Check | Why it is strongly recommended, and not required |
|---|---|
| i01 Use a star schema with clear fact and dimension tables | Copilot joins facts to dimensions through the relationships, so a clear star schema gives the most reliable numbers. Many models answer well without one: the evaluation shows whether yours does. It never stops you. A model that is not a strict star schema but answers correctly is a warning at most; this check fails only when relationships give wrong or missing answers, such as filters that do not reach a fact table. When restructuring is not worth it, keep the model as it is: the check then counts as handled. |

It counts like any other important check, in the 15 points of that tier. The row says so on the Review page, and when it fails, its finding names the answers that go
wrong and the relationship that causes them (for example, asset filters that do not reach the production table), not the shape of the model. If your model is not a star
schema and its evaluation is good, nothing more is asked of you; if the evaluation shows wrong numbers on questions that join several tables, the structure is the first
place to look, and the Improve tab says what it can and cannot change (flattening a snowflake needs Power Query or the source). When the change is not worth it, tick
**Keep as is**: the check counts as handled ([Done, or keep as is](#done-or-keep-as-is)).

## The nice-to-have checks

These improve a model at the margin, or only matter in some setups. A model works without them, and the evaluation shows whether they matter for yours. Because none of them is
required, none is ever shown as a failure: the agents are told to record a warning at most, and the app records a warning if one says *fail* (the finding keeps its words, so you still see what is missing). A review saved by an earlier edition may still hold a *fail* for one of them: it is read as it was saved (it earns nothing, and it neither stops the approval nor holds the score) until you run the review again.

| Check | Why it can wait |
|---|---|
| i03 Analyze model size and memory | Size and memory matter for refresh time and cost, not for what an AI assistant answers. |
| i04 Direct Lake optimizations | A speed tuning that only applies to Direct Lake models. |
| i10 Add synonyms | Helps match alternative words, but descriptions and AI instructions already cover most of it. |
| i11 Define a row label | A hint about what one row of a table is: helpful, rarely decisive. |
| i23 Identify the most common questions | Preparation for verified answers, which are an optional shortcut. |
| i24 Create verified answers | Verified answers are an optional shortcut for the questions asked most; the model works without them. |
| i26 Formal and conversational phrasings in verified answers | Makes a verified answer match more often. |
| i27 Up to 3 filters per verified answer | Makes a verified answer more flexible; it works without. |
| i34 Default groupings and analysis preferences | A preference that saves people from rephrasing. |
| i35 Example DAX queries in the AI instructions | Useful for complex patterns only. |
| i40 Test and validate responses before adding AI instructions | A way of working; the Evaluate tab tests the model itself. |
| i45 Test responses before adding AI instructions | A way of working; the Evaluate tab tests the model itself. |
| i47 Identify which configuration needs adjustment | A way of working. |
| i48 Analyze slow responses | A tuning step for when answers are slow. |
| i51 Automated evaluation with the Python SDK | The Evaluate tab tests the model with its own questions. |
| i52 Download and review the diagnostics logs | A debugging aid. |
| i53 Iterate on configuration | A way of working. |
| i54 Git and Deployment Pipelines for the Data Agent | Lifecycle management of the Data Agent. |
| i55 Data Agent description | Helps people find the agent; it does not change its answers. |
| i56 Publishing instructions for Microsoft 365 Copilot | Only matters when the agent is used in Microsoft 365 Copilot. |
| i59 Use variables (VAR/RETURN) | Readability and speed of complex measures. |
| i61 Avoid IFERROR and ISERROR | Hygiene: the result is the same when the measure is right. |
| i63 Qualify column references | Style. |
| i64 Use SELECTEDVALUE | Style. |
| i66 Prefer measures and source columns over calculated columns | Hygiene and model size. |
| i67 Return BLANK instead of 0 | Style; wrong numbers are caught by the checks that run the measures. |
| i68 Use the right query patterns | Hygiene. |
| i79 Descriptive visual titles in connected reports | Only affects how a Data Agent reads existing reports. |

## Everything else is important

The other 41 checks (35 of them apply without a Data Agent) are the ones that make answers accurate, fast and easy to trust: the star schema (strongly recommended), data
types, explicit measures, the default summarization, duplicate measures, what the AI data schema leaves out, the AI instructions that define terms, periods and preferred
measures, the DAX that decides correct totals and time intelligence, and the checks that run realistic questions. They are 15 points of the score. Fix them in the order
that helps most; the Improve tab prepares the changes the app can propose.

## Checks that are left out

A review can leave out the important checks, the nice-to-have checks or both (**Checks to run** on the Review page): that is the way to a shorter review when the time matters more than the
last points. The showstoppers cannot be left out, because they decide whether the model can be enabled, and the final approval does not depend on anything else. A check that is left
out is not part of the review: it is not run, not shown, not scored and not in the executive summary, which says that some checks were skipped. What was saved for it stays, and comes back
when the kind is run again.

The score is read out of what was checked, so that leaving checks out neither rewards nor punishes the model:

- **A kind of check that is left out entirely is worth no points.** The 100 points are the checks (30 for the showstoppers, 15 for the important checks, 5 for the nice-to-have ones) and the
  evaluation (50). Without the nice-to-have checks the checks can earn 45, and what was earned is read out of 95 and shown out of 100: a model that earns 79.4 of those 95 scores 84, as it
  would have if the five points had been earned in the same proportion. Before an evaluation counts, the score is shown out of 45 instead of 50, and the caps (a showstopper that fails
  keeps the score out of the high band, 79 of 100 being 35 of 45) and the bands follow.
- **Some checks of a kind left out** (a review that skipped part of a kind, which the page does not offer today) are scored over the checks of the kind that ran, as when a check does not apply.
- **The review is never "Ready to enable".** The card lists the skipped checks as a caveat ("18 checks were skipped by choice (nice to have), so the score covers only the checks that ran"),
  and the verdict is *Can be enabled, with caveats*: something was not looked at, so "nothing is left to say" would not be true.

Skipping is a choice about what to look at, not a judgement of the checks: a check that is left out is not "passed". Run the full review before you rely on the score of a model.

## What this does not tell you

The readiness comes from the checklist and from the evaluation, so it says nothing about what neither looks at: **who may see which rows** (row-level and
object-level security decide what Copilot can show each person, so check the roles of the model before you enable it), the quality of the data itself, how
fresh it is, or whether Copilot in your tenant is switched on for the people you have in mind. The evaluation is a simulation of an AI assistant, not
Copilot, and an agent can judge a check wrongly: that is why the sign-off is yours, and why a showstopper you checked yourself can be marked done.

## Where it is in the code

The tiers, the points and the verdicts are in [`rayfin-app/packages/functions/src/readiness.ts`](../rayfin-app/packages/functions/src/readiness.ts), computed on the
server with the findings, your sign-offs and the evaluation, so the page and the final approval always agree. The final approval is never refused for a failing
showstopper or a missing evaluation: the server only gives advice (`approval.ts`) and checks who you are. The two decisions of this edition (the names and descriptions are required, a star schema is only strongly recommended)
are two short lists in that file, matched by the words of each row like the nice-to-have checks, so the checklist file itself stays as Microsoft publishes it. Tests pin the
lists of showstoppers, strongly recommended and nice-to-have checks and this page. The kinds of check that a review runs are kept with the review (`ReviewRun.scope`, read by `scoped` and `skippedCounts` in
[`runs.ts`](../rayfin-app/packages/functions/src/runs.ts) and changed by `setReviewScope`), and `assessReadiness` is told how many checks of each kind were left out. See
[Final approval](architecture.md#user-sign-in-scoped-selection-remediation-sign-off-and-final-approval) for how the approval is recorded.
