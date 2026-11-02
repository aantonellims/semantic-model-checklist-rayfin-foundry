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
  runReviewItems: {
    input: { runId: string; itemIds: string[]; userToken: string };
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
  approvalState: {
    input: { runId: string };
    output: string;
  };
  applyCopilotApproval: {
    input: { runId: string; setting: string; method: string; userToken: string };
    output: string;
  };
};
