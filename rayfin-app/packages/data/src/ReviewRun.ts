import { date, entity, role, text, uuid } from '@microsoft/rayfin-core';

@entity()
@role('authenticated', '*', { policy: (claims, row) => claims.sub.eq(row.owner_id) })
export class ReviewRun {
  @uuid() id!: string;
  @text({ max: 200 }) owner_id!: string;
  @text({ max: 2048 }) modelUrl!: string;
  @text({ max: 2048 }) dataAgentUrl!: string;
  @text({ max: 300 }) displayName!: string;
  @text({ max: 128 }) copilotModel!: string;
  @text({ max: 32 }) status!: string;
  @date() createdAt!: Date;
}
