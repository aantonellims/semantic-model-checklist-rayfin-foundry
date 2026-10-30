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
  beginGithubSignIn: {
    input: Record<string, never>;
    output: string;
  };
  completeGithubSignIn: {
    input: { sessionId: string };
    output: string;
  };
  githubSignInStatus: {
    input: { sessionId: string };
    output: string;
  };
  copilotModels: {
    input: { sessionId: string };
    output: string;
  };
  signOutGithub: {
    input: { sessionId: string };
    output: void;
  };
  prepareReview: {
    input: { modelUrl: string; dataAgentUrl: string; copilotModel: string };
    output: string;
  };
  reviewState: {
    input: { runId: string };
    output: string;
  };
  runReviewItems: {
    input: { runId: string; sessionId: string; itemIds: string[] };
    output: string;
  };
  itemDetails: {
    input: { runId: string; itemId: string };
    output: string;
  };
  summarizeReview: {
    input: { runId: string; sessionId: string };
    output: string;
  };
  reviewReport: {
    input: { runId: string };
    output: string;
  };
  previewReviewFix: {
    input: { runId: string; sessionId: string; itemId: string };
    output: string;
  };
  serverHealth: {
    input: Record<string, never>;
    output: string;
  };
  checkServerProcess: {
    input: Record<string, never>;
    output: string;
  };
  checkCopilotRuntime: {
    input: Record<string, never>;
    output: string;
  };
};
