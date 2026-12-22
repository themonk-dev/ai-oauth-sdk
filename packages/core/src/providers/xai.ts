import { decodeJwtPayload, getStringClaim } from '../jwt.js'
import type { TokenSet } from '../types.js'
import { defineProvider } from './define.js'

/**
 * xAI / Grok — **experimental**.
 *
 * The client id is the one Grok's own CLI uses, and OpenCode, Pi and Kilo Code
 * sign in with it too:
 *
 * ```ts
 * createAuthClient({ provider: 'xai', clientId: publicClientIds.xai })
 * ```
 *
 * Every current client that signs in with a SuperGrok or X Premium plan asks for
 * `grok-cli:access` (OpenCode at 7aece44, Pi at 44c44ee), and xAI's discovery
 * document lists it. A credential saved before 1.4 was granted without it, and a
 * refresh cannot add a scope, so those users have to sign in again.
 *
 * Endpoints are taken from xAI's OIDC discovery document at
 * `https://auth.x.ai/.well-known/openid-configuration`. If they move, override
 * `authorizationUrl`/`tokenUrl`, or build a fresh descriptor with
 * `providerFromDiscovery()`.
 */
export const xai = defineProvider({
  id: 'xai',
  label: 'Grok (xAI)',
  authorizationUrl: 'https://auth.x.ai/oauth2/authorize',
  tokenUrl: 'https://auth.x.ai/oauth2/token',
  deviceAuthorizationUrl: 'https://auth.x.ai/oauth2/device/code',
  revocationUrl: 'https://auth.x.ai/oauth2/revoke',
  userInfoUrl: 'https://auth.x.ai/oauth2/userinfo',
  apiBaseUrl: 'https://api.x.ai/v1',
  scopes: ['openid', 'profile', 'email', 'offline_access', 'grok-cli:access', 'api:access'],
  redirect: { mode: 'loopback', loopbackPort: 56121, loopbackPath: '/callback', loopbackHost: '127.0.0.1' },
  tokenRequest: { style: 'form', includeClientIdInBody: true },
  experimental: true,
  access: {
    status: 'unofficial',
    note:
      'xAI supports SuperGrok and X Premium sign-in in OpenCode and says more open-source tools ' +
      'will follow. It has published no terms for other apps, and accepts only client ids it knows.',
    source: 'https://x.ai/news/grok-opencode',
    checkedAt: '2026-12-22',
  },
  note:
    'Supply a clientId — publicClientIds.xai is the one grok-cli uses. xAI ' +
    'rejects clients it has not allowlisted and offers no self-service ' +
    'registration for a desktop CLI, so that id is effectively the only one ' +
    'that works. Supports both loopback and the device flow.',
  enrichTokens(raw, tokens: TokenSet) {
    const payload = decodeJwtPayload(tokens.idToken ?? String(raw['id_token'] ?? ''))
    const accountId = getStringClaim(payload, 'sub')
    const email = getStringClaim(payload, 'email')

    return { ...(accountId ? { accountId } : {}), ...(email ? { email } : {}) }
  },
})
