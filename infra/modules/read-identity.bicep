// ── Read identity: what is deployed and what the app logs, never more ──
//
// An optional user-assigned identity for an operator's read-only automation, for
// example a GitHub workflow that answers "what is deployed" and "what did the app log
// in the last hour" without anyone holding a standing Azure role. It gets one role,
// Log Analytics Reader on this resource group: read every resource (tags, revisions,
// settings) and query every workspace in the group; no keys, no secrets, no resource
// writes. It signs in only through the one federated credential below, so only jobs
// naming that GitHub repository and environment can use it: the environment's branch
// policy decides which branches those are.

@description('Name stem, as main.bicep builds it.')
param name string

param location string
param tags object

@description('Federated credential subject that may sign in as this identity, e.g. repo:<org>/<repo>:environment:<env>.')
param githubSubject string

@description('Name of the Log Analytics workspace that holds the app\'s container logs (in this resource group).')
param workspaceName string

var logAnalyticsReaderRoleId = '73c42c96-874c-492b-b04d-ab87d138a893'

resource readIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: 'id-read-${name}'
  location: location
  tags: tags

  resource github 'federatedIdentityCredentials' = {
    name: 'github-read'
    properties: {
      issuer: 'https://token.actions.githubusercontent.com'
      subject: githubSubject
      audiences: ['api://AzureADTokenExchange']
    }
  }
}

resource workspace 'Microsoft.OperationalInsights/workspaces@2023-09-01' existing = {
  name: workspaceName
}

// why(security): Log Analytics Reader, not Reader: both read every resource, but Reader also reads the workspace shared keys, which would let the holder write logs.
resource groupLogsReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(resourceGroup().id, readIdentity.id, logAnalyticsReaderRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', logAnalyticsReaderRoleId)
    principalId: readIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

output clientId string = readIdentity.properties.clientId
output workspaceCustomerId string = workspace.properties.customerId
