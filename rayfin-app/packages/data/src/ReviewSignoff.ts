import { boolean, date, entity, role, text, uuid } from '@microsoft/rayfin-core';

/** One row per run and checklist item: the user's confirmation that the remediation was carried out. */
@entity()
@role('authenticated', '*', { policy: (claims, row) => claims.sub.eq(row.owner_id) })
export class ReviewSignoff {
  @uuid() id!: string;
  @text({ max: 200 }) owner_id!: string;
  @uuid() runId!: string;
  @text({ max: 20 }) itemId!: string;
  @boolean() done!: boolean;
  @text({ max: 32 }) statusAtSignoff!: string;
  @date() findingUpdatedAt!: Date;
  @date() updatedAt!: Date;
}
