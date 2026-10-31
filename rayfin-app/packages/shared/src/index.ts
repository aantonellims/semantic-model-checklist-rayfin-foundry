export interface ReviewRunRecord {
  id: string;
  owner_id: string;
  modelUrl: string;
  dataAgentUrl: string;
  displayName: string;
  agentModel: string;
  status: string;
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
export type UniversalAppSchema = {
  ReviewRun: ReviewRunRecord;
  ReviewFinding: ReviewFindingRecord;
  AgentArtifact: AgentArtifactRecord;
  ReviewSignoff: ReviewSignoffRecord;
  ReviewApproval: ReviewApprovalRecord;
};
