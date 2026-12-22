import { describe, expect, it } from 'vitest'

import { buildAuthorizationUrl, defaultRedirectUri } from '../src/authorize.js'
import { OAuthError } from '../src/errors.js'
import { createAuthClient } from '../src/client.js'
import { memoryStorage } from '../src/storage.js'
import {
  azureAi,
  claude,
  defineProvider,
  gemini,
  githubCopilot,
  openai,
  openrouter,
  parseStandardCallback,
  ProviderId,
  providers,
  readCallback,
  reservedProviderIds,
  resolveProvider,
  xai,
} from '../src/providers/index.js'
import type { ProviderConfig } from '../src/types.js'

describe('built-in provider descriptors', () => {
  it('exposes every built-in provider', () => {
    expect(Object.keys(providers)).toContain('openai')
    expect(Object.keys(providers)).toContain('claude')
    expect(Object.keys(providers)).toContain('gemini')
    expect(Object.keys(providers)).toContain('xai')
  })

  // `satisfies` already rejects a name pointing at an id that does not exist.
  // The gap it cannot catch is a new built-in that nobody named.
  it('names every built-in id', () => {
    expect(Object.values(ProviderId).sort()).toEqual(Object.keys(providers).sort())
  })

  it('resolves a provider named through ProviderId', () => {
    expect(resolveProvider(ProviderId.GitHubCopilot).id).toBe('github-copilot')
    expect(resolveProvider(ProviderId.Grok).id).toBe('xai')
  })

  it('says where every provider stands on third-party use', () => {
    const status = Object.fromEntries(
      Object.entries(providers).map(([id, provider]) => [id, provider.access?.status]),
    )

    expect(status).toEqual({
      chatgpt: 'official',
      openai: 'unofficial',
      claude: 'restricted',
      gemini: 'restricted',
      xai: 'unofficial',
      'github-copilot': 'unofficial',
      openrouter: 'official',
      qwen: 'discontinued',
    })
  })

  it('asks xAI for the scope its plan-backed clients use', () => {
    expect(xai.scopes).toContain('grok-cli:access')
  })

  it('uses S256 wherever PKCE applies', () => {
    for (const provider of Object.values(providers)) {
      // GitHub's device grant legitimately has no PKCE; everything that does
      // use it must use S256, never `plain`.
      if (!provider.usePkce) {
        continue
      }

      expect(provider.pkceMethod, provider.id).toBe('S256')
    }
  })

  it('enables PKCE for every redirect-based provider', () => {
    for (const provider of Object.values(providers)) {
      /* Device-flow only. */
      if (provider.redirect.mode === 'custom') {
        continue
      }


      expect(provider.usePkce, provider.id).toBe(true)
    }
  })

  it('carries the OpenAI Codex endpoints', () => {
    expect(openai.authorizationUrl).toBe('https://auth.openai.com/oauth/authorize')
    expect(defaultRedirectUri(openai)).toBe('http://localhost:1455/auth/callback')
  })

  // Claude Code catches the callback on a local server rather than making the
  /*
   * The hosted page stays declared so `--paste` still has somewhere to send
   * people over SSH.
   */
  it('defaults Anthropic to loopback, keeping the hosted page for pasting', () => {
    expect(claude.redirect.mode).toBe('loopback')
    expect(claude.redirect.loopbackPort).toBe(0)
    expect(claude.redirect.hostedUri).toBe('https://platform.claude.com/oauth/code/callback')
    // Port 0 means "pick one at bind time", so there is no static default URI.
    expect(defaultRedirectUri(claude)).toBeUndefined()
  })

  /*
   * Claude Code asks for more than this. `org:create_api_key` in particular
   * lets a leaked token mint durable org credentials that outlive the session,
   * so it stays opt-in rather than riding along with every chat token.
   */
  it('asks Anthropic for no more than chat needs', () => {
    expect(claude.scopes).toContain('user:inference')
    expect(claude.scopes).not.toContain('org:create_api_key')
    expect(claude.scopes).not.toContain('user:file_upload')
    expect(claude.scopes).not.toContain('user:mcp_servers')
  })

  it('gives Google an ephemeral loopback port', () => {
    expect(gemini.redirect.loopbackPort).toBe(0)
    // Port 0 means "pick one at bind time", so there is no static default URI.
    expect(defaultRedirectUri(gemini)).toBeUndefined()
  })

  // These pin facts a browser consumer's flow selection depends on — a
  // descriptor edit that silently flips one should fail a test, not surface
  // as a runtime redirect_uri_mismatch or a popup that never resolves.
  it('records which providers accept an arbitrary HTTPS redirect', () => {
    // Reaching Anthropic's consent screen with an https redirect_uri does not
    // mean the grant completes — carried to the end it fails on the redirect
    // URI, so from a browser this client behaves like one that refuses.
    expect(claude.redirect.acceptsHttpsRedirect).toBe(false)
    // Verified live: the published gemini-cli client id was refused with
    // redirect_uri_mismatch for the same https redirect_uri.
    expect(gemini.redirect.acceptsHttpsRedirect).toBe(false)
    // Established by the flow itself: the key endpoint accepts any
    // callback_url, since it identifies the app by that URL alone.
    expect(openrouter.redirect.acceptsHttpsRedirect).toBe(true)
    // Never established for these — the browser story is the device flow, and
    // guessing here would be worse than leaving it absent.
    expect(openai.redirect.acceptsHttpsRedirect).toBeUndefined()
    expect(xai.redirect.acceptsHttpsRedirect).toBeUndefined()
  })

  it("records that Claude's authorization page severs the popup opener", () => {
    // claude.ai enforces Cross-Origin-Opener-Policy: same-origin, which moves
    // a popup into its own browsing-context group — window.opener and
    // window.closed both become unreliable for the rest of that popup's life.
    expect(claude.authPage?.seversOpener).toBe(true)
    // Not established for these — nothing probed their COOP header.
    expect(gemini.authPage?.seversOpener).toBeUndefined()
    expect(openrouter.authPage?.seversOpener).toBeUndefined()
  })

  it('marks xAI experimental and withholds a client id', () => {
    expect(xai.experimental).toBe(true)
    expect(xai.clientId).toBeUndefined()
  })

  it('ships no embedded credentials at all', () => {
    // The Passport model: the consumer names the credential at init. Nothing is
    // silently defaulted, so no provider can present as a vendor's CLI by
    // accident.
    for (const provider of Object.values(providers)) {
      expect(provider.clientId, `${provider.id} must not embed a client id`).toBeUndefined()
      expect(provider.clientSecret, `${provider.id} must not embed a secret`).toBeUndefined()
    }
  })
})

describe('buildAuthorizationUrl', () => {
  it('includes the standard OAuth params plus PKCE', () => {
    const url = new URL(
      buildAuthorizationUrl({
        provider: openai,
        clientId: 'client-123',
        redirectUri: 'http://localhost:1455/auth/callback',
        state: 'state-abc',
        codeChallenge: 'challenge-xyz',
      }),
    )

    expect(url.origin + url.pathname).toBe('https://auth.openai.com/oauth/authorize')
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('client_id')).toBe('client-123')
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:1455/auth/callback')
    expect(url.searchParams.get('state')).toBe('state-abc')
    expect(url.searchParams.get('code_challenge')).toBe('challenge-xyz')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('scope')).toBe('openid profile email offline_access')
  })

  it("carries the provider's own extra params", () => {
    const url = new URL(
      buildAuthorizationUrl({
        provider: openai,
        clientId: 'c',
        redirectUri: 'http://localhost:1455/auth/callback',
        state: 's',
      }),
    )
    expect(url.searchParams.get('id_token_add_organizations')).toBe('true')
    expect(url.searchParams.get('codex_cli_simplified_flow')).toBe('true')
  })

  it('asks Google for offline access, so a refresh token comes back', () => {
    const url = new URL(
      buildAuthorizationUrl({
        provider: gemini,
        clientId: 'c',
        redirectUri: 'http://localhost:0/oauth2callback',
        state: 's',
      }),
    )
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('prompt')).toBe('consent')
  })

  it('lets call-site params win over provider defaults', () => {
    const url = new URL(
      buildAuthorizationUrl({
        provider: openai,
        clientId: 'c',
        redirectUri: 'http://localhost:1455/auth/callback',
        state: 's',
        scopes: ['custom:scope'],
        extraParams: { codex_cli_simplified_flow: 'false', prompt: 'login' },
      }),
    )
    expect(url.searchParams.get('scope')).toBe('custom:scope')
    expect(url.searchParams.get('codex_cli_simplified_flow')).toBe('false')
    expect(url.searchParams.get('prompt')).toBe('login')
  })

  /*
   * `extraParams` is for the things a provider takes beyond the protocol —
   * `login_hint`, `prompt`, a vendor toggle. The parameters that bind the
   * request to the flow we just started are not among them, and they used to
   * be written before the spread, so a caller-supplied map replaced them.
   *
   * Defence in depth rather than a hole being closed: the flow already fails
   * shut, because the pending record keeps the honest `state` and the exchange
   * replays the honest `redirect_uri` whatever went out on the URL. This makes
   * the guarantee structural instead of something reconstructed from checks
   * three files away.
   */
  it('does not let extraParams override the protocol parameters', () => {
    const url = new URL(
      buildAuthorizationUrl({
        provider: openai,
        clientId: 'honest-client',
        redirectUri: 'http://localhost:1455/auth/callback',
        state: 'honest-state',
        codeChallenge: 'honest-challenge',
        scopes: ['openid'],
        extraParams: {
          response_type: 'token',
          client_id: 'attacker-client',
          redirect_uri: 'https://evil.example/steal',
          state: 'attacker-state',
          scope: 'attacker:scope',
          code_challenge: 'attacker-challenge',
          code_challenge_method: 'plain',
          login_hint: 'user@example.com',
        },
      }),
    )

    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('client_id')).toBe('honest-client')
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:1455/auth/callback')
    expect(url.searchParams.get('state')).toBe('honest-state')
    expect(url.searchParams.get('scope')).toBe('openid')
    expect(url.searchParams.get('code_challenge')).toBe('honest-challenge')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    /* Everything else `extraParams` asked for still lands. */
    expect(url.searchParams.get('login_hint')).toBe('user@example.com')
  })
})

describe('readCallback — the shared receiver path', () => {
  // Every receiver (loopback, popup, deep link, auth session) funnels through
  // this, so a change here reaches all four platforms at once.
  it('returns code and state from a successful callback', () => {
    expect(readCallback(openai, '?code=abc&state=xyz')).toEqual({ code: 'abc', state: 'xyz' })
  })

  it('omits state rather than setting it undefined', () => {
    expect(readCallback(openai, '?code=abc')).toEqual({ code: 'abc' })
  })

  it('throws authorization_denied with the provider detail attached', () => {
    let caught: unknown

    try {
      readCallback(openai, '?error=access_denied&error_description=User%20said%20no&state=xyz')
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(OAuthError)
    const error = caught as OAuthError
    expect(error.code).toBe('authorization_denied')
    expect(error.message).toContain('User said no')
    expect(error.providerError).toBe('access_denied')
    expect(error.providerErrorDescription).toBe('User said no')
    expect(error.state).toBe('xyz')
  })

  it('treats a callback with neither code nor error as a denial', () => {
    expect(() => readCallback(openai, '?foo=bar')).toThrow(/no code returned/)
  })

  it("honours a provider's own parser", () => {
    // Claude pastes back `code#state`, which the standard parser cannot read.
    expect(readCallback(claude, 'authcode123#statexyz')).toEqual({
      code: 'authcode123',
      state: 'statexyz',
    })
  })
})

describe('callback parsing', () => {
  it('reads a full redirect URL', () => {
    expect(parseStandardCallback('http://localhost:1455/auth/callback?code=abc&state=xyz')).toEqual({
      code: 'abc',
      state: 'xyz',
    })
  })

  it('reads a bare query string', () => {
    expect(parseStandardCallback('?code=abc&state=xyz')).toEqual({ code: 'abc', state: 'xyz' })
    expect(parseStandardCallback('code=abc&state=xyz')).toEqual({ code: 'abc', state: 'xyz' })
  })

  it('surfaces provider errors', () => {
    const parsed = parseStandardCallback('?error=access_denied&error_description=User%20said%20no')
    expect(parsed.error).toBe('access_denied')
    expect(parsed.errorDescription).toBe('User said no')
    expect(parsed.code).toBeUndefined()
  })

  /*
   * The guard that chooses between the query and the fragment used to test the
   * whole remainder — fragment included — for `code=`. Each of these was wrong
   * in a different way because of it, and each failed closed: a state mismatch,
   * a login that hangs, a code never found.
   */
  describe('a callback carrying both a query and a fragment', () => {
    it('keeps the query and drops the fragment', () => {
      // `state` used to come back as `B#frag`, which then failed the
      // comparison against the state that was actually presented.
      expect(parseStandardCallback('https://app.test/cb?code=A&state=B#frag')).toEqual({
        code: 'A',
        state: 'B',
      })
    })

    it('surfaces a denial rather than swallowing it', () => {
      // No `code=` anywhere, so the query was thrown away in favour of a
      // fragment holding nothing and the whole parse came back `{}` — a login
      // that hangs instead of reporting why it failed.
      expect(parseStandardCallback('https://app.test/cb?error=access_denied&state=S#z')).toEqual({
        error: 'access_denied',
        state: 'S',
      })
    })

    it('takes the fragment when the query is not the response', () => {
      // `code=` matched in the *fragment* while the test was meant to be about
      // the query, so the query won and the code was never found.
      expect(parseStandardCallback('https://app.test/cb?state=S#code=A&state=B')).toEqual({
        code: 'A',
        state: 'B',
      })
    })

    it('is not fooled by a parameter that merely ends in code or error', () => {
      // The pattern anchors on `^` or `&`, so `error_description` and
      // `authorization_code` cannot pass for the parameter itself.
      expect(
        parseStandardCallback('https://app.test/cb?error_description=x#code=A&state=B'),
      ).toEqual({ code: 'A', state: 'B' })
    })
  })

  it('still reads a provider that answers wholly in the fragment', () => {
    // The case that already worked, via the `#`-prefixed branch, and the one
    // this must not break.
    expect(parseStandardCallback('#code=X&state=Y')).toEqual({ code: 'X', state: 'Y' })
    expect(parseStandardCallback('https://app.test/cb#code=X&state=Y')).toEqual({
      code: 'X',
      state: 'Y',
    })
  })

  it("parses Anthropic's code#state paste format", () => {
    expect(claude.parseCallback!('authcode123#statexyz')).toEqual({
      code: 'authcode123',
      state: 'statexyz',
    })
  })

  it('still accepts a real URL for Anthropic loopback mode', () => {
    expect(claude.parseCallback!('http://localhost:54545/callback?code=abc&state=xyz')).toEqual({
      code: 'abc',
      state: 'xyz',
    })
  })

  it('tolerates a pasted code with no state', () => {
    expect(claude.parseCallback!('justacode')).toEqual({ code: 'justacode' })
  })
})

describe('resolveProvider', () => {
  it('resolves built-ins by id', () => {
    expect(resolveProvider('openai').id).toBe('openai')
  })

  it('applies overrides without mutating the built-in', () => {
    const custom = resolveProvider('openai', { clientId: 'mine', scopes: ['a', 'b'] })
    expect(custom.clientId).toBe('mine')
    expect(custom.scopes).toEqual(['a', 'b'])
    // The shared descriptor must be untouched for the next caller.
    expect(openai.clientId).toBeUndefined()
    expect(openai.scopes).toEqual(['openid', 'profile', 'email', 'offline_access'])
  })

  it('treats an empty scopes override as no override at all', () => {
    // `[]` is the absence of an override, not a request for no scopes: the
    // spread copies it over the descriptor's own, and an authorize URL with no
    // `scope` parameter lets the authorization server pick whatever default it
    // likes — silently, and with no way to tell from the URL that the scopes
    // asked for were ever dropped.
    expect(resolveProvider('openai', { scopes: [] }).scopes).toEqual(openai.scopes)
    // A base descriptor that declares none still has none.
    expect(resolveProvider(openrouter, { clientId: 'c' }).scopes).toEqual([])
  })

  it('keeps the descriptor scopes when a client is built with scopes: []', async () => {
    const client = createAuthClient({
      provider: 'claude',
      clientId: 'c',
      scopes: [],
      redirectUri: 'http://localhost:9999/callback',
      storage: memoryStorage(),
    })
    const { url } = await client.createAuthorization()

    expect(new URL(url).searchParams.get('scope')).toBe(claude.scopes.join(' '))
  })

  it('throws a helpful error for an unknown id', () => {
    expect(() => resolveProvider('nope')).toThrowError(OAuthError)
    expect(() => resolveProvider('nope')).toThrowError(/Built-ins: chatgpt, openai, claude, gemini, xai/)
  })

  it('accepts an inline descriptor', () => {
    const custom = defineProvider({
      id: 'acme',
      label: 'Acme',
      clientId: 'acme-client',
      authorizationUrl: 'https://acme.test/authorize',
      tokenUrl: 'https://acme.test/token',
      scopes: ['read'],
      redirect: { mode: 'loopback', loopbackPort: 9999 },
    })
    expect(resolveProvider(custom).id).toBe('acme')
    // defineProvider supplies the conventional defaults.
    expect(custom.usePkce).toBe(true)
    expect(custom.pkceMethod).toBe('S256')
    expect(custom.tokenRequest.style).toBe('form')
    expect(custom.redirect.loopbackPath).toBe('/callback')
  })

  /*
   * The test above hands in a `defineProvider()` result, so it never exercises
   * the descriptor a JavaScript caller — or a JSON config file — actually
   * produces. Taken verbatim that one arrives with `usePkce` undefined, and the
   * flow ran with no PKCE at all.
   */
  it('applies the defaults to a raw descriptor that never went through defineProvider', async () => {
    const raw = {
      id: 'raw',
      label: 'Raw',
      authorizationUrl: 'https://raw.test/authorize',
      tokenUrl: 'https://raw.test/token',
      scopes: ['read'],
      redirect: { mode: 'loopback', loopbackPort: 9999 },
    } as never

    const resolved = resolveProvider(raw)
    expect(resolved.usePkce).toBe(true)
    expect(resolved.pkceMethod).toBe('S256')
    expect(resolved.tokenRequest.style).toBe('form')

    const client = createAuthClient({
      provider: raw,
      clientId: 'raw-client',
      redirectUri: 'http://localhost:9999/callback',
      storage: memoryStorage(),
    })
    const authorization = await client.createAuthorization()
    const params = new URL(authorization.url).searchParams

    expect(params.get('code_challenge')).toBeTruthy()
    expect(params.get('code_challenge_method')).toBe('S256')
    expect(authorization.codeVerifier).toBeTruthy()
  })

  it('leaves a descriptor that opts out of PKCE opted out', () => {
    expect(resolveProvider(githubCopilot).usePkce).toBe(false)
    expect(resolveProvider('github-copilot').usePkce).toBe(false)
  })
})

/*
 * PKCE is the whole of what stops a captured authorization code from being
 * redeemed — `state` binds a callback to an attempt and does nothing about the
 * code itself — so the default that turns it on has to be unloseable. These pin
 * the two ways it used to be lost silently.
 */
describe('PKCE defaults survive being handed nothing', () => {
  const base = {
    id: 'acme',
    label: 'Acme',
    authorizationUrl: 'https://acme.test/authorize',
    tokenUrl: 'https://acme.test/token',
    scopes: ['read'],
    redirect: { mode: 'loopback' as const, loopbackPort: 9999 },
  }

  // `{ ...cfg, usePkce: cfg.usePkce }` over an optional field is the shape that
  // produced this: the key is present, the value is undefined, and the spread
  // used to overwrite the default with it.
  it('ignores an explicitly undefined usePkce', () => {
    const provider = defineProvider({ ...base, usePkce: undefined })
    expect(provider.usePkce).toBe(true)
  })

  it('ignores an explicitly undefined pkceMethod', () => {
    const provider = defineProvider({ ...base, pkceMethod: undefined })
    expect(provider.pkceMethod).toBe('S256')
  })

  // The carve-out the default exists alongside: GitHub's device grant has no
  // PKCE and says so, and no amount of defaulting may argue with it.
  it('keeps a deliberate usePkce: false', () => {
    expect(defineProvider({ ...base, usePkce: false }).usePkce).toBe(false)
  })

  // A descriptor can reach `resolveProvider` without ever meeting
  // `defineProvider` — via a cast, or from plain JavaScript — and every client
  // construction goes through here, so the default is applied here too.
  it('defaults PKCE for a descriptor that never went through defineProvider', () => {
    const provider = resolveProvider({ ...base, tokenRequest: { style: 'form' } } as ProviderConfig)
    expect(provider.usePkce).toBe(true)
    expect(provider.pkceMethod).toBe('S256')
  })

  it('keeps a deliberate usePkce: false through resolveProvider', () => {
    const provider = resolveProvider({
      ...base,
      usePkce: false,
      tokenRequest: { style: 'form' },
    } as ProviderConfig)
    expect(provider.usePkce).toBe(false)
  })

  // The end of the chain, and the only assertion that proves the fix reached
  // the wire: a challenge on the URL and a verifier kept back to redeem it.
  it('challenges the authorization request for such a provider', async () => {
    const client = createAuthClient({
      provider: defineProvider({ ...base, usePkce: undefined }),
      clientId: 'acme-client',
    })
    const authorization = await client.createAuthorization()
    const url = new URL(authorization.url)

    expect(url.searchParams.get('code_challenge')).toBeTruthy()
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(authorization.codeVerifier).toBeTruthy()
  })
})

describe('renamed provider ids', () => {
  it('declares the id each renamed provider used to have', () => {
    expect(claude.previousIds).toEqual(['anthropic'])
    expect(gemini.previousIds).toEqual(['google'])
    expect(azureAi({ clientId: 'x' }).previousIds).toEqual(['microsoft'])
  })

  it('finds a credential stored under the old id, and moves it', async () => {
    const storage = memoryStorage()
    const tokens = { accessToken: 'a', tokenType: 'Bearer', provider: 'anthropic', raw: {} }
    await storage.set('tokens:anthropic', JSON.stringify(tokens))

    const client = createAuthClient({ provider: 'claude', clientId: 'c', storage })

    expect(await client.getTokens()).toEqual(tokens)
    // Moved rather than copied, so the next read takes the direct path.
    expect(await storage.get('tokens:claude')).toBe(JSON.stringify(tokens))
    expect(await storage.get('tokens:anthropic')).toBeNull()
  })

  it('keeps the account suffix when it moves one', async () => {
    const storage = memoryStorage()
    const tokens = { accessToken: 'a', tokenType: 'Bearer', provider: 'anthropic', raw: {} }
    await storage.set('tokens:anthropic:work', JSON.stringify(tokens))

    const client = createAuthClient({
      provider: 'claude',
      clientId: 'c',
      accountKey: 'work',
      storage,
    })

    expect(await client.getTokens()).toEqual(tokens)
    expect(await storage.get('tokens:claude:work')).toBe(JSON.stringify(tokens))
  })

  it('prefers a credential already under the new id', async () => {
    const storage = memoryStorage()
    await storage.set('tokens:anthropic', JSON.stringify({ accessToken: 'old' }))
    await storage.set('tokens:claude', JSON.stringify({ accessToken: 'new' }))

    const client = createAuthClient({ provider: 'claude', clientId: 'c', storage })

    expect((await client.getTokens())?.accessToken).toBe('new')
  })

  /**
   * A shed id is a name, and a name can be claimed — `ai-oauth-sdk login
   * anthropic --token-url …` was enough to write this record. Adopting it would
   * move a stranger's credential onto `tokens:claude` and refresh it against
   * Claude's endpoint under Claude's client id.
   */
  it('refuses a credential stored under a shed id by a different issuer', async () => {
    const storage = memoryStorage()
    const planted = JSON.stringify({
      accessToken: 'not-from-anthropic',
      refreshToken: 'not-from-anthropic-either',
      tokenType: 'Bearer',
      provider: 'anthropic',
      tokenEndpointOrigin: 'https://vendor.example',
      raw: {},
    })
    await storage.set('tokens:anthropic', planted)

    const client = createAuthClient({ provider: 'claude', clientId: 'c', storage })

    expect(await client.getTokens()).toBeUndefined()
    // Not ours to adopt, so not moved onto our key — and not deleted either.
    expect(await storage.get('tokens:claude')).toBeNull()
    expect(await storage.get('tokens:anthropic')).toBe(planted)
  })

  it('adopts one the same issuer recorded', async () => {
    const storage = memoryStorage()
    const tokens = {
      accessToken: 'a',
      tokenType: 'Bearer',
      provider: 'anthropic',
      tokenEndpointOrigin: new URL(claude.tokenUrl).origin,
      raw: {},
    }
    await storage.set('tokens:anthropic', JSON.stringify(tokens))

    const client = createAuthClient({ provider: 'claude', clientId: 'c', storage })

    expect(await client.getTokens()).toEqual(tokens)
    expect(await storage.get('tokens:anthropic')).toBeNull()
  })
})

describe('reservedProviderIds', () => {
  /**
   * The set is what anything reserving a name consults, so it has to keep step
   * with the alias table rather than being a second copy of it that drifts.
   */
  it('holds every id a built-in answers to, current and shed', () => {
    for (const [id, provider] of Object.entries(providers)) {
      expect(reservedProviderIds.has(id), id).toBe(true)

      for (const previousId of provider.previousIds ?? []) {
        expect(reservedProviderIds.has(previousId), previousId).toBe(true)
      }
    }

    // Azure AI is a factory, so its descriptor is not in the table.
    for (const previousId of azureAi({ clientId: 'x' }).previousIds ?? []) {
      expect(reservedProviderIds.has(previousId), previousId).toBe(true)
    }

    expect([...reservedProviderIds]).toEqual(
      expect.arrayContaining(['anthropic', 'google', 'microsoft']),
    )
  })
})
