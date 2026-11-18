import { date, entity, int, role, text, uuid } from '@microsoft/rayfin-core';

/** One evaluation of a reviewed model with the saved question set; the per-question results live in artifacts. */
@entity()
@role('authenticated', '*', { policy: (claims, row) => claims.sub.eq(row.owner_id) })
export class EvalRun {
  @uuid() id!: string;
  @text({ max: 200 }) owner_id!: string;
  @uuid() runId!: string;
  @text({ max: 16 }) backend!: string;
  @text({ max: 16 }) status!: string;
  @text({ max: 64 }) fingerprint!: string;
  @int() questionCount!: number;
  @int() passedCount!: number;
  /** Difficulty-weighted confidence in thousandths (0 to 1000); -1 until the run is complete. */
  @int() confidencePermille!: number;
  @date() createdAt!: Date;
  @date() finishedAt!: Date;
}
