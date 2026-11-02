#!/usr/bin/env node
// Step 2 of 2: creates and deploys the Fabric app with the Rayfin CLI (rayfin up), registers the app's Microsoft sign-in and sets the
// Rayfin secrets from what step 1 (scripts/provision.mjs) recorded for the environment.
//   node scripts/deploy-rayfin.mjs [--environment <name>] [--capacity-id <guid> | --workspace-id <guid>] [options]     (--help lists the options)
import { runDeployment } from './deploy.mjs';

runDeployment(process.argv.slice(2), 'rayfin').catch((error) => {
  console.error(error instanceof Error ? error.message : 'The Rayfin deployment failed.');
  process.exitCode = 1;
});
