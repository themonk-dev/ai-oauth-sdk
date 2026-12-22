import { buildAuthorizationUrl, defaultRedirectUri } from './authorize.js'
import { timingSafeEqual } from './compare.js'
import { createDefaultCrypto, type CryptoAdapter } from './crypto/adapter.js'
import { isOAuthError, OAuthError } from './errors.js'
import { createPkce, createRandomString } from './pkce.js'
import {
  type ProviderLike,
  parseStandardCallback,
  publicClientIds,
  resolveProvider,
} from './providers/index.js'
import { startDeviceAuthorization, pollDeviceToken, type DeviceCodeResponse } from './receivers/device.js'
import { AuthorizationRegistry } from './registry.js'
import { revokeToken, type RevocableTokenType } from './revoke.js'
import { memoryStorage } from './storage.js'
import { DEFAULT_EXPIRY_SKEW_MS, exchangeCode, isExpired, refreshTokens } from './token.js'
import type {
  AuthStorage,
  CallbackReceiver,
  CallbackResult,
  FetchLike,
  LogoutResult,
  PendingAuthorization,
  ProviderConfig,
  ReceiverContext,
  TokenSet,
} from './types.js'

export interface AuthClientOptions {
  provider: ProviderLike
  /** Required for providers that ship without a public client id (xAI). */
  clientId?: string
  clientSecret?: string
  /** Replaces the provider's default scopes. */
  scopes?: string[]
  /** Fixed redirect URI. Receivers that own their URI take precedence. */
  redirectUri?: string
  /** Defaults to in-memory. Swap for file/localStorage/SecureStore to persist. */
  storage?: AuthStorage
  crypto?: CryptoAdapter
  fetch?: FetchLike
  /** Distinguishes token records when one app holds several accounts. */
  accountKey?: string
  /** How long a started authorization stays valid. Default 10 minutes. */
  stateTtlMs?: number
  /** Renew this far ahead of expiry. Default 60s. */
  expirySkewMs?: number
  /** Extra authorize-URL params for every flow from this client. */
  extraAuthParams?: Record<string, string>
  /**
   * Your app's name, shown on the consent screen by a provider that registers
   * each app during sign-in (`chatgpt`). Keep it the same across installs.
   * Defaults to `ai-oauth-sdk`. Other providers ignore it.
   */
  appName?: string
}

export interface CreateAuthorizationOptions {
  redirectUri?: string
  scopes?: string[]
  extraParams?: Record<string, string>
  /** Round-tripped untouched; read it back off the completed flow. */
  metadata?: Record<string, unknown>
  /**
   * Ask for a fresh client id instead of reusing the one from the last sign-in.
   *
   * Only for providers that issue ids (`chatgpt`), where an issued id accepts
   * the account it was created with and no other. Set it to switch this client
   * to a different account. To hold two accounts at once, use `accountKey`.
   */
  newRegistration?: boolean
}

export interface CreatedAuthorization {
  /** Send the user here. */
  url: string
  /** Correlation id. Everything else keys off this. */
  state: string
  redirectUri: string
  codeVerifier?: string
}

export interface CompleteAuthorizationInput {
  code?: string
  state?: string
  /** Full redirect URL (or pasted `code#state`) instead of `code`/`state`. */
  callbackUrl?: string
  /** The `client_id` the callback carried, for providers that issue one. */
  clientId?: string
  signal?: AbortSignal
}

export interface LoginOptions {
  receiver: CallbackReceiver
  signal?: AbortSignal
  timeoutMs?: number
  scopes?: string[]
  extraParams?: Record<string, string>
  metadata?: Record<string, unknown>
  /** See {@link CreateAuthorizationOptions.newRegistration}. */
  newRegistration?: boolean
  /** Opens the authorization URL; receivers usually supply their own. */
  openUrl?: (url: string) => void | Promise<void>
}

export interface DeviceLoginOptions {
  signal?: AbortSignal
  scopes?: string[]
  /** Show the user code and verification URL. */
  onCode: (device: DeviceCodeResponse) => void | Promise<void>
}

const TOKENS_PREFIX = 'tokens:'
const REGISTRATION_PREFIX = 'registration:'
const HOST_ID_KEY = 'host-id'
const DEFAULT_APP_NAME = 'ai-oauth-sdk'

/** A random UUID as a URN, from whatever secure source the adapter has. */
function createHostId(crypto: CryptoAdapter): string {
  const bytes = crypto.randomBytes(16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')

  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * The origin a provider's tokens are minted at, which is what a stored record
 * is stamped with and later compared against.
 *
 * The origin rather than the whole URL: a provider moving `/oauth/token` to
 * `/v2/token` is a routine deployment and is still the same issuer, while a
 * different origin never is. Unparseable yields `undefined`, so a descriptor
 * with a malformed `tokenUrl` — which can never complete an exchange anyway —
 * stamps nothing rather than stamping garbage.
 */
function tokenEndpointOriginOf(tokenUrl: string): string | undefined {
  try {
    return new URL(tokenUrl).origin
  } catch {
    return undefined
  }
}

/**
 * Every reportable failure in this library is an `OAuthError`, but a revocation
 * can also die on a `fetch` that never reached the provider — a DNS failure, a
 * severed connection. Those arrive as whatever the runtime threw, so they are
 * wrapped rather than dropped: a caller branching on `code` should not have to
 * handle "or possibly some other thing".
 */
function asOAuthError(error: unknown): OAuthError {
  if (isOAuthError(error)) {
    return error
  }

  return new OAuthError('token_request_failed', String((error as Error)?.message ?? error), {
    cause: error,
  })
}

/**
 * The orchestrator.
 *
 * Three ways to use it, in increasing order of "I want it done for me":
 *  1. {@link AuthClient.createAuthorization} + {@link AuthClient.completeAuthorization}
 *     — you own the browser and the callback plumbing entirely.
 *  2. {@link AuthClient.waitForAuthorization} — start anywhere, await the result
 *     anywhere else, correlated by `state`.
 *  3. {@link AuthClient.login} — hand it a receiver and it runs the whole flow.
 */
export class AuthClient {
  readonly provider: ProviderConfig
  readonly #clientId: string
  readonly #storage: AuthStorage
  readonly #crypto: CryptoAdapter
  readonly #fetch: FetchLike
  readonly #registry: AuthorizationRegistry
  readonly #accountKey: string | undefined
  readonly #expirySkewMs: number
  readonly #redirectUri: string | undefined
  readonly #scopes: string[] | undefined
  readonly #extraAuthParams: Record<string, string> | undefined
  readonly #appName: string
  /** Stamped onto everything this client persists. See {@link tokenEndpointOriginOf}. */
  readonly #tokenEndpointOrigin: string | undefined

  /** Guarantees concurrent callers share one refresh instead of racing. */
  #refreshInFlight: Promise<TokenSet> | undefined
  /** Same guarantee for the first read out of storage. */
  #loadInFlight: Promise<TokenSet | undefined> | undefined
  #cachedTokens: TokenSet | undefined
  #tokensLoaded = false
  /**
   * Bumped by {@link logout}. A refresh that captured an earlier value has been
   * disowned since it started, and must not write what it comes back with.
   */
  #generation = 0
  /**
   * Bumped by every commit to the cache.
   *
   * A storage read is not instant — SecureStore prompts for biometrics, a file
   * read waits on the disk — and a login or logout completing during one is
   * newer than whatever that read is about to hand back. The counter is how the
   * read notices it was overtaken, so it can drop its stale result instead of
   * writing it over the newer value.
   */
  #tokenEpoch = 0
  /**
   * Bumped by every {@link setTokens} and every {@link logout}, so a write that
   * finishes knows whether something newer has replaced it. Reads do not count:
   * a read finishing beside a write is older than the write.
   */
  #writeTicket = 0

  constructor(options: AuthClientOptions) {
    const overrides: Partial<ProviderConfig> = {}

    if (options.clientId) {
      overrides.clientId = options.clientId
    }

    if (options.clientSecret) {
      overrides.clientSecret = options.clientSecret
    }

    if (options.scopes?.length) {
      overrides.scopes = options.scopes
    }

    this.provider = resolveProvider(options.provider, overrides)

    if (!this.provider.clientId && this.provider.requiresClientId !== false) {
      const known = this.provider.id in publicClientIds
      throw new OAuthError(
        'configuration_error',
        `Provider "${this.provider.id}" needs a clientId. ` +
          (known
            ? `Pass your own, or opt into the published one: ` +
              `createAuthClient({ provider: '${this.provider.id}', clientId: publicClientIds['${this.provider.id}'] }). ` +
              'Using it presents your app as that vendor’s CLI.'
            : (this.provider.note ?? 'Pass `clientId` to createAuthClient().')),
      )
    }

    /* Providers that send no client_id (OpenRouter) still need a placeholder
       for the request builders; it is never transmitted. */
    this.#clientId = this.provider.clientId ?? this.provider.id
    this.#storage = options.storage ?? memoryStorage()
    this.#crypto = options.crypto ?? createDefaultCrypto()
    this.#fetch = options.fetch ?? globalThis.fetch
    this.#accountKey = options.accountKey
    this.#expirySkewMs = options.expirySkewMs ?? DEFAULT_EXPIRY_SKEW_MS
    this.#redirectUri = options.redirectUri
    this.#scopes = options.scopes
    this.#extraAuthParams = options.extraAuthParams
    this.#appName = options.appName ?? DEFAULT_APP_NAME
    this.#tokenEndpointOrigin = tokenEndpointOriginOf(this.provider.tokenUrl)
    this.#registry = new AuthorizationRegistry({
      storage: this.#storage,
      ...(options.stateTtlMs !== undefined ? { ttlMs: options.stateTtlMs } : {}),
    })
  }

  get #tokenKey(): string {
    return this.#keyFor(this.provider.id)
  }


  /**
   * Starts a flow: mints `state`, derives a PKCE pair, persists both, and
   * returns the URL to send the user to.
   */
  async createAuthorization(options: CreateAuthorizationOptions = {}): Promise<CreatedAuthorization> {
    const redirectUri =
      options.redirectUri ?? this.#redirectUri ?? defaultRedirectUri(this.provider)

    if (!redirectUri) {
      throw new OAuthError(
        'configuration_error',
        `No redirect URI for provider "${this.provider.id}". Pass one to ` +
          'createAuthorization(), set it on the client, or use a receiver that provides one.',
      )
    }

    const state = createRandomString(this.#crypto)
    const pkce = this.provider.usePkce
      ? await createPkce(this.#crypto, this.provider.pkceMethod)
      : undefined

    const nonce = this.provider.useNonce ? createRandomString(this.#crypto) : undefined
    const registered =
      this.provider.registration && !options.newRegistration
        ? await this.#readRegistration()
        : undefined

    await this.#registry.create({
      state,
      provider: this.provider.id,
      ...(this.#tokenEndpointOrigin ? { tokenEndpointOrigin: this.#tokenEndpointOrigin } : {}),
      redirectUri,
      ...(pkce ? { codeVerifier: pkce.verifier } : {}),
      ...(nonce ? { nonce } : {}),
      ...(registered ? { clientId: registered } : {}),
      ...(options.metadata ? { metadata: options.metadata } : {}),
    })

    const url = buildAuthorizationUrl({
      provider: this.provider,
      clientId: registered ?? this.provider.registration?.placeholderClientId ?? this.#clientId,
      redirectUri,
      state,
      ...(pkce ? { codeChallenge: pkce.challenge, codeChallengeMethod: pkce.method } : {}),
      /* An empty array is not a scope list, it is the absence of one: falling
         through to the provider's own scopes here is what keeps `scopes: []`
         from quietly dropping the `scope` parameter altogether. */
      ...((options.scopes ?? this.#scopes)?.length
        ? { scopes: options.scopes ?? this.#scopes }
        : {}),
      extraParams: {
        ...(nonce ? { nonce } : {}),
        ...(await this.#registrationParams(registered)),
        ...this.#extraAuthParams,
        ...options.extraParams,
      },
    })

    return { url, state, redirectUri, ...(pkce ? { codeVerifier: pkce.verifier } : {}) }
  }

  get #registrationKey(): string {
    return `${REGISTRATION_PREFIX}${this.provider.id}${this.#accountKey ? `:${this.#accountKey}` : ''}`
  }

  /** The client id an earlier sign-in was issued, if there was one. */
  async #readRegistration(): Promise<string | undefined> {
    return (await this.#storage.get(this.#registrationKey)) ?? undefined
  }

  /**
   * What a registering provider needs on the authorization URL. The app names
   * itself on the first sign-in only; the installation id goes on every one, and
   * is shared by every account in this storage because it identifies the machine.
   */
  async #registrationParams(registered: string | undefined): Promise<Record<string, string>> {
    const { registration } = this.provider

    if (!registration) {
      return {}
    }

    let hostId = await this.#storage.get(HOST_ID_KEY)

    if (!hostId) {
      hostId = createHostId(this.#crypto)
      await this.#storage.set(HOST_ID_KEY, hostId)
    }

    return {
      [registration.hostIdParam]: hostId,
      ...(registered ? {} : { [registration.appNameParam]: this.#appName }),
    }
  }

  /**
   * The client id to exchange a code under.
   *
   * An ordinary provider ignores whatever the callback carried. A registering
   * one has to supply an id on the first sign-in, and may repeat it on later
   * ones, but a *different* id there means the code belongs to some other
   * registration, so it is refused rather than exchanged.
   */
  #clientIdForExchange(pending: PendingAuthorization, issued: string | undefined): string {
    if (!this.provider.registration) {
      return this.#clientId
    }

    if (pending.clientId && issued && issued !== pending.clientId) {
      throw new OAuthError(
        'state_mismatch',
        `"${this.provider.id}" answered with a different client id than this sign-in started with. ` +
          'Pass `newRegistration: true` to connect a different account.',
        { state: pending.state },
      )
    }

    const clientId = pending.clientId ?? issued

    if (!clientId) {
      throw new OAuthError(
        'invalid_token_response',
        `"${this.provider.id}" did not return a client id on the callback, so the sign-in is ` +
          'incomplete. When pasting, paste the whole redirect URL and not only the code.',
        { state: pending.state },
      )
    }

    return clientId
  }

  /** The id refresh and revocation have to name for these tokens. */
  #clientIdForTokens(tokens: TokenSet): string {
    return (this.provider.registration && tokens.clientId) || this.#clientId
  }

  /**
   * True when a record written under `providerId` belongs to this provider —
   * its current id, or one it used to have.
   *
   * Renamed providers are still the same issuer, so a flow started under an old
   * id has to keep completing across the upgrade that renamed it, and a
   * credential stored under one has to keep being found. This is the single
   * test behind both allowances; {@link AuthClient.#readRenamedTokens} makes
   * the storage half.
   *
   * The current id is taken on the name alone, because that key is this
   * client's own. A *previous* id is not: it is a name the provider let go of,
   * and anything can pick a shed name up — a descriptor built with
   * `defineProvider({ id: 'anthropic' })`, or `ai-oauth-sdk login anthropic
   * --token-url …` from the shipped CLI, which reserved the current ids and not
   * the shed ones. Honouring such a record on the name alone hands a different
   * issuer whatever the genuine one stored: a refresh token POSTed to their
   * endpoint under our client id, or a live `code` and `code_verifier`
   * exchanged there.
   *
   * So a previous id has to agree on the token endpoint as well. Records
   * carrying no origin are the ones written by the version that still used the
   * old id — exactly the rename this allowance exists for — and are accepted,
   * which is also what keeps an upgrade from signing everybody out.
   */
  #ownsProviderId(providerId: string, tokenEndpointOrigin?: string): boolean {
    if (providerId === this.provider.id) {
      return true
    }

    if (!(this.provider.previousIds ?? []).includes(providerId)) {
      return false
    }

    return tokenEndpointOrigin === undefined || tokenEndpointOrigin === this.#tokenEndpointOrigin
  }

  /**
   * Finishes the flow for a `state` and returns its tokens.
   *
   * Accepts either an explicit `code`/`state` pair or a raw `callbackUrl`, so
   * an HTTP handler can pass `req.url` straight through. Also notifies anyone
   * blocked in {@link waitForAuthorization} for the same `state`.
   *
   * Providers that never echo `state` (OpenRouter) resolve against the most
   * recently started flow instead, that being the only correlation available.
   */
  async completeAuthorization(input: CompleteAuthorizationInput): Promise<TokenSet> {
    let { code, state } = input
    let issuedClientId = input.clientId

    if (input.callbackUrl) {
      const parse = this.provider.parseCallback ?? parseStandardCallback
      const parsed = parse(input.callbackUrl)

      if (parsed.error) {
        const error = new OAuthError(
          'authorization_denied',
          `Authorization denied: ${parsed.errorDescription ?? parsed.error}`,
          {
            providerError: parsed.error,
            ...(parsed.errorDescription ? { providerErrorDescription: parsed.errorDescription } : {}),
            ...(parsed.state ? { state: parsed.state } : {}),
          },
        )

        /* Only a `state` this client actually started a flow for is allowed to
           reach the registry. `reject()` buffers the failure for a `waitFor`
           that may not have arrived yet, and that buffer is a fixed-size FIFO
           over every state at once — so an unauthenticated caller posting
           `?error=…&state=<random>` to a public `/callback` a thousand times
           evicts the buffered results of genuine logins, which then wait out
           their timeout having already succeeded. The denial is the point: the
           attacker needs no code, no secret and no valid state, only the URL.

           The pending record is read, not consumed: a denial is not a
           completion, and the flow's own timeout is what ends it. */
        if (parsed.state) {
          const pending = await this.#registry.get(parsed.state)

          if (pending && this.#ownsProviderId(pending.provider)) {
            this.#registry.reject(parsed.state, error)
          }
        }

        throw error
      }

      code = parsed.code ?? code
      state = parsed.state ?? state
      issuedClientId = parsed.clientId ?? issuedClientId
    }

    if (!code) {
      throw new OAuthError('invalid_token_response', 'No authorization code supplied.')
    }

    if (!state && this.provider.echoesState === false) {
      const pending = await this.#registry.consumeLatest(this.provider.id)
      const tokens = await exchangeCode({
        provider: this.provider,
        clientId: this.#clientId,
        code,
        redirectUri: pending.redirectUri,
        ...(pending.codeVerifier ? { codeVerifier: pending.codeVerifier } : {}),
        fetchImpl: this.#fetch,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      await this.setTokens(tokens)
      this.#registry.resolve(pending.state, tokens)

      return tokens
    }

    if (!state) {
      throw new OAuthError(
        'state_mismatch',
        'No state supplied. Pass the state returned by createAuthorization().',
      )
    }

    /* Whether this call ever owned the `state`, and so whether a failure below
       is this flow's news to report. An unknown `state` throws out of
       `consume()` before this flips, which keeps a drive-by `?code=x&state=…`
       out of the registry's buffer — the same eviction the error branch above
       guards against, reached through the `catch`. */
    let consumed = false

    try {
      const pending = await this.#registry.consume(state)
      consumed = true

      /* Pending records are keyed by `state` alone, and one storage is
         routinely shared by every client an app builds — so a callback routed
         to the wrong client would otherwise post *that* flow's code, PKCE
         verifier and redirect URI to this provider's token endpoint, under this
         provider's client id. Mis-routing the callback is an application bug,
         most easily made on a single shared `/callback` page that must pick a
         client before it knows whose `state` it is holding; the guard is here
         so the bug cannot turn into the mix-up attack of OAuth 2.0 Security BCP
         §4.4, where the response is not bound to the issuer it came from and a
         live credential leaves the process before anything rejects it.

         The record has already been consumed, and stays consumed: a callback
         that reached the wrong client must not be replayable at the right one.
         `consumeLatest` was provider-scoped from the start; this is the same
         rule on the `state`-keyed path. */
      if (!this.#ownsProviderId(pending.provider, pending.tokenEndpointOrigin)) {
        throw new OAuthError(
          'state_mismatch',
          `Pending authorization for state "${state}" belongs to provider ` +
            `"${pending.provider}", not "${this.provider.id}".`,
          { state },
        )
      }

      const clientId = this.#clientIdForExchange(pending, issuedClientId)
      const exchanged = await exchangeCode({
        provider: this.provider,
        clientId,
        code,
        redirectUri: pending.redirectUri,
        ...(pending.codeVerifier ? { codeVerifier: pending.codeVerifier } : {}),
        state,
        fetchImpl: this.#fetch,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      const tokens = this.provider.registration ? { ...exchanged, clientId } : exchanged

      await this.provider.verifyTokens?.(tokens, {
        clientId,
        ...(pending.nonce ? { nonce: pending.nonce } : {}),
        fetch: this.#fetch,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      await this.setTokens(tokens)

      if (this.provider.registration) {
        await this.#storage.set(this.#registrationKey, clientId)
      }

      this.#registry.resolve(state, tokens)

      return tokens
    } catch (error) {
      /* `state_expired` is thrown after `consume()` has already deleted the
         record, so `consumed` never flips even though the state was ours —
         and only a record that existed can produce it, which makes it as good
         an ownership proof as `consumed` itself. Without this the waiter on a
         flow whose user sat too long at the consent screen is never settled
         at all: `waitFor` installs no timer unless it was given one. */
      const wasOurs =
        consumed || (error instanceof OAuthError && error.code === 'state_expired')

      if (wasOurs) {
        this.#registry.reject(state, error)
      }

      throw error
    }
  }

  /**
   * Blocks until the flow for `state` completes — the "give me the token for
   * this request" primitive. Pair with {@link createAuthorization} when the
   * callback lands somewhere else in your process.
   */
  waitForAuthorization(
    state: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<TokenSet> {
    return this.#registry.waitFor(state, options)
  }

  /** Reads a pending authorization without consuming it. */
  getPendingAuthorization(state: string): Promise<PendingAuthorization | undefined> {
    return this.#registry.get(state)
  }

  /** Abandons a started flow. */
  async cancelAuthorization(state: string): Promise<void> {
    await this.#registry.delete(state)
    this.#registry.reject(state, new OAuthError('aborted', `Authorization "${state}" was cancelled.`, { state }))
  }


  /**
   * Runs an entire login through a receiver and returns the tokens.
   *
   * A callback carrying no `state` is rejected rather than waved through:
   * anyone can reach a loopback port or post to an opener, so omitting the
   * parameter must not become a way to skip the check. Only providers that
   * documented they never echo it are exempt, and those correlate on the most
   * recently started flow instead, with the caveats on `echoesState`. The
   * comparison itself is constant-time, because `callback.state` is attacker
   * controlled.
   *
   * `timeoutMs` and `signal` are both optional, and a login for a provider that
   * presents a `state` waits as long as the caller wants it to. One that
   * presents none cannot: see {@link AuthClient.#defaultTimeoutMs} for why it
   * is given the pending record's TTL as a deadline instead.
   */
  async login(options: LoginOptions): Promise<TokenSet> {
    /* `presents` is not a hint the receiver may take or leave: this method
       always calls `present()`, a few lines down and after nothing but a
       `createAuthorization()`, so a callback that beats it to the port belongs
       to nobody — the URL it would be answering has not been built yet, let
       alone handed to a browser. Saying so is what lets a receiver refuse one
       without also refusing every caller that drives `start()` alone. */
    const context: ReceiverContext = {
      provider: this.provider,
      presents: true,
      ...(options.openUrl ? { openUrl: options.openUrl } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    }
    const started = await options.receiver.start(context)

    /* Both hoisted so the `finally` can tell an abandoned flow from a finished
       one. See the cleanup there. */
    let authorization: CreatedAuthorization | undefined
    let completed = false

    try {
      authorization = await this.createAuthorization({
        redirectUri: started.redirectUri,
        ...(options.scopes ? { scopes: options.scopes } : {}),
        ...(options.extraParams ? { extraParams: options.extraParams } : {}),
        ...(options.metadata ? { metadata: options.metadata } : {}),
        ...(options.newRegistration ? { newRegistration: true } : {}),
      })

      let callback: CallbackResult

      await started.present(authorization.url)

      const deadline = this.#rejectOnSignal(
        options.signal,
        options.timeoutMs ?? this.#defaultTimeoutMs(authorization.url),
      )

      try {
        callback = await Promise.race([started.wait(), deadline.promise])
      } finally {
        deadline.cancel()
      }

      if (this.provider.echoesState !== false) {
        if (!callback.state) {
          throw new OAuthError(
            'state_mismatch',
            'The callback carried no `state`, so it cannot be matched to the ' +
              'login we started. Treating it as forged.',
            { state: authorization.state },
          )
        }

        if (!timingSafeEqual(callback.state, authorization.state)) {
          throw new OAuthError(
            'state_mismatch',
            'Callback state did not match the value we issued (possible CSRF).',
            { state: authorization.state },
          )
        }
      }

      const tokens = await this.completeAuthorization({
        code: callback.code,
        state: authorization.state,
        ...(callback.clientId ? { clientId: callback.clientId } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      completed = true

      return tokens
    } finally {
      await started.close()

      /* A login that ended any way other than with tokens left its pending
         record behind: closing the receiver stopped listening, but the
         `pending:` entry — PKCE verifier and redirect URI — and the
         `pending-latest:` pointer to it both survived until the TTL expired
         them, ten minutes by default. Cancelling with ctrl-C or letting the
         timeout fire is the ordinary way to get here, so those records were
         the common case rather than the rare one. On a successful login the
         record is already consumed and this does not run at all. */
      if (authorization && !completed) {
        await this.#registry.delete(authorization.state).catch(() => {
          /* Cleanup must not turn a cancelled login into a storage error. */
        })
      }
    }
  }

  /**
   * Device flow, for boxes with no reachable browser.
   *
   * RFC 8628 unless the provider supplies its own — OpenAI's shares the shape
   * but none of the wire format.
   */
  async deviceLogin(options: DeviceLoginOptions): Promise<TokenSet> {
    const custom = this.provider.deviceFlow

    const device = custom
      ? await custom.start({
          provider: this.provider,
          clientId: this.#clientId,
          ...(options.scopes ? { scopes: options.scopes } : {}),
          fetchImpl: this.#fetch,
          ...(options.signal ? { signal: options.signal } : {}),
        })
      : await startDeviceAuthorization({
          provider: this.provider,
          clientId: this.#clientId,
          ...(options.scopes ? { scopes: options.scopes } : {}),
          fetchImpl: this.#fetch,
          crypto: this.#crypto,
          ...(options.signal ? { signal: options.signal } : {}),
        })
    await options.onCode(device)

    const poll = custom ? custom.poll : pollDeviceToken
    const tokens = await poll({
      provider: this.provider,
      clientId: this.#clientId,
      device,
      fetchImpl: this.#fetch,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    await this.setTokens(tokens)

    return tokens
  }

  /**
   * A deadline for a login the caller gave none, or `undefined` to wait as long
   * as the caller does.
   *
   * Only flows whose callbacks cannot be attributed get one. A receiver may not
   * settle an attempt on a *failure* payload it cannot tie to the `state` it
   * presented — any page or any app on the device can produce one of those, and
   * taking it would cancel a live sign-in on demand. Where there is no `state`
   * to tie it to, that leaves a genuine denial with nowhere to go: it is
   * dropped, `wait()` never settles, and a caller who passed neither
   * `timeoutMs` nor `signal` waits forever with `pending:<state>` — the live
   * PKCE verifier in it — sitting in storage for the record's whole life. The
   * popup receiver's close-poll covers it there; the React Native deep-link
   * receiver has no such poll, so on OpenRouter it simply hung.
   *
   * The bound is the pending record's own TTL, ten minutes by default, because
   * nothing is lost by stopping there: the record the exchange needs has
   * expired by then, so a callback arriving later cannot be completed anyway.
   * It is also long enough for a real person to sign in — the same window the
   * flow already gives them — and when it fires, `login()`'s cleanup deletes
   * the pending record rather than leaving the verifier at rest.
   *
   * Two shapes qualify, matching exactly what the receivers can compare on: a
   * provider declaring `echoesState: false`, and an authorization URL that
   * carries no `state` at all (OpenRouter's `buildAuthParams` strips it). A
   * provider that echoes `state` is untouched — a denial from one still fails
   * fast, because the receiver can prove it is ours.
   */
  #defaultTimeoutMs(authorizationUrl: string): number | undefined {
    if (this.provider.echoesState !== false) {
      try {
        if (new URL(authorizationUrl).searchParams.has('state')) {
          return undefined
        }
      } catch {
        /* not a URL we can read; treat it as unattributable and bound it */
      }
    }

    return this.#registry.ttlMs
  }

  /**
   * The losing half of the login race.
   *
   * Returns a `cancel` alongside the promise because the winner leaves this one
   * pending forever: without releasing the timer and the abort listener, every
   * login would strand both until the timeout elapsed, and a long-lived signal
   * would accumulate one listener per attempt.
   */
  #rejectOnSignal(
    signal?: AbortSignal,
    timeoutMs?: number,
  ): { promise: Promise<never>; cancel: () => void } {
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined

    const promise = new Promise<never>((_resolve, reject) => {
      if (signal?.aborted) {
        reject(new OAuthError('aborted', 'Login was aborted.'))

        return
      }

      if (signal) {
        onAbort = () => reject(new OAuthError('aborted', 'Login was aborted.'))
        signal.addEventListener('abort', onAbort, { once: true })
      }

      if (timeoutMs !== undefined) {
        timer = setTimeout(
          () => reject(new OAuthError('timeout', `Login timed out after ${timeoutMs}ms.`)),
          timeoutMs,
        )
        ;(timer as { unref?: () => void }).unref?.()
      }
    })

    return {
      promise,
      cancel: () => {
        if (timer) {
          clearTimeout(timer)
        }

        if (onAbort) {
          signal?.removeEventListener('abort', onAbort)
        }
      },
    }
  }


  /** Reads straight from storage, ignoring the in-memory cache. */
  #keyFor(providerId: string): string {
    return `${TOKENS_PREFIX}${providerId}${this.#accountKey ? `:${this.#accountKey}` : ''}`
  }

  /**
   * The credential record as three outcomes rather than two.
   *
   * "Nothing there" and "there but unreadable" are the same absence to anyone
   * who only wants the tokens, and {@link AuthClient.#readStoredTokens} keeps
   * treating them that way. But {@link AuthClient.refresh} has to tell them
   * apart: a record that is *gone* is a sign-out another process performed,
   * while a record that will not parse is a damaged file, and the two call for
   * opposite responses — refuse the one, self-heal over the other.
   */
  async #readStoredRecord(): Promise<
    { status: 'missing' } | { status: 'present'; tokens: TokenSet } | { status: 'unreadable' }
  > {
    const stored =
      (await this.#storage.get(this.#tokenKey)) ?? (await this.#readRenamedTokens())

    if (!stored) {
      return { status: 'missing' }
    }

    try {
      return { status: 'present', tokens: JSON.parse(stored) as TokenSet }
    } catch {
      return { status: 'unreadable' }
    }
  }

  async #readStoredTokens(): Promise<TokenSet | undefined> {
    const record = await this.#readStoredRecord()

    return record.status === 'present' ? record.tokens : undefined
  }

  /**
   * Finds tokens saved under an id this provider used to have, and moves them
   * to the current key so the lookup only happens once.
   *
   * Only a record {@link AuthClient.#ownsProviderId} vouches for is taken: a
   * shed id is a name anyone can claim, and a credential minted somewhere else
   * under that name must be left where it is rather than adopted, moved onto
   * this provider's key and refreshed against this provider's endpoint. One
   * that is refused is not deleted either — it is not ours to tidy.
   *
   * The move is best-effort: a storage backend that cannot delete, or throws on
   * write, still hands back the credential it found.
   */
  async #readRenamedTokens(): Promise<string | null> {
    for (const previousId of this.provider.previousIds ?? []) {
      const key = this.#keyFor(previousId)
      const stored = await this.#storage.get(key)

      if (!stored || !this.#ownsStoredTokens(stored, previousId)) {
        continue
      }

      try {
        await this.#storage.set(this.#tokenKey, stored)
        await this.#storage.delete(key)
      } catch {
        /* the credential is what matters; tidying the old key is not */
      }

      return stored
    }

    return null
  }

  /**
   * Whether a record found at `previousId`'s key is one this provider may
   * adopt. Unparseable is not: it can never be used as a credential, and
   * nothing is learned from it that would justify moving it.
   */
  #ownsStoredTokens(stored: string, previousId: string): boolean {
    let record: TokenSet

    try {
      record = JSON.parse(stored) as TokenSet
    } catch {
      return false
    }

    return this.#ownsProviderId(previousId, record.tokenEndpointOrigin)
  }

  /**
   * Publishes a value as the newest tokens this client knows about, and marks
   * every read still in flight as overtaken. See {@link AuthClient.#tokenEpoch}.
   */
  #commitTokens(tokens: TokenSet | undefined): void {
    this.#tokenEpoch++
    this.#cachedTokens = tokens
    this.#tokensLoaded = true
  }

  /**
   * The cached tokens, reading storage once on first use.
   *
   * Concurrent callers share a single read, the same way concurrent refreshes
   * share one refresh — ten parallel API calls on a cold client would otherwise
   * fire ten storage reads, which on a backend that prompts for biometrics is
   * ten prompts.
   *
   * The result is written back only if nothing was committed while it was in
   * flight. A login landing mid-read is newer than the read, and overwriting it
   * would strand the user unauthenticated for the life of the process — the
   * cache would say "no tokens" and `#tokensLoaded` would stop anyone looking
   * again. A logout landing mid-read is the same problem pointing the other
   * way: the stale read would sign the user back in.
   */
  async getTokens(): Promise<TokenSet | undefined> {
    if (this.#tokensLoaded) {
      return this.#cachedTokens
    }

    if (this.#loadInFlight) {
      return this.#loadInFlight
    }

    const run = (async () => {
      const epoch = this.#tokenEpoch
      const stored = await this.#readStoredTokens()

      if (this.#tokenEpoch !== epoch) {
        return this.#cachedTokens
      }

      this.#commitTokens(stored)

      return stored
    })()

    this.#loadInFlight = run

    try {
      return await run
    } finally {
      this.#loadInFlight = undefined
    }
  }

  /**
   * Persists first, then commits to memory.
   *
   * The other order tells the caller the write failed while leaving the client
   * authenticated in memory — and with a provider that rotates refresh tokens,
   * the rotated one would then exist only in memory and die with the process.
   *
   * The record is stamped with the endpoint it belongs to, which is what lets a
   * later client tell a credential this provider minted from one that merely
   * sits under a name it answers to; see {@link AuthClient.#ownsProviderId}.
   */
  async setTokens(tokens: TokenSet): Promise<void> {
    const record: TokenSet = this.#tokenEndpointOrigin
      ? { ...tokens, tokenEndpointOrigin: this.#tokenEndpointOrigin }
      : tokens
    const ticket = ++this.#writeTicket

    await this.#storage.set(this.#tokenKey, JSON.stringify(record))

    if (this.#writeTicket === ticket) {
      this.#commitTokens(record)
    }
  }

  /** True when a token exists and has not passed the renewal window. */
  async isAuthenticated(): Promise<boolean> {
    const tokens = await this.getTokens()

    return tokens !== undefined && !isExpired(tokens, this.#expirySkewMs)
  }

  /**
   * The everyday call: a valid access token, refreshed transparently.
   *
   * Concurrent callers share a single refresh — without that, ten parallel API
   * calls waking to an expired token would fire ten refreshes, and providers
   * that rotate refresh tokens would invalidate each other's.
   */
  async getAccessToken(options: { forceRefresh?: boolean; signal?: AbortSignal } = {}): Promise<string> {
    const tokens = await this.getTokens()

    if (!tokens) {
      throw new OAuthError(
        'refresh_failed',
        `Not authenticated with "${this.provider.id}". Run the login flow first.`,
      )
    }

    if (!options.forceRefresh && !isExpired(tokens, this.#expirySkewMs)) {
      return tokens.accessToken
    }

    const refreshed = await this.refresh(options)

    return refreshed.accessToken
  }

  /**
   * Forces a refresh. Deduped across concurrent callers.
   *
   * Note that joining an in-flight refresh means joining its cancellation too:
   * a later caller's `signal` is not attached, and the first caller's abort
   * fails everyone. That is the trade for never issuing two refreshes at once.
   *
   * Storage is re-read before refreshing because another *process* may have
   * refreshed since. Two CLI windows racing is ordinary, and with providers
   * that rotate refresh tokens the loser's token is already dead — so take the
   * stored one if it is usable. `#refreshInFlight` covers in-process
   * concurrency; this covers the cross-process case, which no promise can.
   *
   * That same re-read is also how a sign-out performed elsewhere is honoured.
   * A record that has gone missing while this client holds tokens in memory is
   * a deletion rather than an absence — in-memory tokens only ever come from
   * reading the record or from `setTokens()`, which writes before it returns,
   * so the record demonstrably existed — and refreshing on the token still in
   * memory would write a brand new credential back over the sign-out. Every
   * later process would then read a session the user ended, which is the one
   * thing `logout()` has to be able to promise. A sign-out on this client that
   * lands mid-flight wins too: see {@link AuthClient.#assertNotSignedOut}.
   */
  async refresh(options: { signal?: AbortSignal } = {}): Promise<TokenSet> {
    if (this.#refreshInFlight) {
      return this.#refreshInFlight
    }

    const generation = this.#generation

    const run = (async () => {
      const tokens = await this.getTokens()

      if (!tokens) {
        throw new OAuthError('refresh_failed', `No tokens stored for "${this.provider.id}".`)
      }

      const record = await this.#readStoredRecord()
      this.#assertNotSignedOut(generation)

      /* The record is gone, and we are holding what used to be in it: another
         process ran `logout()`. Refreshing here would mint a new access and
         refresh token and `setTokens()` would put the credential file back,
         undoing a sign-out that has already happened — so the cache is dropped
         and the caller is told to sign in again instead.

         Only a *missing* record counts. One that will not parse is a damaged
         file, not a decision, and failing closed on it would turn today's
         quiet self-heal — refresh, rewrite, carry on — into a forced login. */
      if (record.status === 'missing') {
        this.#commitTokens(undefined)

        throw new OAuthError(
          'refresh_failed',
          `The stored credential for "${this.provider.id}" was removed while this ` +
            'client was holding it, which is what signing out elsewhere looks ' +
            'like. Refusing to refresh it back into existence. Sign in again.',
        )
      }

      const stored = record.status === 'present' ? record.tokens : undefined

      if (
        stored &&
        stored.accessToken !== tokens.accessToken &&
        !isExpired(stored, this.#expirySkewMs)
      ) {
        this.#commitTokens(stored)

        return stored
      }

      let refreshed: TokenSet

      try {
        refreshed = await refreshTokens({
          provider: this.provider,
          clientId: this.#clientIdForTokens(tokens),
          tokens,
          fetchImpl: this.#fetch,
          ...(options.signal ? { signal: options.signal } : {}),
        })
      } catch (error) {
        /* The read above is a snapshot taken before the request; another
           process can rotate the credential while this one is on the wire, and
           with a provider that rotates, that is exactly what kills the token we
           posted. So look once more before failing, rather than reporting a
           dead session while the store holds a working token. */
        const latest = await this.#readStoredTokens().catch(() => undefined)

        if (
          latest &&
          latest.accessToken !== tokens.accessToken &&
          !isExpired(latest, this.#expirySkewMs)
        ) {
          this.#assertNotSignedOut(generation)
          this.#commitTokens(latest)

          return latest
        }

        throw error
      }

      this.#assertNotSignedOut(generation)
      await this.setTokens(refreshed)

      return refreshed
    })()

    this.#refreshInFlight = run

    try {
      return await run
    } finally {
      /* Only if it is still ours: `logout()` drops the slot, so a refresh
         started after the sign-out owns it by the time this one settles. */
      if (this.#refreshInFlight === run) {
        this.#refreshInFlight = undefined
      }
    }
  }

  /**
   * Fails a refresh that was signed out from under it.
   *
   * `logout()` clears the cache and deletes the record, but a token request
   * already dispatched cannot be recalled, and a rotating provider answers it
   * with a fresh access *and* refresh token a round trip later. Writing that
   * would put the session back — in memory and on disk, so the next process
   * over the same store reads a credential the user signed out of, and nothing
   * downstream ever heals it. Under `{ revoke: true }` it is worse than a
   * stale record: the revocation went to the token the response has just
   * replaced, and RFC 7009 §2.1 only *recommends* that revoking one of a pair
   * cascades to the other, so on a provider that rotates without cascading the
   * new token stays live at the provider as well as on disk.
   *
   * Rejecting rather than returning the token is the same decision as not
   * writing it: a caller must not be handed a credential this client has
   * disowned. `aborted` because that is what it is — the caller's own
   * `logout()` cancelled the work, exactly as a `signal` would have.
   */
  #assertNotSignedOut(generation: number): void {
    if (generation === this.#generation) {
      return
    }

    throw new OAuthError(
      'aborted',
      `Refresh for "${this.provider.id}" was discarded: the session was signed out while it ran.`,
    )
  }

  /**
   * `Authorization` header value, refreshing first if needed.
   *
   * The token is fetched before the type is read, because a refresh replaces
   * the whole token set — reading the type first would pair the old one with
   * the new token.
   */
  async authorizationHeader(): Promise<string> {
    const accessToken = await this.getAccessToken()
    const tokens = await this.getTokens()

    return `${tokens?.tokenType ?? 'Bearer'} ${accessToken}`
  }

  /**
   * Revokes a token at the provider (RFC 7009).
   *
   * Revoking the refresh token is what ends the session; revoking only the
   * access token leaves this client able to mint a new one. So the refresh
   * token is what goes by default, and the access token only where the stored
   * set has no refresh token to send — a device-flow-less provider, a grant
   * issued without `offline_access`, a set whose refresh token was dropped on
   * a renewal. Revoking the weaker credential is a smaller promise than
   * revoking the stronger one, but it is a real one; sending nothing was not.
   *
   * This talks to the provider and nothing else — the local token stays in
   * storage, so `isAuthenticated()` keeps returning true until you clear it.
   * Use {@link logout} with `{ revoke: true }` to do both.
   */
  async revoke(
    options: { tokenType?: RevocableTokenType; signal?: AbortSignal } = {},
  ): Promise<void> {
    const tokens = await this.getTokens()

    if (!tokens) {
      return
    }

    await revokeToken({
      provider: this.provider,
      clientId: this.#clientIdForTokens(tokens),
      tokens,
      ...(options.tokenType ? { tokenType: options.tokenType } : {}),
      fetchImpl: this.#fetch,
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }

  /**
   * Clears stored tokens for this provider/account.
   *
   * Pass `{ revoke: true }` to also tell the provider, where it supports it.
   * Local state is cleared either way — a failed revocation must not leave the
   * user apparently still signed in.
   *
   * Everything this provider reads on the way in is cleared on the way out:
   *
   * - Previous ids too, or a renamed provider's old key is migrated back on the
   *   next read. They go first and each stands alone, so a backend that throws
   *   on one does not strand the rest. The current key's delete is left to
   *   propagate: a storage that cannot clear it is a failed sign-out.
   * - A refresh already in flight is disowned, and its result is discarded.
   * - A half-finished login is dropped with its verifier. The pending pointer
   *   is per provider, not per account, so another account's in-flight login
   *   for the same provider has to be restarted.
   *
   * The revocation outcome is returned rather than thrown, because both ways it
   * can come up short are silent: most providers declare no revocation endpoint
   * at all, and one that does can refuse.
   */
  async logout(
    options: { revoke?: boolean; signal?: AbortSignal } = {},
  ): Promise<LogoutResult> {
    /* Before the revocation, not after: that is a network round trip, and a
       refresh landing inside it must not write its rotated token back. */
    this.#generation++
    this.#writeTicket++
    this.#refreshInFlight = undefined

    let revocation: LogoutResult['revocation'] = 'not-requested'
    let revocationError: OAuthError | undefined

    if (options.revoke) {
      if (!this.provider.revocationUrl) {
        revocation = 'unsupported'
      } else if (!(await this.getTokens().catch(() => undefined))) {
        /*
         * `revoke()` early-returns with nothing stored, so no request is made.
         * Reporting that as `revoked` would restate the bug this result exists
         * to fix — a caller gating on "did the token die" reading success from
         * a call that posted nothing.
         *
         * The read cannot be allowed to throw: a locked keychain or an
         * unreadable credential file would escape `logout()` before anything
         * was cleared, which is exactly the "apparently still signed in" state
         * this method promises never to leave behind. An unreadable store is
         * reported as nothing to revoke, and the clear below still runs.
         */
        revocation = 'nothing-to-revoke'
      } else {
        try {
          await this.revoke(options.signal ? { signal: options.signal } : {})
          revocation = 'revoked'
        } catch (error) {
          /* fall through — clearing local tokens still has to happen */
          revocation = 'failed'
          revocationError = asOAuthError(error)
        }
      }
    }

    this.#commitTokens(undefined)

    for (const previousId of this.provider.previousIds ?? []) {
      try {
        await this.#storage.delete(this.#keyFor(previousId))
      } catch {
        /* one unclearable old key must not leave the others behind */
      }
    }

    await this.#storage.delete(this.#tokenKey)

    /* Best-effort, like the cleanup on the login abort path: this method
       promises local state is cleared either way, and a storage fault on the
       pending pointer must not turn a sign-out that already deleted the token
       into a rejection. */
    await this.#registry.deleteLatest(this.provider.id).catch(() => {})

    return {
      signedOut: true,
      revocation,
      ...(revocationError ? { revocationError } : {}),
    }
  }
}

export function createAuthClient(options: AuthClientOptions): AuthClient {
  return new AuthClient(options)
}
