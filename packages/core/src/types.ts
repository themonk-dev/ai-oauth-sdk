import type { OAuthError } from './errors.js'
import type { PkceMethod } from './pkce.js'

/** Minimal `fetch` shape, so callers can inject a proxy/instrumented client. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>


/**
 * What a request actually needs, once a stored token has been resolved into it.
 *
 * For most providers this is just the access token, and there is nothing to
 * resolve. For the ones where the API takes a different credential than the one
 * the OAuth flow handed you, this is what `exchangeCredential` returns.
 */
export interface ResolvedCredential {
  /** The credential to send, which may not be the stored access token. */
  accessToken: string
  /** Authorization scheme. Defaults to `Bearer`. */
  tokenType?: string
  /** Where to send it, when the provider names a host rather than declaring one. */
  baseUrl?: string
  /** Headers this credential needs, merged under any the caller set. */
  headers?: Record<string, string>
  /**
   * Absolute expiry as epoch milliseconds. `createAuthenticatedFetch` re-runs
   * the exchange shortly before this. Absent means "do not cache".
   */
  expiresAt?: number
}

export interface TokenSet {
  accessToken: string
  refreshToken?: string
  /** Absolute expiry as epoch milliseconds. Absent when the provider omits one. */
  expiresAt?: number
  tokenType: string
  scope?: string
  idToken?: string
  /** Provider account identifier, when it can be determined. */
  accountId?: string
  /** Account email, when the provider returns or encodes one. */
  email?: string
  /**
   * The client id these tokens were issued to, when the provider issued one
   * during sign-in (see {@link ClientRegistrationSpec}). Refresh and revocation
   * have to name it, so it travels with the tokens.
   */
  clientId?: string
  /** The provider this token belongs to. */
  provider: string
  /**
   * Origin of the token endpoint that issued this record, e.g.
   * `https://oauth.example.com`.
   *
   * Written by `AuthClient.setTokens()`, and read only when a client considers
   * adopting a record stored under an id it used to have: a provider id is a
   * name, and a name a built-in has shed can be claimed by something that is
   * not the same issuer. Absent on records written before this field existed,
   * which is the genuine-rename window and is accepted as such.
   */
  tokenEndpointOrigin?: string
  /**
   * The untouched token-endpoint response, for provider-specific fields.
   *
   * **This holds a second copy of every credential** — `access_token`,
   * `refresh_token`, `id_token` — because it is the response verbatim. Do not
   * log it, serialise it into telemetry, or return it from an API. The named
   * fields above are what you want; reach in here only for something a provider
   * returns that this interface has no name for.
   */
  raw: Record<string, unknown>
}


/**
 * Key/value persistence. Async so it fits `AsyncStorage`, `SecureStore`, the
 * filesystem, and a keychain equally well.
 */
export interface AuthStorage {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
  /**
   * Lists stored keys. Optional, because some backends (SecureStore) cannot
   * enumerate. Callers must degrade gracefully when it is absent.
   */
  keys?(): Promise<string[]>
}


export type RedirectMode =
  /** A local HTTP server on 127.0.0.1 receives the callback (RFC 8252). */
  | 'loopback'
  /** The provider redirects to a fixed hosted URL; the user pastes the result. */
  | 'hosted'
  /** The consumer supplies the redirect URI (web app, deep link). */
  | 'custom'

export interface RedirectSpec {
  mode: RedirectMode
  /** Fixed loopback port. `0` means "pick any free port". */
  loopbackPort?: number
  /** Path the loopback server listens on. Defaults to `/callback`. */
  loopbackPath?: string
  /** Host for loopback URIs. Defaults to `localhost`. */
  loopbackHost?: string
  /** Fixed redirect URI for `hosted` mode. */
  hostedUri?: string
  /**
   * Whether the provider's *registered client* accepts an arbitrary HTTPS
   * redirect URI, as opposed to confining it to loopback or a provider-hosted
   * callback page.
   *
   * This is a fact about what the client id is permitted to redirect to, not
   * about what OAuth 2.0 itself allows — the protocol has no opinion here, and
   * a provider that publishes a "Desktop app" or CLI client is free to reject
   * anything but loopback regardless of what the spec permits. Absent means
   * this has not been established either way; do not infer `false` from it.
   */
  acceptsHttpsRedirect?: boolean
}

export interface TokenRequestSpec {
  /** Most providers want form encoding; a few want JSON. */
  style: 'form' | 'json'
  headers?: Record<string, string>
  /** Send `client_id` in the body (default true). */
  includeClientIdInBody?: boolean
  /** Extra fields merged into every token/refresh request body. */
  extraParams?: Record<string, string>
  /**
   * Send `state` on the code exchange. Default false.
   *
   * The spec puts `state` on the authorization request only. Claude also
   * accepts it on the exchange; OpenAI rejects the request outright, so this
   * cannot be on by default.
   */
  includeState?: boolean
  /**
   * Send the granted `scope` on a refresh. Default true. RFC 6749 makes it
   * optional there, so turn it off for a provider whose documented refresh
   * request does not carry it.
   */
  includeScopeOnRefresh?: boolean
}

/**
 * A provider that issues each app its own client id during the first sign-in.
 *
 * The first authorization goes out under a shared placeholder id and names the
 * app and the installation. The callback then carries a `client_id` of its own,
 * and that one is what the code exchange, every refresh and every later sign-in
 * must use. `AuthClient` stores it beside the tokens, and keeps it after a
 * logout so the next sign-in is recognised as the same app.
 */
export interface ClientRegistrationSpec {
  /** The shared id the first sign-in is made with. Never used at the token endpoint. */
  placeholderClientId: string
  /** Query parameter carrying the app's name. Sent on the first sign-in only. */
  appNameParam: string
  /** Query parameter carrying a stable id for this installation. */
  hostIdParam: string
}

/** Input to {@link ProviderConfig.verifyTokens}. */
export interface VerifyTokensContext {
  clientId: string
  nonce?: string
  fetch: FetchLike
  signal?: AbortSignal
}

/**
 * How a provider stands on apps using a subscription sign-in.
 *
 * - `official`: the provider documents this route for third-party apps.
 * - `unofficial`: it works, but no published policy covers an app like yours.
 * - `restricted`: the provider's own terms limit or forbid it.
 * - `discontinued`: the provider switched it off.
 */
export type ProviderAccessStatus = 'official' | 'unofficial' | 'restricted' | 'discontinued'

export interface ProviderAccess {
  status: ProviderAccessStatus
  /** One or two sentences a UI can show next to the sign-in button. */
  note: string
  /** The provider's own page, where there is one. */
  source?: string
  /** ISO date the source was last read. Terms move, so treat this as a snapshot. */
  checkedAt: string
}

export interface DeviceCodeResponse {
  deviceCode: string
  userCode: string
  verificationUri: string
  /** Pre-filled variant, when the provider supplies one. */
  verificationUriComplete?: string
  expiresAt: number
  intervalMs: number
  /**
   * Present when the device request carried a PKCE challenge, and the token
   * request must present the matching verifier. Treat it like `deviceCode`:
   * it is half of a credential, so keep it out of logs.
   */
  codeVerifier?: string
  /** Scratch space for a non-RFC-8628 flow to carry its own state. */
  extra?: Record<string, string>
}

export interface DeviceFlowStartInput {
  provider: ProviderConfig
  clientId: string
  scopes?: string[]
  fetchImpl?: FetchLike
  signal?: AbortSignal
}

export interface DeviceFlowPollInput {
  provider: ProviderConfig
  clientId: string
  device: DeviceCodeResponse
  fetchImpl?: FetchLike
  signal?: AbortSignal
  onPoll?: (attempt: number) => void
}

/**
 * A device flow that is not RFC 8628.
 *
 * The RFC is the common case and needs no hook — `deviceAuthorizationUrl` is
 * enough. OpenAI is the exception: JSON request bodies rather than form
 * encoding, HTTP 403/404 as the "still pending" signal rather than
 * `authorization_pending`, a server-generated PKCE verifier, and a second hop
 * through the ordinary token endpoint. None of that is expressible as
 * configuration, so a provider supplies the two steps itself.
 */
export interface DeviceFlow {
  start(input: DeviceFlowStartInput): Promise<DeviceCodeResponse>
  poll(input: DeviceFlowPollInput): Promise<TokenSet>
}

export interface CallbackParseResult {
  code?: string
  state?: string
  error?: string
  errorDescription?: string
  /** A client id the provider issued on this callback. See {@link ClientRegistrationSpec}. */
  clientId?: string
}

export interface ProviderConfig {
  /** Stable identifier, e.g. `openai`. */
  id: string
  /**
   * Ids this provider used to have, newest first.
   *
   * Stored credentials are keyed by `id`, so renaming one orphans every token
   * saved under the old name and the user looks signed out. `AuthClient` reads
   * these as a fallback and rewrites what it finds to the current key, so a
   * rename costs a login only for someone who skips the migrating version.
   */
  previousIds?: string[]
  /** Human label for prompts and UI. */
  label: string
  authorizationUrl: string
  tokenUrl: string
  /**
   * The OAuth client id.
   *
   * No built-in provider sets this — the consumer names it at initialization,
   * the way Passport does. Well-known public ids are exported as
   * `publicClientIds` to opt into.
   */
  clientId?: string
  /**
   * Whether a client id is required at all. Default true.
   *
   * OpenRouter identifies applications by their callback URL and sends no
   * `client_id` anywhere in the flow, so demanding one would be theatre.
   */
  requiresClientId?: boolean
  /** Some providers issue a non-secret "client secret"; PKCE clients rarely need one. */
  clientSecret?: string
  scopes: string[]
  usePkce: boolean
  pkceMethod: PkceMethod
  redirect: RedirectSpec
  /** Extra query params appended to the authorization URL. */
  extraAuthParams?: Record<string, string>
  tokenRequest: TokenRequestSpec
  /** RFC 8628 device authorization endpoint, when supported. */
  deviceAuthorizationUrl?: string
  /** Overrides the RFC 8628 implementation for providers that deviate. */
  deviceFlow?: DeviceFlow
  /**
   * Something the user must do before a device login can succeed, shown
   * alongside the code.
   *
   * OpenAI needs the flow switched on per account, and refuses it on the
   * verification page rather than at the endpoint — so the CLI keeps polling a
   * code that can never be approved. Saying it up front is the only fix
   * available on our side.
   */
  devicePrerequisite?: string
  /** RFC 7009 revocation endpoint, when supported. */
  revocationUrl?: string
  /** OIDC userinfo endpoint, when supported. */
  userInfoUrl?: string
  /** Base URL of the provider's API, for convenience. */
  apiBaseUrl?: string
  /**
   * Parses whatever the user pastes back. Defaults to URL/query parsing;
   * providers like Claude hand back a bare `code#state` string.
   */
  parseCallback?: (input: string) => CallbackParseResult
  /**
   * Last chance to rewrite the authorization query before the URL is built.
   *
   * Receives the conventional params (`response_type`, `client_id`,
   * `redirect_uri`, `state`, `scope`, PKCE) and returns the final set. Needed
   * for providers that deviate from the spec — OpenRouter names its redirect
   * `callback_url` and sends no `client_id`, `state` or `scope` at all.
   */
  buildAuthParams?: (params: Record<string, string>) => Record<string, string>
  /**
   * Normalizes a non-standard token response into the conventional shape
   * (`access_token`, `refresh_token`, `expires_in`, …).
   */
  parseTokenResponse?: (raw: Record<string, unknown>) => Record<string, unknown>
  /**
   * Whether the provider returns `state` on the callback. Default true.
   *
   * When false the library falls back to the most recently started flow for
   * this provider, since there is nothing to correlate on. That is safe for a
   * CLI or a single-flow app, but it means no CSRF guard — avoid such
   * providers in a multi-user server.
   */
  echoesState?: boolean
  /** Derives `accountId`/`email` from the raw token response. */
  enrichTokens?: (raw: Record<string, unknown>, tokens: TokenSet) => Partial<TokenSet>
  /**
   * Extra headers every API request needs beyond `Authorization` — OpenAI wants
   * the account id, Claude wants a version and a beta flag. Used by
   * `createAuthenticatedFetch`.
   */
  apiHeaders?: (tokens: TokenSet) => Record<string, string>
  /**
   * Query parameters every API request needs. Used by
   * `createAuthenticatedFetch`, which only adds a key the URL does not have.
   *
   * OpenAI's Codex surface gates the available model set on `client_version`:
   * omit it and every model reports as unsupported, so it is not optional in
   * the way a query parameter usually is.
   */
  apiQuery?: (tokens: TokenSet) => Record<string, string>
  /**
   * Last chance to rewrite a JSON request body before it is sent.
   *
   * Receives the resolved URL and the parsed body, and returns the body to
   * send. Only called for requests whose body is a JSON object, so bodies that
   * are streams, form data or anything else pass through untouched.
   *
   * This exists for endpoints that accept the shape a standard client sends but
   * then behave incorrectly. OpenAI's Codex `/responses` runs stateless and
   * answers a request missing its reasoning configuration with an empty stream
   * rather than an error.
   */
  transformRequestBody?: (
    url: string,
    body: Record<string, unknown>,
    tokens: TokenSet,
  ) => Record<string, unknown>
  /**
   * Trades the stored token for the credential the provider's API actually
   * accepts, when those are not the same thing.
   *
   * GitHub Copilot is the case this exists for. The device flow yields a
   * `ghu_` GitHub token, which `api.githubcopilot.com` rejects: it wants a
   * short-lived Copilot token, obtained by exchanging the GitHub one, and it
   * tells you in the same response which host to send it to. So neither the
   * credential nor the base URL can be known from the descriptor alone.
   *
   * `createAuthenticatedFetch` calls this, caches the result until shortly
   * before `expiresAt`, and re-runs it on a 401. Leave it undefined and the
   * stored access token is used directly, which is the normal case.
   */
  exchangeCredential?: (
    tokens: TokenSet,
    context: { fetch: FetchLike; signal?: AbortSignal },
  ) => Promise<ResolvedCredential>
  /** Set when the provider issues each app a client id during sign-in. */
  registration?: ClientRegistrationSpec
  /**
   * Send an OpenID Connect `nonce` and hand it to {@link verifyTokens}. Default
   * false, because most of these providers never return it.
   */
  useNonce?: boolean
  /**
   * Checks a fresh sign-in before its tokens are stored. Throw to reject it.
   * Runs after the code exchange only, not on a refresh.
   */
  verifyTokens?: (tokens: TokenSet, context: VerifyTokensContext) => void | Promise<void>
  /** Where the provider stands on third-party use of this sign-in. */
  access?: ProviderAccess
  /** Marks providers whose constants are not officially published. */
  experimental?: boolean
  /** Free-form note surfaced in errors and docs. */
  note?: string
  /**
   * Facts about the authorization page itself, as opposed to the token
   * exchange — kept as its own object so related facts (framing, embeddability)
   * have somewhere to live without another top-level field each time.
   */
  authPage?: {
    /**
     * The authorization page serves an enforced `Cross-Origin-Opener-Policy:
     * same-origin` (not `-report-only`), so a popup opened to it is moved into
     * its own browsing-context group by the browser. That is permanent for the
     * life of the popup: `window.opener` on the popup is null from that point
     * on, including after it navigates back to the app's own origin, and the
     * opener's handle to the popup reports `closed === true` while the popup is
     * still on screen.
     *
     * Neither signal is recoverable, and the obvious workarounds are the ones
     * the swap forecloses: the popup's `location` is cross-origin and unreadable
     * throughout, and `postMessage` through `opener` is the very channel that
     * was severed. What still works is anything that does not depend on the
     * opener relationship — a `BroadcastChannel`, which is same-origin by
     * construction, posted from the redirect page the app already controls.
     *
     * The cost is that a popup flow against such a provider cannot tell that
     * the user gave up: `closed` says nothing, and a window the user closed
     * announces nothing. Give a popup login against one a `timeoutMs` or a
     * `signal`, or it waits as long as the page does.
     */
    seversOpener?: boolean
  }
}

/** Everything except the fields that carry sensible defaults. */
export type ProviderInput = Omit<ProviderConfig, 'usePkce' | 'pkceMethod' | 'tokenRequest'> &
  Partial<Pick<ProviderConfig, 'usePkce' | 'pkceMethod' | 'tokenRequest'>>


/**
 * What a `logout()` actually did.
 *
 * Revocation is reported rather than implied, because "the caller asked to
 * revoke" and "the provider revoked" are different facts and the interesting
 * cases are the ones where they diverge: a provider that declares no
 * revocation endpoint, and one whose endpoint refused. `logout()` swallows a
 * failed revocation — a user who asked to sign out must not stay signed in
 * because the provider was down — so this is the only place that outcome is
 * visible.
 */
export interface LogoutResult {
  /** The stored credential was removed. */
  signedOut: boolean
  /**
   * What happened to revocation.
   *
   * `nothing-to-revoke` is its own answer rather than a kind of success:
   * signing out of a provider you were not signed into posts nothing, and
   * reporting that as `revoked` would be the same false assurance this type
   * exists to remove.
   */
  revocation: 'not-requested' | 'revoked' | 'unsupported' | 'nothing-to-revoke' | 'failed'
  /** Present only when revocation === 'failed'. */
  revocationError?: OAuthError
}


/**
 * A started-but-unfinished login, keyed by `state`.
 *
 * Persisting this is what lets the flow survive a process boundary — a full
 * page redirect in an SPA, or a callback arriving on a different HTTP request
 * than the one that started the flow.
 */
export interface PendingAuthorization {
  state: string
  provider: string
  /**
   * Origin of the token endpoint the flow will be redeemed at. Same field, same
   * reason, as {@link TokenSet.tokenEndpointOrigin}: `provider` alone is a name,
   * and a client that honours a previous name has to agree on more than that
   * before it exchanges the code.
   */
  tokenEndpointOrigin?: string
  redirectUri: string
  codeVerifier?: string
  /** OpenID Connect nonce sent with this attempt, for providers that use one. */
  nonce?: string
  /** Client id this attempt was started with, when the provider issues them. */
  clientId?: string
  createdAt: number
  expiresAt: number
  /** Caller-supplied data, returned untouched when the flow completes. */
  metadata?: Record<string, unknown>
}


export interface ReceiverContext {
  provider: ProviderConfig
  /** Opens a URL however the runtime prefers (spawn browser, `location.assign`). */
  openUrl?: (url: string) => void | Promise<void>
  signal?: AbortSignal
  /**
   * Whether whoever started this receiver will go on to call `present()`.
   *
   * A receiver that matches callbacks against the `state` it presented has
   * nothing to match on until `present()` has run, and `start()` and
   * `present()` are separated by a `createAuthorization()` that does real
   * storage I/O. What it should do in that window depends on something it
   * cannot see: `login()` always presents, so a callback arriving first cannot
   * be legitimate — no authorization URL has been handed to anyone yet — and
   * must be refused; a caller driving `start()` on its own may never present
   * at all, and holding it to a comparison that will never have a value would
   * break it outright. So the starter says which it is, and absent means the
   * second, because that is the behaviour every existing caller already has.
   *
   * A receiver that wraps another one has to forward this, and the default
   * being the permissive answer means forgetting to costs nothing visible
   * while reopening the window for the receiver inside it. Build the inner
   * context by spreading this one where you can.
   */
  presents?: boolean
}

export interface CallbackResult {
  code: string
  state?: string
  /** A client id the provider issued on this callback. See {@link ClientRegistrationSpec}. */
  clientId?: string
}

/**
 * A started receiver: knows its redirect URI, can present the authorization
 * URL to the user, and resolves once the callback lands.
 */
export interface StartedReceiver {
  redirectUri: string
  /** Show the authorization URL to the user (open a browser, print, redirect). */
  present(url: string): Promise<void>
  /**
   * Resolves with the callback payload. May never resolve for receivers that
   * hand control to a page navigation — those resolve on the next load instead.
   */
  wait(): Promise<CallbackResult>
  close(): Promise<void>
}

/**
 * Strategy for getting the authorization code back from the browser.
 *
 * This is the seam that lets one core serve a CLI (loopback server), an SPA
 * (popup or full-page redirect), a mobile app (deep link) and a headless box
 * (manual paste) without any of them knowing about the others.
 */
export interface CallbackReceiver {
  readonly id: string
  start(context: ReceiverContext): Promise<StartedReceiver>
}
