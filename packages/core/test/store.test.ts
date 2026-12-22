import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createAuthClient } from '../src/client.js'
import { OAuthError } from '../src/errors.js'
import { defineProvider } from '../src/providers/define.js'
import { createAuthStore, type AuthState } from '../src/store.js'
import { memoryStorage } from '../src/storage.js'
import type { AuthStorage, CallbackReceiver, FetchLike, ProviderConfig } from '../src/types.js'
import { startFakeAuthServer, type FakeAuthServer } from './helpers/fakeAuthServer.js'

let server: FakeAuthServer

const testProvider = (url: string): ProviderConfig =>
  defineProvider({
    id: 'test',
    label: 'Test',
    clientId: 'test-client',
    authorizationUrl: `${url}/authorize`,
    tokenUrl: `${url}/token`,
    scopes: ['openid'],
    redirect: { mode: 'loopback', loopbackPort: 0 },
  })

/** A receiver that drives the fake authorization endpoint itself. */
const scriptedReceiver = (redirectUri = 'http://localhost:9999/callback'): CallbackReceiver => ({
  id: 'scripted',
  async start() {
    let result: Promise<{ code: string; state: string }> | undefined

    return {
      redirectUri,
      async present(url) {
        result = fetch(url, { redirect: 'manual' }).then((response) => {
          const params = new URL(response.headers.get('location')!).searchParams

          return { code: params.get('code')!, state: params.get('state')! }
        })
      },
      wait: () => result!,
      async close() {},
    }
  },
})

/**
 * `testProvider` declares no `revocationUrl`, so `logout({ revoke: true })`
 * skips the revoke branch on it entirely. Anything asserting on revocation
 * behaviour has to use this instead, or it silently tests nothing.
 */
const revokingProvider = (url: string): ProviderConfig =>
  defineProvider({
    id: 'test',
    label: 'Test',
    clientId: 'test-client',
    authorizationUrl: `${url}/authorize`,
    tokenUrl: `${url}/token`,
    revocationUrl: `${url}/revoke`,
    scopes: ['openid'],
    redirect: { mode: 'loopback', loopbackPort: 0 },
  })

/**
 * A receiver that obtains a real authorization code and then holds it until
 * released.
 *
 * This is the state a login is in while the browser is open and the user has
 * not yet approved — the attempt is live and its callback is still to come,
 * which is precisely the window a sign-out has to survive. `presented`
 * resolves once the code is in hand, so a test can be sure it is racing a
 * genuinely parked login rather than one that never started.
 */
const parkedReceiver = (
  options: { redirectUri?: string; onAbort?: () => void } = {},
): CallbackReceiver & { presented: Promise<void>; release: () => void } => {
  const redirectUri = options.redirectUri ?? 'http://localhost:9999/callback'
  let openGate!: () => void
  let markPresented!: () => void
  const gate = new Promise<void>((resolve) => {
    openGate = resolve
  })
  const presented = new Promise<void>((resolve) => {
    markPresented = resolve
  })
  let result: Promise<{ code: string; state: string }> | undefined

  return {
    id: 'parked',
    presented,
    release: () => openGate(),
    async start(context) {
      // Fires synchronously with `abort()`, which is what lets a test observe
      // where in the sign-out the abort actually happened.
      context.signal?.addEventListener('abort', () => options.onAbort?.(), { once: true })

      return {
        redirectUri,
        async present(url) {
          result = fetch(url, { redirect: 'manual' }).then(async (response) => {
            const params = new URL(response.headers.get('location')!).searchParams
            markPresented()
            await gate

            return { code: params.get('code')!, state: params.get('state')! }
          })
        },
        wait: () => result!,
        async close() {},
      }
    },
  }
}

/** A receiver that never completes, for testing cancellation. */
const hangingReceiver = (): CallbackReceiver => ({
  id: 'hanging',
  async start() {
    return {
      redirectUri: 'http://localhost:9999/callback',
      async present() {},
      wait: () => new Promise<never>(() => {}),
      async close() {},
    }
  },
})

/**
 * A receiver the test drives directly: `fail()` rejects the pending `wait()`,
 * and `close()` blocks until `release()` is called. Between the two, a login
 * can be parked mid-failure while another one runs to completion — which is
 * the ordering a superseded login's rejection actually arrives in.
 */
function controllableReceiver() {
  let failWait: (error: unknown) => void = () => {}
  let releaseClose: () => void = () => {}
  const closed = new Promise<void>((resolve) => {
    releaseClose = resolve
  })

  const receiver: CallbackReceiver = {
    id: 'controllable',
    async start() {
      return {
        redirectUri: 'http://localhost:9999/callback',
        async present() {},
        wait: () =>
          new Promise<never>((_resolve, reject) => {
            failWait = reject
          }),
        close: () => closed,
      }
    },
  }

  return {
    receiver,
    fail: (error: unknown) => failWait(error),
    release: () => releaseClose(),
  }
}

/**
 * A scripted receiver whose `close()` can be held open.
 *
 * `close()` runs in `client.login()`'s `finally`, so holding it there holds the
 * whole attempt: it has already done everything it is going to do, and is only
 * waiting to settle. That is what makes a superseded attempt's landing
 * deterministic — release it after the login that replaced it has finished, and
 * whatever it does next it does to somebody else's state.
 */
function heldReceiver(
  outcome: 'success' | 'denied',
  redirectUri = 'http://localhost:9999/callback',
) {
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let reached!: () => void
  const closing = new Promise<void>((resolve) => {
    reached = resolve
  })

  const receiver: CallbackReceiver = {
    id: 'held',
    async start() {
      let result: Promise<{ code: string; state: string }> | undefined

      return {
        redirectUri,
        async present(url) {
          if (outcome === 'denied') {
            return
          }

          result = fetch(url, { redirect: 'manual' }).then((response) => {
            const params = new URL(response.headers.get('location')!).searchParams

            return { code: params.get('code')!, state: params.get('state')! }
          })
        },
        wait: () =>
          outcome === 'denied'
            ? Promise.reject(new OAuthError('authorization_denied', 'The user said no.'))
            : result!,
        async close() {
          reached()
          await held
        },
      }
    },
  }

  return { receiver, closing, release }
}

function makeStore(storage: AuthStorage = memoryStorage(), receiver = scriptedReceiver()) {
  const client = createAuthClient({ provider: testProvider(server.url), storage })

  return createAuthStore({ client, receiver })
}

beforeEach(async () => {
  server = await startFakeAuthServer()
})

afterEach(async () => {
  await server.close()
})

describe('createAuthStore', () => {
  it('starts signed out', () => {
    expect(makeStore().getState()).toEqual({
      tokens: undefined,
      isAuthenticated: false,
      isLoading: false,
      error: undefined,
    })
  })

  it('emits the current state on subscribe (Svelte store contract)', () => {
    const store = makeStore()
    const listener = vi.fn()
    store.subscribe(listener)

    // Must fire synchronously with the current value, not wait for a change.
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener.mock.calls[0]?.[0]).toMatchObject({ isAuthenticated: false })
  })

  it('returns an unsubscribe that actually stops updates', async () => {
    const store = makeStore()
    const listener = vi.fn()
    const unsubscribe = store.subscribe(listener)
    listener.mockClear()

    unsubscribe()
    await store.login()
    expect(listener).not.toHaveBeenCalled()
  })

  it('drives isLoading and tokens through a login', async () => {
    const store = makeStore()
    const states: AuthState[] = []
    store.subscribe((state) => states.push({ ...state }))

    const tokens = await store.login()

    expect(tokens?.accessToken).toBe('access-1')
    expect(store.getState().isAuthenticated).toBe(true)
    expect(store.getState().isLoading).toBe(false)
    // Loading must have been true at some point in between.
    expect(states.some((state) => state.isLoading)).toBe(true)
  })

  it('calls onSuccess with the tokens', async () => {
    const onSuccess = vi.fn()
    const client = createAuthClient({ provider: testProvider(server.url), storage: memoryStorage() })
    const store = createAuthStore({ client, receiver: scriptedReceiver(), onSuccess })

    await store.login()
    expect(onSuccess).toHaveBeenCalledOnce()
    expect(onSuccess.mock.calls[0]?.[0]).toMatchObject({ accessToken: 'access-1' })
  })

  it('records an error without throwing', async () => {
    const failing = await startFakeAuthServer({ failWith: 'invalid_grant' })

    try {
      const onError = vi.fn()
      const client = createAuthClient({
        provider: testProvider(failing.url),
        storage: memoryStorage(),
      })
      const store = createAuthStore({ client, receiver: scriptedReceiver(), onError })

      // Returns undefined rather than rejecting: UI code should not need a try.
      await expect(store.login()).resolves.toBeUndefined()
      expect(store.getState().error).toBeInstanceOf(Error)
      expect(store.getState().isLoading).toBe(false)
      expect(onError).toHaveBeenCalledOnce()
    } finally {
      await failing.close()
    }
  })

  it('treats cancellation as a non-error', async () => {
    const client = createAuthClient({ provider: testProvider(server.url), storage: memoryStorage() })
    const onError = vi.fn()
    const store = createAuthStore({ client, receiver: hangingReceiver(), onError })

    const pending = store.login()
    // Give login a turn to reach the receiver before cancelling.
    await new Promise((resolve) => setTimeout(resolve, 20))
    store.cancel()

    await expect(pending).resolves.toBeUndefined()
    // Closing a popup is a user action, not something to show as a failure.
    expect(store.getState().error).toBeUndefined()
    expect(store.getState().isLoading).toBe(false)
    expect(onError).not.toHaveBeenCalled()
  })

  it('supersedes an in-flight login rather than racing it', async () => {
    const client = createAuthClient({ provider: testProvider(server.url), storage: memoryStorage() })
    const store = createAuthStore({ client, receiver: hangingReceiver() })

    const first = store.login()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const second = store.login({ receiver: scriptedReceiver() })

    await expect(first).resolves.toBeUndefined()
    await expect(second).resolves.toMatchObject({ accessToken: 'access-1' })
  })

  /*
   * A superseded login is a dead login, and a dead login must not be able to
   * write to the state the live one is publishing to. Both of these reproduce
   * through the ordering that actually happens: login #2 aborts #1 and sets
   * `isLoading: true` synchronously, so #1's rejection always lands after it.
   */
  it('does not let a superseded login report idle while the live one runs', async () => {
    const client = createAuthClient({ provider: testProvider(server.url), storage: memoryStorage() })
    const store = createAuthStore({ client, receiver: hangingReceiver() })

    const first = store.login()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const second = store.login()

    // #1 rejects with `aborted` the moment #2 supersedes it.
    await expect(first).resolves.toBeUndefined()
    // #2 is still waiting on its receiver. A UI drawing "Sign in" on
    // `!isLoading && !isAuthenticated` would have put the button back here.
    expect(store.getState().isLoading).toBe(true)

    store.cancel()
    await second
  })

  it('does not leave a superseded login\'s failure beside the tokens that replaced it', async () => {
    const client = createAuthClient({ provider: testProvider(server.url), storage: memoryStorage() })
    const onError = vi.fn()
    const denied = controllableReceiver()
    const store = createAuthStore({ client, receiver: denied.receiver, onError })

    const first = store.login()
    await new Promise((resolve) => setTimeout(resolve, 20))
    // The user clicks Deny in the popup that is about to be superseded: a real
    // failure, not an abort, so it takes the error branch rather than the quiet
    // one. `close()` parks the attempt there.
    denied.fail(new OAuthError('authorization_denied', 'user denied the request'))

    const second = store.login({ receiver: scriptedReceiver() })
    await expect(second).resolves.toMatchObject({ accessToken: 'access-1' })

    // Only now does the discarded login finish unwinding.
    denied.release()
    await expect(first).resolves.toBeUndefined()

    expect(store.getState().isAuthenticated).toBe(true)
    // `setState` merges and the success path already ran, so an error written
    // here would simply stay — signed in, with a dead login's failure showing.
    expect(store.getState().error).toBeUndefined()
    expect(onError, 'nobody is waiting on the superseded login').not.toHaveBeenCalled()
  })

  it('does not let a superseded attempt turn off the replacement spinner', async () => {
    const client = createAuthClient({ provider: testProvider(server.url), storage: memoryStorage() })
    const store = createAuthStore({ client, receiver: hangingReceiver() })

    const first = store.login()
    await new Promise((resolve) => setTimeout(resolve, 20))
    // The double-tap: the second login aborts the first, and the first's abort
    // handler used to run `setState({ isLoading: false })` unconditionally.
    const second = store.login({ receiver: hangingReceiver() })

    await expect(first).resolves.toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(store.getState().isLoading).toBe(true)

    store.cancel()
    await expect(second).resolves.toBeUndefined()
  })

  it('does not let a superseded attempt overwrite the tokens that replaced it', async () => {
    const onSuccess = vi.fn()
    const client = createAuthClient({ provider: testProvider(server.url), storage: memoryStorage() })
    const held = heldReceiver('success')
    const store = createAuthStore({ client, receiver: held.receiver, onSuccess })

    const first = store.login()
    // The first attempt has exchanged its code and is waiting to settle.
    await held.closing

    await expect(store.login({ receiver: scriptedReceiver() })).resolves.toMatchObject({
      accessToken: 'access-2',
    })

    held.release()
    await first

    // Its own caller still hears about it; the store does not.
    expect(store.getState().tokens?.accessToken).toBe('access-2')
    expect(onSuccess).toHaveBeenCalledOnce()
    expect(onSuccess.mock.calls[0]?.[0]).toMatchObject({ accessToken: 'access-2' })
  })

  it('does not let a superseded attempt report its failure as the current one', async () => {
    const onError = vi.fn()
    const client = createAuthClient({ provider: testProvider(server.url), storage: memoryStorage() })
    const held = heldReceiver('denied')
    const store = createAuthStore({ client, receiver: held.receiver, onError })

    const first = store.login()
    await held.closing

    await expect(store.login({ receiver: scriptedReceiver() })).resolves.toMatchObject({
      accessToken: 'access-1',
    })

    held.release()
    await expect(first).resolves.toBeUndefined()

    // A denial of the attempt the user already walked away from must not paint
    // an error over the sign-in that succeeded.
    expect(store.getState().error).toBeUndefined()
    expect(store.getState().isAuthenticated).toBe(true)
    expect(onError).not.toHaveBeenCalled()
  })

  it('reports a missing receiver instead of throwing', async () => {
    const client = createAuthClient({ provider: testProvider(server.url), storage: memoryStorage() })
    const store = createAuthStore({ client })

    await expect(store.login()).resolves.toBeUndefined()
    expect(store.getState().error?.message).toMatch(/No receiver configured/)
  })

  it('accepts a per-call receiver when none was configured', async () => {
    const client = createAuthClient({ provider: testProvider(server.url), storage: memoryStorage() })
    const store = createAuthStore({ client })

    await expect(store.login({ receiver: scriptedReceiver() })).resolves.toMatchObject({
      accessToken: 'access-1',
    })
  })

  it('restores a persisted session', async () => {
    const storage = memoryStorage()
    await makeStore(storage).login()

    // A fresh store over the same storage — as after a page reload.
    const restored = makeStore(storage)
    expect(restored.getState().isAuthenticated).toBe(false)
    await restored.restore()
    expect(restored.getState().isAuthenticated).toBe(true)
  })

  it('clears state on logout', async () => {
    const store = makeStore()
    await store.login()
    await store.logout()

    expect(store.getState().tokens).toBeUndefined()
    expect(store.getState().isAuthenticated).toBe(false)
  })

  it('updates observers after a refresh', async () => {
    const store = makeStore()
    await store.login()

    const refreshed = await store.refresh()
    expect(refreshed?.accessToken).toBe('access-2')
    expect(store.getState().tokens?.accessToken).toBe('access-2')
  })

  /**
   * Signing out mid-refresh is a user action, so what the observers see is a
   * sign-out — not an error banner about the refresh the sign-out cancelled.
   */
  it('reports no error when a refresh is abandoned by a logout', async () => {
    const shortLived = await startFakeAuthServer({ expiresIn: 1 })

    try {
      let dispatched!: () => void
      const onDispatch = new Promise<void>((resolve) => {
        dispatched = resolve
      })
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const gatedFetch: FetchLike = async (input, init) => {
        if (String(init?.body).includes('grant_type=refresh_token')) {
          dispatched()
          await held
        }

        return fetch(input, init)
      }

      const client = createAuthClient({
        provider: testProvider(shortLived.url),
        storage: memoryStorage(),
        fetch: gatedFetch,
      })
      const store = createAuthStore({ client, receiver: scriptedReceiver() })
      await store.login()

      const refreshing = store.refresh()
      await onDispatch
      await store.logout()
      release()

      await expect(refreshing).resolves.toBeUndefined()
      expect(store.getState().error).toBeUndefined()
      expect(store.getState().isAuthenticated).toBe(false)
      expect(store.getState().isLoading).toBe(false)
    } finally {
      await shortLived.close()
    }
  })

  it('records a refresh failure in state', async () => {
    const store = makeStore()
    await store.login()
    await store.client.setTokens({ ...(await store.client.getTokens())!, refreshToken: undefined })

    await expect(store.refresh()).resolves.toBeUndefined()
    expect(store.getState().error).toBeInstanceOf(OAuthError)
  })

  it('syncs state when getAccessToken triggers a refresh', async () => {
    const shortLived = await startFakeAuthServer({ expiresIn: 1 })

    try {
      const client = createAuthClient({
        provider: testProvider(shortLived.url),
        storage: memoryStorage(),
      })
      const store = createAuthStore({ client, receiver: scriptedReceiver() })
      await store.login()

      const accessToken = await store.getAccessToken()
      expect(accessToken).toBe('access-2')
      // Observers must see the new token, not the one login returned.
      expect(store.getState().tokens?.accessToken).toBe('access-2')
    } finally {
      await shortLived.close()
    }
  })

  it('suppresses notifications when state does not actually move', async () => {
    const store = makeStore()
    const listener = vi.fn()
    store.subscribe(listener)
    listener.mockClear()

    // Already signed out; logging out again changes nothing observable.
    await store.logout()
    expect(listener).not.toHaveBeenCalled()

    await store.logout()
    expect(listener).not.toHaveBeenCalled()
  })

  it('still reports the loading transitions of a restore', async () => {
    const store = makeStore()
    const seen: boolean[] = []
    store.subscribe((state) => seen.push(state.isLoading))

    await store.restore()
    // Storage can be slow (SecureStore, keychain), so a spinner needs both
    // edges even when there turns out to be nothing stored.
    expect(seen).toContain(true)
    expect(seen.at(-1)).toBe(false)
  })

  it('serves several independent subscribers', async () => {
    const store = makeStore()
    const a = vi.fn()
    const b = vi.fn()
    store.subscribe(a)
    store.subscribe(b)

    await store.login()
    expect(a.mock.calls.length).toBeGreaterThan(1)
    expect(b.mock.calls.length).toBeGreaterThan(1)
  })

  describe('logout against an in-flight login', () => {
    it('does not let a parked login write the session back over the sign-out', async () => {
      const storage = memoryStorage()
      const receiver = parkedReceiver()
      const client = createAuthClient({ provider: testProvider(server.url), storage })
      const store = createAuthStore({ client, receiver })

      const pending = store.login()
      await receiver.presented

      await store.logout()
      expect(store.getState().isAuthenticated).toBe(false)

      // Releasing the callback is where the unguarded version completes the
      // exchange and writes a fresh access *and* refresh token back to storage.
      receiver.release()
      await pending

      expect(store.getState().isAuthenticated).toBe(false)
      expect(await client.getTokens()).toBeUndefined()

      // Durability is the part that matters: a separate client over the same
      // storage must not read the session back.
      const reader = createAuthClient({ provider: testProvider(server.url), storage })
      expect(await reader.isAuthenticated()).toBe(false)
    })

    it('does not fire onSuccess for a login the sign-out cancelled', async () => {
      const onSuccess = vi.fn()
      const receiver = parkedReceiver()
      const client = createAuthClient({ provider: testProvider(server.url), storage: memoryStorage() })
      const store = createAuthStore({ client, receiver, onSuccess })

      const pending = store.login()
      await receiver.presented
      await store.logout()
      receiver.release()
      await pending

      expect(onSuccess).not.toHaveBeenCalled()
    })

    it('reports no error for a login the sign-out cancelled', async () => {
      const onError = vi.fn()
      const receiver = parkedReceiver()
      const client = createAuthClient({ provider: testProvider(server.url), storage: memoryStorage() })
      const store = createAuthStore({ client, receiver, onError })

      const pending = store.login()
      await receiver.presented
      await store.logout()
      receiver.release()
      await pending

      // An abort the store itself issued is a user action, not a failure worth
      // surfacing — the same treatment `login()` gives a superseding login.
      expect(onError).not.toHaveBeenCalled()
      expect(store.getState().error).toBeUndefined()
      expect(store.getState().isLoading).toBe(false)
      // Without these two the test passes for the wrong reason when the fix is
      // reverted: the login simply succeeds, and a success reports no error.
      expect(await pending).toBeUndefined()
      expect(store.getState().isAuthenticated).toBe(false)
    })

    it('leaves no live credential behind when revoking', async () => {
      const storage = memoryStorage()
      const receiver = parkedReceiver()
      const provider = revokingProvider(server.url)
      const client = createAuthClient({ provider, storage })
      const store = createAuthStore({ client, receiver })

      // Signed in first, so `logout({ revoke: true })` has something to revoke
      // and the round trip it makes is part of the window under test.
      await createAuthStore({ client, receiver: scriptedReceiver() }).login()
      expect(await client.isAuthenticated()).toBe(true)

      const pending = store.login()
      await receiver.presented

      await store.logout({ revoke: true })
      receiver.release()
      await pending

      // The revocation has to have actually been sent. On a provider with no
      // `revocationUrl` the branch is skipped and this whole test degrades
      // into a duplicate of the one above without saying so.
      expect(server.revocations).toHaveLength(1)
      expect(await client.getTokens()).toBeUndefined()
      const reader = createAuthClient({ provider, storage })
      expect(await reader.isAuthenticated()).toBe(false)
    })

    it('aborts before revoking rather than after', async () => {
      // How many revocations the server had recorded at the instant the login
      // was aborted. Abort first and it is zero; move the abort below the
      // awaited `client.logout()` and the revoke has already been sent, so it
      // is one. Reading it from the abort listener keeps this a statement about
      // ordering rather than a race the local server would usually win.
      const revocationsAtAbort: number[] = []
      const receiver = parkedReceiver({
        onAbort: () => revocationsAtAbort.push(server.revocations.length),
      })
      const provider = revokingProvider(server.url)
      const client = createAuthClient({ provider, storage: memoryStorage() })
      const store = createAuthStore({ client, receiver })

      await createAuthStore({ client, receiver: scriptedReceiver() }).login()

      const pending = store.login()
      await receiver.presented

      await store.logout({ revoke: true })
      receiver.release()
      await pending

      expect(revocationsAtAbort).toEqual([0])
      expect(server.revocations).toHaveLength(1)
    })

    it('still signs out normally when no login is pending', async () => {
      const storage = memoryStorage()
      const store = makeStore(storage)

      await store.login()
      expect(store.getState().isAuthenticated).toBe(true)

      await store.logout()
      expect(store.getState().isAuthenticated).toBe(false)
      expect(store.getState().error).toBeUndefined()
      expect(await store.client.getTokens()).toBeUndefined()
    })

    it('does not stop a login started after the sign-out', async () => {
      const store = makeStore()

      await store.logout()
      const tokens = await store.login()

      // The abort must belong to the sign-out that issued it, not linger and
      // cancel the next attempt.
      expect(tokens?.accessToken).toBeDefined()
      expect(store.getState().isAuthenticated).toBe(true)
    })
  })

  it('stops emitting after destroy', async () => {
    const store = makeStore()
    const listener = vi.fn()
    store.subscribe(listener)
    store.destroy()
    listener.mockClear()

    await store.restore()
    expect(listener).not.toHaveBeenCalled()
  })
})
