// why(provider): RFC 9728 metadata for the two routes under server/routes/.well-known/oauth-protected-resource; a helper, kept out of server/routes so Nitro does not serve it as a route.
import { setResponseHeaders, type H3Event } from 'h3'
import { OAUTH_SCOPES } from './oauth'
import { getPublicRequestURL } from '../utils/public-url'

export function handleProtectedResourceMetadata(event: H3Event) {
  const origin = getPublicRequestURL(event).origin

  setResponseHeaders(event, {
    'Content-Type': 'application/json',
    'Cache-Control': 'public, max-age=3600',
    // why(security): the body varies with the forwarded host and proto, so Vary stops a shared cache serving one caller's origin to another.
    Vary: 'X-Forwarded-Host, X-Forwarded-Proto, Host',
    'Access-Control-Allow-Origin': '*',
  })

  return {
    resource: `${origin}/api/v1/mcp`,
    authorization_servers: [origin],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ['header'],
  }
}
