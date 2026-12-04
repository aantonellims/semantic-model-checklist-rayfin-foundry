/**
 * Function schema types for RayfinClient.
 *
 * AUTO-GENERATED — do not edit manually.
 * Re-generated automatically when function source files change.
 *
 * If this file is not updating automatically, run:
 *   rayfin dev functions apply
 *
 * The schema is a closed object type: only the function names listed
 * below are accepted by RayfinClient.functions.<name>.invoke(...).
 * Adding, renaming, or changing the signature of a udf.func() call
 * regenerates this file and surfaces type errors at every consumer.
 *
 * IMPORTANT: This file must NOT import any Node.js packages — it is
 * resolved by the frontend app's TypeScript compiler.
 */

export type AppFunctionsSchema = {
  getHostedState: {
    input: Record<string, never>;
    output: string;
  };
  foundryStatus: {
    input: Record<string, never>;
    output: string;
  };
  capacityCheck: {
    input: { modelUrl: string; userToken: string };
    output: string;
  };
  listWorkspaces: {
    input: { userToken: string };
    output: string;
  };
  listSemanticModels: {
    input: { workspaceId: string; userToken: string };
    output: string;
  };
  listDataAgents: {
    input: { workspaceId: string; userToken: string };
    output: string;
  };
  prepareReview: {
    input: { modelUrl: string; dataAgentUrl: string; userToken: string };
    output: string;
  };
  reviewState: {
    input: { runId: string };
    output: string;
  };
  setReviewScope: {
    input: { runId: string; scope: string };
    output: string;
  };
  runReviewItems: {
    input: { runId: string; itemIds: string[]; userToken: string; session: number };
    output: string;
  };
  saveReviewFindings: {
    input: { runId: string; payload: string; seal: string };
    output: string;
  };
  itemDetails: {
    input: { runId: string; itemId: string };
    output: string;
  };
  summarizeReview: {
    input: { runId: string };
    output: string;
  };
  reviewReport: {
    input: { runId: string };
    output: string;
  };
  previewReviewFix: {
    input: { runId: string; itemId: string };
    output: string;
  };
  setItemSignoff: {
    input: { runId: string; itemId: string; done: boolean };
    output: string;
  };
  setItemDecision: {
    input: { runId: string; itemId: string; decision: string };
    output: string;
  };
  approvalState: {
    input: { runId: string };
    output: string;
  };
  applyCopilotApproval: {
    input: { runId: string; setting: string; method: string; userToken: string };
    output: string;
  };
  evalState: {
    input: { runId: string };
    output: string;
  };
  evalSuggestContext: {
    input: { runId: string; userToken: string };
    output: string;
  };
  evalGenerate: {
    input: { runId: string; batch: number; businessContext: string; userToken: string; settings: string };
    output: string;
  };
  evalSaveQuestions: {
    input: { runId: string; questions: string; userToken: string };
    output: string;
  };
  evalStartRun: {
    input: { runId: string; userToken: string };
    output: string;
  };
  evalRunQuestion: {
    input: { runId: string; evalRunId: string; questionId: string; userToken: string };
    output: string;
  };
  evalFinishRun: {
    input: { runId: string; evalRunId: string };
    output: string;
  };
  evalAcknowledge: {
    input: { runId: string; evalRunId: string; userToken: string };
    output: string;
  };
  evalExport: {
    input: { runId: string; evalRunId: string; format: string };
    output: string;
  };
  evalDelete: {
    input: { runId: string };
    output: string;
  };
  improveState: {
    input: { runId: string };
    output: string;
  };
  improveSaveContext: {
    input: { runId: string; contextJson: string };
    output: string;
  };
  improvePropose: {
    input: { runId: string; itemId: string };
    output: string;
  };
  improveDiscard: {
    input: { runId: string; proposalId: string };
    output: string;
  };
  improveExport: {
    input: { runId: string; proposalIds: string[]; userToken: string };
    output: string;
  };
  improveBackup: {
    input: { runId: string; userToken: string };
    output: string;
  };
  improveBackupZip: {
    input: { runId: string; backupId: string };
    output: string;
  };
  improveApply: {
    input: { runId: string; proposalIds: string[]; confirm: string; userToken: string };
    output: string;
  };
  improveAdvance: {
    input: { runId: string; operationId: string; userToken: string };
    output: string;
  };
  improveRestore: {
    input: { runId: string; backupId: string; confirm: string; userToken: string };
    output: string;
  };
  improveReload: {
    input: { runId: string; userToken: string };
    output: string;
  };
  improveReports: {
    input: { runId: string; userToken: string };
    output: string;
  };
};
