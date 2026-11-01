import { join } from 'node:path';
import { loadChecklist } from './core/checklist.js';
import { HEAVY_ITEMS } from './foundryGuidance.js';
import type { Section } from './engine.js';
import { resourceDir } from './resources.js';
import type { StoreContext } from './store.js';

export const checklist = (): Section[] => {
  const dir = resourceDir();
  const sections = loadChecklist(join(dir, 'checklist.md'), join(dir, 'checklist-extra.md')) as Section[];
  // The app sizes its backend steps from this flag, so the knowledge of which checks are expensive stays next to their guidance.
  return sections.map((section) => ({ ...section, items: section.items.map((item) => HEAVY_ITEMS.has(item.id) ? { ...item, heavy: true } : item) }));
};
/** Data Agent checks are only in scope when the review was started with a Data Agent. */
export const scoped = (url: string) => checklist().filter((section) => section.scope !== 'dataagent' || !!url);

export async function loadRun(ctx: StoreContext, id: string) {
  // Rayfin 1.36.2 findById() selects only the primary key, so fields are always selected explicitly.
  const rows = await ctx.getDataClient().ReviewRun.select([
    'id', 'modelUrl', 'dataAgentUrl', 'agentModel', 'displayName', 'status', 'createdAt',
  ]).where({ id: { eq: id } }).first(1).execute();
  const run = rows[0];
  if (!run || ['preparing', 'error'].includes(run.status)) throw new Error('Load the semantic model successfully before running checks.');
  return run;
}

export async function findings(ctx: StoreContext, runId: string) {
  return await ctx.getDataClient().ReviewFinding.select([
    'id', 'runId', 'itemId', 'status', 'headline', 'evidence', 'recommendation', 'fixable', 'updatedAt',
  ]).where({ runId: { eq: runId } }).first(100).execute();
}
