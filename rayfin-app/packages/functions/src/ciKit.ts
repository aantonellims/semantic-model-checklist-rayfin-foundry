import { RESOURCE_FILES } from './resources.generated.js';

function need(name: string): string {
  const text = RESOURCE_FILES[`ci/${name}`];
  if (typeof text !== 'string' || !text) throw new Error('The pipeline kit is missing from this build of the app. Rebuild and redeploy the app.');
  return text;
}

/** The pipeline tool and the templates that go into an export bundle, embedded at build time from `scripts/` and `infra/ci/`. */
export function ciResources() {
  return {
    cli: need('model-ci.mjs'),
    core: { definitionApply: need('core/definition-apply.js'), fingerprint: need('core/fingerprint.js') },
    githubWorkflow: need('github-actions.yml'),
    azurePipeline: need('azure-pipelines.yml'),
    readme: need('README.md'),
    applyPs1: need('apply-bundle.ps1.tpl'),
    applySh: need('apply-bundle.sh.tpl'),
    prBody: need('pr-body.md.tpl'),
    bundleReadme: need('bundle-readme.md.tpl'),
  };
}
