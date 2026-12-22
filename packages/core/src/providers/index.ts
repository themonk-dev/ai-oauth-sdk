import { OAuthError } from '../errors.js'
import type { FetchLike, ProviderConfig, ProviderInput } from '../types.js'
import { defineProvider } from './define.js'
import { chatgpt } from './chatgpt.js'
import { azureAiPreviousIds } from './azure-ai.js'
import { claude } from './claude.js'
import { githubCopilot } from './github-copilot.js'
import { gemini } from './gemini.js'
import { openai } from './openai.js'
import { openrouter } from './openrouter.js'
import { qwen } from './qwen.js'
import { xai } from './xai.js'

export { defineProvider, parseStandardCallback, readCallback } from './define.js'
export { chatgpt, claude, gemini, githubCopilot, openai, openrouter, qwen, xai }
export { copilotClientHeaders, exchangeForCopilotToken } from './github-copilot.js'
export type { CopilotApiToken } from './github-copilot.js'
export {
  chatgptPlanType,
  codexAuthJson,
  codexBaseUrl,
  codexClientVersion,
  extractCodexModelSlugs,
  fetchCodexModels,
  normalizeCodexResponsesBody,
} from './openai.js'
export type { CodexAuthJson } from './openai.js'
export { fetchChatgptModels, normalizeChatgptResponsesBody } from './chatgpt.js'
export type { ChatgptModel } from './chatgpt.js'
export { azureAi } from './azure-ai.js'
export { publicClientIds, publicClientSecrets } from './public-client-ids.js'
export type { PublicClientIdProvider } from './public-client-ids.js'
export type { AzureAiProviderOptions } from './azure-ai.js'

/** Built-in descriptors, keyed by id. */
export const providers = {
  chatgpt,
  openai,
  claude,
  gemini,
  xai,
  'github-copilot': githubCopilot,
  openrouter,
  qwen,
} as const

export type BuiltInProviderId = keyof typeof providers

/**
 * Every id the built-ins answer to: the current ones, plus the ones they have
 * shed and still honour through `previousIds`.
 *
 * `providers` is keyed by current id alone, so `id in providers` reads as "is
 * this name taken?" and answers no for `anthropic`, `google` and `microsoft` —
 * names `claude`, `gemini` and `azureAi` still accept a stored credential and a
 * started flow under. Anything reserving a name has to consult this instead:
 * the CLI refusing to point a built-in at endpoints of your own is not doing
 * its job if `login anthropic --token-url …` walks straight past it, since the
 * tokens that descriptor writes are the ones `claude` reads.
 *
 * Consult it for the same reason before you `defineProvider()` an id of your
 * own. Defining one is not refused — a built-in's *current* id is not refused
 * either, that being how you point one at a staging endpoint — but a provider
 * of yours sharing a shed name is a collision, not a rename, and is treated as
 * one.
 */
export const reservedProviderIds: ReadonlySet<string> = new Set<string>([
  ...Object.keys(providers),
  ...Object.values(providers).flatMap((provider) => provider.previousIds ?? []),
  ...azureAiPreviousIds,
])

/**
 * The same ids, under names you can autocomplete. Every value is the plain
 * kebab-case string, so `ProviderId.GitHubCopilot` and `'github-copilot'` are
 * interchangeable and a custom id is still just a string.
 *
 * ```ts
 * createAuthClient({
 *   provider: ProviderId.Claude,
 *   clientId: publicClientIds[ProviderId.Claude],
 * })
 * ```
 *
 * Azure AI is absent because it has no fixed id to name: its endpoints are
 * tenant-scoped, so you build the descriptor with `azureAi({ tenant })`.
 */
export const ProviderId = {
  ChatGPT: 'chatgpt',
  OpenAI: 'openai',
  Claude: 'claude',
  Gemini: 'gemini',
  Grok: 'xai',
  GitHubCopilot: 'github-copilot',
  OpenRouter: 'openrouter',
  Qwen: 'qwen',
} as const satisfies Record<string, BuiltInProviderId>

/** Anything accepted where a provider is expected. */
export type ProviderLike = BuiltInProviderId | (string & {}) | ProviderConfig

export function isProviderConfig(value: unknown): value is ProviderConfig {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ProviderConfig).id === 'string' &&
    typeof (value as ProviderConfig).authorizationUrl === 'string'
  )
}

/**
 * Drops keys that are present but hold `undefined`.
 *
 * An object spread copies a key that exists with value `undefined` just as
 * eagerly as one holding a real value, so `{ ...base, ...overrides }` lets
 * `{ scopes: undefined }` erase what `base` had. That shape is not exotic —
 * `resolveProvider('claude', { scopes: config.scopes })` produces it whenever
 * the config file leaves `scopes` unset, and every optional field read out of
 * parsed JSON or a CLI flag behaves the same way. An absent value means "I have
 * no opinion", which is what the built-in is for; only a real value is an
 * override.
 *
 * Declared as returning `T` rather than the `Partial<T>` it literally produces.
 * Every call here spreads the result over a complete base of the same shape, so
 * the keys it drops are supplied by that base; saying `Partial<T>` instead only
 * pushes `string | undefined` into `extraAuthParams`, whose values cannot be
 * undefined for the very reason that this function just removed them.
 */
function definedOnly<T extends object>(source: T | undefined): T {
  const result: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(source ?? {})) {
    if (value !== undefined) {
      result[key] = value
    }
  }

  return result as T
}

/**
 * Resolves a provider id or inline config into a full descriptor, applying any
 * per-call overrides (`clientId`, `scopes`, custom endpoints).
 */
export function resolveProvider(
  provider: ProviderLike,
  overrides: Partial<ProviderConfig> = {},
): ProviderConfig {
  let base: ProviderConfig

  if (isProviderConfig(provider)) {
    // Through `defineProvider`, not verbatim. TypeScript makes an inline
    // descriptor state `usePkce`/`pkceMethod`/`tokenRequest`, but a JavaScript
    // caller — or one building the descriptor out of a JSON config file — does
    // not, and taking it as-is left `usePkce` undefined: PKCE silently off, for
    // a provider that never asked to opt out. It is idempotent on a descriptor
    // that already came from `defineProvider`, and `...input` spreads after the
    // defaults, so an explicit `usePkce: false` still wins.
    base = defineProvider(provider)
  } else {
    // `Object.hasOwn` rather than a bare index read, because `providers` is a
    // plain object literal and a bare read walks its prototype. Without this,
    // `resolveProvider('constructor')` — or `'toString'`, `'valueOf'`,
    // `'__proto__'` — finds something inherited from `Object.prototype`, which
    // is truthy, so the `unknown_provider` throw below is skipped and the
    // caller is handed a descriptor with `id: undefined` and
    // `authorizationUrl: undefined` instead. An id is a string that reaches
    // here from config files, CLI flags and URL segments, so it is not
    // necessarily one this library chose; every name that is not a built-in
    // must fail the same way `'nope'` does.
    const found = Object.hasOwn(providers, provider)
      ? (providers as Record<string, ProviderConfig | undefined>)[provider]
      : undefined

    if (!found) {
      throw new OAuthError(
        'unknown_provider',
        `Unknown provider "${provider}". Built-ins: ${Object.keys(providers).join(', ')}. ` +
          'Pass a descriptor from `defineProvider()` to use a custom one.',
      )
    }

    base = found
  }

  // Every level of the merge is filtered, not just the top one: a
  // `{ redirect: { mode: 'loopback', loopbackPort: config.port } }` override
  // with `config.port` unset would otherwise delete the built-in's port the
  // same way.
  //
  // Filtering drops an `undefined` scope list but not an empty one, so `scopes`
  // is settled separately below.
  const merged: ProviderConfig = {
    ...base,
    ...definedOnly(overrides),
    redirect: { ...base.redirect, ...definedOnly(overrides.redirect) },
    extraAuthParams: { ...base.extraAuthParams, ...definedOnly(overrides.extraAuthParams) },
    tokenRequest: { ...base.tokenRequest, ...definedOnly(overrides.tokenRequest) },
    // `defineProvider` already defaults these, but it is not the only way a
    // descriptor gets here: a cast, or a plain-JavaScript caller, reaches this
    // function having never been through it. Every client construction does pass
    // through here, so PKCE is defaulted on at the one point that sees them all.
    // Still `??`, so an explicit `false` on either side is honoured.
    usePkce: overrides.usePkce ?? base.usePkce ?? true,
    pkceMethod: overrides.pkceMethod ?? base.pkceMethod ?? 'S256',
  }

  /* The spread above has already copied `overrides.scopes`, empty array
     included, so this is the line that makes an empty override a no-op rather
     than a way to silently ask for no scopes at all. A caller passing `[]`
     means "I am not overriding these", not "strip the ones the descriptor
     declares" — the latter would emit an authorize URL with no `scope`
     parameter and let the authorization server pick whatever default it likes.
     A *base* descriptor with no scopes (OpenRouter) still emits none. */
  merged.scopes = overrides.scopes?.length ? overrides.scopes : base.scopes

  return merged
}

interface DiscoveryDocument {
  authorization_endpoint?: string
  token_endpoint?: string
  device_authorization_endpoint?: string
  /**
   * Typed as `unknown` on purpose. The other three are checked before use, and
   * this one is remote JSON just the same — declaring it `string[]` would be a
   * promise this module cannot keep, and the `readDiscoveredScopes` guard below would
   * read as redundant when it is the only thing making the type true.
   */
  scopes_supported?: unknown
}


/**
 * Hosts that RFC 8252 treats as loopback. Traffic to them never leaves the
 * machine, so cleartext there is not a wire risk — and a local development
 * authorization server on `http://127.0.0.1:<port>` is the normal case.
 */
const loopbackHosts = new Set(['127.0.0.1', '[::1]', 'localhost'])

/**
 * C0 controls and DEL. Nothing legitimate in a URL is written with one — the
 * syntax reserves percent-encoding for exactly this — so their presence is
 * always either corruption or an attempt to smuggle a line break somewhere.
 */
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/

/**
 * The one rule, shared by every URL in a discovery exchange. It returns a
 * verdict rather than throwing so each caller can name its own value: what is
 * wrong with an `http` `token_endpoint` and what is wrong with an `http` issuer
 * are different sentences, and the reader only ever sees one of them.
 */
function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

function isLoopbackUrl(value: string): boolean {
  try {
    const parsed = new URL(value)

    return parsed.protocol === 'http:' && loopbackHosts.has(parsed.hostname)
  } catch {
    return false
  }
}

/**
 * The verdict carries the parser's own `href` on success, because reading the
 * scheme off a parse and then throwing that parse away is how a validated value
 * and a *stored* value come to differ.
 *
 * They differed here. The WHATWG parser strips TAB, CR and LF from a URL
 * wherever they appear — silently, as a repair — so
 * `https://evil.test/a\r\ncalc.exe` parses with `protocol` `https:` and passes
 * every check below, while the raw string, which is what was stored, still
 * carries the line break. `appendQuery` copies everything before the `?`
 * verbatim, so the descriptor hands that string on intact, and on Windows the
 * browser launcher used to splice it into a `cmd.exe` command line where a CR
 * or LF ends one command and begins the next.
 *
 * Both halves of that are now closed, and both are worth keeping. The launcher
 * no longer goes near a shell, and a value that only looks clean because the
 * parser rewrote it is refused rather than repaired: a document that names an
 * endpoint containing a control character is not a document whose author's
 * intent we can guess at. `'unsafe'` is a separate verdict from `'unparseable'`
 * precisely because the URL does parse — saying "not a valid URL" about a
 * string the parser accepted would send whoever reads the error looking for the
 * wrong thing.
 */
type DiscoveryUrlVerdict =
  | { verdict: 'ok'; href: string }
  | { verdict: 'unparseable' }
  | { verdict: 'insecure' }
  | { verdict: 'unsafe' }

function classifyDiscoveryUrl(value: string): DiscoveryUrlVerdict {
  // Before the parse, not after: after it, the evidence is gone.
  if (CONTROL_CHARACTERS.test(value)) {
    return { verdict: 'unsafe' }
  }

  let parsed: URL

  try {
    parsed = new URL(value)
  } catch {
    return { verdict: 'unparseable' }
  }

  if (parsed.protocol === 'https:') {
    return { verdict: 'ok', href: parsed.href }
  }

  if (parsed.protocol === 'http:' && loopbackHosts.has(parsed.hostname)) {
    return { verdict: 'ok', href: parsed.href }
  }

  return { verdict: 'insecure' }
}

/**
 * Endpoints lifted out of a discovery document come from a *remote* party, so
 * they get a check that `defineProvider` deliberately does not apply to
 * hand-written config: there, an `http` URL is something the integrator typed
 * themselves and chose to live with.
 *
 * Here the same value is attacker-reachable. An `https` issuer — TLS-verified,
 * and the only thing the integrator actually vouched for — whose document names
 * an `http` `token_endpoint` would have us POST refresh tokens and the client
 * secret in cleartext for the entire life of the descriptor, silently. And the
 * `authorization_endpoint` is the only remotely-supplied string that reaches the
 * platform browser launcher.
 *
 * The return value is the point as much as the throw. What goes into the
 * descriptor is the URL parser's `href`, not the string the document happened
 * to spell it with, so the value that was checked and the value that is carried
 * for the life of that descriptor are the same value. Anything less means the
 * check is being performed on a string nobody afterwards uses.
 *
 * The message names the field and the offending value, because the failure
 * surfaces at client construction time far from whoever runs the discovery
 * endpoint.
 *
 * The loopback tolerance is inherited only when the issuer was itself loopback,
 * for the reason {@link assertSecureDiscoveryResponse} spells out: a local
 * development server naming its own `http://127.0.0.1:<port>` endpoints is
 * ordinary, but a public `https` issuer naming one is not — it would point the
 * authorization request, or the POST carrying the code, the PKCE verifier and
 * the client secret, at whatever local process happens to hold that port.
 * What comes back is the *parsed* URL, not the string that was handed in, and
 * the caller stores that. It looks like pointless churn — the two are equal for
 * every well-formed endpoint — but they are not equal in the case that matters.
 * The WHATWG parser strips CR, LF and TAB from its input before parsing, so
 * `new URL("https://evil.test/a\r\ncalc\r\n")` reports `protocol: "https:"` and
 * an `href` of `"https://evil.test/acalc"`: the check above passes on a string
 * that is not the one the raw value would produce. Keeping the raw value would
 * mean validating one string and using another — and the one being used flows
 * into `buildAuthorizationUrl`, which copies everything before the first `?`
 * verbatim, and from there onto a `cmd.exe` command line on Windows, where a
 * bare newline separates commands. Returning the parsed form makes "what was
 * checked" and "what is used" the same bytes, which is the only property that
 * actually holds the guarantee up.
 *
 * The cost is that legitimate endpoints are normalised on the way through — a
 * bare origin gains its trailing `/`, an uppercase host is lowercased, a
 * default port is dropped. That is the URL every HTTP client would have
 * resolved the value to anyway, so it changes no request that was going to
 * work.
 */
function normalizeDiscoveredEndpoint(
  field: string,
  value: string,
  source: string,
  issuer: string,
): string {
  let outcome = classifyDiscoveryUrl(value)

  if (outcome.verdict === 'ok' && isLoopbackUrl(value) && !isLoopbackUrl(issuer)) {
    outcome = { verdict: 'insecure' }
  }

  if (outcome.verdict === 'unparseable') {
    throw new OAuthError(
      'configuration_error',
      `Discovery document at ${source} has a ${field} that is not a valid URL: "${value}".`,
    )
  }

  if (outcome.verdict === 'unsafe') {
    throw new OAuthError(
      'configuration_error',
      `Discovery document at ${source} has a ${field} containing a control character. ` +
        'Control characters are not allowed in an endpoint: the URL parser strips tab, carriage ' +
        'return and line feed rather than rejecting them, so such a value would pass every ' +
        'check here and still reach the browser launcher with the line break intact.',
    )
  }

  if (outcome.verdict === 'insecure') {
    throw new OAuthError(
      'configuration_error',
      `Discovery document at ${source} names an insecure ${field}: "${value}". ` +
        'Endpoints taken from a discovery document must use https — or loopback, if that is ' +
        'where the issuer already was.',
    )
  }

  return outcome.href
}

/**
 * Reads `scopes_supported`, or reports that it is unusable.
 *
 * Every other value lifted out of a discovery document is scheme-checked before
 * it reaches the descriptor; this one reached it untouched, and each way of
 * being wrong failed badly in its own way. A deployment emitting the
 * space-delimited string `"openid profile"` — which some do — got as far as
 * `scopes.join is not a function` thrown out of `authorize()`, a bare
 * `TypeError` escaping `client.login()` on remote input. `{}` or a number was
 * worse for being quiet: the descriptor carried the junk, `authorize()` found
 * no length on it and omitted the `scope` parameter altogether, so the request
 * silently asked for whatever the server's default scopes happen to be. And
 * `[1, 2]` produced `scope=1+2`.
 *
 * So: a non-empty array of non-empty strings, or nothing, in which case the
 * caller falls back to the same `['openid']` a document listing no scopes at
 * all already gets. One bad element rejects the list rather than being filtered
 * out — a document this wrong is not one to take a partial reading from.
 *
 * A well-formed list is still used as-is. Asking for everything the server
 * advertises is a design question and not this function's to reopen; it is what
 * the docs describe and what integrators already rely on.
 */
function readDiscoveredScopes(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined
  }

  return value.every((scope) => typeof scope === 'string' && scope.length > 0)
    ? (value as string[])
    : undefined
}

/**
 * The issuer gets the same rule as the values its document carries, and it has
 * to, because it is the transport that delivers them. Checking only the
 * document's endpoints leaves the strictly worse case open: a cleartext issuer
 * lets whoever is on the network path write the document, and endpoints they
 * choose pass the `https` check above — which then reads as a stamp of
 * validation on values that were never the issuer's. The descriptor carries
 * them for its whole life, so every later code exchange and refresh POSTs the
 * authorization code, the PKCE verifier and the client secret to that party.
 *
 * This is what the reasoning above already assumed ("an `https` issuer —
 * TLS-verified, and the only thing the integrator actually vouched for"); it
 * was simply never enforced.
 *
 * Same loopback exemption, so a local authorization server on
 * `http://127.0.0.1:<port>` keeps working. An integrator with a genuinely
 * plaintext internal IDP still has the documented escape hatch: pass
 * `authorizationUrl`/`tokenUrl` explicitly and they are left alone — but then
 * the endpoints are theirs, not a remote party's.
 */
function assertSecureIssuer(issuer: string): void {
  const outcome = classifyDiscoveryUrl(issuer)

  if (outcome.verdict === 'unparseable') {
    throw new OAuthError(
      'configuration_error',
      `Discovery issuer is not a valid URL: "${issuer}". ` +
        'Pass the issuer origin, not the .well-known path.',
    )
  }

  // The issuer is string-concatenated into a `.well-known` path and handed to
  // `fetch`, so it gets the same refusal its document's endpoints do rather
  // than being left to the parser's silent repair.
  if (outcome.verdict === 'unsafe') {
    throw new OAuthError(
      'configuration_error',
      `Discovery issuer contains a control character: "${issuer}". ` +
        'Control characters are not allowed in an issuer URL.',
    )
  }

  if (outcome.verdict === 'insecure') {
    throw new OAuthError(
      'configuration_error',
      `Insecure discovery issuer: "${issuer}". The document fetched from it decides this ` +
        'provider\'s authorization and token endpoints, so anyone on the network path can ' +
        'choose them — including https ones, which would pass every later check. The issuer ' +
        'must use https, except on loopback.',
    )
  }
}

/**
 * The issuer check above constrains where the request was *sent*; this one
 * constrains where the document was actually *served from*.
 *
 * `fetch` follows redirects by default, and outside a browser nothing bars an
 * https→http hop — Node's does follow one. So an https issuer that redirects
 * down to cleartext lands us right back in the case {@link assertSecureIssuer}
 * exists to prevent: whoever is on the network path writes the document, names
 * `https` endpoints of their own, and those pass every later check and are
 * carried by the descriptor for its whole life. The realistic way to get there
 * is not an attacker — they cannot answer the https request in the first place
 * — but an issuer behind a TLS-terminating proxy that ignores
 * `X-Forwarded-Proto` and emits an absolute `Location: http://…` when it
 * canonicalises a host or a trailing slash.
 *
 * Deliberately a scheme check and nothing more. Refusing redirects outright, or
 * requiring the final origin to match the issuer, would break issuers that
 * legitimately redirect for path normalisation or to a separate identity host,
 * and those hops are not the problem. The `http`→`https` upgrade that once
 * argued against checking here can no longer occur: an `http` issuer is now
 * refused before any request is made.
 *
 * The loopback exemption is inherited only when the issuer was itself loopback.
 * A local development server redirecting within `127.0.0.1` is ordinary; a
 * public `https` issuer redirecting *down* onto loopback is not, and would hand
 * the choice of endpoints to whatever local process holds that port.
 *
 * A `FetchLike` that returns a hand-built `Response` leaves `url` empty, so
 * stubs and test doubles are untouched.
 */
function assertSecureDiscoveryResponse(
  url: string,
  issuer: string,
  response: { url?: string },
): void {
  const finalUrl = response.url

  if (!finalUrl) {
    return
  }

  /* https is always fine. Cleartext on loopback is fine only when the issuer was
     already there — a local development server redirecting within `127.0.0.1`.
     Everything else, `unparseable` included, is refused: the sibling checks
     refuse an unparseable URL too, and a value we cannot read is not one we can
     vouch for. */
  const acceptable =
    isHttpsUrl(finalUrl) || (isLoopbackUrl(finalUrl) && isLoopbackUrl(issuer))

  if (acceptable) {
    return
  }

  throw new OAuthError(
    'configuration_error',
    `Discovery for ${url} was redirected to an unusable URL: "${finalUrl}". The document ` +
      'decides this provider\'s authorization and token endpoints, so it must arrive over ' +
      'https — or over loopback, if that is where the issuer already was.',
  )
}

/**
 * Builds a descriptor from an OIDC discovery document, so providers that move
 * their endpoints (or ones this library has never heard of) work without a
 * release. Pass the issuer URL, not the `.well-known` path. It must use `https`
 * — outside loopback — for the same reason its document's endpoints must.
 *
 * `authorizationUrl`, `tokenUrl` and `scopes` are optional in `input` because
 * the discovery document supplies them. They are re-declared rather than
 * intersected with `Partial<Pick<…>>`, which would not work — a required
 * property intersected with an optional one stays required.
 *
 * Anything you pass explicitly wins over the document, endpoints included —
 * that is how you pin your way around a value you do not want to take on
 * trust — and is left unvalidated, being your own config rather than a remote
 * party's.
 */
export async function providerFromDiscovery(
  issuer: string,
  input: Omit<ProviderInput, 'authorizationUrl' | 'tokenUrl' | 'scopes'> & {
    authorizationUrl?: string
    tokenUrl?: string
    scopes?: string[]
  },
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<ProviderConfig> {
  // Before the fetch, not after: a request to a cleartext issuer has already
  // told an observer who the client is and invited a response by the time any
  // value could be inspected.
  assertSecureIssuer(issuer)

  const url = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`
  const response = await fetchImpl(url)

  assertSecureDiscoveryResponse(url, issuer, response)

  if (!response.ok) {
    throw new OAuthError(
      'configuration_error',
      `Discovery failed for ${url} (HTTP ${response.status}).`,
      { status: response.status },
    )
  }

  const document = (await response.json()) as DiscoveryDocument
  let authorizationUrl = input.authorizationUrl ?? document.authorization_endpoint
  let tokenUrl = input.tokenUrl ?? document.token_endpoint

  if (!authorizationUrl || !tokenUrl) {
    throw new OAuthError(
      'configuration_error',
      `Discovery document at ${url} is missing authorization_endpoint or token_endpoint.`,
    )
  }

  // Guarded on `input.*` being absent rather than on the resolved value: an
  // explicitly passed `authorizationUrl`/`tokenUrl` is the integrator's own
  // config and is left alone, exactly as `defineProvider` would leave it. Only
  // the branch where the `??` fell through to the document is validated — and,
  // for the same reason, only that branch is replaced with its parsed form.
  // Normalising a value the integrator typed would be rewriting their config
  // behind their back; the document's value was never theirs to begin with.
  //
  // `== null` rather than `=== undefined`, to match what `??` above actually
  // does. A JS caller — or a JSON config file with an unset optional key —
  // yields `null`, which falls through to the document just as `undefined`
  // does. Testing only for `undefined` would let that document value through
  // unchecked, which is the whole case this guard exists for.
  //
  // The checked value is assigned back over the resolved one, so the descriptor
  // carries the string that was actually validated rather than the one the
  // document happened to spell it with. An endpoint the integrator passed
  // explicitly is neither checked nor normalised: it is their own config, and
  // rewriting it under them is not a surprise `defineProvider` springs either.
  if (input.authorizationUrl == null) {
    authorizationUrl = normalizeDiscoveredEndpoint('authorization_endpoint', authorizationUrl, url, issuer)
  }

  if (input.tokenUrl == null) {
    tokenUrl = normalizeDiscoveredEndpoint('token_endpoint', tokenUrl, url, issuer)
  }

  // Same rule as the two above: what the caller passed wins, so only a value
  // taken from the document is checked.
  const deviceAuthorizationUrl =
    input.deviceAuthorizationUrl == null && document.device_authorization_endpoint
    ? normalizeDiscoveredEndpoint(
        'device_authorization_endpoint',
        document.device_authorization_endpoint,
        url,
        issuer,
      )
    : undefined

  return defineProvider({
    ...input,
    authorizationUrl,
    tokenUrl,
    scopes: input.scopes ?? readDiscoveredScopes(document.scopes_supported) ?? ['openid'],
    ...(deviceAuthorizationUrl ? { deviceAuthorizationUrl } : {}),
  })
}
