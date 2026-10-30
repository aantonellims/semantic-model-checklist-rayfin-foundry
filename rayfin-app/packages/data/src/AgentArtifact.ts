import { entity, int, role, text, uuid } from '@microsoft/rayfin-core';

@entity()
@role('authenticated', '*', { policy: (claims, row) => claims.sub.eq(row.owner_id) })
export class AgentArtifact {
  @uuid() id!: string;
  @text({ max: 200 }) owner_id!: string;
  @uuid() referenceId!: string;
  @text({ max: 128 }) name!: string;
  @int() part!: number;
  @text({ max: 4000 }) content!: string;
}
