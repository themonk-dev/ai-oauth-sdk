import { createServer, request as httpRequest } from 'node:http'
import { connect, Server as NetServer, type AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createAuthClient, defineProvider, memoryStorage, type ProviderConfig } from '@ai-oauth-sdk/core'

import { loopbackReceiver } from '../src/loopback.js'
import {
  startFakeAuthServer,
  type FakeAuthServer,
} from '../../core/test/helpers/fakeAuthServer.js'

let server: FakeAuthServer

const testProvider = (url: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig =>
  defineProvider({
    id: 'test',
    label: 'Test',
    clientId: 'test-client',
    authorizationUrl: `${url}/authorize`,
    tokenUrl: `${url}/token`,
    scopes: ['openid'],
    redirect: { mode: 'loopback', loopbackPort: 0 },
    ...overrides,
  })

/**
 * Stands in for the user's browser: follows the 302 from the authorization
 * endpoint into the loopback server, exactly as a real browser would.
 */
const fakeBrowser = (url: string) => {
  void fetch(url, { redirect: 'follow' }).catch(() => {})
}

/**
 * A raw `GET` that sends the headers it is given, verbatim.
 *
 * `fetch()` cannot stand in here: undici owns `Sec-Fetch-Mode` and rewrites
 * whatever you pass to `cors`, which is precisely the value under test. It
 * sends no `Sec-Fetch-Site` at all, which is why the plain `fetch()` cases
 * elsewhere in this file still reach the handler.
 */
const rawGet = (url: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const call = httpRequest(url, { headers }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        body += chunk
      })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
    })
    call.on('error', reject)
    call.end()
  })

/**
 * Sends one request with the request target written onto the socket verbatim.
 *
 * Neither `fetch()` nor `http.request()` can stand in, because both run what
 * you hand them through a URL parser before anything reaches the wire — and a
 * target the URL parser will not accept is exactly what is under test here. A
 * browser has no such scruples: `location = 'http://127.0.0.1:1455//'` puts
 * `GET // HTTP/1.1` on the wire, so the request line is written by hand.
 *
 * Resolves with whatever came back, or with a status of 0 where the server
 * answered nothing at all — which is what a handler that threw looks like from
 * out here.
 */
const rawTargetGet = (
  origin: string,
  target: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const { hostname, port } = new URL(origin)
    let raw = ''
    const socket = connect({ host: hostname, port: Number(port) }, () => {
      socket.write(
        [
          `GET ${target} HTTP/1.1`,
          `Host: ${hostname}:${port}`,
          'Connection: close',
          ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
          '',
          '',
        ].join('\r\n'),
      )
    })
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      raw += chunk
    })
    // A handler that threw leaves the socket open with nothing written to it,
    // so there is no response and no close to wait for. Give up rather than
    // hang, and report the silence as the status 0 it is.
    socket.setTimeout(2_000, () => socket.destroy())
    socket.on('error', reject)
    socket.on('close', () => {
      const status = Number(/^HTTP\/1\.\d (\d{3})/.exec(raw)?.[1] ?? 0)

      resolve({ status, body: raw.slice(raw.indexOf('\r\n\r\n') + 4) })
    })
  })

/**
 * Runs `body` with a listener that catches what would otherwise be fatal.
 *
 * `node:http` re-raises whatever a request listener throws, and with no
 * `uncaughtException` listener at all that ends the process — there is nothing
 * left for a test to assert on, and in a real CLI nothing left of the login
 * either. Installing one turns that outcome into a value, so the assertion can
 * be "nothing reached here" rather than "the suite is still running".
 */
const withCrashProbe = async (body: () => Promise<void>): Promise<unknown[]> => {
  const crashes: unknown[] = []
  const probe = (error: unknown) => crashes.push(error)

  process.on('uncaughtException', probe)

  try {
    await body()
  } finally {
    process.off('uncaughtException', probe)
  }

  return crashes
}

/**
 * Writes a request line verbatim and returns the raw response.
 *
 * `http.request()` cannot stand in for the absolute-form cases: it builds the
 * target from a parsed URL, so a target it cannot parse never leaves the
 * client. Node's own server parser is laxer than that and hands these to the
 * listener, which is the whole point.
 */
const rawRequestLine = (port: number, line: string) =>
  new Promise<string>((resolve, reject) => {
    let received = ''
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`${line}\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`)
    })
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      received += chunk
    })
    socket.on('end', () => resolve(received))
    socket.on('error', reject)
  })

/** The `state` the presented receivers below all sign their attempt with. */
const PRESENTED_STATE = 'xyz'

/**
 * A receiver that has been through `present()`, which is how a real login runs
 * it and the only way it learns the `state` it matches callbacks against.
 *
 * `openBrowser: false` because `present()` would otherwise try to launch one;
 * the browser is not what any of these tests are about.
 */
const startPresented = async (
  provider: ProviderConfig = testProvider(server.url),
  state: string | undefined = PRESENTED_STATE,
) => {
  const started = await loopbackReceiver({ port: 0, openBrowser: false }).start({ provider })
  await started.present(
    state === undefined
      ? 'https://provider.test/authorize'
      : `https://provider.test/authorize?client_id=c&state=${state}`,
  )

  return started
}

/** The shape a browser puts on a `<img src>`/`fetch()` hit from another page. */
const driveByHeaders = {
  'Sec-Fetch-Site': 'cross-site',
  'Sec-Fetch-Mode': 'no-cors',
  'Sec-Fetch-Dest': 'image',
}

/** The shape a browser puts on the provider's redirect back to us. */
const navigationHeaders = {
  'Sec-Fetch-Site': 'cross-site',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Dest': 'document',
}

/**
 * Whether this kernel has IPv6 at all.
 *
 * Where it does not, `localhost` cannot resolve to `::1` either, so there is no
 * second address for anyone to contest and the receiver's degraded IPv4-only
 * bind already covers the name completely. The dual-stack cases below are
 * skipped there and run on CI, which is dual-stack.
 */
const hasIpv6 = await new Promise<boolean>((resolve) => {
  const probe = createServer()
  probe.once('error', () => resolve(false))
  probe.listen(0, '::1', () => probe.close(() => resolve(true)))
})

/**
 * Whether a second loopback address is bindable, as it is on Linux where the
 * whole `127.0.0.0/8` is loopback.
 *
 * It gives the "advertised literal is not the bound one" arrangement an IPv4
 * spelling, so the case can be exercised where there is no IPv6 to reach for.
 */
const hasSecondLoopback = await new Promise<boolean>((resolve) => {
  const probe = createServer()
  probe.once('error', () => resolve(false))
  probe.listen(0, '127.0.0.2', () => probe.close(() => resolve(true)))
})

/** Whether a promise has settled, without consuming its result. */
const isSettled = async (promise: Promise<unknown>): Promise<boolean> => {
  const pending = Symbol('pending')
  const raced = await Promise.race([
    promise.then(
      () => 'settled',
      () => 'settled',
    ),
    new Promise((resolve) => setTimeout(() => resolve(pending), 50)),
  ])

  return raced !== pending
}

beforeEach(async () => {
  server = await startFakeAuthServer()
})

afterEach(async () => {
  await server.close()
})

describe('loopbackReceiver', () => {
  it('completes a real browser round-trip over HTTP', async () => {
    const client = createAuthClient({ provider: testProvider(server.url), storage: memoryStorage() })

    const tokens = await client.login({
      receiver: loopbackReceiver({ port: 0 }),
      openUrl: fakeBrowser,
    })

    expect(tokens.accessToken).toBe('access-1')
    expect(server.requests[0]?.['grant_type']).toBe('authorization_code')
    expect(server.requests[0]?.['code_verifier']).toBeTruthy()
  })

  it('binds an ephemeral port and reports it in the redirect URI', async () => {
    const started = await loopbackReceiver({ port: 0 }).start({ provider: testProvider(server.url) })

    try {
      const url = new URL(started.redirectUri)
      expect(url.hostname).toBe('localhost')
      expect(Number(url.port)).toBeGreaterThan(0)
      expect(url.pathname).toBe('/callback')
    } finally {
      await started.close()
    }
  })

  it("honours the provider's declared port and path", async () => {
    const provider = testProvider(server.url, {
      redirect: { mode: 'loopback', loopbackPort: 0, loopbackPath: '/auth/callback' },
    })
    const started = await loopbackReceiver().start({ provider })

    try {
      expect(new URL(started.redirectUri).pathname).toBe('/auth/callback')
    } finally {
      await started.close()
    }
  })

  it('serves a success page to the browser', async () => {
    const client = createAuthClient({ provider: testProvider(server.url), storage: memoryStorage() })
    let callbackBody = ''

    await client.login({
      receiver: loopbackReceiver({ port: 0 }),
      openUrl: (url) => {
        void fetch(url, { redirect: 'follow' })
          .then((response) => response.text())
          .then((body) => {
            callbackBody = body
          })
          .catch(() => {})
      },
    })

    // Give the browser response a turn to be read.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(callbackBody).toContain('Signed in')
  })

  it('404s paths other than the callback path', async () => {
    const started = await loopbackReceiver({ port: 0 }).start({ provider: testProvider(server.url) })

    try {
      const base = new URL(started.redirectUri)
      const response = await fetch(`${base.origin}/some/other/path`)
      expect(response.status).toBe(404)
    } finally {
      await started.close()
    }
  })

  // The request target is attacker-controlled bytes, and it is read *after* the
  // method and `Sec-Fetch-*` gates — so passing those gates is not what makes
  // these requests interesting. `new URL(target, base)` treats a target
  // beginning `//` as protocol-relative and goes looking for an authority in
  // what is only ever a path, which either throws (and, unguarded, ends the
  // process) or succeeds on a host the request never named.
  describe('malformed request targets', () => {
    /**
     * Targets `new URL()` refuses outright. `//` is the whole minimal case —
     * no exotic bytes needed, so any page can send one — and the rest are here
     * because a guard that only special-cases the obvious one is not a guard.
     */
    const throwingTargets = ['//', '///', '//?x=1', '//[', '//[]', '//[::1', '//:', '//%', '//\\']

    it.each(throwingTargets)('answers 400 to %j instead of dying on it', async (target) => {
      const started = await startPresented()
      const waiting = started.wait()

      try {
        const origin = new URL(started.redirectUri).origin
        let response: { status: number; body: string } | undefined

        const crashes = await withCrashProbe(async () => {
          // Byte-identical to the provider's own redirect as far as the
          // browser gates can see, so nothing earlier turns it away.
          response = await rawTargetGet(origin, target, navigationHeaders)
        })

        // The point of the whole test: nothing reached the default
        // `uncaughtException` handler, which in a real CLI is the process
        // exiting 1 mid-login with a stack in `Server.handleRequest`.
        expect(crashes).toEqual([])
        expect(response?.status).toBe(400)

        // Refused like the 403s and 404s beside it: the pending callback is
        // untouched and the port is still open, because the genuine redirect
        // may still be inbound and settling is what would lose it.
        expect(await isSettled(waiting)).toBe(false)

        const real = await rawGet(
          `${started.redirectUri}?code=abc&state=${PRESENTED_STATE}`,
          navigationHeaders,
        )
        expect(real.status).toBe(200)
        await expect(waiting).resolves.toMatchObject({ code: 'abc' })
      } finally {
        await started.close()
      }
    })

    it('refuses a target that donates an authority the request never named', async () => {
      // This one does not throw, which is why the fix cannot be a bare
      // try/catch: `//evil.com/auth/callback` parses to host `evil.com` with
      // pathname `/auth/callback`, so the path check passes on an authority
      // nobody sent. No privilege is gained — it reaches the same code as
      // `/auth/callback` — but the parse is reading a host out of a path, and
      // that is the bug rather than a symptom of it. `/\` is the same thing:
      // `http` is a special scheme, so its parser reads a backslash as a slash.
      const provider = testProvider(server.url, {
        redirect: { mode: 'loopback', loopbackPort: 0, loopbackPath: '/auth/callback' },
      })

      for (const target of ['//evil.com/auth/callback', '/\\evil.com/auth/callback']) {
        const started = await startPresented(provider)
        const waiting = started.wait()

        try {
          const origin = new URL(started.redirectUri).origin
          const response = await rawTargetGet(
            origin,
            `${target}?code=abc&state=${PRESENTED_STATE}`,
            navigationHeaders,
          )

          expect(response.status, target).toBe(400)
          expect(await isSettled(waiting), target).toBe(false)
        } finally {
          await started.close()
        }
      }
    })

    it('still takes the origin-form target a browser actually sends', async () => {
      // The guard must not cost the ordinary case, including the dot segments
      // a URL parser is expected to fold away.
      const started = await startPresented()
      const waiting = started.wait()

      try {
        const origin = new URL(started.redirectUri).origin
        const response = await rawTargetGet(
          origin,
          `/./callback?code=abc&state=${PRESENTED_STATE}`,
          navigationHeaders,
        )

        expect(response.status).toBe(200)
        await expect(waiting).resolves.toMatchObject({ code: 'abc' })
      } finally {
        await started.close()
      }
    })
  })

  // `buildLoopbackRedirectUri` adds the leading slash when it builds the URI,
  // so a path given without one was advertised as `/cb` and then matched against
  // `cb`. Nothing can match that: every request 404d, the genuine callback
  // included, and `login()` applies a deadline only when it is given one — so
  // the login simply never returned.
  describe('normalises the callback path once, for advertising and matching alike', () => {
    it('serves a path handed to the receiver without a leading slash', async () => {
      const started = await loopbackReceiver({ port: 0, path: 'cb' }).start({
        provider: testProvider(server.url),
      })

      try {
        expect(new URL(started.redirectUri).pathname).toBe('/cb')
        const response = await rawGet(`${started.redirectUri}?code=abc&state=xyz`, navigationHeaders)
        expect(response.status).toBe(200)
        await expect(started.wait()).resolves.toMatchObject({ code: 'abc' })
      } finally {
        await started.close()
      }
    })

    it('serves a path a provider declares without a leading slash', async () => {
      const started = await loopbackReceiver({ port: 0 }).start({
        provider: testProvider(server.url, {
          redirect: { mode: 'loopback', loopbackPort: 0, loopbackPath: 'auth/callback' },
        }),
      })

      try {
        expect(new URL(started.redirectUri).pathname).toBe('/auth/callback')
        const response = await rawGet(`${started.redirectUri}?code=abc&state=xyz`, navigationHeaders)
        expect(response.status).toBe(200)
      } finally {
        await started.close()
      }
    })
  })

  it('rejects when the provider reports a denial', async () => {
    const started = await startPresented()
    const waiting = started.wait()

    try {
      // RFC 6749 §4.1.2.1 requires `state` back on an error response as well as
      // a successful one, so a real denial for this attempt carries it.
      const response = await fetch(
        `${started.redirectUri}?error=access_denied&error_description=nope&state=${PRESENTED_STATE}`,
      )
      expect(response.status).toBe(400)
      await expect(waiting).rejects.toMatchObject({
        code: 'authorization_denied',
        providerError: 'access_denied',
      })
    } finally {
      await started.close()
    }
  })

  it('refuses methods a browser navigation would never use', async () => {
    const started = await loopbackReceiver({ port: 0 }).start({ provider: testProvider(server.url) })

    try {
      for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
        const response = await fetch(started.redirectUri, { method })
        // Any local process can reach a loopback port; keep the surface narrow.
        expect(response.status, method).toBe(405)
        expect(response.headers.get('allow')).toBe('GET, HEAD')
      }
    } finally {
      await started.close()
    }
  })

  it('tells caches and referrers not to keep the callback URL', async () => {
    const started = await loopbackReceiver({ port: 0 }).start({ provider: testProvider(server.url) })
    // A callback is now evaluated only once the caller has said whose attempt
    // it is — by presenting, or by waiting. A direct driver declares it here.
    const waiting = started.wait()

    try {
      const response = await fetch(`${started.redirectUri}?code=abc&state=xyz`)
      await expect(waiting).resolves.toMatchObject({ code: 'abc' })
      // The URL carries the authorization code, so it must not be cached or
      // leak through a Referer header.
      expect(response.headers.get('cache-control')).toContain('no-store')
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    } finally {
      await started.close()
    }
  })

  it('reports a port collision clearly', async () => {
    const provider = testProvider(server.url)
    const first = await loopbackReceiver({ port: 0 }).start({ provider })

    try {
      const port = Number(new URL(first.redirectUri).port)
      await expect(loopbackReceiver({ port }).start({ provider })).rejects.toMatchObject({
        code: 'configuration_error',
      })
    } finally {
      await first.close()
    }
  })

  it('stops listening after close', async () => {
    const started = await loopbackReceiver({ port: 0 }).start({ provider: testProvider(server.url) })
    const origin = new URL(started.redirectUri).origin
    await started.close()

    await expect(fetch(origin, { signal: AbortSignal.timeout(1000) })).rejects.toThrow()
  })

  it('refuses a request the browser marks as a subresource, and survives it', async () => {
    const started = await loopbackReceiver({ port: 0 }).start({ provider: testProvider(server.url) })
    const waiting = started.wait()

    try {
      // Any page the user has open can fire this at a fixed loopback port.
      const driveBy = await rawGet(`${started.redirectUri}?error=access_denied`, driveByHeaders)
      expect(driveBy.status).toBe(403)

      // The login it tried to cancel is still running.
      expect(await isSettled(waiting)).toBe(false)

      const real = await rawGet(`${started.redirectUri}?code=abc&state=xyz`, navigationHeaders)
      expect(real.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'abc', state: 'xyz' })
    } finally {
      await started.close()
    }
  })

  it('refuses an embedded navigation, which a subresource check on the mode alone would miss', async () => {
    // A hidden cross-origin `<iframe>` is a navigation, so `Sec-Fetch-Mode`
    // says `navigate` and only the destination gives it away. The loopback
    // origin is potentially trustworthy, so an https page can embed one
    // without tripping mixed content — same drive-by, nothing to notice.
    for (const dest of ['iframe', 'frame', 'object', 'embed']) {
      const started = await loopbackReceiver({ port: 0 }).start({
        provider: testProvider(server.url),
      })
      const waiting = started.wait()

      try {
        const embedded = await rawGet(`${started.redirectUri}?error=access_denied`, {
          'Sec-Fetch-Site': 'cross-site',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Dest': dest,
        })

        expect(embedded.status, `Sec-Fetch-Dest: ${dest}`).toBe(403)
        expect(await isSettled(waiting), `Sec-Fetch-Dest: ${dest}`).toBe(false)
      } finally {
        await started.close()
      }
    }
  })

  it('accepts the top-level navigation the provider actually sends', async () => {
    // The redirect that belongs to this attempt: a cross-site top-level
    // navigation *carrying the presented `state`*. The metadata alone is not
    // what makes it acceptable — a page navigating the user to the same URL
    // sends exactly these headers, which is what the cases below are about.
    const started = await startPresented()
    const waiting = started.wait()

    try {
      const response = await rawGet(
        `${started.redirectUri}?code=abc&state=${PRESENTED_STATE}`,
        navigationHeaders,
      )
      expect(response.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'abc', state: PRESENTED_STATE })
    } finally {
      await started.close()
    }
  })

  it('refuses a drive-by denial sent as a top-level navigation, and survives it', async () => {
    // The `Sec-Fetch-*` gate cannot reach this one and no tightening of it
    // could: the provider's real redirect is a cross-site top-level navigation
    // too, so a page that simply navigates the user to the loopback URL sends a
    // byte-identical request. `openai` (1455) and `xai` (56121) publish fixed
    // ports, so there is nothing to guess. Only `state` tells them apart.
    const started = await startPresented()
    const waiting = started.wait()

    try {
      const driveBy = await rawGet(`${started.redirectUri}?error=access_denied`, navigationHeaders)
      expect(driveBy.status).toBe(403)

      // Not settled, and — the part that actually matters — the server is still
      // listening, because settling is what closes it.
      expect(await isSettled(waiting)).toBe(false)

      const real = await rawGet(
        `${started.redirectUri}?code=abc&state=${PRESENTED_STATE}`,
        navigationHeaders,
      )
      expect(real.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'abc', state: PRESENTED_STATE })
    } finally {
      await started.close()
    }
  })

  it('refuses a callback minted for another attempt, and keeps the port', async () => {
    // A foreign `code`+`state` would have been resolved and the server retired
    // on it. The client's own comparison then throws `state_mismatch`, so the
    // login fails either way — but the real redirect arriving afterwards would
    // find nothing listening at all.
    const started = await startPresented()
    const waiting = started.wait()

    try {
      const foreign = await rawGet(
        `${started.redirectUri}?code=theirs&state=someone-elses`,
        navigationHeaders,
      )
      expect(foreign.status).toBe(403)
      expect(await isSettled(waiting)).toBe(false)

      const real = await rawGet(
        `${started.redirectUri}?code=ours&state=${PRESENTED_STATE}`,
        navigationHeaders,
      )
      expect(real.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'ours' })
    } finally {
      await started.close()
    }
  })

  it('refuses a request target it cannot parse, and survives it', async () => {
    // Node's parser hands a malformed target to the listener rather than
    // rejecting it at `clientError`, and a throw out of a `request` listener is
    // caught by nothing — the embedding process exits, mid-login. No raw socket
    // is needed to send one: `//[` is an ordinary origin-form target that a
    // browser will happily put on the wire, so any page the user has open can
    // navigate them to `http://127.0.0.1:1455//[` — a port `openai` publishes —
    // and the request arrives past the fetch-metadata gate.
    const started = await startPresented()
    const waiting = started.wait()
    const origin = new URL(started.redirectUri).origin

    try {
      for (const target of ['//[', '//[x']) {
        const malformed = await rawGet(`${origin}${target}`, navigationHeaders)
        expect(malformed.status, target).toBe(400)

        // Refused like the drive-by it may well be: the login it could have
        // cancelled is still running, and the port is still open for the real
        // redirect.
        expect(await isSettled(waiting), target).toBe(false)
      }

      const real = await rawGet(
        `${started.redirectUri}?code=abc&state=${PRESENTED_STATE}`,
        navigationHeaders,
      )
      expect(real.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'abc', state: PRESENTED_STATE })
    } finally {
      await started.close()
    }
  })

  it('refuses a malformed absolute-form target, and stays up', async () => {
    // The other shape the same throw arrives in, and the one only a raw socket
    // can send: a request line whose target is absolute and unparseable.
    const started = await loopbackReceiver({ port: 0 }).start({ provider: testProvider(server.url) })
    const port = Number(new URL(started.redirectUri).port)
    const waiting = started.wait()

    try {
      const malformed = await rawRequestLine(port, 'GET http://[ HTTP/1.1')
      expect(malformed).toContain('400')
      expect(await isSettled(waiting)).toBe(false)

      // The process is still here, and so is the server.
      const real = await rawGet(`${started.redirectUri}?code=abc&state=xyz`, navigationHeaders)
      expect(real.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'abc' })
    } finally {
      await started.close()
    }
  })

  it.skipIf(!hasIpv6)('serves a callback when bound to the IPv6 literal', async () => {
    // `host` is documented as the interface to bind, and `::1` is the only
    // spelling `listen()` accepts — `[::1]` fails ENOTFOUND. Dropping it
    // unbracketed into the parse base makes `http://::1`, which is not a URL,
    // so every well-formed callback threw and no attacker was needed.
    const started = await loopbackReceiver({ port: 0, host: '::1' }).start({
      provider: testProvider(server.url),
    })
    const port = new URL(started.redirectUri).port
    const waiting = started.wait()

    try {
      const response = await rawGet(
        `http://[::1]:${port}/callback?code=six&state=xyz`,
        navigationHeaders,
      )
      expect(response.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'six' })
    } finally {
      await started.close()
    }
  })

  it('takes a callback carrying no state from a provider that echoes none', async () => {
    // OpenRouter declares `echoesState: false`: it has said no `state` will
    // come back, so holding it to a comparison it cannot satisfy would reject
    // the only callback it can send. The `Sec-Fetch-*` check is what covers it.
    const started = await startPresented(testProvider(server.url, { echoesState: false }))
    const waiting = started.wait()

    try {
      const response = await rawGet(`${started.redirectUri}?code=abc`, navigationHeaders)
      expect(response.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'abc' })
    } finally {
      await started.close()
    }
  })

  it('refuses a callback that arrives before present(), for a caller that will present', async () => {
    // `login()` binds the port and only then mints a `state`, derives a PKCE
    // pair and writes both to storage — so there is a real window between the
    // two, and on a published fixed port (openai's 1455, xai's 56121) a local
    // process flooding `?error=access_denied` lands inside it often enough to
    // matter. Winning settles the promise and closes the port, freeing it to be
    // rebound before the browser turns up with the genuine code.
    //
    // Nothing legitimate can arrive here: the authorization URL this would be
    // answering has not been built yet, let alone handed to a browser.
    const started = await loopbackReceiver({ port: 0, openBrowser: false }).start({
      provider: testProvider(server.url),
      presents: true,
    })
    const waiting = started.wait()

    try {
      const denial = await rawGet(`${started.redirectUri}?error=access_denied`, navigationHeaders)
      expect(denial.status).toBe(403)

      // A well-formed pair is refused on the same ground, so this is the window
      // being closed rather than the state-less shape being caught.
      const early = await rawGet(`${started.redirectUri}?code=x&state=guessed`, navigationHeaders)
      expect(early.status).toBe(403)

      // Not settled, and — the part that actually matters — the server is still
      // listening, because settling is what closes it.
      expect(await isSettled(waiting)).toBe(false)

      await started.present(`https://provider.test/authorize?client_id=c&state=${PRESENTED_STATE}`)
      const real = await rawGet(
        `${started.redirectUri}?code=abc&state=${PRESENTED_STATE}`,
        navigationHeaders,
      )
      expect(real.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'abc', state: PRESENTED_STATE })
    } finally {
      await started.close()
    }
  })

  it('still completes when the URL it presented carried no state at all', async () => {
    // "Nothing presented" and "presented a URL with no `state`" both leave
    // `presentedState` undefined, and telling them apart is the whole job of
    // the `presented` flag. Collapsed into one question, a presenting caller
    // whose provider drops `state` — a third-party `buildAuthParams`, or an
    // `extraAuthParams` entry emptied out and filtered from the query — would
    // refuse every callback it ever received and hang until its timeout, which
    // is a worse failure than the drive-by the refusal exists to prevent.
    const started = await loopbackReceiver({ port: 0, openBrowser: false }).start({
      provider: testProvider(server.url),
      presents: true,
    })
    const waiting = started.wait()

    try {
      await started.present('https://provider.test/authorize?client_id=c')

      const response = await rawGet(`${started.redirectUri}?code=abc`, navigationHeaders)
      expect(response.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'abc' })
    } finally {
      await started.close()
    }
  })

  it('takes callbacks as they come when it was never presented', async () => {
    // A deliberate gap, and the reason `presents` is a promise the *caller*
    // makes rather than something read off this receiver: `start()` binds the
    // port, so there is no channel for a stray callback to have arrived on
    // beforehand, and a caller that drives `start()` itself and never presents
    // must still be able to complete. It says nothing, and gets the behaviour
    // it always had.
    const started = await loopbackReceiver({ port: 0 }).start({ provider: testProvider(server.url) })
    const waiting = started.wait()

    try {
      const response = await rawGet(
        `${started.redirectUri}?code=abc&state=unrelated`,
        navigationHeaders,
      )
      expect(response.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'abc' })
    } finally {
      await started.close()
    }
  })

  it.skipIf(!hasIpv6)('serves a request when bound to a bare IPv6 literal', async () => {
    // The request URL used to be resolved against `http://${bindHost}`, and a
    // bare IPv6 literal is not a valid authority unqualified — `new URL('/cb',
    // 'http://::1')` throws `ERR_INVALID_URL`. Thrown synchronously inside a
    // Node request handler, that is an `uncaughtException`: the process died on
    // the first request to `loopbackReceiver({ host: '::1' })`. `primaryHost`
    // is not the fix, since it normalises only `'localhost'`.
    const started = await loopbackReceiver({ port: 0, host: '::1' }).start({
      provider: testProvider(server.url),
    })
    const waiting = started.wait()

    try {
      const port = new URL(started.redirectUri).port
      const response = await rawGet(
        `http://[::1]:${port}/callback?code=six&state=xyz`,
        navigationHeaders,
      )
      expect(response.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'six' })
    } finally {
      await started.close()
    }
  })

  it('refuses a browser request that omits the destination', async () => {
    // A request that labels itself a browser's — `Sec-Fetch-Site` present and
    // not `none` — and then leaves out `Sec-Fetch-Dest` used to pass the gate,
    // because the destination was only faulted when it was there. No engine
    // sends the one header without the other, so the shape is a forgery and
    // the check is the one SECURITY.md documents: navigate *to a document*.
    //
    // Unpresented, as in the subresource case above, so the fetch-metadata gate
    // is the only thing that can refuse this — a `state` comparison would 403
    // it whatever the headers said.
    const started = await loopbackReceiver({ port: 0 }).start({ provider: testProvider(server.url) })
    const waiting = started.wait()

    try {
      const partial = await rawGet(`${started.redirectUri}?error=access_denied`, {
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
      })
      expect(partial.status).toBe(403)
      expect(await isSettled(waiting)).toBe(false)

      const real = await rawGet(`${started.redirectUri}?code=abc&state=xyz`, navigationHeaders)
      expect(real.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'abc' })
    } finally {
      await started.close()
    }
  })

  it('accepts a URL the user typed in themselves', async () => {
    // `Sec-Fetch-Site: none` is a typed-in or bookmarked URL, and it is what
    // exempts the request before the mode and destination are looked at — a
    // browser sends no `Sec-Fetch-Mode: navigate` pair worth speaking of for
    // one. Tightening the destination must not reach this case.
    const started = await loopbackReceiver({ port: 0 }).start({ provider: testProvider(server.url) })
    const waiting = started.wait()

    try {
      const typed = await rawGet(`${started.redirectUri}?code=abc&state=xyz`, {
        'Sec-Fetch-Site': 'none',
      })
      expect(typed.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'abc' })
    } finally {
      await started.close()
    }
  })

  it('accepts a caller that sends no fetch metadata at all', async () => {
    const started = await loopbackReceiver({ port: 0 }).start({ provider: testProvider(server.url) })
    const waiting = started.wait()

    try {
      // curl, undici and every other non-browser client. The check only has an
      // opinion when the browser itself supplied one.
      const response = await rawGet(`${started.redirectUri}?code=abc&state=xyz`)
      expect(response.status).toBe(200)
      await expect(waiting).resolves.toMatchObject({ code: 'abc' })
    } finally {
      await started.close()
    }
  })

  it('serves exactly one callback and then stops listening', async () => {
    const started = await loopbackReceiver({ port: 0 }).start({ provider: testProvider(server.url) })
    const waiting = started.wait()

    try {
      const first = await rawGet(`${started.redirectUri}?code=first&state=xyz`, navigationHeaders)
      expect(first.status).toBe(200)
      expect(first.body).toContain('Signed in')
      await expect(waiting).resolves.toMatchObject({ code: 'first' })

      // The receiver retires itself; the caller's close() is a backstop, not
      // what makes this true.
      await expect(rawGet(`${started.redirectUri}?code=second&state=xyz`, navigationHeaders)).rejects.toThrow()
      await expect(waiting).resolves.toMatchObject({ code: 'first' })
    } finally {
      await started.close()
    }
  })

  it('aborts on signal', async () => {
    const controller = new AbortController()
    const started = await loopbackReceiver({ port: 0 }).start({
      provider: testProvider(server.url),
      signal: controller.signal,
    })
    const waiting = started.wait()
    controller.abort()

    await expect(waiting).rejects.toMatchObject({ code: 'aborted' })
    await started.close()
  })

  // The receiver binds `127.0.0.1`; the redirect URI it advertises names
  // `localhost`, which on a dual-stack machine also resolves to `::1` — and
  // browsers try `::1` first. Binding one address while promising a name lets
  // another local process own the address the browser actually reaches, and
  // because port reservation is per address the `EADDRINUSE` guard never fires.
  describe('binds every address the advertised host resolves to', () => {
    it.skipIf(!hasIpv6)('answers on ::1 as well as 127.0.0.1', async () => {
      const started = await loopbackReceiver({ port: 0 }).start({
        provider: testProvider(server.url),
      })
      const port = new URL(started.redirectUri).port
      /* Called before the request, not after: a callback is evaluated only once
         the caller has declared its attempt, and for a direct driver `wait()`
         is that declaration. */
      const waiting = started.wait()

      try {
        // The advertised URI still names `localhost` — nothing about what the
        // authorization server is told changes. Only the coverage does.
        expect(started.redirectUri).toContain('localhost')
        const viaIpv6 = await rawGet(`http://[::1]:${port}/callback?code=six&state=xyz`, navigationHeaders)
        expect(viaIpv6.status).toBe(200)
        await expect(waiting).resolves.toMatchObject({ code: 'six' })
      } finally {
        await started.close()
      }
    })

    /**
     * Holds `[::1]:port` while leaving `127.0.0.1:port` free — the shape of the
     * attack, and the one arrangement the receiver must not start under.
     *
     * The port is taken on both addresses first and IPv4 released, so the test
     * cannot pick a port that something else already holds on `127.0.0.1` and
     * then fail on the generic "already in use" message for the wrong reason.
     */
    const squatSibling = async (): Promise<{ port: number; release: () => Promise<void> }> => {
      const onIpv4 = createServer()
      await new Promise<void>((resolve) => onIpv4.listen(0, '127.0.0.1', resolve))
      const port = (onIpv4.address() as AddressInfo).port
      const onIpv6 = createServer()
      await new Promise<void>((resolve, reject) => {
        onIpv6.once('error', reject)
        onIpv6.listen(port, '::1', resolve)
      })
      await new Promise<void>((resolve) => onIpv4.close(() => resolve()))

      return {
        port,
        release: () => new Promise<void>((resolve) => onIpv6.close(() => resolve())),
      }
    }

    it.skipIf(!hasIpv6)('refuses a fixed port whose sibling address is held', async () => {
      // A squatter on `[::1]:PORT` is the attack: our own bind on 127.0.0.1
      // succeeds, the login looks normal, and the browser hands the code to
      // them. On a fixed published port there is nowhere else to go, so the
      // login is refused rather than started.
      const squatter = await squatSibling()

      try {
        await expect(
          loopbackReceiver({ port: squatter.port }).start({ provider: testProvider(server.url) }),
        ).rejects.toMatchObject({
          code: 'configuration_error',
          message: expect.stringMatching(/held by another process/),
        })
      } finally {
        await squatter.release()
      }
    })

    it.skipIf(!hasIpv6)('releases the port it took when it refuses', async () => {
      // The refusal throws out of `start()`, so the caller never receives a
      // receiver and has nothing to close. A primary left listening would hold
      // the port for the life of the process — the CLI sets `process.exitCode`
      // rather than calling `process.exit`, so a live handle means it never
      // exits — and the next attempt would collide with our own socket and
      // report "already in use" instead of the real reason.
      const squatter = await squatSibling()

      try {
        await expect(
          loopbackReceiver({ port: squatter.port }).start({ provider: testProvider(server.url) }),
        ).rejects.toMatchObject({ code: 'configuration_error' })

        // Nothing of ours is left on the IPv4 side.
        const probe = createServer()
        await expect(
          new Promise<void>((resolve, reject) => {
            probe.once('error', reject)
            probe.listen(squatter.port, '127.0.0.1', resolve)
          }),
        ).resolves.toBeUndefined()
        await new Promise<void>((resolve) => probe.close(() => resolve()))

        // And the second attempt still reports the security refusal, not a
        // collision with a socket we forgot to release.
        await expect(
          loopbackReceiver({ port: squatter.port }).start({ provider: testProvider(server.url) }),
        ).rejects.toMatchObject({ message: expect.stringMatching(/held by another process/) })
      } finally {
        await squatter.release()
      }
    })

    /*
     * The bind host and the advertised host are separate options and routinely
     * differ, so "the advertised host is an IP literal" says nothing about
     * whether anything is listening on it. Advertising an address that was never
     * bound is not a theft risk — nothing receives the callback at all, and PKCE
     * makes a code nobody can redeem — it is a login that can only hang, with no
     * diagnostic anywhere.
     */
    describe('never advertises an address it has not bound', () => {
      it.skipIf(!hasIpv6)('binds the ::1 it advertises while its bind host is 127.0.0.1', async () => {
        const started = await loopbackReceiver({ port: 0, redirectHost: '[::1]' }).start({
          provider: testProvider(server.url),
        })

        try {
          expect(started.redirectUri).toContain('http://[::1]:')
          const viaIpv6 = await rawGet(`${started.redirectUri}?code=six&state=xyz`, navigationHeaders)
          expect(viaIpv6.status).toBe(200)
          await expect(started.wait()).resolves.toMatchObject({ code: 'six' })
        } finally {
          await started.close()
        }
      })

      it.skipIf(!hasIpv6)('brackets an IPv6 literal that arrived without them', async () => {
        // `http://::1:46515/callback` is not a URL. Handed to the authorization
        // server it comes back as an unparseable redirect_uri, which is the
        // same dead end one step earlier.
        const started = await loopbackReceiver({ port: 0, redirectHost: '::1' }).start({
          provider: testProvider(server.url),
        })

        try {
          const url = new URL(started.redirectUri)
          expect(url.hostname).toBe('[::1]')
          expect(url.pathname).toBe('/callback')
          const viaIpv6 = await rawGet(`${started.redirectUri}?code=six&state=xyz`, navigationHeaders)
          expect(viaIpv6.status).toBe(200)
        } finally {
          await started.close()
        }
      })

      it.skipIf(hasIpv6)('refuses at setup where the advertised address does not exist', async () => {
        // Reachable from a provider descriptor alone — `[::1]` is a loopback
        // host this SDK blesses — so it is not only a caller mistake.
        await expect(
          loopbackReceiver({ port: 0 }).start({
            provider: testProvider(server.url, {
              redirect: { mode: 'loopback', loopbackPort: 0, loopbackHost: '[::1]' },
            }),
          }),
        ).rejects.toMatchObject({
          code: 'configuration_error',
          message: expect.stringMatching(/not available on this machine/),
        })
      })

      it.skipIf(hasIpv6)('names the URI form of the host it would have advertised', async () => {
        // The bare literal is normalised on the way in, so even the refusal
        // quotes the `[::1]` that would have gone into the redirect URI.
        await expect(
          loopbackReceiver({ port: 0, redirectHost: '::1' }).start({
            provider: testProvider(server.url),
          }),
        ).rejects.toMatchObject({ message: expect.stringContaining('"[::1]"') })
      })
    })

    /*
     * A bind host is not always one address. `0.0.0.0` and `::` are what a
     * devcontainer, a WSL shell or a VM image sets so the port is reachable
     * from the host, while the redirect URI still names a loopback literal the
     * browser can use — bind-wide, advertise-narrow. The wildcard is already
     * listening on that literal, so asking whether it *equals* the literal
     * rather than whether it *covers* it binds the same port twice and reads
     * the kernel's `EADDRINUSE` — our own socket — as a foreign holder.
     */
    describe('treats a wildcard bind host as covering the address it advertises', () => {
      it('serves the 127.0.0.1 it advertises while bound to 0.0.0.0', async () => {
        const started = await loopbackReceiver({
          port: 0,
          host: '0.0.0.0',
          redirectHost: '127.0.0.1',
        }).start({ provider: testProvider(server.url) })

        try {
          // Byte-identical to what the same options advertise without a
          // wildcard bind: the coverage changes, the promise does not.
          const url = new URL(started.redirectUri)
          expect(url.hostname).toBe('127.0.0.1')
          expect(url.pathname).toBe('/callback')

          // And the address it named really answers, which is the half a bind
          // that never happened cannot prove on its own.
          const result = await rawGet(`${started.redirectUri}?code=wide&state=xyz`, navigationHeaders)
          expect(result.status).toBe(200)
          await expect(started.wait()).resolves.toMatchObject({ code: 'wide' })
        } finally {
          await started.close()
        }
      })

      it.skipIf(!hasIpv6)('serves the 127.0.0.1 it advertises while bound to ::', async () => {
        // Node leaves `ipv6Only` off, so the IPv6 wildcard answers on the IPv4
        // loopback too — the same arrangement one option over.
        for (const host of ['::', '[::]']) {
          const started = await loopbackReceiver({ port: 0, host, redirectHost: '127.0.0.1' }).start({
            provider: testProvider(server.url),
          })

          try {
            expect(new URL(started.redirectUri).hostname, host).toBe('127.0.0.1')
            const result = await rawGet(`${started.redirectUri}?code=wide&state=xyz`, navigationHeaders)
            expect(result.status, host).toBe(200)
          } finally {
            await started.close()
          }
        }
      })

      it.skipIf(!hasIpv6)('still binds an advertised ::1 that the IPv4 wildcard cannot answer for', async () => {
        // Coverage is per family: an IPv4 socket never receives an IPv6
        // connection, so `0.0.0.0` leaves `[::1]` as unbound as `127.0.0.1`
        // would. Waving every wildcard through would reinstate exactly the
        // hang this whole describe block is about.
        const started = await loopbackReceiver({
          port: 0,
          host: '0.0.0.0',
          redirectHost: '[::1]',
        }).start({ provider: testProvider(server.url) })

        try {
          expect(started.redirectUri).toContain('http://[::1]:')
          const viaIpv6 = await rawGet(`${started.redirectUri}?code=six&state=xyz`, navigationHeaders)
          expect(viaIpv6.status).toBe(200)
          await expect(started.wait()).resolves.toMatchObject({ code: 'six' })
        } finally {
          await started.close()
        }
      })
    })

    it.skipIf(!hasSecondLoopback)(
      'still refuses a required address a foreign process holds, without circular advice',
      async () => {
        // The other half of the wildcard case: a bind host that genuinely does
        // not cover the advertised literal, with somebody else on it. That is
        // a real refusal and it stays — but the remedy cannot be the
        // `redirectHost` the URI already names, which is what it used to say.
        const squatter = createServer()
        await new Promise<void>((resolve) => squatter.listen(0, '127.0.0.1', resolve))
        const port = (squatter.address() as AddressInfo).port

        try {
          await expect(
            loopbackReceiver({ port, host: '127.0.0.2', redirectHost: '127.0.0.1' }).start({
              provider: testProvider(server.url),
            }),
          ).rejects.toMatchObject({
            code: 'configuration_error',
            message: expect.stringMatching(/held by another process[\s\S]*is that address/),
          })

          await expect(
            loopbackReceiver({ port, host: '127.0.0.2', redirectHost: '127.0.0.1' }).start({
              provider: testProvider(server.url),
            }),
          ).rejects.toMatchObject({
            message: expect.not.stringContaining("redirectHost: '127.0.0.1'"),
          })
        } finally {
          await new Promise<void>((resolve) => squatter.close(() => resolve()))
        }
      },
    )

    it('leaves a provider that advertises the IP literal on one address', async () => {
      // `xai` already names `127.0.0.1`, which nothing else can answer for, so
      // there is no sibling to cover and no second bind to attempt.
      const started = await loopbackReceiver({ port: 0 }).start({
        provider: testProvider(server.url, {
          redirect: { mode: 'loopback', loopbackPort: 0, loopbackHost: '127.0.0.1' },
        }),
      })
      /* See above: a direct driver declares its attempt by waiting. */
      const waiting = started.wait()

      try {
        expect(started.redirectUri).toContain('127.0.0.1')
        const result = await rawGet(`${started.redirectUri}?code=literal&state=xyz`, navigationHeaders)
        expect(result.status).toBe(200)
        await expect(waiting).resolves.toMatchObject({ code: 'literal' })
      } finally {
        await started.close()
      }
    })
  })

  describe('a bare IPv6 bind host', () => {
    /**
     * Runs `bind` with `::1` rewritten to `127.0.0.1`, and nothing else
     * changed.
     *
     * This machine has no IPv6, so `listen(port, '::1')` fails
     * `EAFNOSUPPORT` and the receiver never gets far enough to serve anything.
     * Shimming only the kernel call leaves the receiver in precisely the state
     * a real dual-stack host puts it in the instant after a successful bind:
     * `host: '::1'` still sitting in its closure, a listening socket, and a
     * request about to arrive. That is the state the defect lives in — the bind
     * was never the broken part.
     *
     * The patch is on `net.Server`, which `http.Server` extends, and it is
     * restored in a `finally` so nothing outside the bind sees it.
     */
    const withIpv6BindShimmed = async <T>(run: () => Promise<T>): Promise<T> => {
      const realListen = NetServer.prototype.listen
      NetServer.prototype.listen = function shimmedListen(this: NetServer, ...args: unknown[]) {
        return (realListen as (...rest: unknown[]) => NetServer).apply(
          this,
          args.map((argument) => (argument === '::1' ? '127.0.0.1' : argument)),
        )
      } as typeof realListen

      try {
        return await run()
      } finally {
        NetServer.prototype.listen = realListen
      }
    }

    const dialable = (uri: string): string => uri.replace('[::1]', '127.0.0.1')

    it('serves the callback rather than throwing out of the request handler', async () => {
      // `'::1'` is not a legal URL authority unbracketed, and it is also the
      // only spelling Node accepts as a bind host — `'[::1]'` goes to the
      // resolver and fails `ENOTFOUND`. So a receiver asked for the IPv6
      // loopback interface bound fine and then threw `Invalid URL` on the first
      // request, from a stack with no `try` above it, no `error` event that
      // covers it, and `login()`'s own `try` long since returned: an uncaught
      // exception, and the process exits 1 mid-login.
      //
      // The advertised host is the same literal, so no second bind is attempted;
      // the test dials the IPv4 address the shim put the socket on.
      const started = await withIpv6BindShimmed(() =>
        loopbackReceiver({ port: 0, host: '::1', redirectHost: '::1' }).start({
          provider: testProvider(server.url),
        }),
      )
      const waiting = started.wait()

      try {
        const response = await rawGet(
          `${dialable(started.redirectUri)}?code=six&state=xyz`,
          navigationHeaders,
        )
        expect(response.status).toBe(200)
        await expect(waiting).resolves.toMatchObject({ code: 'six' })
      } finally {
        await started.close()
      }
    })

    it('still answers a path that is not the callback', async () => {
      // The base URL is read on every request, not only the one that settles,
      // so the 404 path went down with everything else.
      const started = await withIpv6BindShimmed(() =>
        loopbackReceiver({ port: 0, host: '::1', redirectHost: '::1' }).start({
          provider: testProvider(server.url),
        }),
      )

      try {
        const origin = new URL(dialable(started.redirectUri)).origin
        expect((await rawGet(`${origin}/favicon.ico`)).status).toBe(404)
      } finally {
        await started.close()
      }
    })
  })

  // `::1` is a host this module already contemplates — `ipLiteralHosts` and
  // `siblingAddresses` both name it — so a caller may reasonably pass it. An
  // IPv6 literal is the one host form that cannot be dropped into a URI
  // unbracketed, and both places that built one from it got it wrong.
  describe('accepts an IPv6 loopback host', () => {
    it.skipIf(!hasIpv6)('serves the callback rather than taking the process down', async () => {
      // The request URL used to be parsed against `http://${bindHost}`, which
      // for this host is `http://::1` — not a URL. `node:http` has nothing
      // above the listener to catch that, so the throw reached the default
      // `uncaughtException` handler and a single GET killed the process.
      const started = await loopbackReceiver({ port: 0, host: '::1', openBrowser: false }).start({
        provider: testProvider(server.url),
      })
      const port = new URL(started.redirectUri).port

      try {
        const response = await rawGet(
          `http://[::1]:${port}/callback?code=six&state=xyz`,
          navigationHeaders,
        )
        expect(response.status).toBe(200)
        await expect(started.wait()).resolves.toMatchObject({ code: 'six' })
      } finally {
        await started.close()
      }
    })

    it.skipIf(!hasIpv6)('brackets the literal in the redirect URI it advertises', async () => {
      // `http://::1:34835/callback` is not a URI: the address's own colons run
      // into the port separator. The authorization server is handed this
      // string verbatim, and `new URL()` on it throws. The receiver binds what
      // it advertises, so this needs a kernel with IPv6.
      const started = await loopbackReceiver({
        port: 0,
        redirectHost: '::1',
        openBrowser: false,
      }).start({ provider: testProvider(server.url) })

      try {
        const url = new URL(started.redirectUri)
        expect(url.hostname).toBe('[::1]')
        expect(Number(url.port)).toBeGreaterThan(0)
        expect(url.pathname).toBe('/callback')
      } finally {
        await started.close()
      }
    })
  })
})
