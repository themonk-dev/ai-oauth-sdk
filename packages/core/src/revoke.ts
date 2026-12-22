import { OAuthError } from './errors.js'
import { encodeQuery } from './query.js'
import { postWithoutRedirects } from './http.js'
import type { FetchLike, ProviderConfig, TokenSet } from './types.js'

export type RevocableTokenType = 'access_token' | 'refresh_token'

export interface RevokeTokenInput {
  provider: ProviderConfig
  clientId: string
  tokens: TokenSet
  /**
   * Which token to revoke. Defaults to `refresh_token` when the set carries
   * one — it kills the session — and to `access_token` when it does not.
   */
  tokenType?: RevocableTokenType
  fetchImpl?: FetchLike
  signal?: AbortSignal
}

/**
 * 400 payloads that mean "that token is not a thing", which is the outcome we
 * were after. Every other §2.2.1 code means revocation did not happen.
 */
const REVOKED_ANYWAY = new Set(['invalid_token'])

/**
 * RFC 7009 token revocation.
 *
 * Revoking the *refresh* token is what actually ends a session; revoking only
 * the access token leaves the client able to mint a new one. Most providers
 * cascade from refresh to access, which is why that is the default.
 *
 * Where there is no refresh token the access token is revoked instead, rather
 * than nothing being sent. RFC 7009 §2.1 lets a client revoke either type and
 * makes `token_type_hint` optional, so this is a request the provider is
 * obliged to understand. It is the weaker of the two — it ends only this
 * credential, and a session the provider still considers live can be resumed by
 * anything else holding a refresh token — but a bounded revocation is the whole
 * of what such a set can ask for, and it is unambiguously better than the
 * silent no-op this used to be: the caller was told the session was over while
 * a live bearer token stayed live for the rest of its lifetime. The preference
 * never runs the other way. A set holding both revokes the refresh token, since
 * providers cascade downward and not upward.
 *
 * Per RFC 7009 §2.2 an unknown or already-revoked token is still a success —
 * the desired end state (that token does not work) holds either way, and the
 * server is required to answer 200 for it.
 *
 * A 400 is a different thing entirely. Every code §2.2.1 defines for one
 * (`invalid_request`, `invalid_client`, `unauthorized_client`,
 * `unsupported_token_type`) says the revocation did *not* happen;
 * `unsupported_token_type` says so most plainly, as it means the server
 * refuses to revoke tokens of this type and the credential is still live.
 * Treating the whole status as success made an unrevoked session look revoked.
 *
 * It cannot be a blanket rejection either. Google's endpoint — which
 * `providers/gemini.ts` declares, so this is the bundled path, not a
 * hypothetical one — answers `400 {"error": "invalid_token"}` for a token it
 * does not know, exactly the case the RFC says is a success. So the body
 * decides: a 400 carrying no `error`, or `invalid_token`, is the
 * already-revoked case and resolves; anything else throws. A body that is not
 * JSON, or not readable at all, keeps the old leniency rather than inventing a
 * failure out of a parse error.
 */
export async function revokeToken(input: RevokeTokenInput): Promise<void> {
  const { provider, tokens } = input

  if (!provider.revocationUrl) {
    throw new OAuthError(
      'configuration_error',
      `Provider "${provider.id}" does not declare a revocation endpoint. ` +
        'Clearing local tokens with logout() is the only option.',
    )
  }

  const tokenType: RevocableTokenType =
    input.tokenType ?? (tokens.refreshToken ? 'refresh_token' : 'access_token')
  const token = tokenType === 'refresh_token' ? tokens.refreshToken : tokens.accessToken

  if (!token) {
    // Reachable two ways, and they deserve different answers. An explicit
    // `tokenType` the set cannot satisfy is a caller mistake worth naming;
    // otherwise the fallback above has already looked at both, so the set
    // simply holds nothing revocable.
    throw new OAuthError(
      'configuration_error',
      input.tokenType
        ? `No ${tokenType} available to revoke.`
        : 'This session carries neither an access token nor a refresh token, ' +
          'so there is nothing to revoke.',
    )
  }

  const body: Record<string, string> = {
    token,
    token_type_hint: tokenType,
    client_id: input.clientId,
  }

  if (provider.clientSecret) {
    body['client_secret'] = provider.clientSecret
  }

  // The body is the live refresh token and, where the provider has one, the
  // client secret — so a redirect is refused rather than followed, exactly as
  // on the token endpoint. See {@link postWithoutRedirects}.
  const fetchImpl = input.fetchImpl ?? globalThis.fetch
  const response = await postWithoutRedirects(
    fetchImpl,
    provider.revocationUrl,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: encodeQuery(body),
    },
    input.signal,
    'Revocation request was aborted.',
    {
      code: 'token_request_failed',
      describe: `Revocation request for "${provider.id}" to ${provider.revocationUrl}`,
    },
  )

  if (response.ok) {
    return
  }

  if (response.status === 400 && (await revokedAnyway(response))) {
    return
  }

  throw new OAuthError(
    'token_request_failed',
    `Revocation failed (HTTP ${response.status}).`,
    { status: response.status },
  )
}

/**
 * Decides whether a 400 describes a token that is already gone.
 *
 * Deliberately lenient about the shape: an unparseable or empty body tells us
 * nothing, and a server that sends one is no reason to start reporting a
 * failure this function used to accept. Only a body that names a code we can
 * read, and that is not `invalid_token`, is treated as a live token.
 */
async function revokedAnyway(response: Response): Promise<boolean> {
  const text = await response.text().catch(() => '')

  if (!text.trim()) {
    return true
  }

  let payload: unknown

  try {
    payload = JSON.parse(text)
  } catch {
    return true
  }

  if (typeof payload !== 'object' || payload === null) {
    return true
  }

  const error = (payload as { error?: unknown }).error

  if (typeof error !== 'string') {
    return true
  }

  return REVOKED_ANYWAY.has(error)
}
