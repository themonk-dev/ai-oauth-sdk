import { base64UrlDecode, utf8Decode, utf8Encode } from '../crypto/encoding.js'
import { OAuthError } from '../errors.js'
import { createAuthenticatedFetch } from '../fetch.js'
import { decodeJwtPayload, getStringClaim } from '../jwt.js'
import type { AuthClient } from '../client.js'
import type { FetchLike, TokenSet, VerifyTokensContext } from '../types.js'
import { defineProvider } from './define.js'
import { stripServerSideItems } from './responses-body.js'

const ISSUER = 'https://auth.openai.com'
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`
/** The audience of the access token, sent on every authorize and token request. */
const RESOURCE = 'https://api.openai.com/v1'
/** The scope that spends the user's ChatGPT plan. Without it the token is identity only. */
const PLAN_SCOPE = 'chatgpt.tokens.use.direct'
/** Allowed clock drift between this machine and OpenAI. */
const CLOCK_SKEW_SECONDS = 60

/**
 * Fields the plan-sharing `/responses` route rejects, from OpenAI's "Preview
 * limitations" page. `stream` and `store` are handled separately because they
 * have a required value rather than none.
 */
const UNSUPPORTED_FIELDS = [
  'background',
  'conversation',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'previous_response_id',
  'prompt',
  'prompt_cache_retention',
  'safety_identifier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Adapts a standard Responses payload for the plan-sharing route.
 *
 * `store: false` and `stream: true` are not defaults here but requirements, so
 * they override what the caller set: a client that asked for one JSON body gets
 * an event stream back and has to read it as one. System-role messages are
 * refused outright, and the developer role is what the route takes in place.
 */
export function normalizeChatgptResponsesBody(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body, store: false, stream: true }

  for (const field of UNSUPPORTED_FIELDS) {
    delete out[field]
  }

  if (Array.isArray(out['input'])) {
    out['input'] = stripServerSideItems(out['input']).map((item) =>
      isRecord(item) && item['role'] === 'system' ? { ...item, role: 'developer' } : item,
    )
  }

  return out
}

/** The slice of WebCrypto used here, declared so core needs no DOM lib. */
interface SubtleLike {
  importKey(
    format: 'jwk',
    key: Record<string, unknown>,
    algorithm: Record<string, unknown>,
    extractable: boolean,
    usages: string[],
  ): Promise<unknown>
  verify(
    algorithm: string,
    key: unknown,
    signature: Uint8Array,
    data: Uint8Array,
  ): Promise<boolean>
}

function rejectIdToken(reason: string): OAuthError {
  return new OAuthError(
    'invalid_token_response',
    `ChatGPT sign-in returned an id_token that failed verification: ${reason}.`,
  )
}

/**
 * Checks an id_token's RS256 signature against OpenAI's published keys.
 *
 * Skipped where the runtime has no `crypto.subtle` (Hermes, an http page). The
 * claims are still checked there, and OpenID Connect Core 3.1.3.7 allows that
 * for a token that came straight from the token endpoint over TLS, as this one
 * did.
 */
async function verifySignature(idToken: string, context: VerifyTokensContext): Promise<void> {
  const subtle = (globalThis as unknown as { crypto?: { subtle?: SubtleLike } }).crypto?.subtle

  if (!subtle?.verify) {
    return
  }

  const [headerPart = '', payloadPart = '', signaturePart = ''] = idToken.split('.')
  let header: { alg?: unknown; kid?: unknown }

  try {
    header = JSON.parse(utf8Decode(base64UrlDecode(headerPart))) as typeof header
  } catch {
    throw rejectIdToken('it has no readable header')
  }

  if (header.alg !== 'RS256') {
    throw rejectIdToken('it is not signed with RS256')
  }

  const response = await context.fetch(JWKS_URL, {
    headers: { Accept: 'application/json' },
    ...(context.signal ? { signal: context.signal } : {}),
  })

  if (!response.ok) {
    throw new OAuthError(
      'token_request_failed',
      `Could not read OpenAI's signing keys (HTTP ${response.status}).`,
      { status: response.status },
    )
  }

  const jwks = (await response.json()) as { keys?: unknown }
  const jwk = (Array.isArray(jwks.keys) ? jwks.keys : [])
    .filter(isRecord)
    .find((key) => key['kid'] === header.kid && key['kty'] === 'RSA')

  if (!jwk) {
    throw rejectIdToken('no published key matches it')
  }

  const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
  const key = await subtle.importKey(
    'jwk',
    { kty: 'RSA', n: jwk['n'], e: jwk['e'] },
    algorithm,
    false,
    ['verify'],
  )
  const valid = await subtle.verify(
    algorithm.name,
    key,
    base64UrlDecode(signaturePart),
    utf8Encode(`${headerPart}.${payloadPart}`),
  )

  if (!valid) {
    throw rejectIdToken('its signature does not match')
  }
}

function hasAudience(value: unknown, clientId: string): boolean {
  return value === clientId || (Array.isArray(value) && value.includes(clientId))
}

async function verifyChatgptTokens(tokens: TokenSet, context: VerifyTokensContext): Promise<void> {
  if (!tokens.scope?.split(' ').includes(PLAN_SCOPE)) {
    throw new OAuthError(
      'authorization_denied',
      'ChatGPT sign-in finished without permission to use the plan. Sign in again and allow it.',
    )
  }

  const { idToken } = tokens

  if (!idToken) {
    throw rejectIdToken('there is none')
  }

  const claims = decodeJwtPayload(idToken)
  const now = Date.now() / 1000

  if (claims?.['iss'] !== ISSUER) {
    throw rejectIdToken('it has the wrong issuer')
  }

  if (!hasAudience(claims['aud'], context.clientId)) {
    throw rejectIdToken('it was issued to a different client')
  }

  if (typeof claims['exp'] !== 'number' || claims['exp'] < now - CLOCK_SKEW_SECONDS) {
    throw rejectIdToken('it has expired')
  }

  if (!context.nonce || claims['nonce'] !== context.nonce) {
    throw rejectIdToken('its nonce does not match this sign-in')
  }

  await verifySignature(idToken, context)
}

/**
 * ChatGPT, through OpenAI's own "Sign in with ChatGPT" for open-source tools.
 *
 * This is the documented route, live since 29 September 2026. It differs from
 * {@link openai}, which presents your app as the Codex CLI, in three ways:
 *
 * - Your app signs in under its own name. The first sign-in uses a shared
 *   placeholder id, and OpenAI issues a client id for this app and account on
 *   the callback. `AuthClient` keeps it, so there is no `clientId` to pass.
 * - Tokens go to the public `api.openai.com/v1`, not `chatgpt.com/backend-api`.
 * - The user approves plan use separately and can cap or revoke it per app in
 *   ChatGPT's settings.
 *
 * ```ts
 * createAuthClient({ provider: 'chatgpt', appName: 'My Assistant' })
 * ```
 *
 * The redirect is any port on `127.0.0.1`. OpenAI asks for the IP literal, not
 * `localhost`, and for the same path on every sign-in. There is no device flow.
 *
 * Endpoints from `https://auth.openai.com/.well-known/openid-configuration` and
 * `https://developers.openai.com/siwc/token-sharing-open-source/sign-in`, read
 * 22 December 2026. The refresh and revoke requests follow OpenCode's
 * (`packages/core/src/plugin/provider/chatgpt.ts` at 7aece44).
 */
export const chatgpt = defineProvider({
  id: 'chatgpt',
  label: 'ChatGPT',
  requiresClientId: false,
  registration: {
    placeholderClientId: 'dynamic_agent_client',
    appNameParam: 'agent_name_hint',
    hostIdParam: 'ext_agent_host_id',
  },
  useNonce: true,
  authorizationUrl: `${ISSUER}/api/accounts/authorize`,
  tokenUrl: `${ISSUER}/api/accounts/oauth/token`,
  revocationUrl: `${ISSUER}/api/accounts/oauth/revoke`,
  userInfoUrl: `${ISSUER}/api/accounts/oauth/userinfo`,
  apiBaseUrl: RESOURCE,
  scopes: ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', PLAN_SCOPE],
  redirect: {
    mode: 'loopback',
    loopbackPort: 0,
    loopbackPath: '/auth/callback',
    loopbackHost: '127.0.0.1',
    acceptsHttpsRedirect: false,
  },
  extraAuthParams: { resource: RESOURCE },
  tokenRequest: {
    style: 'form',
    includeClientIdInBody: true,
    includeScopeOnRefresh: false,
    extraParams: { resource: RESOURCE },
  },
  access: {
    status: 'official',
    note:
      'OpenAI documents this for open-source tools and local projects. A commercial app has to ask ' +
      'OpenAI for access first.',
    source: 'https://developers.openai.com/siwc/quickstart',
    checkedAt: '2026-12-22',
  },
  verifyTokens: verifyChatgptTokens,
  enrichTokens(raw, tokens: TokenSet) {
    const payload = decodeJwtPayload(tokens.idToken ?? String(raw['id_token'] ?? ''))
    const accountId = getStringClaim(payload, 'sub')
    const email = getStringClaim(payload, 'email')

    return { ...(accountId ? { accountId } : {}), ...(email ? { email } : {}) }
  },
  transformRequestBody(url, body) {
    if (!new URL(url, 'http://relative.invalid').pathname.endsWith('/responses')) {
      return body
    }

    return normalizeChatgptResponsesBody(body)
  },
})

export interface ChatgptModel {
  /** What to send as `model`. */
  id: string
  /** What to show in a picker. */
  label: string
}

/**
 * Lists the models the signed-in account can use on its plan, in OpenAI's order.
 *
 * Call it rather than hardcoding a model: the list depends on the plan, and
 * OpenAI hides entries that are not meant to be offered, which this leaves out.
 */
export async function fetchChatgptModels(
  client: AuthClient,
  options: { fetch?: FetchLike; signal?: AbortSignal } = {},
): Promise<ChatgptModel[]> {
  const authenticatedFetch = createAuthenticatedFetch(client, {
    ...(options.fetch ? { fetch: options.fetch } : {}),
  })
  const response = await authenticatedFetch('/models', {
    headers: { Accept: 'application/json' },
    ...(options.signal ? { signal: options.signal } : {}),
  })

  if (!response.ok) {
    throw new OAuthError(
      'token_request_failed',
      `ChatGPT model list request failed (HTTP ${response.status}).`,
      { status: response.status },
    )
  }

  const body: unknown = await response.json()
  const models = isRecord(body) && Array.isArray(body['models']) ? body['models'] : []

  return models.filter(isRecord).flatMap((model) => {
    const { slug, display_name: label, visibility } = model

    if (typeof slug !== 'string' || !slug || visibility !== 'list') {
      return []
    }

    return [{ id: slug, label: typeof label === 'string' && label ? label : slug }]
  })
}
