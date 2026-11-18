import { authenticated, date, entity, text, uuid } from '@microsoft/rayfin-core';

/** Append-only audit trail of every change the app applied to, restored on or exported for a reviewed model. */
@entity()
@authenticated(['read', 'create'], { policy: (claims, row) => claims.sub.eq(row.owner_id) })
export class ModelChange {
  @uuid() id!: string;
  @text({ max: 200 }) owner_id!: string;
  @uuid() runId!: string;
  @text({ max: 16 }) kind!: string;
  @text({ max: 16 }) outcome!: string;
  @text({ max: 200 }) actor!: string;
  @text({ max: 36 }) backupId!: string;
  @text({ max: 64 }) fingerprintBefore!: string;
  @text({ max: 64 }) fingerprintAfter!: string;
  @text({ max: 500 }) summary!: string;
  @text({ max: 1000 }) detail!: string;
  @date() createdAt!: Date;
}
