import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testStore } from './helpers/store.mjs';
import {
  DEFAULT_CONTEXT, MAX_BACKUPS, MAX_PROPOSALS, addChange, contextText, deleteOperationTarget, deleteProposals, findBackup, itemsOf, listBackups, listChanges,
  listChangeRecords, listProposals, loadOperation, loadOperationTarget, loadPackedBackup, parseContext, parseStoredProposal, proposalId, readContext, saveBackup,
  saveContext, saveOperation, saveOperationTarget, saveProposal,
} from '../dist/improveStore.js';
import { readArtifact, writeArtifact } from '../dist/store.js';

const run = '00000000-0000-4000-8000-000000000001';
const proposal = (itemId, extra = {}) => ({
  id: proposalId(run, itemId), itemId, title: `Item ${itemId}`, summary: 'Adds descriptions to 2 measures', route: 'agent-editable', risk: 'safe',
  warnings: ['Check the wording'], ops: [{ path: 'definition/tables/A.tmdl', kind: 'description', risk: 'safe', object: 'A[ID]', note: 'Adds a description' }],
  files: [{ path: 'definition/tables/A.tmdl', added: 2, removed: 0 }], diffHtml: '<p>diff</p>', createdAt: '2026-11-11T10:00:00.000Z', baseFingerprint: 'a'.repeat(64),
  edits: [{ path: 'definition/tables/A.tmdl', oldStr: 'x', newStr: 'y', replaceAll: false }], ...extra,
});
const backup = (extra = {}) => ({ packed: 'H4sIAAAA', fingerprint: 'b'.repeat(64), reason: 'manual', label: 'Backup', partCount: 3, bytes: 1200, ...extra });

test('the context is validated: both choices are required, the business text is trimmed and bounded', () => {
  assert.deepEqual(parseContext({ consumption: 'both', stability: 'unknown', business: '  Margin means gross margin.  ' }), { consumption: 'both', stability: 'unknown', business: 'Margin means gross margin.' });
  assert.deepEqual(parseContext({ consumption: 'reports', stability: 'stable' }), { consumption: 'reports', stability: 'stable', business: '' });
  for (const bad of [null, [], 'text', {}, { consumption: 'both' }, { consumption: 'x', stability: 'stable' }, { consumption: 'both', stability: 'soon' }]) assert.throws(() => parseContext(bad));
  assert.throws(() => parseContext({ consumption: 'both', stability: 'stable', business: 'x'.repeat(2001) }), /at most 2,000 characters/);
  assert.equal(parseContext({ consumption: 'both', stability: 'stable', business: 'x'.repeat(2000) }).business.length, 2000);
});

test('the context is saved per review, defaults when absent and ignores a damaged record', async () => {
  const { ctx } = testStore();
  assert.deepEqual(await readContext(ctx, run), DEFAULT_CONTEXT);
  await saveContext(ctx, run, { consumption: 'conversational', stability: 'changing', business: 'Sales are in EUR.' });
  assert.deepEqual(await readContext(ctx, run), { consumption: 'conversational', stability: 'changing', business: 'Sales are in EUR.' });
  assert.deepEqual(await readContext(ctx, 'other-run'), DEFAULT_CONTEXT);
  await writeArtifact(ctx, run, 'improve-context', '{"consumption":"nope"}');
  assert.deepEqual(await readContext(ctx, run), DEFAULT_CONTEXT);
  await writeArtifact(ctx, run, 'improve-context', 'not json');
  assert.deepEqual(await readContext(ctx, run), DEFAULT_CONTEXT);
  assert.match(contextText({ consumption: 'both', stability: 'unknown', business: '' }), /Business vocabulary and rules: none given/);
  assert.match(contextText({ consumption: 'conversational', stability: 'stable', business: 'FY starts in July.' }), /conversational BI.*stable.*FY starts in July\./);
});

test('proposal ids are stable per review and item', () => {
  assert.equal(proposalId(run, 'i08'), proposalId(run, 'i08'));
  assert.notEqual(proposalId(run, 'i08'), proposalId(run, 'i09'));
  assert.notEqual(proposalId(run, 'i08'), proposalId('00000000-0000-4000-8000-000000000002', 'i08'));
  assert.match(proposalId(run, 'i08'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('proposals are stored one per item, replaced when proposed again, listed oldest first and deleted with their content', async () => {
  const { ctx, rows } = testStore();
  assert.deepEqual(await listProposals(ctx, run), []);
  await saveProposal(ctx, run, proposal('i09', { createdAt: '2026-11-11T10:05:00.000Z' }));
  await saveProposal(ctx, run, proposal('i08'));
  await saveProposal(ctx, run, proposal('i08', { summary: 'Newer summary', createdAt: '2026-11-11T10:10:00.000Z' }));
  const listed = await listProposals(ctx, run);
  assert.deepEqual(listed.map((entry) => [entry.itemId, entry.summary]), [['i09', 'Adds descriptions to 2 measures'], ['i08', 'Newer summary']]);
  assert.deepEqual(listed[0].edits, [{ path: 'definition/tables/A.tmdl', oldStr: 'x', newStr: 'y', replaceAll: false }]);
  assert.deepEqual(await listProposals(ctx, 'another-review'), []);
  await deleteProposals(ctx, run, [proposalId(run, 'i09')]);
  assert.deepEqual((await listProposals(ctx, run)).map((entry) => entry.itemId), ['i08']);
  assert.ok(!rows.AgentArtifact.some((row) => row.name === `improve-proposal-${proposalId(run, 'i09')}`), 'the deleted proposal leaves no stored content');
  await deleteProposals(ctx, run, [proposalId(run, 'i08'), 'not-there']);
  assert.deepEqual(await listProposals(ctx, run), []);
});

test('drafts and no-change proposals survive storage, and a proposal that cannot be read is left out', async () => {
  const { ctx } = testStore();
  const draft = { target: 'AI instructions', title: 'Starter', text: 'Use [Margin].', steps: ['Open Prep data for AI', 'Paste'], warnings: ['Check it'] };
  await saveProposal(ctx, run, proposal('i30', { route: 'user-config', risk: 'none', ops: [], files: [], diffHtml: '', edits: [], draft }));
  await saveProposal(ctx, run, proposal('i78', { route: 'service-only', risk: 'none', ops: [], files: [], diffHtml: '', edits: [], noChange: 'The setting is in the service.' }));
  await saveProposal(ctx, run, proposal('i01'));
  const all = await listProposals(ctx, run);
  assert.equal(all.length, 3);
  assert.deepEqual(all.find((entry) => entry.itemId === 'i30').draft, draft);
  assert.equal(all.find((entry) => entry.itemId === 'i78').noChange, 'The setting is in the service.');
  await writeArtifact(ctx, run, `improve-proposal-${proposalId(run, 'i01')}`, '{broken');
  assert.deepEqual((await listProposals(ctx, run)).map((entry) => entry.itemId).sort(), ['i30', 'i78']);
});

test('a stored proposal is parsed defensively: unknown routes, risks and shapes are refused, sizes are bounded', () => {
  assert.equal(parseStoredProposal(null), undefined);
  assert.equal(parseStoredProposal({ ...proposal('i08'), route: 'anywhere' }), undefined);
  assert.equal(parseStoredProposal({ ...proposal('i08'), risk: 'fine' }), undefined);
  assert.equal(parseStoredProposal({ ...proposal('i08'), baseFingerprint: undefined }), undefined);
  const parsed = parseStoredProposal({ ...proposal('i08'), ops: [{ path: 'p', kind: 'dax', risk: 'extreme' }, { path: 'p', kind: 'dax', risk: 'review', object: 'x', note: 'y' }, 'text'], edits: [{ path: 'a' }, { path: 'a', oldStr: 'b', newStr: 'c' }], files: [{ path: 'a', added: 'x' }, 7], title: 't'.repeat(500) });
  assert.deepEqual(parsed.ops.map((op) => op.risk), ['review']);
  assert.deepEqual(parsed.edits, [{ path: 'a', oldStr: 'b', newStr: 'c', replaceAll: false }]);
  assert.deepEqual(parsed.files, [{ path: 'a', added: 0, removed: 0 }]);
  assert.equal(parsed.title.length, 200);
  assert.equal(parseStoredProposal({ ...proposal('i08'), draft: { text: 'x', steps: 'not a list' } }).draft, undefined);
});

test('a review holds a bounded number of proposals', async () => {
  const { ctx } = testStore();
  for (let index = 0; index < MAX_PROPOSALS; index++) await saveProposal(ctx, run, proposal(`i${String(index).padStart(3, '0')}`));
  await assert.rejects(saveProposal(ctx, run, proposal('i999')), /too many proposals/);
  await saveProposal(ctx, run, proposal('i000', { summary: 'Replaced' }));
  assert.equal((await listProposals(ctx, run)).length, MAX_PROPOSALS);
});

test('proposals that are saved at the same time are all kept: nothing is shared between them', async () => {
  const { ctx } = testStore();
  const items = Array.from({ length: 8 }, (_, index) => `i${String(index).padStart(2, '0')}`);
  // Every call to the database lets the others run, as it does when several requests are answered at once.
  const data = ctx.getDataClient();
  for (const table of Object.values(data)) {
    for (const method of ['create', 'delete']) {
      const original = table[method];
      table[method] = async (...args) => { await new Promise((resolve) => setImmediate(resolve)); return original(...args); };
    }
  }
  await Promise.all(items.map((itemId) => saveProposal(ctx, run, proposal(itemId, { summary: `Fix of ${itemId}` }))));
  const listed = await listProposals(ctx, run);
  assert.deepEqual(listed.map((entry) => entry.itemId).sort(), items);
  assert.ok(listed.every((entry) => entry.summary === `Fix of ${entry.itemId}`));
});

test('a proposal that is still being written is left out of the list, and the others are listed', async () => {
  const { ctx, rows } = testStore();
  await saveProposal(ctx, run, proposal('i08'));
  const partial = `improve-proposal-${proposalId(run, 'i09')}`;
  for (const part of [0, 2]) rows.AgentArtifact.push({ id: `partial-${part}`, owner_id: 'test-owner', referenceId: run, name: partial, part, content: '{"id"' });
  assert.deepEqual((await listProposals(ctx, run)).map((entry) => entry.itemId), ['i08']);
});

test('proposals of a review that were listed in the index of an earlier version are still listed, and a name the index kept for a proposal that is gone is not', async () => {
  const { ctx, rows } = testStore();
  await saveProposal(ctx, run, proposal('i08'));
  await writeArtifact(ctx, run, 'improve-index', JSON.stringify([{ id: proposalId(run, 'i08'), itemId: 'i08' }, { id: proposalId(run, 'i99'), itemId: 'i99' }]));
  await saveProposal(ctx, run, proposal('i09'));
  assert.deepEqual((await listProposals(ctx, run)).map((entry) => entry.itemId).sort(), ['i08', 'i09']);
  await deleteProposals(ctx, run, [proposalId(run, 'i08')]);
  assert.deepEqual((await listProposals(ctx, run)).map((entry) => entry.itemId), ['i09']);
  assert.ok(rows.AgentArtifact.some((row) => row.name === 'improve-index'), 'the old index is left alone: nothing reads it');
});

test('the first backup of a review is pristine and the oldest others are pruned beyond the limit', async () => {
  const { ctx, rows } = testStore();
  const first = await saveBackup(ctx, run, backup({ packed: 'first', createdAt: new Date('2026-11-01T00:00:00Z'), reason: 'before-apply' }));
  assert.equal(first.pristine, true);
  const ids = [first.id];
  for (let index = 1; index <= MAX_BACKUPS + 3; index++) {
    const saved = await saveBackup(ctx, run, backup({ packed: `backup ${index}`, createdAt: new Date(Date.UTC(2026, 10, 1, index)), label: `Backup ${index}` }));
    assert.equal(saved.pristine, false);
    ids.push(saved.id);
  }
  const listed = await listBackups(ctx, run);
  assert.equal(listed.length, MAX_BACKUPS);
  assert.ok(listed.some((entry) => entry.id === first.id && entry.pristine), 'the pristine backup is kept');
  assert.equal(listed[0].label, `Backup ${MAX_BACKUPS + 3}`, 'newest first');
  assert.ok(!listed.some((entry) => entry.id === ids[1]), 'the oldest other backup was pruned');
  assert.ok(!rows.AgentArtifact.some((row) => row.name === `backup-${ids[1]}`), 'and its content with it');
  assert.equal(await loadPackedBackup(ctx, run, first.id), 'first');
  await assert.rejects(findBackup(ctx, run, ids[1]), /was not found for this review/);
  await assert.rejects(loadPackedBackup(ctx, 'another-review', first.id), /was not found for this review/);
  assert.deepEqual(await listBackups(ctx, 'another-review'), []);
});

test('backup records carry what the page shows and normalise a reason they do not know', async () => {
  const { ctx, rows } = testStore();
  const saved = await saveBackup(ctx, run, backup({ reason: 'before-restore', label: 'Before restoring', partCount: 12, bytes: 4096 }));
  assert.deepEqual({ ...saved, createdAt: typeof saved.createdAt }, { id: saved.id, label: 'Before restoring', reason: 'before-restore', fingerprint: 'b'.repeat(64), partCount: 12, bytes: 4096, createdAt: 'string', pristine: true });
  rows.ModelBackup[0].reason = 'surprise';
  assert.equal((await listBackups(ctx, run))[0].reason, 'manual');
  assert.equal(rows.ModelBackup[0].owner_id, 'test-owner');
});

test('the change log is append-only, newest first, bounded and names the items a change was about', async () => {
  const { ctx } = testStore();
  assert.deepEqual(await listChanges(ctx, run), []);
  await addChange(ctx, run, { kind: 'export', outcome: 'info', actor: 'Test User', summary: 'Exported 2 proposals', detail: 'items:i08,i09', fingerprintBefore: 'a'.repeat(64), fingerprintAfter: 'c'.repeat(64) });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await addChange(ctx, run, { kind: 'apply', outcome: 'rolled_back', actor: 'Test User', summary: 'Tried to apply', detail: 'x'.repeat(2000), backupId: 'b'.repeat(40) });
  const log = await listChanges(ctx, run);
  assert.deepEqual(log.map((entry) => [entry.kind, entry.outcome]), [['apply', 'rolled_back'], ['export', 'info']]);
  assert.equal(log[0].detail.length, 1000);
  assert.equal(log[0].backupId.length, 36);
  assert.equal(log[1].backupId, undefined);
  const records = await listChangeRecords(ctx, run);
  assert.equal(records[1].fingerprintAfter, 'c'.repeat(64));
  assert.equal((await listChanges(ctx, run, 1)).length, 1);
  assert.deepEqual(itemsOf('items:i08,i09'), ['i08', 'i09']);
  assert.deepEqual(itemsOf('proposals:2;items:i70'), ['i70']);
  assert.deepEqual(itemsOf('nothing here'), []);
});

test('the running operation is saved without its target parts, which are stored once under their own name', async () => {
  const { ctx, rows } = testStore();
  assert.equal(await loadOperation(ctx, run), undefined);
  const record = {
    operation: { id: 'op-1', kind: 'apply', state: 'updating', message: 'Updating' }, kind: 'apply', actor: 'Test User', items: ['i08'], proposalIds: ['p1'],
    summary: 'Applies 1 proposal', expectedFingerprint: 'd'.repeat(64), finalized: false, baseFingerprint: 'a'.repeat(64),
  };
  await saveOperation(ctx, run, record);
  await saveOperationTarget(ctx, run, 'op-1', 'PACKED-TARGET');
  assert.deepEqual(await loadOperation(ctx, run), record);
  assert.equal(await loadOperationTarget(ctx, run, 'op-1'), 'PACKED-TARGET');
  await saveOperation(ctx, run, { ...record, operation: { ...record.operation, state: 'done' }, finalized: true });
  assert.equal((await loadOperation(ctx, run)).finalized, true);
  assert.equal(rows.AgentArtifact.filter((row) => row.name === 'improve-operation').length, 1, 'one record, replaced');
  await deleteOperationTarget(ctx, run, 'op-1');
  await assert.rejects(loadOperationTarget(ctx, run, 'op-1'), /not available/);
  await writeArtifact(ctx, run, 'improve-operation', '{"operation":{"id":"x"},"kind":"destroy"}');
  assert.equal(await loadOperation(ctx, run), undefined);
  await writeArtifact(ctx, run, 'improve-operation', 'garbage');
  assert.equal(await loadOperation(ctx, run), undefined);
  assert.equal(await readArtifact(ctx, run, 'improve-operation'), 'garbage');
});
