import { spawnSync } from 'node:child_process';

/**
 * The commit the page is built from, shown in its header so that anyone can tell which version is deployed (the functions report theirs). Both builds define
 * it (vite.config.ts for the deployment, vite.e2e.config.ts for the end-to-end rig): a page built without it stops at its first render.
 */
export function buildStamp(cwd: string): { commit: string; time: string } {
  const git = (args: string[]) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : '';
  };
  const commit = git(['rev-parse', '--short=7', 'HEAD']);
  const changed = commit !== '' && git(['status', '--porcelain', '--untracked-files=no']) !== '';
  return { commit: commit ? `${commit}${changed ? '+changes' : ''}` : 'unknown', time: new Date().toISOString() };
}
