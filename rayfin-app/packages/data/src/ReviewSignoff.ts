import { boolean, date, entity, role, text, uuid } from '@microsoft/rayfin-core';

/** One row per run and checklist item: the user's decision about a finding, that the remediation was carried out or that the model stays as it is. */
@entity()
@role('authenticated', '*', { policy: (claims, row) => claims.sub.eq(row.owner_id) })
export class ReviewSignoff {
  @uuid() id!: string;
  @text({ max: 200 }) owner_id!: string;
  @uuid() runId!: string;
  @text({ max: 20 }) itemId!: string;
  @boolean() done!: boolean;
  /** What `done` means: "done" (fixed, or checked) or "kept" (reviewed, and the model stays as it is); absent in rows saved before it existed, which mean "done". */
  @text({ max: 16, optional: true }) decision?: string;
  @text({ max: 32 }) statusAtSignoff!: string;
  @date() findingUpdatedAt!: Date;
  @date() updatedAt!: Date;
}
