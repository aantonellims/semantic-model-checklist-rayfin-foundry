import { boolean, date, entity, role, text, uuid } from '@microsoft/rayfin-core';

@entity()
@role('authenticated', '*', { policy: (claims, row) => claims.sub.eq(row.owner_id) })
export class ReviewFinding {
  @uuid() id!: string;
  @text({ max: 200 }) owner_id!: string;
  @uuid() runId!: string;
  @text({ max: 20 }) itemId!: string;
  @text({ max: 32 }) status!: string;
  @text({ max: 256 }) headline!: string;
  @text({ max: 4000 }) evidence!: string;
  @text({ max: 3000 }) recommendation!: string;
  @boolean() fixable!: boolean;
  @date() updatedAt!: Date;
}
