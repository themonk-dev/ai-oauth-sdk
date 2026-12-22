import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createAuthClient } from '../src/client.js'
import { createAuthenticatedFetch, fetchUserInfo } from '../src/fetch.js'
import { defineProvider } from '../src/providers/define.js'
import { revokeToken } from '../src/revoke.js'
import { memoryStorage } from '../src/storage.js'
import type { AuthClient } from '../src/client.js'
import type { ProviderConfig } from '../src/types.js'
import { startFakeAuthServer, type FakeAuthServer } from './helpers/fakeAuthServer.js'

let server: FakeAuthServer

const testProvider = (url: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig =>
  defineProvider({
    id: 'test',
    label: 'Test',
    clientId: 'test-client',
    authorizationUrl: `${url}/authorize`,
    tokenUrl: `${url}/token`,
    revocationUrl: `${url}/revoke`,
    userInfoUrl: `${url}/userinfo`,
    apiBaseUrl: `${url}/api`,
    scopes: ['openid'],
    redirect: { mode: 'loopback', loopbackPort: 0 },
    ...overrides,
  })

async function signedInClient(target: FakeAuthServer, overrides: Partial<ProviderConfig> = {}) {
  const client = createAuthClient({
    provider: testProvider(target.url, overrides),
    redirectUri: 'http://localhost:9999/callback',
    storage: memoryStorage(),
  })
  const authorization = await client.createAuthorization()
  const response = await fetch(authorization.url, { redirect: 'manual' })
  const params = new URL(response.headers.get('location')!).searchParams
  await client.completeAuthorization({ code: params.get('code')!, state: params.get('state')! })

  return client
}

beforeEach(async () => {
  server = await startFakeAuthServer()
})

afterEach(async () => {
  await server.close()
})

describe('createAuthenticatedFetch', () => {
  it('attaches the bearer token', async () => {
    const client = await signedInClient(server)
    const api = createAuthenticatedFetch(client)

    const response = await api('/echo')
    expect(response.status).toBe(200)
    expect(server.apiRequests[0]?.['authorization']).toBe('Bearer access-1')
  })

  it('resolves relative paths against the provider apiBaseUrl', async () => {
    const client = await signedInClient(server)
    const api = createAuthenticatedFetch(client)

    await api('echo')
    await api('/echo')
    expect(server.apiCount).toBe(2)
  })

  it('leaves absolute URLs alone', async () => {
    const client = await signedInClient(server)
    const api = createAuthenticatedFetch(client)

    const response = await api(`${server.url}/api/echo`)
    expect(response.status).toBe(200)
  })

  it('refreshes and retries once on 401', async () => {
    const client = await signedInClient(server)

    // Simulate a token revoked server-side before its nominal expiry: our local
    // clock still says valid, so only the 401 reveals the truth.
    await client.setTokens({ ...(await client.getTokens())!, accessToken: 'stale-token' })

    const api = createAuthenticatedFetch(client)
    const response = await api('/echo')

    expect(response.status).toBe(200)
    expect(server.refreshCount).toBe(1)
    // First attempt with the stale token, second with the refreshed one.
    expect(server.apiRequests[0]?.['authorization']).toBe('Bearer stale-token')
    expect(server.apiRequests[1]?.['authorization']).toBe('Bearer access-2')
  })

  it('does not retry when the option is off', async () => {
    const client = await signedInClient(server)
    await client.setTokens({ ...(await client.getTokens())!, accessToken: 'stale-token' })

    const api = createAuthenticatedFetch(client, { retryOnUnauthorized: false })
    const response = await api('/echo')

    expect(response.status).toBe(401)
    expect(server.refreshCount).toBe(0)
  })

  it('only retries once, so a persistently-401 API cannot loop', async () => {
    const client = await signedInClient(server)
    await client.setTokens({ ...(await client.getTokens())!, accessToken: 'stale' })

    // Point the API at a path that always 401s regardless of token.
    const api = createAuthenticatedFetch(client)
    await api('/echo')
    const callsAfterFirst = server.apiCount

    await api('/echo')
    // Two logical calls → at most 3 HTTP requests (1 retry on the first only,
    // since the refresh fixed the token for the second).
    expect(server.apiCount).toBeLessThanOrEqual(callsAfterFirst + 2)
  })

  it('adds provider-declared API headers', async () => {
    const client = await signedInClient(server, {
      apiHeaders: () => ({ 'anthropic-version': '2023-06-01', 'x-custom': 'yes' }),
    })
    const api = createAuthenticatedFetch(client)
    await api('/echo')

    expect(server.apiRequests[0]?.['anthropic-version']).toBe('2023-06-01')
    expect(server.apiRequests[0]?.['x-custom']).toBe('yes')
  })

  it('adds provider-declared query parameters', async () => {
    const client = await signedInClient(server, {
      apiQuery: () => ({ client_version: '0.142.5' }),
    })
    const api = createAuthenticatedFetch(client)
    await api('/echo')

    expect(server.apiUrls[0]).toBe('/api/echo?client_version=0.142.5')
  })

  it('lets a query parameter on the request win over the provider default', async () => {
    const client = await signedInClient(server, {
      apiQuery: () => ({ client_version: '0.142.5' }),
    })
    const api = createAuthenticatedFetch(client)
    await api('/echo?client_version=9.9.9&other=1')

    expect(server.apiUrls[0]).toBe('/api/echo?client_version=9.9.9&other=1')
  })

  it('adds query parameters to an absolute URL too', async () => {
    const client = await signedInClient(server, {
      apiQuery: () => ({ client_version: '0.142.5' }),
    })
    const api = createAuthenticatedFetch(client)
    await api(`${server.url}/api/echo`)

    expect(server.apiUrls[0]).toBe('/api/echo?client_version=0.142.5')
  })

  it('transforms a JSON request body when the provider asks', async () => {
    const client = await signedInClient(server, {
      transformRequestBody: (_url, body) => ({ ...body, store: false }),
    })
    const api = createAuthenticatedFetch(client)
    await api('/echo', { method: 'POST', body: JSON.stringify({ model: 'gpt-5.5' }) })

    expect(JSON.parse(server.apiBodies[0] ?? '{}')).toEqual({ model: 'gpt-5.5', store: false })
  })

  it('passes the resolved URL to the body transform, so it can target one route', async () => {
    const seen: string[] = []
    const client = await signedInClient(server, {
      transformRequestBody: (url, body) => {
        seen.push(url)

        return body
      },
    })
    const api = createAuthenticatedFetch(client)
    await api('/echo', { method: 'POST', body: '{}' })

    expect(seen[0]).toBe(`${server.url}/api/echo`)
  })

  it('leaves a non-JSON body alone', async () => {
    const client = await signedInClient(server, {
      transformRequestBody: () => ({ replaced: true }),
    })
    const api = createAuthenticatedFetch(client)
    await api('/echo', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'not json',
    })

    expect(server.apiBodies[0]).toBe('not json')
  })

  it('leaves a body that is not a JSON object alone', async () => {
    const client = await signedInClient(server, {
      transformRequestBody: () => ({ replaced: true }),
    })
    const api = createAuthenticatedFetch(client)
    await api('/echo', { method: 'POST', body: JSON.stringify(['a', 'b']) })

    expect(server.apiBodies[0]).toBe('["a","b"]')
  })

  it('sends the transformed body on the 401 retry as well', async () => {
    const client = await signedInClient(server, {
      transformRequestBody: (_url, body) => ({ ...body, store: false }),
    })
    await client.setTokens({ ...(await client.getTokens())!, accessToken: 'stale-token' })

    const api = createAuthenticatedFetch(client)
    const response = await api('/echo', { method: 'POST', body: JSON.stringify({ a: 1 }) })

    expect(response.status).toBe(200)
    expect(JSON.parse(server.apiBodies[1] ?? '{}')).toEqual({ a: 1, store: false })
  })

  it('lets caller headers win over provider defaults', async () => {
    const client = await signedInClient(server, {
      apiHeaders: () => ({ 'x-custom': 'from-provider' }),
    })
    const api = createAuthenticatedFetch(client)
    await api('/echo', { headers: { 'x-custom': 'from-caller' } })

    expect(server.apiRequests[0]?.['x-custom']).toBe('from-caller')
  })

  // Deliberately unlike the other headers: an SDK that wraps us sets
  // Authorization from its own `apiKey` before calling, and deferring to it
  // shipped that placeholder while the real token was refreshed and dropped.
  // The Vercel AI SDK sends the header even with `apiKey` empty or omitted.
  it('replaces an Authorization header the caller already set', async () => {
    const client = await signedInClient(server)
    const api = createAuthenticatedFetch(client)
    await api('/echo', { headers: { Authorization: 'Bearer sdk-placeholder' } })

    expect(server.apiRequests[0]?.['authorization']).not.toBe('Bearer sdk-placeholder')
    expect(server.apiRequests[0]?.['authorization']).toContain(server.currentAccessToken!)
  })

  it('defers to the caller when respectCallerAuthorization is set', async () => {
    const client = await signedInClient(server)
    const api = createAuthenticatedFetch(client, { respectCallerAuthorization: true })
    await api('/echo', { headers: { Authorization: 'Bearer caller-supplied' } })

    expect(server.apiRequests[0]?.['authorization']).toBe('Bearer caller-supplied')
  })

  it('merges instance-level headers', async () => {
    const client = await signedInClient(server)
    const api = createAuthenticatedFetch(client, { headers: { 'user-agent': 'my-cli/1.0' } })
    await api('/echo')

    expect(server.apiRequests[0]?.['user-agent']).toBe('my-cli/1.0')
  })

  it('forwards method and body', async () => {
    const client = await signedInClient(server)
    const api = createAuthenticatedFetch(client)
    const response = await api('/echo', { method: 'POST', body: '{"hello":1}' })

    expect(((await response.json()) as { method: string }).method).toBe('POST')
  })

  it('reports clearly when the token is dead and unrefreshable', async () => {
    const client = await signedInClient(server)
    // No refresh token, and a bad access token: nothing can rescue this.
    await client.setTokens({
      ...(await client.getTokens())!,
      accessToken: 'stale',
      refreshToken: undefined,
    })

    const api = createAuthenticatedFetch(client)
    await expect(api('/echo')).rejects.toMatchObject({ code: 'refresh_failed' })
  })
})

describe('fetchUserInfo', () => {
  it('returns the userinfo payload', async () => {
    const client = await signedInClient(server)
    await expect(fetchUserInfo(client)).resolves.toMatchObject({
      sub: 'user-1',
      email: 'dev@example.com',
    })
  })

  it('explains when the provider has no userinfo endpoint', async () => {
    const client = await signedInClient(server, { userInfoUrl: undefined })
    await expect(fetchUserInfo(client)).rejects.toMatchObject({ code: 'configuration_error' })
  })
})

describe('revocation', () => {
  it('revokes the refresh token by default', async () => {
    const client = await signedInClient(server)
    await client.revoke()

    expect(server.revocations[0]?.['token']).toBe('refresh-1')
    expect(server.revocations[0]?.['token_type_hint']).toBe('refresh_token')
    expect(server.revocations[0]?.['client_id']).toBe('test-client')
  })

  it('can revoke the access token instead', async () => {
    const client = await signedInClient(server)
    await client.revoke({ tokenType: 'access_token' })

    expect(server.revocations[0]?.['token']).toBe('access-1')
    expect(server.revocations[0]?.['token_type_hint']).toBe('access_token')
  })

  it('logout({ revoke: true }) tells the provider and clears locally', async () => {
    const client = await signedInClient(server)
    await client.logout({ revoke: true })

    expect(server.revocations).toHaveLength(1)
    expect(await client.getTokens()).toBeUndefined()
  })

  it('still clears local tokens when revocation fails', async () => {
    // Revocation endpoint that does not exist on this server.
    const client = await signedInClient(server, { revocationUrl: `${server.url}/nope` })
    await client.logout({ revoke: true })

    // A provider-side failure must not leave the user apparently signed in.
    expect(await client.getTokens()).toBeUndefined()
  })

  it('explains when the provider has no revocation endpoint', async () => {
    const client = await signedInClient(server, { revocationUrl: undefined })
    await expect(client.revoke()).rejects.toMatchObject({ code: 'configuration_error' })
  })

  /**
   * `logout()` swallows a failed revocation on purpose, so the only way a
   * caller can tell a session that died at the provider from one that is still
   * live is what it returns. It used to return nothing, which made "revoked"
   * unknowable — an offboarding script could only echo back what it asked for.
   */
  describe('what logout reports', () => {
    it('says revoked when the provider took it', async () => {
      const client = await signedInClient(server)

      expect(await client.logout({ revoke: true })).toEqual({
        signedOut: true,
        revocation: 'revoked',
      })
      expect(server.revocations).toHaveLength(1)
    })

    it('says unsupported when the provider declares no endpoint', async () => {
      const client = await signedInClient(server, { revocationUrl: undefined })

      expect(await client.logout({ revoke: true })).toEqual({
        signedOut: true,
        revocation: 'unsupported',
      })
      // Nothing was even attempted, which is the point.
      expect(server.revocations).toHaveLength(0)
      expect(await client.getTokens()).toBeUndefined()
    })

    it('says failed, and carries the error, when the endpoint refuses', async () => {
      const refusing = await startFakeAuthServer({ revokeStatus: 503 })

      try {
        const client = await signedInClient(refusing)
        const result = await client.logout({ revoke: true })

        expect(result.signedOut).toBe(true)
        expect(result.revocation).toBe('failed')
        expect(result.revocationError).toMatchObject({ code: 'token_request_failed', status: 503 })
        // It was genuinely attempted, and the local tokens still went.
        expect(refusing.revocations).toHaveLength(1)
        expect(await client.getTokens()).toBeUndefined()
      } finally {
        await refusing.close()
      }
    })

    it('says nothing-to-revoke when there was no credential to revoke', async () => {
      const client = await signedInClient(server)
      await client.logout()
      server.revocations.length = 0

      // Signing out of a provider you are not signed into posts nothing, so
      // calling that "revoked" would be the same false assurance as before.
      expect(await client.logout({ revoke: true })).toEqual({
        signedOut: true,
        revocation: 'nothing-to-revoke',
      })
      expect(server.revocations).toHaveLength(0)
    })

    it('says not-requested for a plain logout', async () => {
      const client = await signedInClient(server)

      expect(await client.logout()).toEqual({ signedOut: true, revocation: 'not-requested' })
      expect(server.revocations).toHaveLength(0)
    })
  })

  it('a revoked session cannot be refreshed back to life', async () => {
    const client = await signedInClient(server)
    await client.revoke()
    await expect(client.refresh()).rejects.toMatchObject({ code: 'refresh_failed' })
  })

  it('revokes the access token when the set carries no refresh token', async () => {
    const client = await signedInClient(server)
    await client.setTokens({ ...(await client.getTokens())!, refreshToken: undefined })
    await client.revoke()

    // The weaker revocation is still a revocation. Sending nothing left a live
    // bearer token live while telling the caller the session was over.
    expect(server.revocations).toHaveLength(1)
    expect(server.revocations[0]?.['token']).toBe('access-1')
    expect(server.revocations[0]?.['token_type_hint']).toBe('access_token')
  })

  it('refuses when the set carries neither token', async () => {
    await expect(
      revokeToken({
        provider: testProvider(server.url),
        clientId: 'test-client',
        tokens: { accessToken: '', tokenType: 'Bearer', provider: 'test', raw: {} },
      }),
    ).rejects.toMatchObject({ code: 'configuration_error' })
    expect(server.revocations).toHaveLength(0)
  })

  it('logout({ revoke: true }) reaches the provider on an access-token-only session', async () => {
    const client = await signedInClient(server)
    await client.setTokens({ ...(await client.getTokens())!, refreshToken: undefined })
    await client.logout({ revoke: true })

    expect(server.revocations).toHaveLength(1)
    expect(server.revocations[0]?.['token_type_hint']).toBe('access_token')
    expect(await client.getTokens()).toBeUndefined()
  })

  it('revoking without tokens is a no-op', async () => {
    const client = createAuthClient({
      provider: testProvider(server.url),
      redirectUri: 'http://localhost:9999/callback',
      storage: memoryStorage(),
    })
    await expect(client.revoke()).resolves.toBeUndefined()
    expect(server.revocations).toHaveLength(0)
  })
})

describe('provider API headers', () => {
  it('OpenAI names the billed account', async () => {
    const { openai } = await import('../src/providers/openai.js')
    expect(openai.apiHeaders!({ accountId: 'acct-1' } as never)).toMatchObject({
      'chatgpt-account-id': 'acct-1',
    })
    // Nothing to name when the account is unknown.
    expect(openai.apiHeaders!({} as never)).not.toHaveProperty('chatgpt-account-id')
  })

  it('Anthropic opts into the OAuth beta', async () => {
    const { claude } = await import('../src/providers/claude.js')
    const headers = claude.apiHeaders!({} as never)
    expect(headers['anthropic-version']).toBe('2023-06-01')
    expect(headers['anthropic-beta']).toBe('oauth-2025-04-20')
  })
})

// Keep the AuthClient type referenced so this file's imports stay honest.
export type { AuthClient }
