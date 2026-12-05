import { requireGuid } from './fabricItems.js';

/** Evidence the review agents cannot gather with their own tools: the Git connection of the workspaces involved and the findings recorded so far. */

export interface GitState {
  workspaceId: string;
  /** What the workspace is for in this review, for example "Data Agent". */
  label: string;
  state: 'connected' | 'not_connected' | 'unavailable';
  provider?: string;
  repository?: string;
  branch?: string;
  directory?: string;
  message?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown) => typeof value === 'string' ? value : '';

/** Reads the Git connection of a workspace with the caller's token (Workspace.Read.All; the caller needs the contributor role or higher). */
export async function readGitConnection(token: string, workspaceId: string, label: string, signal: AbortSignal = AbortSignal.timeout(20_000)): Promise<GitState> {
  try {
    const response = await fetch(`https://api.fabric.microsoft.com/v1/workspaces/${requireGuid(workspaceId, 'The workspace')}/git/connection`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal,
    });
    if (response.status === 403) return { workspaceId, label, state: 'unavailable', message: 'your account needs the contributor role or higher in that workspace to read its Git connection' };
    if (!response.ok) return { workspaceId, label, state: 'unavailable', message: `Fabric answered HTTP ${response.status}` };
    const body: unknown = await response.json().catch(() => undefined);
    if (!isObject(body)) return { workspaceId, label, state: 'unavailable', message: 'Fabric returned an unreadable answer' };
    const details = isObject(body.gitProviderDetails) ? body.gitProviderDetails : undefined;
    if (!details || /not\s*connected/i.test(text(body.gitConnectionState))) return { workspaceId, label, state: 'not_connected' };
    return {
      workspaceId, label, state: 'connected', provider: text(details.gitProviderType) || undefined,
      repository: [text(details.organizationName), text(details.projectName), text(details.repositoryName)].filter(Boolean).join('/') || undefined,
      branch: text(details.branchName) || undefined, directory: text(details.directoryName) || undefined,
    };
  } catch (error) {
    return { workspaceId, label, state: 'unavailable', message: error instanceof Error ? error.message.slice(0, 120) : 'the request failed' };
  }
}

export function describeGit(states: GitState[] | undefined): string {
  if (!states?.length) return '- The Git connection was not read for this review.';
  return [
    ...states.map((entry) => `- ${entry.label} workspace ${entry.workspaceId}: ${entry.state === 'connected'
      ? `connected to Git (${[entry.provider, entry.repository, entry.branch ? `branch ${entry.branch}` : '', entry.directory ? `folder ${entry.directory}` : ''].filter(Boolean).join(', ')})`
      : entry.state === 'not_connected' ? 'NOT connected to Git' : `the Git connection could not be read (${entry.message ?? 'unknown reason'})`}.`),
    '- Deployment pipelines: not readable with the permissions of this app (it does not request Pipeline.Read.All), so whether the workspaces belong to one is unknown.',
  ].join('\n');
}

export interface FindingRow { itemId: string; status: string; headline: string; recommendation?: string }

/** The first actions of a recommendation, on one line: what the checks that read the others (i47, i53) cite as the change, instead of writing one of their own. */
const firstActions = (recommendation: string | undefined) => (recommendation ?? '').split('\n').map((line) => line.replace(/^\s*[-*\d.]+\s*/, '').trim()).filter(Boolean).slice(0, 2).join(' / ').slice(0, 260);

/** The findings saved so far, warnings and failures in full and everything else as counts, so the agent can judge what is still open. */
export function describeFindings(rows: FindingRow[] | undefined): string {
  if (!rows?.length) return '- No findings have been recorded for this review yet.';
  const open = rows.filter((row) => row.status === 'fail' || row.status === 'warn' || row.status === 'error').sort((a, b) => a.itemId.localeCompare(b.itemId, undefined, { numeric: true }));
  const count = (status: string) => rows.filter((row) => row.status === status).length;
  return [
    `- ${rows.length} checks recorded: ${count('pass')} pass, ${count('warn')} warn, ${count('fail')} fail, ${count('not_applicable')} not applicable${count('error') ? `, ${count('error')} could not finish` : ''}.`,
    ...open.slice(0, 70).map((row) => {
      const actions = row.status === 'error' ? '' : firstActions(row.recommendation);
      return `- ${row.itemId} ${row.status}: ${row.headline.replace(/\s+/g, ' ').slice(0, 160)}${actions ? ` | Change: ${actions}` : ''}`;
    }),
    ...(open.length > 70 ? [`- ... and ${open.length - 70} more open findings.`] : []),
  ].join('\n');
}
