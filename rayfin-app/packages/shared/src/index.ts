export interface ReviewRunRecord {
  id: string;
  owner_id: string;
  modelUrl: string;
  dataAgentUrl: string;
  displayName: string;
  agentModel: string;
  status: string;
  /** The kinds of check the review runs, as a list; empty or absent when it runs every kind. */
  scope?: string | null;
  createdAt: Date;
}
export interface ReviewFindingRecord {
  id: string;
  owner_id: string;
  runId: string;
  itemId: string;
  status: string;
  headline: string;
  evidence: string;
  recommendation: string;
  /** What a warning or a failure counted as already in place, as JSON; empty or absent when nothing was counted. */
  progress?: string | null;
  fixable: boolean;
  updatedAt: Date;
}
export interface AgentArtifactRecord {
  id: string;
  owner_id: string;
  referenceId: string;
  name: string;
  part: number;
  content: string;
}
export interface ReviewSignoffRecord {
  id: string;
  owner_id: string;
  runId: string;
  itemId: string;
  done: boolean;
  /** "done" or "kept"; absent in rows saved before it existed, which mean "done". */
  decision?: string | null;
  statusAtSignoff: string;
  findingUpdatedAt: Date;
  updatedAt: Date;
}
export interface ReviewApprovalRecord {
  id: string;
  owner_id: string;
  runId: string;
  setting: string;
  outcome: string;
  method: string;
  actor: string;
  message: string;
  modelFingerprint: string;
  createdAt: Date;
}
export interface EvalRunRecord {
  id: string;
  owner_id: string;
  runId: string;
  backend: string;
  status: string;
  fingerprint: string;
  questionCount: number;
  passedCount: number;
  confidencePermille: number;
  createdAt: Date;
  finishedAt: Date;
}
export interface ModelBackupRecord {
  id: string;
  owner_id: string;
  runId: string;
  fingerprint: string;
  reason: string;
  label: string;
  partCount: number;
  bytes: number;
  pristine: boolean;
  createdAt: Date;
}
export interface ModelChangeRecord {
  id: string;
  owner_id: string;
  runId: string;
  kind: string;
  outcome: string;
  actor: string;
  backupId: string;
  fingerprintBefore: string;
  fingerprintAfter: string;
  summary: string;
  detail: string;
  createdAt: Date;
}
export type UniversalAppSchema = {
  ReviewRun: ReviewRunRecord;
  ReviewFinding: ReviewFindingRecord;
  AgentArtifact: AgentArtifactRecord;
  ReviewSignoff: ReviewSignoffRecord;
  ReviewApproval: ReviewApprovalRecord;
  EvalRun: EvalRunRecord;
  ModelBackup: ModelBackupRecord;
  ModelChange: ModelChangeRecord;
};
