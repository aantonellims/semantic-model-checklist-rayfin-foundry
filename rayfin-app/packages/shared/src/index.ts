export interface AgentSessionRecord {
  id: string;
  owner_id: string;
  status: string;
  userCode: string;
  verificationUri: string;
  login: string;
  message: string;
  updatedAt: Date;
}
export interface ReviewRunRecord {
  id: string;
  owner_id: string;
  modelUrl: string;
  dataAgentUrl: string;
  displayName: string;
  copilotModel: string;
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
export type UniversalAppSchema = {
  AgentSession: AgentSessionRecord;
  ReviewRun: ReviewRunRecord;
  ReviewFinding: ReviewFindingRecord;
  AgentArtifact: AgentArtifactRecord;
};
