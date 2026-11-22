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

// The name of the model deployment a run uses: the one that was chosen, else "checklist-<model without dots>", as infra/modules/foundry.bicep makes it.
export const deploymentNameFor = ({ model, modelDeployment }) => modelDeployment ?? `checklist-${String(model).replace(/\./g, '')}`;

// Whether the environment already holds a model deployment that is not the one this run would use: the run then adds a new one beside it, which needs its own quota,
// and moves the agents to it.
export const movesToAnotherDeployment = (options, state) => Boolean(state?.azure?.modelDeploymentName) && state.azure.modelDeploymentName !== deploymentNameFor(options);
