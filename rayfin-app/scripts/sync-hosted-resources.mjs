import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const functions = path.join(root, 'rayfin-app', 'packages', 'functions');
await mkdir(path.join(functions, 'src', 'core'), { recursive: true });
for (const name of ['agent', 'prompts', 'fixes', 'copilotEnv', 'githubAuth', 'fabric', 'checklist', 'reportHtml']) {
  await cp(path.join(root, 'src', `${name}.js`), path.join(functions, 'src', 'core', `${name}.js`));
}
await mkdir(path.join(functions, 'resources'), { recursive: true });
for (const name of ['checklist.md', 'checklist-extra.md', 'skills']) {
  await cp(path.join(root, name), path.join(functions, 'resources', name), { recursive: true });
}
