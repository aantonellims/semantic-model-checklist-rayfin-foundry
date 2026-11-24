// The model the agents run on, and the quota it needs. scripts/deploy.mjs, scripts/preflight.mjs and scripts/acceptance.mjs read it from here; infra/main.bicep
// carries the same defaults, and a test keeps them equal.

// The default model, and the older one to fall back on when the default has no quota in the region. Both ran every check of the app.
export const DEFAULT_MODEL = 'gpt-6.1-terra';
export const FALLBACK_MODEL = 'gpt-5.4';

// The versions of the models the README names, so that --model alone is enough for them. Any other model needs --model-version.
export const MODEL_VERSIONS = {
  'gpt-6.1-terra': '2026-10-26',
  'gpt-5.4': '2026-03-05',
  'gpt-6.2-sol': '2026-11-17',
  'gpt-6.1-sol': '2026-09-29',
};

// Thousand tokens per minute. One full run (Review, Evaluate and Improve) needs about 250 sustained and bursts of up to about 600 (docs/validation.md), and the
// default leaves room for that. The minimum is where the busiest steps start to be rate limited: the app waits and repeats them, but some still have to be run again.
export const DEFAULT_CAPACITY = 600;
export const MIN_CAPACITY = 300;

// The version of a model that is named without one, or undefined when it is not one of the models above.
export const versionOf = (model) => MODEL_VERSIONS[model];

// How much the model thinks before it answers (the reasoning effort). "default" leaves it to the model; any other level is written into the definition of every agent, and the service says
// whether the model accepts it (the models differ in the levels they take, and a few do not take one at all).
export const DEFAULT_REASONING_EFFORT = 'default';
export const REASONING_EFFORTS = [DEFAULT_REASONING_EFFORT, 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'];

// What a run publishes when it is not asked for an effort and the environment has none recorded: the model's own ("default"), which every validation ran with and which read the most
// checks as flaws in the measurements (docs/validation.md). "low" is an option: on the demo models a review took about 40 % less time and cost about 20 % less, with the same readiness card, and
// the runs at "low" flagged fewer of the checks that call for judgement, which three runs at each effort could not separate from the spread between two runs. A level that the model does not take
// with the agents is found out when the first agent is published (the run stops and names --reasoning-effort default).
export const UNASKED_REASONING_EFFORT = DEFAULT_REASONING_EFFORT;

// Why a reasoning effort cannot be used, or undefined when it can.
export const reasoningProblem = (value) => (REASONING_EFFORTS.includes(value) ? undefined : `--reasoning-effort must be one of ${REASONING_EFFORTS.join(', ')} (it was "${String(value).slice(0, 40)}").`);

// The effort an agent definition carries: none for "default" (or for no choice), so that a definition without a choice is the one that was always published.
export const effortOf = (value) => (value && value !== DEFAULT_REASONING_EFFORT ? value : undefined);

// A rerun keeps the effort that is deployed unless another is asked for, so that an effort chosen once is not undone by a rerun that does not mention it.
export const rememberedEffort = (asked, recorded) => asked ?? (REASONING_EFFORTS.includes(recorded) ? recorded : UNASKED_REASONING_EFFORT);

// The name of the model deployment a run uses: the one that was chosen, else "checklist-<model without dots>", as infra/modules/foundry.bicep makes it.
export const deploymentNameFor = ({ model, modelDeployment }) => modelDeployment ?? `checklist-${String(model).replace(/\./g, '')}`;

// Whether the environment already holds a model deployment that is not the one this run would use: the run then adds a new one beside it, which needs its own quota,
// and moves the agents to it.
export const movesToAnotherDeployment = (options, state) => Boolean(state?.azure?.modelDeploymentName) && state.azure.modelDeploymentName !== deploymentNameFor(options);
