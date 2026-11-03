# Validation

How the repository is tested, and what was verified live. The dated entries further down are the engineering log of that work; the sections [Validation evidence](#validation-evidence-2026-10-31) and [Not verified](#not-verified) are the ones to read first.

## Developer validation

From the repository root, the deployment scripts have their own tests (Node's test runner, no dependencies):

```powershell
npm test
```

They cover the argument parsing and safety of `deploy.mjs`, `provision.mjs`, `deploy-rayfin.mjs`, `preflight.mjs`, `teardown.mjs` and `deploy-agents.mjs` against a fake Azure CLI, Fabric and Rayfin CLI (nothing reaches a cloud), the native agent definitions and Skill packages, and the repository itself (every link in the guides, the documented options, the secrets, the two steps in the README, the bundled checklist counts).

The Rayfin app is checked from `rayfin-app`, run serially:

```powershell
npm run typecheck
npm run build
npm run lint
npm test
npm run validate:functions
```

`npm test` includes frontend **and** functions tests. `packages/functions/src/types.ts` is the contract the frontend is typed against: `npm run validate:functions` fails if it drifts from the registered functions. The supported `rayfin dev functions apply` host regenerates it; for the user-scoped functions it was edited by hand to match the registrations and verified only by that validator, because the development host could not be run in the authoring environment.

A direct Foundry-engine harness can exercise a few items or the full model checklist with the deploying user's own Azure CLI identity (run `npm run functions:build` in `rayfin-app` first, and the environment must be deployed):

```powershell
node scripts\review.mjs "<semantic-model-url>" i09,i13
node scripts\review.mjs "<semantic-model-url>" all --summary --report-dir "<private-report-folder>"
node scripts\review.mjs "<semantic-model-url>" i02,i03,i07 --foundry-service-principal
```

The harness uses the same compiled engine, native agents, registered Skills and hosted MCP adapter. By default Foundry and Fabric calls use the deploying user's Azure CLI identity. `--foundry-service-principal` instead tests Foundry with the actual application identity from private deployment state; Fabric access still uses the operator's Azure CLI identity. It verifies source-definition fingerprints before/after and can export reports, but **does not validate Rayfin authentication, owner-token bindings, database persistence or browser behavior**.

Before calling a deployment end-to-end verified, test in the actual app: sign-in, model load, all applicable checks, matching counters/rows, reload persistence, executive summary, both report formats, and a real copy-only patch/ZIP. Verify the source definition is unchanged. Record permission/sign-in blockers rather than claiming that mocks or a management health check prove this flow.

## Following the README as written

The README is the only thing a person deploying this app has to follow, so it is tested as a script. [`scripts/acceptance.mjs`](../scripts/acceptance.mjs) does not carry a copy of
the commands: it reads them from the README of a fresh clone, in the order the README gives them, and runs them into an isolated environment of its own. Then it checks the result and removes
everything again.

```powershell
npm run acceptance -- --subscription <subscription-id>                  # about 30 minutes; real Azure, Entra and Fabric resources for that time
npm run acceptance -- --subscription <subscription-id> --dry-run        # clones, prints the plan, checks every command against its script; creates nothing
```

It needs what a deployment needs (an Azure CLI sign-in, azd 1.37 or newer, an active Fabric capacity, model quota) and signs in to nothing itself: the `az login` of the README is not run, the account
that is signed in is used. **Run it on a machine that is otherwise idle**: azd's Foundry extensions give every token request ten seconds, and a laptop that is busy with other work can exceed that
(a run failed in step 1 with that symptom while unit tests were running beside it, and did not recur on an idle machine; the teardown still left nothing behind). If the machine needs an option the README does not give (`--azd-path`, `--capacity-id`, `--location`, `--model-capacity`), it can be passed to the script and is added to
the README commands that take it. The report lists every difference from the README.

| Step | What is checked |
|---|---|
| Before anything is created | The Azure CLI is signed in; the environment name (default `smcacc` and four characters) and the workspace name are not used by anything: a resource group, a soft-deleted Foundry account, an app registration or a workspace of that name stops the run, so a real deployment can never be touched. The quota in use is recorded. |
| The clone | `git clone` of the README's own URL, with no folder named, and the README's `cd` must then find the folder the clone made. Everything after this is read from the README **of the clone**. |
| Every command, before the first is run | Each command is run with `--help` appended: every script parses its options before it does anything, so a command the script does not accept (a renamed script, an option moved to the other step) fails here, before it costs anything. |
| The README, step by step | The preflight, step 1 and step 2 are run as written, plus `--environment` and `--workspace-name`. A step that fails stops the rest; the teardown still runs. Two sentences of the README are checked against what the scripts print: step 1 names the command of step 2, step 2 ends with a check of the deployed app and prints the way in. (That check does not ask the app itself unless the Azure CLI was signed in with the `Item.Execute.All` permission, which the run does not do for you: it then reports that, as a warning.) |
| The address the new app got | The address step 2 reports is behind Azure Front Door and can take minutes to start answering. The run probes it itself (HTTP 401 or 403 is the app's answer for a protected UI), for up to 20 minutes counted from the end of `rayfin up`, and reports how long it took. One that never answers, or answers without a sign-in, fails the run. |
| The README's own commands for the rest of a deployment's life | The row "Check that a deployment still works" (`node scripts/smoke.mjs`), the teardown **preview** (which must delete nothing), and that the working tree of the clone is clean afterwards. |
| The end, whatever happened | The README's teardown command with the `--delete-workspace` that the same row says to add; then a look at the cloud: no resource group, soft-deleted Foundry account, app registration or workspace of the environment may be left, and the model quota in use is shown before, while deployed and after. |

`--keep` leaves the environment and the clone for inspection and prints the command that removes them; `--review-model <url>` also runs two real checks (`i01`, `i09`) through the new agents.
If the run is interrupted, what was created is removed before it ends. The full output goes to `infra/.deployment/acceptance/` (git-ignored).

What it does **not** do: sign a person in from a browser (the next section), run on a machine other than yours, or tell you that the preview services behave tomorrow as they did today. Run it
before a release, and whenever Rayfin, azd or the Foundry extensions publish a new version. The commands of the README and the guides are also checked on every push, without a cloud: each one must be
accepted by its script (`test/docs-commands.test.js`), and the acceptance script's own logic is tested against a fake cloud (`test/acceptance.test.js`).

### A ten-minute browser check

The check of a deployment ([`node scripts/smoke.mjs`](../scripts/smoke.mjs)) looks at the cloud resources, compares the names of the secrets the app holds with the ones it declares, and, once the Azure CLI has been signed in with the permission the app asks for
([`az login --scope …/Item.Execute.All`](deployment.md#check-a-deployment)), opens a session on the deployed app as the person who deployed it and calls two read-only functions, so it shows that the secrets, the database and the agents work. It cannot sign a person in from a browser,
because that needs their password and second factor. Do this once on a new environment, as a user who is not the deployer if you can:

1. Open the link the deployment printed. Fabric may first show its own **Sign in required** page: that is the platform's step. Sign in.
2. **Without** the tenant-wide approval (README, step 4) the app says that Microsoft needs a one-time approval that cannot be shown inside Fabric, and links to the app in its own tab. Open it, approve the permissions it lists once, and return.
   **With** the approval nothing is asked: the page says "Signing you in…" for a moment and shows the pickers.
3. The status shows **Microsoft Foundry agents ready**, the model deployment name and five agents. (If not: `node scripts/smoke.mjs` names the cause.)
4. The workspace picker lists the workspaces that account can see, without a click, and only those. Pick one, then a semantic model (and optionally a Data Agent), and **Load model**.
5. Select two or three rows and **Run selected**. Verdicts appear within about two minutes, each with its evidence and none of them *manual*.
6. Reload the page: **Resume last review** is offered and continues where it was.
7. Open the HTML report and the fix preview of a failed check: the preview is a diff, and nothing in the model was changed.
8. As a second user: their lists show only their own workspaces, and they see none of the first user's reviews.

Anything else is a defect to report, with the output of `node scripts/smoke.mjs` and, for a failed step, the trace the page keeps ([troubleshooting](troubleshooting.md)).

## The README, followed as written, live (2026-11-03)

[`scripts/acceptance.mjs`](../scripts/acceptance.mjs) was run against real resources four times. Runs 2 to 4 cloned the repository from GitHub with the README's own first command (run 1 cloned a local copy of its commit, which was not pushed yet); each ran the README's commands in an isolated environment, on Windows (ARM64) with Node.js 24.22.1
(an isolated install: the machine's default is 26; the scripts and the Rayfin CLI ran on 24, while the `npm ci` of the app's dependencies ran under the machine's own Node.js 26, as the `EBADENGINE` warnings in the log show), Azure CLI 2.91, azd 1.37.2 (first on `PATH`, so no `--azd-path` was needed) and the only active Fabric capacity (F8), which the preflight picked. The only differences from the README were the environment and workspace names
and `az login`, which is interactive and was already done.

| Run | Commit | Result |
|---|---|---|
| 1 | `205e50b`, from a local copy | **FAIL at step 2.** Preflight 30 s, step 1 13.5 min, step 2 9.5 min (exit 1). The check at the end of step 2 could not reach the address of the brand-new app: `UND_ERR_CONNECT_TIMEOUT` on four tries over about 70 s, while the older app's address answered HTTP 401 within 2.5 s from the same machine. Everything else in the check passed. The teardown (3.1 min) left nothing behind. |
| 2 | `c20f03c`, from GitHub | **FAIL at step 1** (4.6 min): `azd ai skill list failed: … AzureDeveloperCLICredential: exit status 1` after five attempts, while two unit-test runs (Node.js 20 and 22) were using the same laptop. This is the message azd gives when a token request exceeds its ten-second limit; that this was the cause was not proven. It did not recur in runs 3 and 4 on an idle machine, so this run is not held against the deployment, and it is why the acceptance guide says to run it on an idle machine. The teardown (3.0 min) left nothing behind. The clone from GitHub, the README's first command, worked. |
| 3 | `c20f03c`, from GitHub, machine idle | **PASS.** |
| 4 | `ce5fc65`, from GitHub, machine idle | **PASS** (the commit that ships the entry-point fix below; the deployment scripts were otherwise those of run 3). Preflight 30 s, step 1 14.2 min, step 2 7.1 min, the new address answered HTTP 401 3.3 min after `rayfin up` reported it, the README's own check 4.2 min (see the address bullet below), the preview deleted nothing, the working tree was clean, the teardown took 6.1 min and left nothing; the quota went 1000 → 1500 → 1000. This run did not repeat the two agent checks. |

After run 4 only these changed in the scripts: the number of tries of the hosting check for an address that is not new (4 → 6, because of what run 4 showed) and the wording of some messages and comments; the unit tests cover them, and no live run was made with them.

Run 3, step by step (the report that the script printed):

| README step / check | Result | Time |
|---|---|---|
| `git clone https://github.com/aantonellims/semantic-model-checklist-rayfin-foundry.git`, `cd …` | ok | |
| `node scripts/preflight.mjs --subscription …` | ok | 26 s |
| `node scripts/provision.mjs --subscription …` (step 1) | ok | 13.6 min |
| `node scripts/deploy-rayfin.mjs` (step 2) | ok, and its own check found no problem (two warnings: the tenant-wide approval is not granted yet, and the app itself was not asked, see below) | 7.0 min |
| The address step 2 reports answers HTTP 401 | ok, at the first probe, 2.7 min after `rayfin up` reported it | |
| `node scripts/smoke.mjs --environment …` (the README row) | ok | 83 s |
| `node scripts/teardown.mjs --environment …` (the preview) | ok: nothing was deleted | |
| The working tree of the clone is clean afterwards | ok | |
| `node scripts/review.mjs <model> i01,i09 --foundry-service-principal` (not in the README) | ok: `i01` warn, `i09` pass, the source model's definition unchanged | 2.5 min |
| `node scripts/teardown.mjs --environment … --yes --delete-workspace` | ok | 3.3 min |
| What was left in the cloud | nothing (no resource group, soft-deleted Foundry account, app registration or workspace); the model quota in use went 1000 → 1500 → 1000 | |

What this changed:

- **The check of a deployment met real resources for the first time, and four things were wrong that the fakes could not show**: `az cognitiveservices account show` does not accept `--ids`; the Azure CLI's usage errors end with documentation links, which the check reported instead of the error; the app's token exchange rejects the Azure CLI's ordinary token (it needs the `Item.Execute.All` permission, which takes one interactive `az login --scope …`), so asking the app itself became a warning that prints that command; and the address of the app does not always answer at once (run 1, and the next bullet). The test double for `az` now refuses any form of the four calls that was not verified live.
- **The address of the app is behind Azure Front Door, and connections to it are not always immediate.** In run 1 the new address did not answer within about 70 s of the first probe; in runs 3 and 4 the check at the end of step 2 reached it at its first try. In run 4 the same address, which had answered twice (at the end of step 2 and to the run's own probe), then refused four connection attempts in a row (`UND_ERR_CONNECT_TIMEOUT`, about 100 s) during the README's own check and answered on the fifth; an older address once did the same on one run of the check (probes of it a few minutes later, with curl and with Node, answered in under 2.5 s every time). The cause is not established (the machine's network, the Front Door edge that a name resolves to, or both). The check now asks again several times (12 tries 15 s apart for 15 minutes after a deployment, then a warning if there is still no answer; 6 tries 10 s apart for an older address, then a failure), and the acceptance run probes the address itself for up to 20 minutes and reports how long it took.
- **The secrets of the deployed app are read back by name for the first time** (`rayfin --json secret list`, authenticated with the Azure CLI's token; the earlier note that the command printed nothing was about the plain form). All six declared secrets were present on a fresh environment and on the long-running one. Values are never read.
- **Node.js 20, 22 and 24**: the 155 unit tests of the deployment scripts passed on Node.js 20.20.2 (with the files listed explicitly: `npm test` could not expand its quoted pattern before Node.js 21, so it now lists them), 22.23.4 and 24.22.1. Continuous integration now runs them on Node.js 20, 22 and 24 on Linux and Windows, and on 24 on macOS.
- **A script started through a link to its folder did nothing and exited 0.** The macOS job added to CI failed five tests. The six scripts that end with "if this is the entry point, run" (`preflight`, `deploy`, `smoke`, `teardown`, `deploy-agents`, `acceptance`) compared `process.argv[1]` with `import.meta.url`, and Node resolves links in the second but not in the first, so in a folder that is a link (the temporary folder of macOS is one; a directory junction on Windows reproduces it) a README command such as the teardown would "succeed" without doing anything. `isMain()` in `scripts/lib/cli.mjs` compares real paths, and a test starts all six scripts through a link. Continuous integration is green on all eight jobs.

**Not verified in these runs:**

- **Asking the app itself.** The check opens a session on the deployed app only when the Azure CLI has been signed in with the `Item.Execute.All` permission, which needs a person at a browser, so `getHostedState` and `foundryStatus` were never called by the check against a real app. The exchange and both calls were exercised against a stub of the HTTP layer with the real Rayfin SDK; the page of the app calls the same two functions, as seen working in the browser-driven runs on an earlier deployment. Whether `az login --scope …/Item.Execute.All` can be completed in a given tenant is also not known.
- A browser session on the new environment (sign-in, a review in the UI), and the tenant-wide approval of the sign-in (the check reports it as a warning until an administrator grants it).
- A live deployment on Node.js 20 or 22, or from macOS or Linux (their unit tests run in CI); a deployment by a user who is not an Owner of the subscription; a tenant where Fabric Apps (Rayfin) is not available.
- The one-command `node scripts/deploy.mjs` since the split into two steps: it runs the same code in sequence and is covered by the sandbox tests, but it was not run live (the two steps were).

## Deployment from a fresh clone (2026-11-02)

The deployment path of this repository was exercised for real, from a fresh `git clone`, into a new environment (`smcverify`, a new Fabric workspace on an existing
capacity, model capacity 100), with Node.js 26 (the default Windows install, `C:\Program Files\nodejs`), Azure CLI 2.91, azd 1.37.2 passed with `--azd-path`, and nothing but the commands in the README.

| Step | Result |
|---|---|
| `node scripts/preflight.mjs` | Passed; reported Node.js 26 as a warning (newer than the Rayfin CLI declares) and picked the only active Fabric capacity. |
| `node scripts/deploy.mjs` | Created the resource group, Foundry account, project and model deployment, both Entra app registrations, nine Skills, the MCP connection, five Copilot-harness agents (each verified after publishing), the Fabric workspace, the Rayfin app (UI, SQL database, user data functions) and the six secrets. It needed several runs: the first attempts stopped at defects found by this test (below), and each rerun resumed from the recorded state. |
| What was checked afterwards | Resource group tags; Foundry account (Entra-only); model deployment; role assignments (`Foundry User` for the service principal and the deployer); both app registrations (the sign-in app is a secretless public SPA with the six redirect URIs including the hosting origin, no implicit grant, six Power BI scopes); the four Fabric items; the protected hosting URL answers 401; the nine Skills and the connection in the Foundry project. |
| Two real checks through the new agents | `node scripts/review.mjs … i01,i09 --foundry-service-principal` against a sample model: both recorded verdicts in 77 s with the app's own service principal, and the source model's definition was unchanged. |
| A rerun with the stored secret removed | Reused the recorded workspace, found the agents unchanged and did not publish them again, appended a new client secret to the same app registration, left the sign-in app untouched ("already up to date"), set the secrets, and left the working tree clean. |
| `node scripts/teardown.mjs` | The preview deleted nothing. Deleting only the Fabric app removed its database and functions items with it. The full run (`--yes --delete-workspace`, 3.5 minutes) removed the workspace, the resource group, purged the soft-deleted Foundry account, deleted both app registrations and removed the local state. Afterwards no resource group, soft-deleted account, app registration or workspace of that environment was left, the model quota was back to what it had been, and the other deployment in the tenant was untouched. |

Defects this test found, all fixed with tests: the command was not quoted when its path contains a space (every default Windows install of Node.js); `azd env new` needs an azd project and a fresh
clone has none; azd prints `null` for an empty list; a credential or network hiccup on the first Foundry calls; an unexplained `fetch failed` on a Fabric read; `rayfin up` leaving a modified tracked file;
and agents being published again on every rerun.

One change made after that test was run live as well: `i40`, `i45`, `i49` and `i50` (the Data Agent tests that start from the AI data schema or the verified answers) now receive the Prep for AI digest. The engine harness ran the four of them, with this repository's compiled engine, against the sample AI-ready model and its Data Agent through the live agents of an existing deployment: four recorded verdicts (`warn`, `fail`, `pass`, `not applicable`), no `manual` and no error, in 6.5 minutes, and the model's definition was unchanged. `i50` is `not applicable` because that model has no verified answer. Verdicts are judged by a model, so a borderline status such as `i45` can differ from one run to the next.

**Not verified in this run:** a browser session on the new environment (sign-in, a review in the UI); Node.js 20, 22 and 24 on a fresh machine (24 was used for the earlier deployment of the same code, and the app builds and
tests run on 24 in CI); a macOS or Linux machine; a deployment by a user who is not an Owner of the subscription; and a tenant where Fabric Apps (Rayfin) is not available.

## The two-step deployment from a fresh clone (2026-11-02)

The same exercise was repeated for the two-step flow (`provision.mjs`, then `deploy-rayfin.mjs`): a fresh clone, the environment `smctwostep`, a new workspace "SMC Two Step",
Node.js 26, Azure CLI 2.91, azd 1.37.2 passed with `--azd-path` (the PATH has 1.30), and the commands of the README.

| Step | Result |
|---|---|
| `node scripts/preflight.mjs --subscription …` | Passed with one warning (Node.js 26). |
| `node scripts/provision.mjs --subscription … --environment smctwostep --azd-path …` (step 1) | Its preflight checked Azure, Entra, quota and azd, and nothing of Fabric. The first attempt stopped in the Foundry phase after 3.3 minutes (the defect below). After the fix, a rerun with azd's tenant cache made cold again completed in 12.2 minutes: nine Skills, the MCP connection and five agents, each verified after publishing. It ended by printing the command of step 2, with the environment. |
| `node scripts/deploy-rayfin.mjs --environment smctwostep --workspace-name "SMC Two Step"` (step 2) | 3.9 minutes. Its preflight checked Fabric access and the capacity only. It named the Foundry project step 1 had recorded, created the workspace on the only active capacity, installed the app's dependencies, printed and ran `rayfin up --dry-run` and `rayfin up --yes`, registered the sign-in app for the hosting origin the deployment reported, and set the six secrets (every `rayfin secret set` exited 0). The working tree was clean afterwards. |
| What was checked afterwards | The four Fabric items of the app (app, SQL database, SQL endpoint, functions) in a workspace on the capacity; the protected hosting URL answers 401; the sign-in app is a secretless single-page app with six redirect URIs and no implicit grant; the Foundry service principal app has one client secret; the resource group tags; the Foundry account has local authentication disabled; the model deployment (capacity 500); the service principal holds only *Foundry User*, on the account. |
| Two real checks through the new agents | `node scripts/review.mjs … i01,i09 --foundry-service-principal --environment smctwostep`: `i01` fail and `i09` pass in 83 s, with the app's own service principal; the model's definition was unchanged. |
| Step 2 again ("update only the app") | 2.0 minutes. It reused the recorded workspace, found the sign-in app "already up to date", set the secrets again, created no second workspace or app registration, and left the working tree clean. |
| `node scripts/teardown.mjs --environment smctwostep --yes --delete-workspace` | 3.0 minutes. Afterwards no resource group, soft-deleted Foundry account, app registration or workspace of that environment was left, the model quota was back to what it had been, and the other deployment in the tenant was untouched. |

The defect this test found, fixed with tests: **the first Foundry call failed with `AzureDeveloperCLICredential: exit status 1`** (three attempts, then again by hand). azd's Foundry extensions get their tokens by running `azd auth token` themselves and give it ten seconds.
The first request for a subscription has to look up its tenant, which azd then remembers in `subscriptions.cache` in its profile; on this machine (an ARM64 laptop, where each Azure CLI call takes about 2.5 s) that took longer than ten seconds, so the request was cut off before it could remember anything
(Windows reports a killed process as "exit status 1") and failed every time, until a request without the limit wrote the cache. The script now makes that request once, without the limit, before the first Foundry call, puts the azd given with `--azd-path` first on PATH so that the extensions use the version it checked,
and gives a credential hiccup five attempts instead of three. The same message was seen once in the earlier fresh-clone run, where the retry was enough.

**Not verified in this run:** reading the Rayfin secrets back (`rayfin secret list` printed nothing in a non-interactive shell, so the names rest on every `rayfin secret set` having exited 0 and on the earlier deployments of the same code, whose app reads them; done since, with `rayfin --json secret list`: see [2026-11-03](#the-readme-followed-as-written-live-2026-11-03)); a browser session on the new environment;
Node.js 20, 22 and 24 on a fresh machine; a macOS or Linux machine; a deployment by a user who is not an Owner of the subscription; and a tenant where Fabric Apps (Rayfin) is not available.

## Validation evidence (2026-10-31)

Measured on the deployment described in this guide, against one sample semantic model (13 tables, 29 measures). Treat the numbers as results from a preview platform whose behavior changed several times during this work, not as guarantees.

### Automated tests

- **Frontend 263, functions 181, deployment scripts 157 tests pass** (157 after the check of a deployment, the acceptance run, the address wait and the entry-point fix, which added the tests of `smoke.mjs` and `acceptance.mjs`, those that read every command of the README and the guides, and the one that starts the scripts through a link; 101 after the split into two steps and the azd warm-up, which added the tests of both scripts, their options and the README's two steps; 181 and 89 after the repository split, which added the tests that tie the Prep for AI evidence to the checklist items and those of the preflight, the teardown and the command runner; 263, 178 and 56 after the request limits, the single retry of a lone failed check and the kept traces described in [A step that waited two minutes for Foundry](#a-step-that-waited-two-minutes-for-foundry-2026-11-02-1225-utc); 260, 168 and 56 after the hand-back of verdicts and the session renewal in [The second vanished step](#the-second-vanished-step-and-what-the-database-showed-2026-11-02-0951-utc); 246, 152 and 56 after the lost-step recovery, 237, 142 and 56 before it, and 235, 116 and 55 before the removal of manual checks). Type checking, production build, lint and the function-contract validator also pass. They cover user-token validation, the silent Microsoft sign-in with the Fabric account as hint (including the full-page redirect fallback, its loop guard, the frame behavior, cross-user protection and blocked storage, and that the sign-in area claims neither "not configured" nor offers a button while the app is still reading its configuration), the pickers (including their keyboard behavior and the plain-language paused-capacity message), resuming, sign-off, the approval gate and its audit rows, one warning sign per critical check in both report formats, native conversation handling and restart logic, the status line, the final-window refusal and the time-limit note, step planning for heavy checks, losing and restoring a session, the time-bounded model search, agent/Skill definition checks (no harness built-in enabled, Learn policy in sync) and the deployment script's safety checks (including the tenant-wide consent grant and its read-only detection), and the reading of the Prep for AI parts (fixtures in the real layout, renamed objects, malformed or missing parts, the digest size limits, the instruction text framed as data, and which findings may be marked fixable), the refusal of a `manual` verdict, the report-level measure scan and the Data Agent digest (including how both reach the agent through the review function), the Git connection and findings evidence, and the time-limit rule for a verdict with no evidence behind it.

### Sign-in and resume update (2026-11-01)

Why a second sign-in was shown and a model was already loaded, and what changed:

- **Second sign-in.** The Rayfin session cannot read Power BI as the user (see [One sign-in, not two](architecture.md#user-sign-in-scoped-selection-remediation-sign-off-and-final-approval)), and the app's own Microsoft sign-in only asked for a click and an account every time, with no silent attempt. It now reuses the Fabric account's e-mail as the login hint and signs in silently.
- **Why it still asks once.** Microsoft Graph listed **no permission grant** for the sign-in app, so Microsoft could never answer silently: the first sign-in needs a consent (per user, or once for the tenant).
- **Preloaded model.** The page restored the account's latest saved review on every start. That review (`ManufacturingOps`) had been loaded before per-user sign-in and recorded no account, so it could not even be continued. The app now starts on the pickers, and only offers a review that can be continued as **Resume last review**.

Live checks on the redeployed app in Edge (standalone hosting URL, signed in to Fabric as the test administrator):

- The page opened with no model loaded, the checklist showed "Not run", and no review was offered (the old one has no recorded account).
- It tried to sign in silently, ended without an error message, and showed a single button, **Continue as &lt;the Fabric account's e-mail&gt;**, with the explanation that Microsoft needs one confirmation.
- Selecting it opened the Microsoft window directly on the *Permissions requested* screen for the sign-in app with that account already chosen (no account chooser, no password). The consent was **not** approved and no permission was granted.

### Automatic redirect sign-in (2026-11-01, later)

The button above was the remaining second sign-in, so the flow was reworked to follow the pattern Microsoft's own Rayfin examples use for calling Fabric as the signed-in user (an Entra SPA registration with delegated scopes, MSAL in the browser, the Rayfin e-mail as `login_hint`, silent first, full-page redirect as the fallback, tenant admin consent granted once). What was established, and from what:

- **No platform-provided user token exists.** Rayfin documents function connections (`ctx.Tokens`) as running as the app identity and its own end-to-end test matrix lists "function reads as the caller" as not supported for GA; current tooling rejects `services.functions.auth.type: delegated`; the Fabric host gives the app only a single-use handoff code and never the Fabric token; and connectors are bound to one item fixed in `rayfin.yml`. A Microsoft example app that lists workspaces as the user (Fabric Control Plane) uses exactly the MSAL pattern above and states that it needs admin consent.
- **What changed in the app.** No sign-in button, no pop-up, no relay page and no sign-out in the normal path. Silent first; at the top level of a tab, a full-page redirect that Microsoft completes by itself once a session and a consent exist; inside the Fabric frame, where Microsoft cannot show a page, a link to the app's own tab. A page that comes back without being signed in is not redirected again for five minutes.
- **Verified live (Edge, Fabric portal frame, build `98aacc4`, signed in to Fabric as the test administrator, consent not granted).** The app loaded with the five Foundry agents ready and showed no **Continue as** button, no pop-up button and no **Sign out**. It showed only "Microsoft needs a one-time approval that cannot be shown inside Fabric. Open the app in its own tab to finish; after that it signs in by itself." with the link.
- **Not verified at that point (done later the same day; see the next section).** Everything after the consent: silent sign-in in the frame, the top-level redirect completing, and the pickers listing the user's workspaces automatically. Granting the consent is a tenant-wide permission grant that needs the tenant administrator's approval, so it had not been done. To do it: `node scripts\deploy.mjs --subscription <id> --workspace-id <id> --skip-azure --skip-agents --use-azure-cli-token --grant-admin-consent`, or open the admin-consent URL the deployment prints.
- **Separate from this app.** Opening the hosting URL directly (not through the Fabric portal) first shows Fabric's own **Sign in required** page, because static hosting is `assetAccess: protected`. That gate belongs to the platform, not to this app.

### Consent granted, silent sign-in and the redesigned interface verified live (2026-11-01)

- **Consent.** Granted with `--grant-admin-consent` as the tenant administrator ("Tenant-wide consent granted"). Read back from Microsoft Graph: one `AllPrincipals` grant from the sign-in app to the Power BI service for `Workspace.Read.All`, `Item.Read.All`, `SemanticModel.ReadWrite.All`, `Dataset.Read.All`, `Item.ReadWrite.All` and `Dataset.ReadWrite.All`. A rerun of the deployment now reports "Tenant-wide consent is already in place".
- **Silent sign-in (Edge, Fabric portal frame, signed in to Fabric as the test administrator).** After a reload the app showed **Signed in as System Administrator** and listed the account's **98 workspaces** by itself: no sign-in button, pop-up, account chooser or second login.
- **User-scoped pickers.** Choosing a workspace listed the semantic models that account can see in it, and the Data Agent panel reported "No Data Agents you can access in this workspace".
- **Load, run and report.** A model whose workspace was on a paused capacity failed to load. Fabric reported "Premium capacity connection health issue", which the app now words as "The Fabric capacity that hosts this model is paused or not reachable… Resume the capacity, or choose a model in a workspace on an active capacity" (confirmed live after that change), and the message went away as soon as another workspace was chosen. A model on the active capacity loaded ("Loaded: Sales Analytics", step 2 "0 of 57 assessed"). **Run full checklist** started the Foundry agents ("Foundry agent checking Semantic Model Optimization: i01, i02, i03…") and **Stop after current batch** stopped after the first batch with **3 of 57 checks assessed** and one actionable item waiting for the sign-off. **Open full report** showed the partial report: two passes and one manual item with their evidence-based headlines, and "Not run yet" for the rest. After a reload the app offered that review as **Last review: Sales Analytics · Resume last review**, so the saved run persisted.
- **Browser autofill.** Edge offered a saved personal e-mail address over the workspace search box. The search boxes now switch autofill off, and the popup did not reappear in the live app afterwards.
- **Not exercised in this run.** The other 54 checks, the Done ticks and the final approval were not run live, and the app was not opened in a browser tab of its own (the standalone URL first shows Fabric's own **Sign in required** page; signing in there is the platform's step, not the app's). The app's own tab, the complete review and the sign-off were run later the same day; see the next section.

### Browser-driven end-to-end run in the app's own tab (2026-11-01, latest)

An AI agent drove a real Edge window with the computer-use tools, as the test administrator, against the deployed app on its standalone hosting URL. The model was a throwaway four-table star schema created for the purpose in the app's own workspace, with deliberately AI-unfriendly names (`TR_AMT`, `TR_QTY`, `CustName`) and no descriptions. It was deleted afterwards, together with its saved review (findings, sign-offs and conversation logs), and the other saved reviews were left alone.

- **Sign-in.** The first visit to the standalone URL shows Fabric's own **Sign in required** page (the platform's gate; a new window of the same browser profile did not show it again). After one click and choosing the account that was already connected, the app loaded and **signed in by itself**: "Signed in as System Administrator", 98 workspaces, five Foundry agents ready. A brand-new browser window of the same profile went straight to the app, with no gate and no sign-in step of its own. This is the app's own tab, which the earlier checks had not covered.
- **Choosing a model.** Typing in the workspace search box filtered the list to one workspace, choosing it listed the model created minutes earlier, and the Data Agent panel said "No Data Agents you can access in this workspace". **Load model** read the definition with the user's access and showed "Loaded: UX-test-throwaway", step 2 "0 of 57 assessed".
- **Running the checks.** **Run section** on *Semantic Model Optimization* (15 checks): in the first batch of three, one check passed and two ended as execution errors (the cause was not inspected; the app's design expects checks that share a backend step to run out of its time together). The app re-ran each of them on its own ("Foundry agent re-checking …: i02 on its own") and both returned real findings, so the section finished with no execution error (7 pass, 4 warn, 2 fail, 1 manual, 1 not applicable) in about 15 minutes. **Resume remaining checks** then ran the other 42 in about 16 minutes: **57 of 57 assessed** (21 pass, 6 warn, 5 fail, 21 manual, 4 not applicable, 0 errors). The saved run was cross-checked read-only in the database: 57 finding rows with those same counts, an executive-summary artifact, the prepared-questions artifact and run status `complete`.
- **Findings.** Opening a finding shows a drawer with the status, the one-line result, "What to do" bullets that name the real objects (`Sales[TR_AMT]`, `Customer[CustName]`, the technical keys to hide, the missing descriptions), collapsible **Technical details** (a rule, objects and fix table) and **Preview fix** (not run in this pass).
- **Sign-off.** Ticking **Done** on the seven actionable items of the first section updated "Remediation: n of 7", the step rail ("n of 7 done") and the approval panel immediately. The six warn and fail items showed **Not re-verified – re-run to confirm** (the tick is the person's statement while the automated result still reports a problem); the manual item did not. After a full page reload and **Resume last review** the progress was still "7 of 7 done" (saved per run and account).
- **Report.** **Open full report** opened the full-page report: status chips, "Partial review: 15 of 57 checks have results. The executive summary is not yet available.", a section navigator and collapsible per-check cards. **Download Markdown** produced a 501-line, 25 KB `readiness-report.md` with every finding and its evidence tables.
- **Approval gate.** The final-approval panel stayed locked and said exactly what was missing at each stage ("42 checks have not been run yet" and "7 items still need to be marked done", then "5 items", then "36 checks have not been run yet", then "25 items still need to be marked done" after the full run), with every action button disabled and the "cannot read these settings back" notice visible throughout.
- **Layout.** In a narrow window the header, the Foundry status card and the four-step rail restacked cleanly (the rail wrapped to two columns).
- **Defects found and fixed.** (1) For about a second at startup the sign-in area said "Microsoft sign-in is not configured for this deployment" before the real state appeared, because the app treated "configuration still loading" like "no sign-in registration". It now says "Signing you in…" while loading, shows the not-configured notice only when the deployment really has no registration, and shows nothing there when the configuration could not be read at all (the error banner explains). This is proven by unit tests that fail on the old code; the one-second startup moment itself was not captured live on the fixed build, only that the fixed build loads and signs in normally. (2) In the HTML report every critical check showed two warning signs (the checklist text already starts with one and the renderer added another), and the Markdown report had one stuck to the text; both reports now show exactly one, followed by a space. Both have regression tests that fail on the old code.
- **Observations.** The checks are driven by the page (one backend call per batch of up to three), so the tab has to stay open while a review runs; a closed tab loses nothing that was saved and **Resume last review** continues. A batch of three can lose some of its checks as execution errors ("did not finish within the time available for one step"); here the automatic single retry recovered both, at the cost of a few minutes. On a larger model the same thing happened to the first batch of every run; its cause was found later the same day and fixed (see the next section). On a model with no Prep for AI configuration, the AI-schema, verified-answer and instruction items ended as **manual** (21 of 57). That was the guidance's doing, not a limit of the platform: it told the agents these settings were not visible in the definition, when Fabric returns them (see [Prep for AI settings](architecture.md#prep-for-ai-settings-read-from-the-definition-not-guessed)); the guidance has since been corrected. A window that other windows covered stopped updating in the automation tool's view (it showed "21 of 57" for over ten minutes while the database already held every result) and caught up as soon as the window was restored; the review itself kept running. "Last review" is the account's newest review, not the browser session's, so two sessions of the same account share it.

### A failure on a larger model: causes, fixes and the re-run (2026-11-01, evening)

The first review of a real model (`ManufacturingOps`, 13 tables, 29 measures) failed twice in a row at its first step: `i01`-`i03` ended as "The agent could not complete this check", and the page then stopped with "HTTP Error 401 Completed findings have been saved. Reload the app and choose Resume last review to continue." Both were investigated with the same engine, agents and model from a workstation.

**The three errors (cause established).** Checks `i01`-`i03` shared one backend step of 190 s. Run alone, the same checks needed 50 s, 100 s and 163 s, so about 313 s of work in a step that holds 190 s, and the agent records nothing until it has finished investigating, so a step that runs out saves no verdict at all. The shared batch reproduced locally ended after 181 s with zero verdicts. It was not caused by a redeployment (the second failed run started 40 minutes after the last redeployment; Foundry's metrics for both windows showed only HTTP 200 and healthy latency) and not by the model deployment. It was latent before: in the browser run above two checks of the first batch also ended as errors, and the single retry hid it because they were light.

**Why a single heavy check was slow, unstable and sometimes wrong (cause established).** Alone, `i02` took 100 s in one run and ran out of its 190 s step in another; `i03` took 162 s and once reported a model size of 32.9 MB. The failing tool calls showed why: the agent guessed the columns of the `INFO.*` functions and every wrong guess cost a round. The queries that compute the real figures were then verified on the live engine: the model is 3,946,264 bytes (dictionaries 1,081,384 + data segments 2,864,880), or 3.76 MB, which is what the other `i03` run had reported.

**What changed.** Heavy checks run in steps of their own; the prompt carries a verified reference of the `INFO.*` columns and the memory queries, and a rejected query returns a correction; the agent can see the time left and is made to record before the step ends; the stall limit is 55 s; and a lost Rayfin session no longer ends in a bare HTTP error (see below). Details are in the [reliability notes](architecture.md#reliability-of-the-preview-harness).

**Re-run on the same model** (engine only, same agents; the app, database and browser are not involved):

| | Before | After |
|---|---|---|
| `i01`-`i03` as one shared step | 181 s, no verdict | no longer used |
| Same checks one by one | 50 s + 100 s + 163 s, 494 s with the failed batch (549 s elapsed) | 58 s + 88 s + 89 s = 235 s, three verdicts, no error |
| `i03` size | 3.76 MB in one run, 32.9 MB in another | 3.76 MB in each of two runs |
| `i03` rounds / tool calls | 9-10 / 25-30 | 5 / 13 (first run with the reference) |
| Three cheap checks (`i01`, `i04`, `i05`) in one step | not measured | 87 s, three verdicts |
| `i02` with only 120 s of budget (to exercise the wrap-up) | 113 s, no verdict (the agent was only asked to wrap up, and ignored it) | 79 s, verdict recorded after the "wrap up" and "final call" lines |

The question-validation chain also ran with the status line active: `i70` (question preparation) 113 s, `i72` 60 s and `i71` (running every saved query) 73 s, all with verdicts ("9 of 9 generated queries run and return plausible values").

**The HTTP 401 (cause not established).** The text comes from the Rayfin client library: it is thrown after the library has already tried to refresh the session once and retried the call, and it has no message because the gateway sends none. It appeared on the call that followed a three-minute step, in both runs. The app's own functions word their own sign-in problems, but a database call of a function that is refused for the same reason would surface as the same text, which made a second source conceivable: a step runs with the caller's session token, which the function cannot renew (see [The second vanished step](#the-second-vanished-step-and-what-the-database-showed-2026-11-02-0951-utc)). The token's lifetime has since been measured (24 h 5 min, see the trace line `session token: …`), which makes a token that ends in the middle of a step unlikely unless the session was nearly a day old. The static-hosting layer only protects the static files, and a default Azure CLI token cannot open a Rayfin session from outside the browser (it lacks `Item.Execute.All`), so the 401 could not be reproduced here. Nothing in the repository sets a session lifetime (`rayfin.yml` has no `expiryInMinutes` or refresh-token setting). One plausible contributor: the library keeps one session per browser profile and signs every tab out when one tab clears it, and several tabs of the app, including windows opened for these tests, were open in that profile (one of mine was found in Edge's "sleeping" state with the app still loaded, which is exactly the kind of tab that wakes up with a stale session). That is a hypothesis, not a finding. What changed: the page says "Your Fabric session ended, so the app could not continue", keeps the saved findings, remembers the review that was running, offers **Reconnect and resume** and, after the reload, restores that review and carries on with its unfinished checks once. This is covered by unit tests and has not been exercised against a real expired session.

### Prep for AI settings read from the definition (2026-11-01, night)

The question was whether an agent can verify the verified answers and AI instructions instead of answering `manual`. For almost everything it can: Fabric returns them with the model definition. The earlier guidance, agent instructions and Skill said they were "not visible", so the agents never looked, and the previous saved review of the same model had recorded 14 of the 19 checks below as `manual` (and `i10` and `i17` as `fail`).

**What Fabric returns** (checked on the real model and on a test copy). The definition of `ManufacturingOps` has `Copilot/schema.json`, `Copilot/examplePrompts.json` (8 prompts), `Copilot/settings.json`, `Copilot/Instructions/version.json` and `definition.pbism` with `qnaEnabled: false`; it has **no** `Copilot/Instructions/instructions.md` and no `Copilot/VerifiedAnswers`, which is what "not configured" looks like. Its AI schema selects everything (13 tables, 95 columns, 29 measures, all Visible). The Power BI remote MCP tool `GetSemanticModelSchema` agrees: no custom instructions and no verified answers. The test copy was made from Microsoft's public "AI ready" workshop model in the app's own workspace and deleted afterwards: Fabric returned its `instructions.md` (845 characters) and a schema with 5 tables, 43 columns and 18 measures excluded, and the MCP tool returned the same instructions.

**Runs of the compiled engine and the five republished agents** (Skill `semantic-model-review` version 4), checks `i10`, `i17`, `i21` and `i23`-`i38`:

| Model | Recorded | Errors | pass | warn | fail | not applicable | manual |
|---|---|---|---|---|---|---|---|
| `ManufacturingOps`: Q&A off, no instructions, no verified answers | 19 of 19 | 0 | 2 | 3 | 6 | 8 | 0 |
| Test copy of the "AI ready" workshop model: instructions and exclusions, no verified answers | 19 of 19 | 0 | 0 | 7 | 5 | 7 | 0 |

The source definition fingerprint was identical before and after each run. On `ManufacturingOps` the agents reported that Q&A is off and that no instructions and no verified answers exist, proposed five verified answers and glossary, time-period, default-date and metric-preference lines built from the model's real measures (including the five cryptic ones, `sls_amt_x` and the like), and listed which tables and columns to keep or exclude from the AI schema. On the test copy they read the real instruction text and found that its example DAX depends on a `Latest Date` measure that its own AI schema does not include, that sales, purchasing and inventory fields the example prompts ask about are excluded from the AI schema, and that `ProductionLog` has two date columns with no default stated. Checks that depend on something that does not exist (trigger questions without a verified answer) ended as `not applicable`, not as `manual`.

**Two defects found by these runs and fixed.**

- *Fix previews that could not work.* The agents marked "create verified answers" and "add AI instructions" findings as fixable, but the copy-only fix preview can only edit a file that already exists. The app now decides this itself: verified-answer findings (`i24`-`i27`) are never fixable, instruction findings (`i30`-`i38`) only when `instructions.md` exists with content, and `i23` only when `examplePrompts.json` exists. A rerun with the final code confirmed it on both models (`i24`, `i30` and `i33` not fixable on `ManufacturingOps`; `i35` and `i37` still fixable on the test copy, which has instructions).
- *Stale names.* The AI schema in `ManufacturingOps` still lists 39 columns under their old source names (`Plants[Name]`, `Lines[line_name]`) because they were renamed after it was saved. The digest first listed those old names, which would have sent people looking for columns that no longer exist. Schema entries are now matched to model objects by id (the schema's ids are the TMDL `lineageTag`s: all 137 objects matched), the digest uses the current names, and it says how many were renamed.

The rest of the checklist was re-run in the next section.

### Manual checks removed: every check run by an agent (2026-11-01, late night)

The request: nothing in the checklist may end as `manual`; for the verified answers, AI instructions, AI data schema, question-to-DAX validation, DAX best practices and Data Agent parts, an agent has to execute every line. The checks that were still handed to a person were the report-level measures (`i14`), the scope text (`i16`), the Data Agent table selection (`i22`), the trigger questions (`i29`) and the Data Agent sections (`i39`-`i56`). Each now has a procedure, and the evidence the agent cannot fetch itself (the report scan, the Data Agent digest, the Git connection, the findings so far) is collected by the function and handed over (see [Every check is run by an agent](architecture.md#every-check-is-run-by-an-agent)).

**Runs of the compiled engine with the five republished agents**, authenticated with the operator's Azure CLI identity (the Fabric calls, including the report and Git reads, therefore used a broader token than the app's own sign-in; see the permission note below):

| Run | Checks | Recorded | Errors | pass | warn | fail | not applicable | manual |
|---|---|---|---|---|---|---|---|---|
| `ManufacturingOps` (Q&A off, no instructions, no verified answers), all 57 checks, 40 min | 57 | 57 | 0 | 14 | 17 | 16 | 10 | 0 |
| Test copy of the "AI ready" model with the Data Agent `MfgOps_DA_AIReady_Agent`: `i14`, `i16`, `i22`, `i29`, `i39`-`i56` | 22 | 22 | 0 | 5 | 6 | 7 | 4 | 0 |

The source definition fingerprint was identical before and after both runs, and the executive summary of the first run now ends with *Changes only the Power BI service can make* instead of *Needs a person*. One batch of three checks stalled without a single tool call (185 s) and its checks were recorded when re-run on their own, as the app does.

What the formerly manual checks found:

- **`i52`** debugged the Data Agent's questions by running them and found a real model defect: every asset returned the same totals (46,704 units, 87.60 % OEE) because `Assets` reaches `Lines` and `ProductionLog` only through two inactive relationships.
- **`i22` and `i39`** compared the Data Agent with the AI data schema: the same 8 tables on both sides (`i22` passes), but the Data Agent selects 21 measures and columns that the schema excludes (sales, purchasing, `sls_amt_x` and others) and leaves six key columns out (`i39` fails).
- **`i40` and `i45`** ran five baseline questions without any instruction: two were usable as written, three needed a default time window or a definition of "available inventory".
- **`i46`, `i49`** ran and judged the queries behind the Data Agent's example questions and all 20 visible measures (all returned values); **`i51`** failed because the Data Agent has no few-shot examples to use as ground truth.
- **`i54`** read the workspace's Git connection (not connected) and said that the use of deployment pipelines could not be verified.
- **`i14`** found 2 reports in the workspace, 1 connected to the model, and no report-level measure. On a throwaway report that did have one (created in the app's workspace and deleted afterwards) the scan found it in about 6 s and the agent failed the check, naming the model measure that replaces it.
- **`i29` and `i50`** were `not applicable` on both models because neither has a verified answer, so the path that runs a verified answer's query was only exercised offline.

**Two defects found and fixed.**

- *An empty verdict.* In the full run `i57` (do the key measures return correct values) was recorded as `warn: verification was blocked`: the step ran out of time before the agent had read anything, so the verdict said nothing about the model, yet it would have carried a Done checkbox. A verdict recorded after every one of the agent's evidence requests was refused for lack of time is now not kept; the check becomes an execution error to re-run on its own. Re-run alone it found a real defect: `po_ok_flagish` divides all on-time purchase orders by the high-value ones (44.31 % instead of 20.78 %).
- *A permission the sign-in does not request.* The harness used a broad token, but the deployed app's sign-in asks for `Item.Read.All` and adds `Item.ReadWrite.All` only when a Data Agent is selected, whereas Fabric requires `Item.ReadWrite.All` to export a report definition. The page now requests that tier for the step that runs `i14` as well. The tenant-wide consent already covers it, so users are not asked anything; this was not exercised in a browser (see below).

### A step that vanished, and the recovery (2026-11-02)

During a full review of `ManufacturingOps` in the deployed app (run `fa000002…`, started 08:13 UTC) the page ended with "Request timed out after 245000ms Completed findings have been saved. Reload the app and choose Resume last review to continue."

**What the evidence shows.**

- The database held the findings of the eleven steps before it, each saved 25-154 s after the previous one, the last (`i64`-`i66`) at 08:33:48. The step after it, `i67` and `i68`, saved nothing, **not even an error row**: a step that runs out of its budget or fails always writes error rows, so this one never reached its save.
- The model account's request metric (Azure Monitor, one-minute buckets) shows 2 to 6 requests per minute for the whole review, 2 in the 08:34 minute (the first rounds of that step) and then **none for the next ten minutes**. A step that merely ran over its budget would have kept asking until its 190 s deadline. A local re-run of the same step, with the same compiled engine and agents, shows up in that same metric at 08:51-08:52 (so the zeros are not a reporting delay) and finished in 99 s with both verdicts.
- So the function stopped working about a minute after the step began, and the page waited its whole 245 s for an answer that never came.

**What is not established.** Why. A dropped connection that made the platform cancel the invocation, a restarted function host, or a defect of the app would all look like this. The host's logs are not reachable (no Application Insights is attached to the Foundry project, and the Rayfin CLI has no log command), the same step passes locally, and every code path that could outlast a step was read: the agent loop has a hard deadline, the regular-expression search runs under a hard timeout, the MCP client closes without waiting, and the error helpers use linear patterns. No defect that explains it was found.

**What changed.**

- *The page recovers* (see [Results and recovery](usage.md#results-and-recovery)): a step that never answers is no longer the end of the review. Seven specs cover it (plus two for recognising such a step), and five of them fail when the recovery is switched off.
- *The invocation budget counts from the start.* The agent used to get 190 s counted from when it started, after the access check, the snapshot load and the evidence had run outside any limit. It now gets what is left of 195 s (never more than 190 s, never less than 30 s). The workspace-name lookup, which also ran before the agent and was only bounded by a 190 s signal, now gives up after 15 s, and a failed lookup is no longer remembered (it could otherwise make every query of the step fail).
- *Every step writes a heartbeat* (`step-trace`, see [Troubleshooting](troubleshooting.md#troubleshooting)): its items, the last stage (agent round, tool call, saving) and `lastBeatAt` every 10 s. The closing write never holds the answer back for more than 4 s. If a step vanishes again, the record says where and when it stopped, which separates a lost connection (the step finished or failed on the server) from a lost host (the record stops mid-step). A race in its writer was found by a test and fixed: when the previous write had finished but had not yet cleared its marker, the closing "finished" write was dropped, so a finished step could have looked like a vanished one. A test now sweeps the possible timings (225 alignments; the old writer lost the closing write in 9 of them).

### The second vanished step, and what the database showed (2026-11-02, 09:51 UTC)

During a full review of `ManufacturingOpsAIReady` in the deployed app (run `da2e599c…`, started 09:42 UTC) the step of `i03` (the memory analysis, which runs alone) began at 09:51:00 and its finding was never saved; the check stayed "Not run". This time the agent had finished.

**What the evidence shows.**

- Foundry's own record (the app's service principal lists the responses of its own conversations) shows one conversation for the step, with rounds from 09:51:05 to 09:52:49, the last one calling `record_item_result`. The function was alive and answering the agent for those 108 s.
- The database's Query Store (the SQL statements the Rayfin data layer ran) shows the statements of the step's start at 09:51:00 (the ownership check, the snapshot read, the first trace write) and then **nothing from this run at all**: not the heartbeat writes, which until then had run every 10 s (31 trace writes in that hour), and not the findings. The `step-trace` still read `+0s started`, with `lastBeatAt` equal to `startedAt`.
- So for the whole step the database received nothing from the function while the function's calls to Foundry went on. The first lost step (08:33 UTC) is not shown to be the same fault: no Foundry conversation was ever created for it, and that version wrote no trace.

**What is not established.** Why the database went silent. A first hypothesis was that the caller's Rayfin session token, which is fixed when the call is made and cannot be renewed by the function, ended during the step: every database call would then be refused while the calls to Foundry and Power BI, which use other credentials, keep working. The trace later measured that token: it lasts **24 h 5 min** (`session token: 85506s left of 86700s`, twenty minutes after sign-in), so the hypothesis only holds for a session that was nearly a day old when the step began, and nothing shows that it was. It is unlikely and stays unproven. A database service, or the network path to it, that stopped answering this function for about two minutes would look the same, and so would the stall that was seen towards Foundry on the same day ([next section](#a-step-that-waited-two-minutes-for-foundry-2026-11-02-1225-utc)).

**What changed.** These do not depend on which of the possible causes it was.

- *A finished step's verdicts are never lost to a refused database.* When saving fails after the agent finished, the step answers with the verdicts, signed by the server (an HMAC over run, user and content), and the page saves them with one more call, `saveReviewFindings`, which writes nothing it did not sign. The checks are not run again. The same applies when the step runs out of its own time while saving. A step that prepares the validation questions (`i70`) keeps the plain failure, because its question set is saved separately.
- *The step answers before the platform gives up.* After 230 s it returns the verdicts if it has them, otherwise "The step did not finish in time" with the last stages it reached; the page handles that like a silent step.
- *The page renews its session before each step* when it would end within five minutes, so a step is sent with a session that outlasts it. A renewal that fails or takes over 10 s is ignored; the step that follows reports a session that really ended. With a 24 h token this is a precaution that is rarely needed.
- *The trace says more.* Its first write states how long the call's session token still had (`session token: 2950s left of 3600s`, from the token's own `iat` and `exp`; never the token). Each trace write is bounded to 8 s, so one stuck request can no longer keep every later heartbeat from being written, and refused writes are counted (`writesFailed`, `lastWriteFailure`). When a step hands its verdicts back, its trace travels with them and is left in the database by the call that saves them, which is the one write a step that lost its database could not make.
- The rows of the checklist that sent a person to a notebook were reworded and the Best Practice Analyzer finding got a **Rules assessed** line (see [Native agents and real Skills](architecture.md#native-agents-and-real-skills)).

Covered by function tests (the database refusing or never answering, tampered or foreign verdicts, the deadline with and without verdicts, the trace) and frontend specs (saving handed-back results, a failed save, an ended session, the renewal). **Not verified against the deployed runtime:** that a Rayfin session in the Fabric broker flow has a refresh token the renewal can use, and what made the database silent. A step that again goes silent shows `writesFailed`, `saved by the page` or, since the next section, a late heartbeat in its kept trace.

### A step that waited two minutes for Foundry (2026-11-02, 12:25 UTC)

During a full review of `ManufacturingOps` in the deployed app (run `17b124b6…`, started 12:17 UTC) the check `i02` (Best Practice Analyzer, which runs alone) ended as an execution error: "The agent could not complete this check", with the reason "This step timed out. Saved results are safe; retry the unfinished check." The other checks of the run, including the other heavy ones, completed normally. The page leaves such a check for **Re-run** (the button is disabled while the review is running, which is why it looked broken).

**What the evidence shows.**

- Foundry's record of the step's conversation (the app's service principal can list the responses of its own conversations) shows rounds 1 to 3 running normally from 12:25:05 to 12:26:13. The status line the app appends to the tool results of round 3 said that 105 s of the step remained, so those tools had finished within about a second. The next round was created at **12:28:12**, 119 s later, and recorded the verdict at 12:28:38. The step's own 190 s limit ended at about 12:28:13, so the verdict came too late and the check was saved as an error.
- That wait has no equal. Across every conversation the app has had (510, with 896 follow-up rounds) the time between one response finishing and the next being created has a median of 3 s and a 99th percentile of 13 s; this one was 119 s.
- Azure Monitor for the Foundry account shows no throttling or error in that window (every model request returned HTTP 200; no client errors, server errors or blocked calls) and no call of any kind for about two minutes. The delay was therefore between the function and Foundry, not inside the model.
- The request that starts a round had no limit of its own: only the step's 190 s deadline bounded it, so a request that was not answered used up the whole step, and the error said nothing about what the step had been waiting for.

**What is not established.** Why that one request took two minutes: a connection that stalled, a Foundry front end that accepted the work slowly, or the function itself being paused. The evidence cannot tell these apart (the heartbeat of that step was replaced by the next step's trace, and the function's logs cannot be read from here).

**What changed.**

- *Every request to Foundry has a limit of its own* (30 s). One that is not answered is asked again once. If that fails too, the step starts a fresh conversation when at least 100 s remain, and otherwise ends at once with "Foundry did not answer the request within 30 s, even when it was repeated". A wait that Foundry asks for (HTTP 429 or 5xx with `Retry-After`) is spent up to 45 s; a longer one is reported immediately instead of sleeping through the step. A step that still runs out of time says what it was doing: "This step timed out (last activity: round 4: asking the agent)".
- *The page retries a check that already had a step to itself once,* when it ends in an execution error (see [Results and recovery](usage.md#results-and-recovery)). With that, a one-off delay like this one heals by itself: the retry has a whole step.
- *The trace records the unusual and keeps it.* A repeated or slow request (`round 4: Foundry took 118s to accept the request`, `no answer within 30 s, asking again`, `Foundry answered HTTP 429, trying again in 12s`), a restart, and a heartbeat that comes late (`the function did not run for about 115s (a late heartbeat)`, which separates a paused function from a service that was slow) make the step's trace worth keeping: it is also written as `step-trace-<items>` (for example `step-trace-i02`), because the next step replaces `step-trace`. A step that fails, or ends with an execution error, keeps its trace the same way.

Covered by function tests (a request that is not answered and is asked again in the same conversation; one that never is, with and without time for a restart; a connection failure that is not repeated; a long and a short `Retry-After`; a slow request; the timeout message; the late heartbeat; which traces are kept and under which name) and frontend specs (the single retry, and where it does not apply). With the request limit switched off, the first of those tests reproduces the symptom exactly: the step ends after its whole budget with "This step timed out". **Not verified against the deployed runtime:** nothing was run in a browser, and the first slow request after this change is the real test; its kept trace says which of the causes above it was.

**An unrelated pause in the same run.** Between two steps (12:47:19 and 12:54:45) the page made no call for about seven minutes, nothing was running on the server, and then it carried on by itself. That is the pattern of a browser pausing a background tab: the review is driven by the open tab, so it waits while the tab sleeps. The page's state was not inspected, so this is consistent with the evidence, not established; the run was not affected beyond the delay.

### Live engine runs against a real model

These runs predate the removal of manual checks (see [Manual checks removed](#manual-checks-removed-every-check-run-by-an-agent-2026-11-01-late-night)), which is why one of them still lists `manual` verdicts. They use the compiled engine, the five published agents, the nine Skills and the Learn MCP exactly as the Rayfin functions do, authenticated as the app's Foundry service principal (Fabric access used the operator's own Azure CLI identity). They do **not** exercise Rayfin sign-in, the database or the browser. In every run the source model's definition fingerprint was identical before and after.

| Run | Configuration | Verdicts recorded | Time | Execution errors |
|---|---|---|---|---|
| A | Before the root-cause fixes | 37 of 57 | 56 min | 20: the whole DAX / question-validation section, plus one |
| B | Skill-file reads prevented, harness built-ins disabled | 51 of 57 | 71 min | 6: five DAX checks out of budget, one that coincided with republishing an agent during the run |
| B retry | Plus MCP requests kept out of application-tool steps | 6 of 6 re-run checks | about 6 min | 0, no stalls |
| C | Final configuration | **56 of 57**: 11 pass, 13 warn, 11 fail, 19 manual, 2 not applicable | 50 min | 1: `i17` (repeated preview stalls; it stalled again on two further attempts) |

- The executive summary was generated live by the summarizer agent from all 57 findings (56 from run C plus `i17` from run B) in 17 s, with Verdict, Top 5 actions, Quick wins and Needs a person sections.
- "fail" and "warn" are findings about the sample model, not application errors. The exported reports contain every finding with its evidence. Counts differ between runs because the agents judge a live model; none of the runs changed the model.
- A heavy check can use its whole 190 s step on retries after preview stalls and end as an explicit `error` (never an invented verdict). The page retries it once on its own with a fresh step; the UI's **Retry failed checks** re-runs those that still failed, one at a time.
- Earlier in this work: a native copy-only fix preview (98 s, four files changed on a copy, 26-file ZIP, source unchanged); a three-check batch (63 to 109 s); Fabric listing with the operator's token (98 workspaces, 2 models and 6 Data Agents in the test workspace); an approval request accepted (HTTP 204) on a throwaway dataset that was created and deleted for that purpose; a read-back of the Entra registration (single tenant, public client, 6 SPA redirect URIs, no secret, no permission grant, 6 delegated Power BI scopes); and the database tables created by deployment.

### Not verified

- **The deployed app asked by `scripts/smoke.mjs`.** The two read-only functions it calls after opening a session (`getHostedState`, `foundryStatus`) were never called against a real app by the check, because the one-time `az login --scope …/Item.Execute.All` that the app's token exchange needs is interactive; the exchange and the calls ran only against a stub of the HTTP layer, with the real SDK. See [the README, followed as written, live](#the-readme-followed-as-written-live-2026-11-03).
- **The full-page redirect sign-in at the top level of the app's own tab.** In the app's own tab the silent sign-in worked (see the browser-driven run above), so the redirect fallback was never needed there; it is covered by unit tests only.
- How the hosted sign-in behaves in a browser that blocks third-party cookies (the hidden request then cannot finish, and the page links to the app in its own tab).
- Whether the hosted Power BI MCP and Power BI's settings endpoint accept the granular delegated scopes issued to the sign-in app (they were verified with a broader Azure CLI token).
- Whether the Rayfin platform itself logs function arguments (the app never does), and the append-only behavior of approval rows (declared in the data model; deployment accepted it).
- The final approval's unlocked state, its confirmation dialog and both ways of recording it (the manual "I enabled this setting" attestation and the experimental **Apply automatically** call) were not exercised in the browser: the panel stayed locked, correctly, until every one of the 32 actionable items is ticked. They are covered by the unit and function tests only, and the approval request itself was accepted by Power BI earlier on a throwaway dataset (see above). Continuing a finished review is only possible while it is the account's newest one (loading a model always starts a new review), and another session of the same account had just started one, so the test review was not continued.
- The **Download HTML** button and **Preview fix** on a finding (both are covered by tests and by the earlier engine runs), and opening the final report after the executive summary was written (the summary artifact was saved, 1.6 KB, but its rendering in the report was not looked at).
- **The deployed app after the evening fix, in a browser.** The fix was deployed (the deployment finished without error), but the browser could not be driven afterwards: the Microsoft sign-in popup that Fabric's private-app gate opens stayed blank in the automation window. The new step planning therefore ran against the real model only through the engine harness, which uses the same compiled code as the functions, and the page logic (step planning, **Reconnect and resume**, the restore after a reload) is covered by unit tests only. The first full review run in the deployed app after this change is the real test.
- A review whose Fabric session ends in the middle of a long run. The cause of the HTTP 401 seen on a larger model is not established; the token a step carries was measured at 24 h 5 min (the first `session token: …` line of a step trace), which makes an expiring token unlikely unless the session was nearly a day old. **Reconnect and resume**, and the automatic restore and continuation after the reload, are covered by unit tests only: they were never run against a real expired session. If it happens again, note whether the app was open in one tab or several and how long the review had been running.
- `i17` in the final configuration, and any run longer than about an hour on a shared preview project.
- **Verified answers on a live model that has one.** Fabric accepted but silently dropped the `Copilot/VerifiedAnswers` parts sent through its REST create and update calls (also with the caller's own object id as contact), so none could be created for a test, and `ManufacturingOps` has none. The reader follows Microsoft's published sample files (parsed offline: title, visual type, five trigger questions, a filter and three fields) and the documented definition layout. Whether `getDefinition` returns a verified answer that was created in the Power BI service is the one assumption not checked live; the Power BI MCP `GetSemanticModelSchema` tool also reports verified answers and would be the cross-check. If a model that does have verified answers shows "none configured", this is the gap, and the troubleshooting table says what to do.
- **Whether trigger questions match** (`i29`, `i50`). Copilot's matcher has no API, so the agent runs the query of each verified answer's visual, analyses the overlaps between trigger questions and *simulates* the matching with paraphrases and near-misses (the finding says so). That path was only exercised offline: neither test model has a verified answer.
- **The removal of manual checks in the deployed app, in a browser.** It was validated through the engine harness (the same compiled engine and agents) and, for the way the review function collects the report scan, the Git connection and the findings so far, through function-level tests. Whether Microsoft issues the `Item.ReadWrite.All` tier silently for the report scan in the deployed tenant, and how the scan behaves for a user who has no read and write permission on some of the reports, were not exercised. A browser run of the deployed app was attempted after the deployment, but the automation could not drive it: the window exposed no page content, as in the earlier attempt. The first review in the deployed app after this change is the real test.
- **Checks that cannot be completed by any agent, by design:** the use of deployment pipelines (`i54`, no `Pipeline.Read.All`), the Data Agent diagnostics logs (`i52`, UI only), the Python evaluation SDK (`i51`) and reports in other workspaces (`i14`). The findings state each limit.
- **Why the steps of 2026-11-02 vanished or ran out of time.** See [A step that vanished](#a-step-that-vanished-and-the-recovery-2026-11-02), [The second vanished step](#the-second-vanished-step-and-what-the-database-showed-2026-11-02-0951-utc) and [A step that waited two minutes for Foundry](#a-step-that-waited-two-minutes-for-foundry-2026-11-02-1225-utc): the evidence rules out a budget overrun and a deterministic defect of the first step, shows that during the second the database received nothing from a function that was still talking to Foundry, and shows that during the third a request to Foundry was accepted 119 s after it was due. Why is not established in any of the three (the session token of the call ending mid-step, the first guess for the second, is unlikely: the token lasts 24 h 5 min). The host's logs cannot be read from here.
- **The recovery, the heartbeat, the hand-back of verdicts and the request limits in the deployed app.** The page's recovery is covered by specs (they fail when it is switched off) and the heartbeat by function tests, including a sweep for the race described above. The heartbeat did run in the Rayfin runtime (31 trace writes in the hour before the second vanished step), and its silence during that step is part of the evidence. The hand-back of verdicts (`saveReviewFindings`), the 230 s answer, the session renewal, the 30 s request limit with its repeat and restart, the single automatic retry of a check that failed alone and the kept traces were exercised by unit tests only; none was run in a browser against the deployed functions, and the first step that really loses its database or waits for Foundry is their real test.
- **The fix preview on Prep for AI findings.** Findings about an existing `instructions.md`, `schema.json` or `examplePrompts.json` can be marked fixable, but the preview was not run on those files, and whether the Power BI service applies an edited `Copilot/` part when a definition is pushed back was not tested.
- **The Prep for AI change in the deployed app, in a browser.** It was validated through the engine harness (the same compiled engine and the same agents), and the app was redeployed afterwards; the first review in the deployed app after this change is the real test.
