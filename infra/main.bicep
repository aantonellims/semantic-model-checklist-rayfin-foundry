// Subscription-scope entry point: creates the resource group and the Microsoft Foundry backend
// (account, project, model deployment, RBAC) used by the Rayfin app's checklist agents.
targetScope = 'subscription'

@description('Short environment name used for resource names, for example "smchecklist".')
@minLength(3)
@maxLength(20)
param environmentName string = 'smchecklist'

@description('Azure region for the Foundry resource and model deployment.')
param location string = 'swedencentral'

@description('Resource group to create or reuse. Defaults to rg-<environmentName>-foundry.')
param resourceGroupName string = 'rg-${environmentName}-foundry'

@description('Azure OpenAI model name to deploy for the agents.')
param modelName string = 'gpt-6.1-terra'

@description('Model version.')
param modelVersion string = '2026-10-26'

@description('Deployment SKU. GlobalStandard has the broadest regional availability.')
param modelSkuName string = 'GlobalStandard'

@description('Capacity in thousands of tokens per minute. A full run (Review, Evaluate, Improve) needs about 250K sustained and bursts of up to about 600K; below 300K its busiest steps are rate limited and some have to be run again.')
param modelCapacity int = 600

@description('Entra object ID of the person or pipeline that deploys and creates agents. Receives Azure AI User on the Foundry account.')
param deployerPrincipalId string

@description('Name of the Foundry account. It is also the first part of the endpoint and must be unique across Azure. Empty: aif-<environmentName>-<suffix>.')
param accountName string = ''

@description('Name of the Foundry project. Empty: <environmentName>-project.')
param projectName string = ''

@description('Name of the model deployment the agents use. Empty: checklist-<model name without dots>.')
param modelDeploymentName string = ''

@description('Entra object ID of the service principal the Rayfin function uses to call the agents. Optional until it is created by the deploy script.')
param appPrincipalId string = ''

@description('Principal type of deployerPrincipalId.')
@allowed(['User', 'ServicePrincipal', 'Group'])
param deployerPrincipalType string = 'User'

param tags object = {
  workload: 'semantic-model-checklist'
  environment: environmentName
}

resource rg 'Microsoft.Resources/resourceGroups@2024-03-01' = {
  name: resourceGroupName
  location: location
  tags: tags
}

module foundry 'modules/foundry.bicep' = {
  name: 'foundry-${environmentName}'
  scope: rg
  params: {
    environmentName: environmentName
    location: location
    modelName: modelName
    modelVersion: modelVersion
    modelSkuName: modelSkuName
    modelCapacity: modelCapacity
    deployerPrincipalId: deployerPrincipalId
    deployerPrincipalType: deployerPrincipalType
    appPrincipalId: appPrincipalId
    accountName: accountName
    projectName: projectName
    modelDeploymentName: modelDeploymentName
    tags: tags
  }
}

output resourceGroupName string = rg.name
output location string = location
output accountName string = foundry.outputs.accountName
output projectName string = foundry.outputs.projectName
output projectEndpoint string = foundry.outputs.projectEndpoint
output modelDeploymentName string = foundry.outputs.modelDeploymentName
output accountResourceId string = foundry.outputs.accountResourceId
output projectResourceId string = foundry.outputs.projectResourceId
