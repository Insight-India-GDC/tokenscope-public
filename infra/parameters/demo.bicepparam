// ── TokenScope — DEMO parameters ─────────────────────────────────────────
// All environment-specific values come from:
// GitHub → Settings → Environments → demo → Variables / Secrets
// Nothing environment-specific is stored in this file.

using '../main.bicep'

// ── Fixed choices (allowed-value parameters) ─────────────────────────────
param env = 'dev'
param frontDoorSku = 'Premium'
param frontDoorWafManagedRuleAction = 'Log'
param keyVaultCreateMode = 'default'

// ── Core ─────────────────────────────────────────────────────────────────
param location = readEnvironmentVariable('AZURE_LOCATION')
param projectName = readEnvironmentVariable('TS_PROJECT_NAME')
param imageTag = readEnvironmentVariable('TS_IMAGE_TAG', 'latest')
param deployRbac = bool(readEnvironmentVariable('TS_DEPLOY_RBAC', 'true'))

// ── Required secrets ─────────────────────────────────────────────────────
param pgAdminLogin = readEnvironmentVariable('PG_ADMIN_LOGIN')
param pgAdminPassword = readEnvironmentVariable('PG_ADMIN_PASSWORD')
param sessionSecret = readEnvironmentVariable('SESSION_SECRET')
param hmacSessionKey = readEnvironmentVariable('HMAC_SESSION_KEY')
param internalWorkerHmacKey = readEnvironmentVariable('INTERNAL_WORKER_HMAC_KEY')
param oidcSessionSecret = readEnvironmentVariable('OIDC_SESSION_SECRET')
param oidcAuthSessionSecret = readEnvironmentVariable('OIDC_AUTH_SESSION_SECRET')
param oidcTokenKey = readEnvironmentVariable('OIDC_TOKEN_KEY')
param entraIdClientSecret = readEnvironmentVariable('ENTRA_CLIENT_SECRET')

// ── Optional provider credentials (empty = not configured) ───────────────
param anthropicApiKey = readEnvironmentVariable('ANTHROPIC_API_KEY', '')
param githubPatPartnerDemo = readEnvironmentVariable('GH_PAT_PARTNER_DEMO', '')
param githubPatProduction = readEnvironmentVariable('GH_PAT_PRODUCTION', '')
param githubPatApacNfr = readEnvironmentVariable('GH_PAT_ENTERPRISE_NFR', '')
param githubAppKeyPartnerDemo = readEnvironmentVariable('GH_APP_KEY_PARTNER_DEMO', '')
param anthropicApiEndpoint = readEnvironmentVariable('ANTHROPIC_API_ENDPOINT', '')

// ── Public entry and sign-in ─────────────────────────────────────────────
param appPublicOrigin = readEnvironmentVariable('APP_PUBLIC_ORIGIN', '')
param entraIdTenantId = readEnvironmentVariable('ENTRA_TENANT_ID', '')
param entraIdClientId = readEnvironmentVariable('ENTRA_CLIENT_ID', '')
param entraIdRedirectUri = readEnvironmentVariable('ENTRA_REDIRECT_URI', '')
param bootstrapAdminEmail = readEnvironmentVariable('BOOTSTRAP_ADMIN_EMAIL', '')
param allowPersonaOverride = bool(readEnvironmentVariable('ALLOW_PERSONA_OVERRIDE', 'false'))

// ── Scheduled workers ────────────────────────────────────────────────────
param workerBaseUrl = readEnvironmentVariable('WORKER_BASE_URL', '')

// ── Private networking ───────────────────────────────────────────────────
param enablePrivateNetworking = bool(readEnvironmentVariable('ENABLE_PRIVATE_NETWORKING', 'true'))
param vnetName = readEnvironmentVariable('VNET_NAME', '')
param vnetAddressSpace = readEnvironmentVariable('VNET_ADDRESS_SPACE')
param containerAppsSubnetPrefix = readEnvironmentVariable('CONTAINER_APPS_SUBNET_PREFIX')
param privateEndpointsSubnetPrefix = readEnvironmentVariable('PRIVATE_ENDPOINTS_SUBNET_PREFIX')
param amplsSubnetPrefix = readEnvironmentVariable('AMPLS_SUBNET_PREFIX', '')
param buildSubnetPrefix = readEnvironmentVariable('BUILD_SUBNET_PREFIX', '')
param registerDnsZoneGroups = bool(readEnvironmentVariable('REGISTER_DNS_ZONE_GROUPS', 'true'))
param monitorQueryPrivateOnly = bool(readEnvironmentVariable('MONITOR_QUERY_PRIVATE_ONLY', 'false'))

// ── Optional landing-zone networking (empty = not used) ──────────────────
param natGatewayId = readEnvironmentVariable('NAT_GATEWAY_ID', '')
param subnetRouteTableId = readEnvironmentVariable('SUBNET_ROUTE_TABLE_ID', '')
param subnetNetworkSecurityGroupId = readEnvironmentVariable('SUBNET_NSG_ID', '')
param hubVnetId = readEnvironmentVariable('HUB_VNET_ID', '')
param useRemoteGateways = bool(readEnvironmentVariable('USE_REMOTE_GATEWAYS', 'false'))

// ── Front Door ───────────────────────────────────────────────────────────
param enableFrontDoor = bool(readEnvironmentVariable('ENABLE_FRONT_DOOR', 'false'))
param frontDoorId = readEnvironmentVariable('FRONT_DOOR_ID', '')

// ── Monitoring ───────────────────────────────────────────────────────────
param deployAzureMonitorWorkspace = bool(readEnvironmentVariable('DEPLOY_AZURE_MONITOR_WORKSPACE', 'true'))
param alertNotificationEmail = readEnvironmentVariable('ALERT_NOTIFICATION_EMAIL', '')
