// The Evaluate phase of the journey (scripts/e2e/journey.mjs): the questions a business user would ask, written by the assistant from the model and spread over its subject areas,
// the run of a simulated assistant over them, the confidence it gives the model, and what is kept and exported. It only reads the model: it runs queries.
import fs from 'node:fs';
import { expect, groupBy, sleep, waitFor } from './ui.mjs';

const MAX_SHARE = 0.5;

async function readQuestions(page) {
  return page.evaluate(() => {
    const table = [...document.querySelectorAll('table')].find((candidate) => candidate.querySelector('caption')?.textContent === 'Test questions');
    if (!table) return [];
    const text = (element) => (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
    const heads = [...table.querySelectorAll('thead th')].map((head) => text(head).toLowerCase());
    const at = (name) => heads.findIndex((head) => head.startsWith(name));
    return [...table.querySelectorAll('tbody tr')].flatMap((row) => {
      const cells = [...row.querySelectorAll('td')];
      if (cells.length < heads.length - 1) return [];
      const cell = (name) => (at(name) >= 0 && cells[at(name)] ? text(cells[at(name)]) : '');
      return [{ id: text(cells[0]), text: cell('question'), difficulty: cell('difficulty'), category: cell('category'), area: cell('area'), type: cell('type'), status: cell('status') }];
    });
  });
}

const evaluatePanel = async (view) => view.panelText();

/** Deletes a question the way a person does: the Delete button of its row, and the confirmation that names it. */
async function deleteQuestion(page, id) {
  await page.getByRole('button', { name: `Delete ${id}`, exact: true }).click();
  const confirm = page.getByRole('dialog');
  await confirm.waitFor({ timeout: 15_000 });
  await confirm.getByRole('button', { name: 'Delete question' }).click();
  await waitFor(async () => (await page.getByRole('dialog').count()) === 0, { timeout: 60_000, every: 500, label: 'the deletion' });
}

export async function evaluatePhase(world) {
  const { page, view, report, step, options, state } = world;
  report.startPhase('5. Evaluate: write the questions, run them, read the confidence');

  await step('The Evaluate page opens on step 1', async () => {
    await view.tab('Evaluate').click();
    await waitFor(async () => /Write the test questions/.test(await view.bodyText()), { timeout: 90_000, every: 1_000, label: 'the Evaluate page' });
  }, { fatal: true });

  await step('The business context is the one Improve saved, or is suggested from the model and saved for both pages', async (entry) => {
    const box = page.getByLabel(/Business context/);
    const existing = (await box.inputValue()).trim();
    if (existing) {
      entry.detail = `shared with Improve: ${existing.length} characters`;
      if (state.suggestedContext) expect(existing.includes(state.suggestedContext.slice(0, 40)), 'the Evaluate page shows the context saved on the Improve page');
      state.businessContext = existing;
      return;
    }
    await page.getByRole('button', { name: /^Suggest context from model/ }).click();
    const card = page.getByRole('region', { name: 'Suggested business context' });
    await card.waitFor({ timeout: 6 * 60_000 });
    expect(/Model evidence/.test(await card.innerText()), 'the suggestion shows its evidence');
    await card.getByRole('button', { name: /^(Use suggestion as draft|Add suggestion to my context)/ }).click();
    state.businessContext = (await box.inputValue()).trim();
    expect(state.businessContext.length >= 60, `a real description (${state.businessContext.length} characters)`);
    await page.getByRole('button', { name: /^Save context for both pages/ }).click();
    await waitFor(async () => !(await page.getByRole('button', { name: /^Save context for both pages/ }).isEnabled().catch(() => false)) || /saved/i.test(await view.bodyText()), { timeout: 60_000, every: 500, label: 'the context to be saved' });
    entry.detail = `suggested and saved: ${state.businessContext.length} characters`;
  });

  await step('Write the questions: five batches, and the questions appear in step 2', async (entry) => {
    const began = Date.now();
    // --keep-questions: the questions an earlier run left on this review are the ones to run (the same questions before and after a change to the model).
    const kept = options.keepQuestions ? await readQuestions(page) : [];
    if (options.keepQuestions && !kept.length) throw new Error('--keep-questions: the page has no questions written by an earlier run to keep.');
    if (!kept.length) {
      await page.getByRole('button', { name: /^(Generate 25 questions|Write a new set of questions|Generate the remaining questions)/ }).first().click();
      // A set that is already written is replaced only after the person says so.
      const replace = page.getByRole('button', { name: 'Replace and write new questions' });
      if (await replace.waitFor({ timeout: 3_000 }).then(() => true, () => false)) await replace.click();
      let last = '';
      let started = false;
      await waitFor(async () => {
        const text = await view.bodyText();
        const batch = (text.match(/Batch (\d) of 5/) ?? [''])[0];
        if (batch) started = true;
        if (batch !== last) { last = batch; if (batch) console.log(`    [${Math.round((Date.now() - began) / 1000)} s] ${batch}`); }
        // The questions of an earlier set stay on the page until the first batch starts: the writing is over once a batch was seen and is gone (or nothing started within 90 s).
        return (started || Date.now() - began > 90_000) && !/Batch \d of 5/.test(text) && (await readQuestions(page)).length > 0 && /Write a new set of questions|Generate the remaining questions|Run evaluation/.test(text);
      }, { timeout: options.evaluateMinutes * 60_000, every: 5_000, label: 'the questions to be written' });
    }
    const rows = await readQuestions(page);
    state.questions = rows;
    const invalid = rows.filter((row) => !/Ready/.test(row.status));
    const difficulties = Object.entries(groupBy(rows, (row) => row.difficulty)).map(([name, group]) => `${name} ${group.length}`).join(', ');
    entry.detail = `${rows.length} questions in ${Math.round((Date.now() - began) / 1000)} s (${difficulties}); ${invalid.length} not ready`;
    report.metric('Evaluate: questions written', `${rows.length} (${difficulties}), ${invalid.length} not ready`);
    entry.screenshot = await view.fullShot('12-evaluate-questions');
    expect(rows.length >= options.minQuestions, `at least ${options.minQuestions} questions were written (${rows.length})`);
    expect(invalid.length <= 3, `at most 3 questions are not ready (${invalid.length}: ${invalid.map((row) => row.id).join(', ')})`);
    expect(new Set(rows.map((row) => row.text.toLowerCase())).size === rows.length, 'no question is written twice');
    expect(new Set(rows.map((row) => row.difficulty)).size >= 2, 'more than one difficulty');
  }, { fatal: true });

  await step('The questions cover the model: no subject area takes more than half of them', async (entry) => {
    const rows = state.questions.filter((row) => /Ready/.test(row.status) && row.type === 'Answerable');
    const coverage = page.getByRole('region', { name: 'Coverage of the model' });
    if (!(await coverage.count())) {
      entry.detail = 'no coverage card: the model has fewer than two subject areas, so the questions are spread over its measures instead';
      report.note('The coverage card was not shown for this model: it has fewer than two subject areas (display folders or fact tables), so the spread over areas could not be checked.');
      return;
    }
    if (!rows.length) {
      entry.status = 'skip';
      entry.detail = 'no ready, answerable question was written, so there is no spread to check';
      return;
    }
    const named = rows.filter((row) => row.area && row.area !== 'None');
    expect(named.length > 0, `the answerable questions are tied to the subject areas of the model (none of the ${rows.length} is)`);
    const groups = Object.entries(groupBy(named, (row) => row.area)).map(([area, group]) => [area, group.length]).sort((a, b) => b[1] - a[1]);
    state.areaSpread = groups;
    entry.detail = groups.map(([area, count]) => `${area} ${count}`).join(', ');
    report.metric('Evaluate: questions by subject area', entry.detail);
    expect(groups.length >= 2, `questions in at least two subject areas (${groups.length})`);
    expect(groups[0][1] / rows.length <= MAX_SHARE, `no area takes more than ${MAX_SHARE * 100}% of the questions (${groups[0][0]} has ${groups[0][1]} of ${rows.length})`);
    entry.screenshot = await view.shot('13-evaluate-coverage');
  });

  await step('A question opens (reference query and expected result), is edited and saved', async () => {
    const first = state.questions.find((row) => /Ready/.test(row.status) && row.type === 'Answerable');
    expect(first, 'the table has a ready, answerable question to open');
    await page.getByRole('button', { name: new RegExp(`details of ${first.id}$`) }).click();
    await page.getByRole('region', { name: 'Reference query', exact: true }).first().waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: `Edit ${first.id}`, exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ timeout: 15_000 });
    const field = dialog.getByRole('textbox', { name: 'Question', exact: true });
    // Saved with the text it already has: the app works the question out again and keeps it.
    await field.fill((await field.inputValue()).trim());
    await dialog.getByRole('button', { name: 'Save changes' }).click();
    await waitFor(async () => (await page.getByRole('dialog').count()) === 0, { timeout: 180_000, every: 1_000, label: 'the dialog to close after saving' });
    const kept = (await readQuestions(page)).find((row) => row.id === first.id);
    expect(kept && /Ready/.test(kept.status), `${first.id} is still ready after it was saved (it is "${kept?.status}")`);
  });

  await step('My own question with a reference query is run by the app, accepted, and can be deleted', async () => {
    const leftover = (await readQuestions(page)).find((row) => /one plus one/.test(row.text));
    if (leftover) await deleteQuestion(page, leftover.id);
    const before = (await readQuestions(page)).length;
    await page.getByRole('button', { name: /^Add my own question/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ timeout: 15_000 });
    await dialog.getByRole('textbox', { name: 'Question', exact: true }).fill('What is one plus one? (a check that the evaluation itself works)');
    await dialog.getByRole('textbox', { name: 'Reference query (DAX)', exact: true }).fill('EVALUATE ROW("Answer", 1 + 1)');
    await dialog.getByRole('button', { name: 'Add question' }).click();
    // The dialog closes when the question is saved and ready. It stays open, with the reason, when the question was saved but its reference query could not run.
    const outcome = await waitFor(async () => {
      if ((await page.getByRole('dialog').count()) === 0) return 'closed';
      const text = await dialog.innerText({ timeout: 1_000 }).catch(() => '');
      return /The question was saved, but it is not ready to run:[^\n]*/.exec(text)?.[0] ?? '';
    }, { timeout: 180_000, every: 1_000, label: 'the question to be saved' });
    const added = (await readQuestions(page)).find((row) => /one plus one/.test(row.text));
    if (outcome !== 'closed') {
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      if (added) await deleteQuestion(page, added.id);
      throw new Error(`the app saved the question but could not run its reference query (${outcome.replace(/\s+/g, ' ').slice(0, 260)})`);
    }
    expect(added, 'the new question is in the table');
    expect(/Ready/.test(added.status), `the new question is ready (it is "${added.status}")`);
    await deleteQuestion(page, added.id);
    expect((await readQuestions(page)).length === before, 'the table has the questions it had before');
  });

  await step('The questions export as CSV with their reference queries', async (entry) => {
    await page.getByRole('button', { name: 'Export questions' }).click();
    const file = await view.saveDownload(() => page.getByRole('menuitem', { name: /Questions as CSV/ }).click());
    const text = file.bytes.toString('utf8');
    const header = text.split(/\r?\n/)[0].toLowerCase();
    entry.detail = `${file.name}: ${text.split(/\r?\n/).filter(Boolean).length - 1} questions`;
    expect(/question/.test(header) && /difficulty/.test(header) && /reference/.test(header), `the CSV header names question, difficulty and reference query (${header.slice(0, 100)})`);
  });

  await step('Run the evaluation: a simulated assistant answers each question, blind, and the app scores it', async (entry) => {
    const began = Date.now();
    const proceed = page.getByRole('button', { name: /^Continue to step 3/ });
    if (await proceed.count()) await proceed.click();
    // "Run the evaluation again" when an earlier run is kept: the results of that one must not be taken for the results of this one.
    const runButton = page.getByRole('button', { name: /^Run (the )?evaluation/ });
    if (await runButton.isDisabled()) {
      // The page says why next to the button; that it says nothing would be a failure of its own.
      const reason = (await evaluatePanel(view)).match(/Every ready question is one that[^\n]*|Write or add at least one valid question first\.|Wait [^\n]*|Sign in[^\n]*|The Foundry agents are not ready[^\n]*/)?.[0];
      throw new Error(`the "Run evaluation" button is off, and ${reason ? `the page says: "${reason.slice(0, 200)}"` : 'the page gives no reason'}`);
    }
    await runButton.click();
    const running = /Starting the evaluation|\d+ of \d+ questions answered/;
    await waitFor(async () => running.test(await evaluatePanel(view)), { timeout: 3 * 60_000, every: 1_000, label: 'the run to start' });
    let last = '';
    await waitFor(async () => {
      const text = await evaluatePanel(view);
      const line = (text.match(/\d+ of \d+ questions answered/) ?? [''])[0];
      if (line && line !== last) { last = line; console.log(`    [${Math.round((Date.now() - began) / 1000)} s] ${line}`); }
      return !running.test(text);
    }, { timeout: options.evaluateMinutes * 60_000, every: 10_000, label: 'the end of the evaluation' });
    const text = await evaluatePanel(view);
    const refusal = /Fabric capacity is over its limits/.test(text) ? 'its capacity is over its limits'
      : /Power BI query service is blocking the requests of this app/.test(text) ? 'Power BI blocks the requests of the account' : '';
    if (refusal) {
      // The app stopped the run itself and said why: a state of the environment, which the app handled as it should.
      entry.screenshot = await view.shot('14-evaluate-refused');
      report.note(`The evaluation run stopped because Fabric refused its queries: ${refusal}. The app said so, kept what was answered and offered to continue the run when that has recovered.`);
      throw Object.assign(new Error(`Fabric refused the queries of the run because ${refusal}; the app stopped the run and said so: "${(text.match(/The (?:Fabric capacity is over its limits|Power BI query service is blocking the requests)[^\n]*/) ?? [''])[0].slice(0, 200)}"`), { blocked: true });
    }
    const noScore = (text.match(/Only \d+ of \d+ questions could be scored[^\n]*/) ?? [])[0];
    if (noScore) {
      // Power BI did not answer enough of the questions for a score to stand: the app said so and withheld the score, which is what it should do; it is no failure of the model or of the app.
      entry.screenshot = await view.shot('14-evaluate-no-score');
      report.note('The evaluation run has no score because the query service did not answer enough of its questions. The app said so, withheld the score and offered to ask those questions again.');
      throw Object.assign(new Error(`the query service did not answer enough questions for a score; the app withheld it and said so: "${noScore.slice(0, 240)}"`), { blocked: true });
    }
    expect(!/Every question ended in an error/.test(text), 'not every question ended in an error');
    expect(/questions? passed completely/.test(text), 'results were produced');
    const confidence = Number((text.match(/Confidence:?\s*(\d+)\s?%/) ?? text.match(/(\d+)\s?%\s*\n?\s*(?:High|Medium|Low)/i) ?? [])[1] ?? NaN);
    const passed = (text.match(/(\d+) of (\d+) questions? passed completely/) ?? []);
    state.evaluation = { confidence, passed: Number(passed[1]), of: Number(passed[2]) };
    entry.detail = `confidence ${confidence}%${passed.length ? `, ${passed[1]} of ${passed[2]} passed completely` : ''}, in ${Math.round((Date.now() - began) / 60000)} min`;
    report.metric('Evaluate: confidence', `${confidence}%${passed.length ? ` (${passed[1]} of ${passed[2]} questions passed completely)` : ''}`);
    entry.screenshot = await view.fullShot('14-evaluate-results');
    expect(Number.isFinite(confidence) && confidence >= 0 && confidence <= 100, `a confidence between 0 and 100 % (${confidence})`);
  }, { fatal: true });

  await step('The results say where the assistant missed and what to fix first', async (entry) => {
    const text = await evaluatePanel(view);
    for (const wanted of ['By difficulty', 'By category', 'Questions and answers']) expect(text.includes(wanted), `the results have "${wanted}"`);
    entry.detail = ['By subject area', 'What to fix first', 'Earlier runs'].filter((name) => text.includes(name)).join(', ') || 'the three standard blocks';
  });

  await step('The results export as Markdown, CSV and JSON', async (entry) => {
    const kinds = [['Markdown report', /\.md$/], [/^CSV/, /\.csv$/], [/^JSON/, /\.json$/]];
    const got = [];
    for (const [item, pattern] of kinds) {
      await page.getByRole('button', { name: 'Export results' }).click();
      const file = await view.saveDownload(() => page.getByRole('menuitem', { name: item }).click());
      expect(pattern.test(file.name), `the file is named like ${pattern} (${file.name})`);
      const text = file.bytes.toString('utf8');
      if (pattern.test('.md')) expect(/Evaluation report/.test(text) && /simulated/i.test(text) && /Confidence/.test(text), 'the Markdown report says what it is and states the confidence');
      if (pattern.test('.json')) expect(typeof JSON.parse(text) === 'object', 'the JSON parses');
      if (pattern.test('.csv')) expect(text.split(/\r?\n/).filter(Boolean).length >= 2, 'the CSV has rows');
      got.push(`${file.name} (${(file.bytes.length / 1024).toFixed(0)} KB)`);
    }
    entry.detail = got.join(', ');
  });

  await step('The Review page’s approval area shows the evaluation, and the tab shows its confidence', async (entry) => {
    expect(/\d+\s?%/.test(await view.tab('Evaluate').innerText()), 'the Evaluate tab shows the percentage');
    await view.tab('Review').click();
    await waitFor(async () => (await page.locator('[data-evaluation]').count()) > 0, { timeout: 60_000, label: 'the evaluation in the approval area' });
    const text = (await page.locator('[data-evaluation]').first().innerText()).replace(/\s+/g, ' ');
    expect(/\d+ ?%/.test(text), `the approval area names the score (it says: ${text.slice(0, 160)})`);
    entry.detail = text.slice(0, 160);
    entry.screenshot = await view.shot('15-approval-area');
  });

  await step('After a reload the last review comes back with its evaluation', async (entry) => {
    await page.reload({ waitUntil: 'load' });
    await waitFor(async () => /agents ready/i.test(await view.bodyText()), { timeout: 150_000, every: 1_500, label: 'the app' });
    await page.getByRole('button', { name: /^Resume last review/ }).click();
    await waitFor(async () => /Loaded:/.test(await view.bodyText()), { timeout: 150_000, every: 2_000, label: 'the review to come back' });
    const numbers = await view.reviewNumbers();
    expect(numbers.assessed > 0, `the assessed checks come back (${numbers.assessed})`);
    await view.tab('Evaluate').click();
    await waitFor(async () => /questions? passed completely/.test(await evaluatePanel(view)), { timeout: 90_000, every: 1_000, label: 'the results to come back' });
    const text = await evaluatePanel(view);
    const confidence = Number((text.match(/Confidence:?\s*(\d+)\s?%/) ?? text.match(/(\d+)\s?%\s*\n?\s*(?:High|Medium|Low)/i) ?? [])[1] ?? NaN);
    expect(confidence === state.evaluation.confidence, `the same confidence (${confidence}% after, ${state.evaluation.confidence}% before)`);
    entry.detail = `${numbers.assessed} checks assessed and ${confidence}% confidence restored`;
  });
}
