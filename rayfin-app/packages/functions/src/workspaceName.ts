import { within } from './deadline.js';

const WORKSPACE_NAME_MS = 15_000;

/**
 * The workspace name goes into every prompt and into the query connection. Its lookup runs before the agent starts, outside the agent's
 * deadline, so one slow answer must not use up the step; and only a real name is kept for the next call, so a lookup that failed once
 * can be tried again by the query connection instead of poisoning the whole step.
 */
export function boundWorkspaceName(model: { workspaceId: string; getWorkspaceName(): Promise<string> }, ms = WORKSPACE_NAME_MS): void {
  const lookup = model.getWorkspaceName.bind(model);
  let known: string | undefined;
  model.getWorkspaceName = async () => {
    if (known) return known;
    const name = await within(ms, lookup(), model.workspaceId);
    if (name && name !== model.workspaceId) known = name;
    return name || model.workspaceId;
  };
}
