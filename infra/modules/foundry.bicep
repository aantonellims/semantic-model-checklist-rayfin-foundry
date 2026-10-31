// Microsoft Foundry account + project + model deployment + role assignments.
param environmentName string
param location string
param modelName string
param modelVersion string
param modelSkuName string
param modelCapacity int
param deployerPrincipalId string
param deployerPrincipalType string
param appPrincipalId string
param tags object

var suffix = take(uniqueString(subscription().id, resourceGroup().id, environmentName), 6)
var accountName = 'aif-${environmentName}-${suffix}'
var projectName = '${environmentName}-project'
// The deployment name is what agents reference; keep it stable and independent of the model version.
var modelDeploymentName = 'checklist-${replace(modelName, '.', '')}'

// Built-in role "Azure AI User" (renamed "Foundry User"): create and run agents in the project.
var azureAiUserRoleId = '53ca6127-db72-4b80-b1b0-d745d6d5456d'

resource account 'Microsoft.CognitiveServices/accounts@2025-06-01' = {
  name: accountName
  location: location
  tags: tags
  kind: 'AIServices'
  sku: {
    name: 'S0'
  }
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    customSubDomainName: accountName
    allowProjectManagement: true
    // Entra ID only: no API keys exist for this account.
    disableLocalAuth: true
    publicNetworkAccess: 'Enabled'
  }
}

resource project 'Microsoft.CognitiveServices/accounts/projects@2025-06-01' = {
  parent: account
  name: projectName
  location: location
  tags: tags
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    displayName: 'Semantic Model Checklist'
    description: 'Agents that run the semantic model readiness checklist for the Rayfin app.'
  }
}

resource modelDeployment 'Microsoft.CognitiveServices/accounts/deployments@2025-06-01' = {
  parent: account
  name: modelDeploymentName
  sku: {
    name: modelSkuName
    capacity: modelCapacity
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: modelName
      version: modelVersion
    }
    versionUpgradeOption: 'OnceNewDefaultVersionAvailable'
  }
  dependsOn: [
    project
  ]
}

resource deployerRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: account
  name: guid(account.id, deployerPrincipalId, azureAiUserRoleId)
  properties: {
    principalId: deployerPrincipalId
    principalType: deployerPrincipalType
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', azureAiUserRoleId)
  }
}

resource appRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(appPrincipalId)) {
  scope: account
  name: guid(account.id, appPrincipalId, azureAiUserRoleId)
  properties: {
    principalId: appPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', azureAiUserRoleId)
  }
}

output accountName string = account.name
output projectName string = project.name
output projectEndpoint string = 'https://${account.properties.customSubDomainName}.services.ai.azure.com/api/projects/${project.name}'
output modelDeploymentName string = modelDeployment.name
output accountResourceId string = account.id
output projectResourceId string = project.id
