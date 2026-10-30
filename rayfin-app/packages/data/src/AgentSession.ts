import { date, entity, role, text, uuid } from '@microsoft/rayfin-core';

@entity()
@role('authenticated', '*', { policy: (claims, row) => claims.sub.eq(row.owner_id) })
export class AgentSession {
  @uuid() id!: string;
  @text({ max: 200 }) owner_id!: string;
  @text({ max: 32 }) status!: string;
  @text({ max: 64 }) userCode!: string;
  @text({ max: 2048 }) verificationUri!: string;
  @text({ max: 200 }) login!: string;
  @text({ max: 1000 }) message!: string;
  @date() updatedAt!: Date;
}
