import { boolean, date, entity, int, role, text, uuid } from '@microsoft/rayfin-core';

/** Index of the definition backups kept for a review; the backup itself is an artifact named `backup-<id>`. */
@entity()
@role('authenticated', '*', { policy: (claims, row) => claims.sub.eq(row.owner_id) })
export class ModelBackup {
  @uuid() id!: string;
  @text({ max: 200 }) owner_id!: string;
  @uuid() runId!: string;
  @text({ max: 64 }) fingerprint!: string;
  @text({ max: 32 }) reason!: string;
  @text({ max: 200 }) label!: string;
  @int() partCount!: number;
  @int() bytes!: number;
  /** The first backup taken for a model in this review: never removed by the retention rule. */
  @boolean() pristine!: boolean;
  @date() createdAt!: Date;
}
