#!/usr/bin/env node
// Step 1 of 2: provisions everything outside Fabric: the Azure resource group with the Microsoft Foundry account, project and model
// deployment, the Microsoft Entra service principal, and the Foundry Skills, Power BI MCP connection and agents.
//   node scripts/provision.mjs --subscription <id> [options]     (--help lists the options)
// Step 2, scripts/deploy-rayfin.mjs, then creates and deploys the Fabric app with the Rayfin CLI. scripts/deploy.mjs runs both.
import { runDeployment } from './deploy.mjs';

runDeployment(process.argv.slice(2), 'provision').catch((error) => {
  console.error(error instanceof Error ? error.message : 'Provisioning failed.');
  process.exitCode = 1;
});
