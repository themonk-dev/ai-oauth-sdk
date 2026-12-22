import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'

import { beforeEach, describe, expect, it } from 'vitest'

import {
  chatgpt,
  createAuthClient,
  createAuthenticatedFetch,
  fetchChatgptModels,
  manualReceiver,
  memoryStorage,
  normalizeChatgptResponsesBody,
  type AuthStorage,
  type FetchLike,
} from '../src/index.js'

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const { privateKey: strangerKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })

const GRANTED = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function signJwt(claims: Record<string, unknown>, key: KeyObject = privateKey, alg = 'RS256'): string {
  const input = `${encode({ alg, kid: 'key-1', typ: 'JWT' })}.${encode(claims)}`

  return `${input}.${sign('sha256', Buffer.from(input), key).toString('base64url')}`
}

interface Overrides {
  claims?: Record<string, unknown>
  key?: KeyObject
  alg?: string
  scope?: string
}

/**
 * OpenAI's side of the flow, as its "Registration and sign-in" page describes it:
 * a first sign-in under the shared id is issued an id of its own on the callback,
 * and the token endpoint refuses the shared one.
 */
function fakeOpenAi(overrides: Overrides = {}) {
  const tokenRequests: Array<Record<string, string>> = []
  const revocations: Array<Record<string, string>> = []
  const apiRequests: Array<{ url: string; body?: Record<string, unknown> }> = []
  let nonce: string | null = null
  let issued = 0
  let minted = 0

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input)

    if (url.pathname === '/.well-known/jwks.json') {
      return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'key-1', alg: 'RS256' }] })
    }

    if (url.pathname === '/api/accounts/oauth/token') {
      const params = Object.fromEntries(new URLSearchParams(String(init?.body)))
      tokenRequests.push(params)

      if (!params['client_id']?.startsWith('oaiapp_')) {
        return json({ error: 'invalid_client' }, 401)
      }

      minted++

      return json({
        access_token: `access-${minted}`,
        refresh_token: `refresh-${minted}`,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: overrides.scope ?? GRANTED,
        ...(params['grant_type'] === 'authorization_code'
          ? {
              id_token: signJwt(
                {
                  iss: 'https://auth.openai.com',
                  aud: params['client_id'],
                  sub: 'user-1',
                  email: 'dev@example.com',
                  exp: Math.floor(Date.now() / 1000) + 600,
                  nonce,
                  ...overrides.claims,
                },
                overrides.key,
                overrides.alg,
              ),
            }
          : {}),
      })
    }

    if (url.pathname === '/api/accounts/oauth/revoke') {
      revocations.push(Object.fromEntries(new URLSearchParams(String(init?.body))))

      return new Response(null, { status: 200 })
    }

    apiRequests.push({
      url: input,
      ...(init?.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}),
    })

    return json({
      models: [
        { slug: 'gpt-a', display_name: 'GPT A', visibility: 'list' },
        { slug: 'gpt-hidden', display_name: 'Hidden', visibility: 'hide' },
        { slug: 'gpt-b', visibility: 'list' },
      ],
    })
  }

  /** Approves the consent screen, and returns the URL the browser lands on. */
  const approve = (authorizationUrl: string, answerWith?: string): string => {
    const query = new URL(authorizationUrl).searchParams
    nonce = query.get('nonce')
    const callback = new URL(query.get('redirect_uri')!)
    callback.searchParams.set('code', 'code-1')
    callback.searchParams.set('state', query.get('state')!)

    if (answerWith) {
      callback.searchParams.set('client_id', answerWith)
    } else if (query.get('client_id') === 'dynamic_agent_client') {
      callback.searchParams.set('client_id', `oaiapp_${++issued}`)
    }

    return callback.toString()
  }

  return { fetch, approve, tokenRequests, revocations, apiRequests }
}

function clientFor(server: ReturnType<typeof fakeOpenAi>, storage: AuthStorage = memoryStorage()) {
  return createAuthClient({ provider: 'chatgpt', appName: 'My Assistant', storage, fetch: server.fetch })
}

const redirectUri = 'http://127.0.0.1:4321/auth/callback'

describe('chatgpt sign-in', () => {
  let server: ReturnType<typeof fakeOpenAi>

  beforeEach(() => {
    server = fakeOpenAi()
  })

  it('needs no client id, and registers the app by name on the first sign-in', async () => {
    const { url } = await clientFor(server).createAuthorization({ redirectUri })
    const query = new URL(url).searchParams

    expect(url.startsWith('https://auth.openai.com/api/accounts/authorize?')).toBe(true)
    expect(query.get('client_id')).toBe('dynamic_agent_client')
    expect(query.get('agent_name_hint')).toBe('My Assistant')
    expect(query.get('ext_agent_host_id')).toMatch(
      /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(query.get('resource')).toBe('https://api.openai.com/v1')
    expect(query.get('scope')).toBe(GRANTED)
    expect(query.get('nonce')).toBeTruthy()
  })

  it('exchanges the code under the issued id, never the shared one', async () => {
    const client = clientFor(server)
    const { url } = await client.createAuthorization({ redirectUri })
    const tokens = await client.completeAuthorization({ callbackUrl: server.approve(url) })

    expect(server.tokenRequests[0]).toMatchObject({
      grant_type: 'authorization_code',
      client_id: 'oaiapp_1',
      resource: 'https://api.openai.com/v1',
      redirect_uri: redirectUri,
    })
    expect(tokens).toMatchObject({
      clientId: 'oaiapp_1',
      accountId: 'user-1',
      email: 'dev@example.com',
    })
  })

  it('carries the issued id through a pasted redirect URL', async () => {
    const tokens = await clientFor(server).login({
      receiver: manualReceiver({ redirectUri, prompt: async (url) => server.approve(url) }),
    })

    expect(tokens.clientId).toBe('oaiapp_1')
  })

  it('refreshes and revokes under the issued id, from a fresh process', async () => {
    const storage = memoryStorage()
    const first = clientFor(server, storage)
    const { url } = await first.createAuthorization({ redirectUri })
    await first.completeAuthorization({ callbackUrl: server.approve(url) })

    const second = clientFor(server, storage)
    const refreshed = await second.refresh()

    expect(server.tokenRequests[1]).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      client_id: 'oaiapp_1',
      resource: 'https://api.openai.com/v1',
    })
    expect(refreshed).toMatchObject({ clientId: 'oaiapp_1', email: 'dev@example.com' })

    await second.logout({ revoke: true })
    expect(server.revocations[0]).toMatchObject({ client_id: 'oaiapp_1', token: 'refresh-2' })
  })

  it('signs back in as the same registration after a logout', async () => {
    const client = clientFor(server)
    const first = new URL((await client.createAuthorization({ redirectUri })).url)
    await client.completeAuthorization({ callbackUrl: server.approve(first.toString()) })
    await client.logout()

    const again = new URL((await client.createAuthorization({ redirectUri })).url)
    expect(again.searchParams.get('client_id')).toBe('oaiapp_1')
    expect(again.searchParams.has('agent_name_hint')).toBe(false)
    expect(again.searchParams.get('ext_agent_host_id')).toBe(
      first.searchParams.get('ext_agent_host_id'),
    )

    // The callback may leave the id out on a repeat sign-in.
    const tokens = await client.completeAuthorization({
      callbackUrl: server.approve(again.toString()),
    })
    expect(tokens.clientId).toBe('oaiapp_1')
  })

  it('refuses a repeat sign-in answered with another id, unless a new one was asked for', async () => {
    const client = clientFor(server)
    const { url } = await client.createAuthorization({ redirectUri })
    await client.completeAuthorization({ callbackUrl: server.approve(url) })

    const again = await client.createAuthorization({ redirectUri })
    await expect(
      client.completeAuthorization({ callbackUrl: server.approve(again.url, 'oaiapp_other') }),
    ).rejects.toMatchObject({ code: 'state_mismatch' })

    const fresh = await client.createAuthorization({ redirectUri, newRegistration: true })
    expect(new URL(fresh.url).searchParams.get('client_id')).toBe('dynamic_agent_client')
    const tokens = await client.completeAuthorization({ callbackUrl: server.approve(fresh.url) })
    expect(tokens.clientId).toBe('oaiapp_2')
  })

  it('explains a first callback that carries no id', async () => {
    const client = clientFor(server)
    const { state } = await client.createAuthorization({ redirectUri })

    await expect(client.completeAuthorization({ code: 'code-1', state })).rejects.toThrow(
      /paste the whole redirect URL/,
    )
    expect(server.tokenRequests).toHaveLength(0)
  })

  it.each<[string, Overrides, RegExp]>([
    ['a nonce from another attempt', { claims: { nonce: 'other' } }, /nonce/],
    ['another client as audience', { claims: { aud: 'oaiapp_x' } }, /different client/],
    ['another issuer', { claims: { iss: 'https://evil.example' } }, /issuer/],
    ['an expired token', { claims: { exp: 1 } }, /expired/],
    ['a signature by another key', { key: strangerKey }, /signature/],
    ['an unsigned algorithm', { alg: 'none' }, /RS256/],
    ['a grant without plan use', { scope: 'openid profile email' }, /permission to use the plan/],
  ])('stores nothing for %s', async (_name, overrides, message) => {
    const hostile = fakeOpenAi(overrides)
    const client = clientFor(hostile)
    const { url } = await client.createAuthorization({ redirectUri })

    await expect(
      client.completeAuthorization({ callbackUrl: hostile.approve(url) }),
    ).rejects.toThrow(message)
    expect(await client.getTokens()).toBeUndefined()
    expect(
      new URL((await client.createAuthorization({ redirectUri })).url).searchParams.get('client_id'),
    ).toBe('dynamic_agent_client')
  })

  it('ignores a client_id on the callback of a provider that issues none', async () => {
    const seen: Array<Record<string, string>> = []
    const client = createAuthClient({
      provider: 'claude',
      clientId: 'mine',
      fetch: async (_url, init) => {
        seen.push(Object.fromEntries(new URLSearchParams(String(init?.body))))

        return new Response(JSON.stringify({ access_token: 'a' }))
      },
    })
    const { state } = await client.createAuthorization({ redirectUri })
    const tokens = await client.completeAuthorization({
      callbackUrl: `${redirectUri}?code=c&state=${state}&client_id=planted`,
    })

    expect(seen[0]?.['client_id']).toBe('mine')
    expect(tokens.clientId).toBeUndefined()
  })
})

describe('chatgpt requests', () => {
  async function signedIn() {
    const server = fakeOpenAi()
    const client = clientFor(server)
    const { url } = await client.createAuthorization({ redirectUri })
    await client.completeAuthorization({ callbackUrl: server.approve(url) })

    return { server, client }
  }

  it('lists only the models OpenAI marks as offered, in order', async () => {
    const { server, client } = await signedIn()

    expect(await fetchChatgptModels(client, { fetch: server.fetch })).toEqual([
      { id: 'gpt-a', label: 'GPT A' },
      { id: 'gpt-b', label: 'gpt-b' },
    ])
    expect(server.apiRequests[0]?.url).toBe('https://api.openai.com/v1/models')
  })

  it('rewrites a /responses body on the way out', async () => {
    const { server, client } = await signedIn()
    const api = createAuthenticatedFetch(client, { fetch: server.fetch })

    await api('/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-a', input: 'hi', temperature: 0.2, stream: false }),
    })

    expect(server.apiRequests[0]?.body).toEqual({
      model: 'gpt-a',
      input: 'hi',
      store: false,
      stream: true,
    })
  })

  it('keeps instructions and tools, moves system messages, and drops stored references', () => {
    expect(
      normalizeChatgptResponsesBody({
        instructions: 'be brief',
        tools: [{ type: 'function', name: 'f' }],
        previous_response_id: 'resp_1',
        input: [
          { role: 'system', content: 'rules' },
          { type: 'item_reference', id: 'rs_1' },
          { id: 'msg_1', role: 'user', content: 'hi' },
        ],
      }),
    ).toEqual({
      instructions: 'be brief',
      tools: [{ type: 'function', name: 'f' }],
      input: [
        { role: 'developer', content: 'rules' },
        { role: 'user', content: 'hi' },
      ],
      store: false,
      stream: true,
    })
  })

  it('redirects to the IP literal, which is what OpenAI matches', () => {
    expect(chatgpt.redirect).toMatchObject({ loopbackHost: '127.0.0.1', loopbackPort: 0 })
  })
})
