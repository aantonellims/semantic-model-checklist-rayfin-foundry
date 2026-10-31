import { authenticated, date, entity, text, uuid } from '@microsoft/rayfin-core';

/** Append-only audit trail of final Copilot approval actions requested or attested for a reviewed model. */
@entity()
@authenticated(['read', 'create'], { policy: (claims, row) => claims.sub.eq(row.owner_id) })
export class ReviewApproval {
  @uuid() id!: string;
  @text({ max: 200 }) owner_id!: string;
  @uuid() runId!: string;
  @text({ max: 32 }) setting!: string;
  @text({ max: 32 }) outcome!: string;
  @text({ max: 16 }) method!: string;
  @text({ max: 200 }) actor!: string;
  @text({ max: 500 }) message!: string;
  @text({ max: 64 }) modelFingerprint!: string;
  @date() createdAt!: Date;
}
