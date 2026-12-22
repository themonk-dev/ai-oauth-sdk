import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { isIPv6, type AddressInfo } from 'node:net'

import {
  OAuthError,
  buildLoopbackRedirectUri,
  isOAuthError,
  readCallback,
  timingSafeEqual,
  type CallbackReceiver,
  type CallbackResult,
  type ReceiverContext,
} from '@ai-oauth-sdk/core'

import { openBrowser } from './browser.js'

export interface LoopbackReceiverOptions {
  /**
   * Port to bind. Defaults to the provider's declared port; `0` picks a free
   * one. Providers that register a *specific* port (OpenAI's 1455) must use it.
   */
  port?: number
  /** Path to listen on. Defaults to the provider's declared path. */
  path?: string
  /**
   * Interface to bind. Defaults to 127.0.0.1, and nothing here ever widens that
   * on its own. A caller that does pass a wildcard — `0.0.0.0` or `::`, which a
   * devcontainer or VM routinely needs — is taken to be listening on the
   * loopback address the redirect URI names, so it is not bound a second time.
   *
   * An IPv6 literal may be given bare (`'::1'`) or in brackets (`'[::1]'`).
   */
  host?: string
  /** Host used when building the redirect URI. Defaults to the provider's. */
  redirectHost?: string
  /** HTML shown after a successful callback. */
  successHtml?: string
  /** Builds the HTML shown after a failed callback. */
  failureHtml?: (error: string) => string
  /** Open the browser automatically. Default true. */
  openBrowser?: boolean
  /** Called with the authorization URL, e.g. to print it as a fallback. */
  onAuthorizationUrl?: (url: string) => void
}

function page(title: string, message: string, accent: string, glyph: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin:0; min-height:100vh; display:grid; place-items:center;
         font: 16px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
         background:#fbfbfd; color:#18181b; }
  @media (prefers-color-scheme: dark) { body { background:#0b0b0f; color:#e7e7ea; } }
  .card { text-align:center; padding:2.5rem 3rem; max-width:32rem; }
  .dot { width:2.75rem; height:2.75rem; border-radius:999px; margin:0 auto 1.25rem;
         display:grid; place-items:center; background:${accent}1a; color:${accent}; font-size:1.4rem; }
  h1 { font-size:1.25rem; margin:0 0 .5rem; font-weight:600; }
  p { margin:0; opacity:.7; }
</style>
</head>
<body>
  <div class="card">
    <div class="dot">${glyph}</div>
    <h1>${title}</h1>
    <p>${message}</p>
  </div>
</body>
</html>`
}

const DEFAULT_SUCCESS_HTML = page(
  'Signed in',
  'You can close this tab and return to your terminal.',
  '#16a34a',
  '&#10003;',
)

const defaultFailureHtml = (error: string) =>
  page('Sign-in failed', escapeHtml(error), '#dc2626', '&#33;')

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Headers for the callback responses.
 *
 * The URL that lands here carries the authorization code in its query string.
 * `no-store` keeps it out of any intermediary cache, and `no-referrer` stops it
 * leaking through a Referer header if the page ever gains an outbound link.
 * There is nothing sensitive in the page body itself.
 */
const securityHeaders: Record<string, string> = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  Pragma: 'no-cache',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}

/**
 * The `state` in an authorization URL, or nothing where it carries none.
 *
 * This reads the URL the client built and handed to `present()`, never a
 * callback: its params are in the query, so a fragment is something else and is
 * left out of the read, which would otherwise be carried into the value and
 * produce a `state` that matches nothing. Callbacks go through the provider's
 * own parser instead, which is the only thing that knows where a given provider
 * puts them.
 */
function stateOfAuthorizationUrl(url: string): string | undefined {
  const questionMark = url.indexOf('?')

  if (questionMark === -1) {
    return undefined
  }

  const query = url.slice(questionMark + 1).split('#')[0]!

  return new URLSearchParams(query).get('state') ?? undefined
}

/**
 * Whether a request target is the origin-form RFC 9112 §3.2.1 calls for.
 *
 * A browser navigating to a loopback URL sends `/callback?code=...` — a path,
 * then an optional query. That is the only shape this server has any use for,
 * and requiring it up front is what keeps an authority out of a parse that is
 * only ever asked for a pathname. The second character matters as much as the
 * first: `//` opens an authority, and in a special scheme like `http` a
 * backslash is read as a slash, so `/\` opens one too.
 */
function isOriginFormTarget(target: string): boolean {
  return target[0] === '/' && target[1] !== '/' && target[1] !== '\\'
}

/**
 * Addresses that name one interface outright, in the bare form `listen()` takes.
 *
 * A host given as one of these promises exactly that address and nothing else
 * can answer for it — which cuts both ways. There is no sibling to cover, and
 * equally no slack: a receiver that advertises one of these and binds a
 * different one has promised the browser an address it is not listening on.
 */
const ipLiteralAddresses = new Set(['127.0.0.1', '::1'])

/**
 * An IPv6 literal without its brackets, which is the form `listen()` wants.
 *
 * The two forms arrive interchangeably — `[::1]` is what a URL authority needs
 * and what `packages/core` blesses as a loopback host, `::1` is what a person
 * types into a `host` option — so both are normalised here rather than at each
 * use.
 */
function bindAddress(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/**
 * The same address in the form a URL authority needs.
 *
 * Without this an advertised `::1` builds `http://::1:46515/callback`, which is
 * not a URL at all: the authorization server rejects it, and nothing in the
 * flow ever says why.
 */
function uriHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/**
 * The address family a bind host stands for when it names every address on the
 * machine rather than one of them, or nothing when it names one.
 *
 * `0.0.0.0` is the IPv4 wildcard; `::` is the IPv6 one and reaches here in any
 * of the zero spellings IPv6 allows (`::0`, `0:0:0:0:0:0:0:0`, and `[::]` with
 * its brackets already stripped), so that side is asked structurally rather
 * than by listing them. Bind-wide while advertising a loopback literal is the
 * ordinary devcontainer, WSL and VM arrangement, so these are hosts the
 * receiver is handed in practice even though it never chooses one itself.
 */
function wildcardFamily(host: string): 4 | 6 | undefined {
  if (host === '0.0.0.0') {
    return 4
  }

  return isIPv6(host) && !/[1-9a-f]/i.test(host) ? 6 : undefined
}

/**
 * Whether binding `primaryHost` already answers for `address`.
 *
 * A wildcard is the whole point of the question: it is not the advertised
 * address, but it is listening on it, so binding it again would collide with
 * our own socket — `EADDRINUSE` from the kernel, reported as a foreign holder.
 * `0.0.0.0` answers for every IPv4 address and nothing on IPv6; `::` is
 * dual-stack, because Node leaves `ipv6Only` off, so it answers for both.
 */
function covers(primaryHost: string, address: string): boolean {
  if (primaryHost === address) {
    return true
  }

  const family = wildcardFamily(primaryHost)

  return family === 6 || (family === 4 && !address.includes(':'))
}

/** The other address a hostname like `localhost` routinely also resolves to. */
const siblingAddresses: Record<string, string> = { '127.0.0.1': '::1', '::1': '127.0.0.1' }

/**
 * Names that mean "the loopback interface" rather than one address on it.
 *
 * A bind host given as a name is normalised to `127.0.0.1` before anything
 * reasons about siblings. Otherwise `loopbackReceiver({ host: 'localhost' })` —
 * a plausible reading of an option documented as "interface to bind" — would
 * bind whichever single address the resolver happened to prefer and find no
 * sibling to pair it with, silently reinstating the very gap this covers.
 */
const loopbackNames = new Set(['localhost'])

/** How many ephemeral ports to try before giving up on finding a clean pair. */
const EPHEMERAL_BIND_ATTEMPTS = 5

/**
 * Errno values that mean the address family is not available on this host at
 * all, as opposed to the address being taken.
 *
 * The distinction is the whole point. A machine with IPv6 disabled cannot
 * resolve `localhost` to `::1` either, so there is no address left for anyone
 * to squat and binding IPv4 alone is complete. A port *held* by someone else is
 * the opposite situation and must not be waved through.
 */
const familyUnavailable = new Set(['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EINVAL', 'EPROTONOSUPPORT'])

/** An address to bind beside the primary one, and how badly it is needed. */
interface ExtraAddress {
  host: string
  /**
   * True when the redirect URI names this address outright.
   *
   * A host that cannot offer a `required` address is a dead configuration
   * rather than a degraded one: the browser will go there and nowhere else, so
   * there is nothing for an IPv4-only fallback to catch.
   */
  required: boolean
}

/**
 * True when `EACCES` on this bind has to be read as "someone is holding it".
 *
 * `EADDRINUSE` is not the only way a kernel says a port is taken. libuv binds
 * with neither `SO_REUSEADDR` nor `SO_EXCLUSIVEADDRUSE` (`src/win/tcp.c`), and
 * on Windows a second bind against that arrangement reports `WSAEACCES` —
 * surfacing here as `EACCES` — rather than `EADDRINUSE`, whenever the existing
 * holder took the wildcard address under a different user account, or took it
 * with `SO_EXCLUSIVEADDRUSE`, which Microsoft recommends every server do. A
 * wildcard holder on `0.0.0.0:1455` does receive connections addressed to
 * `127.0.0.1:1455`, so this is a holder that genuinely intercepts.
 *
 * Reading that as an unusable machine is what made it dangerous: `listen()`
 * threw a bare errno, `hybridReceiver` tells a refusal from a kernel by type
 * rather than by code, and a bare errno meant "degrade to `--paste`" — which
 * advertises the provider's fixed loopback URI while the squatter is still on
 * it. That is the exact bypass the sibling-address refusal below was written to
 * close.
 *
 * Only for a fixed port. An ephemeral bind (`0`) refused by seccomp or a
 * dropped capability is the sandbox case `--paste` exists to serve, there is no
 * published address at stake, and the containers that do this overwhelmingly
 * report `EPERM` (Docker's default seccomp profile), which still degrades. A
 * *fixed* port refused for want of privilege is no better off: this process
 * cannot own the URI it would otherwise advertise, so refusing is the honest
 * answer either way. No provider this library ships names a port below 1024.
 */
function heldRatherThanUnusable(error: NodeJS.ErrnoException, port: number): boolean {
  return error.code === 'EACCES' && port !== 0
}

/**
 * The addresses to bind besides `primaryHost` so that everything the redirect
 * URI promises is actually answered.
 *
 * The advertised host and the bound one are separate options and routinely
 * differ — `redirectHost` (or the provider's `loopbackHost`) sets the first,
 * `host` the second — so the question is never "is the advertised host an IP
 * literal", it is "is the advertised host covered by what we bound".
 *
 * A literal is covered when the bind host answers for it — because it is that
 * address, or because it is a wildcard that already includes it; otherwise it
 * has to be bound as well, or the login can never complete. A name like
 * `localhost` covers every address it resolves to, which on a dual-stack
 * machine is both loopback addresses — hence the sibling.
 */
function extraAddresses(advertisedAddress: string, primaryHost: string): ExtraAddress[] {
  if (ipLiteralAddresses.has(advertisedAddress)) {
    return covers(primaryHost, advertisedAddress)
      ? []
      : [{ host: advertisedAddress, required: true }]
  }

  const sibling = siblingAddresses[primaryHost]

  return sibling ? [{ host: sibling, required: false }] : []
}

/**
 * Retires one server.
 *
 * `closeAllConnections()` is not optional dressing: `close()` alone waits for
 * in-flight connections, and a client that has sent half a request holds one
 * open indefinitely — which would hang whoever awaited this.
 */
async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

type BindOutcome = 'bound' | 'no-family' | 'in-use'

/** Binds without opinions, so the caller can tell "taken" from "not supported". */
async function tryListen(server: Server, port: number, host: string): Promise<BindOutcome> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.removeListener('listening', onListening)

      if (error.code === 'EADDRINUSE' || heldRatherThanUnusable(error, port)) {
        resolve('in-use')

        return
      }

      if (error.code && familyUnavailable.has(error.code)) {
        resolve('no-family')

        return
      }

      reject(error)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve('bound')
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

async function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.removeListener('listening', onListening)

      if (error.code === 'EADDRINUSE' || heldRatherThanUnusable(error, port)) {
        reject(
          new OAuthError(
            'configuration_error',
            `Port ${port} on ${host} is already in use. Another login may be in ` +
              'progress, or another CLI is holding the port. Pass a different ' +
              '`port` (or 0 to pick a free one) if the provider allows it.',
            { cause: error },
          ),
        )

        return
      }

      reject(error)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      const address = server.address() as AddressInfo | null
      resolve(address?.port ?? port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

/**
 * Receives the callback on a local HTTP server (RFC 8252 §7.3).
 *
 * This is how every AI CLI does desktop sign-in: bind 127.0.0.1, send the user
 * to the provider, and let the browser redirect back into the process. The
 * server handles exactly one callback and then shuts down, closing idle
 * keep-alive sockets that would otherwise hold it open.
 *
 * Only `GET` and `HEAD` are answered. The callback arrives as a browser
 * navigation, so nothing else is legitimate, and any local process can reach a
 * loopback port — a narrower surface is one less thing to reason about.
 *
 * Staying up is part of that surface. A request target is attacker-controlled
 * bytes, and a handler that throws on one takes the host process with it, so
 * the target is validated and parsed defensively rather than trusted; see the
 * note on the parse below.
 *
 * The same reasoning extends to fetch metadata. Any page the user happens to
 * have open can issue a no-preflight `GET` at a loopback port, and two of the
 * bundled providers bind a fixed, published one. That request is not a
 * credential leak — the response is opaque to the page and `state` still has to
 * match — but a bare `?error=access_denied` would settle the callback promise
 * and kill a login that was in progress. So a request the browser itself labels
 * as a subresource is refused without touching the promise: `Sec-Fetch-Site`
 * present, not `none`, and anything other than `Sec-Fetch-Mode: navigate` with
 * `Sec-Fetch-Dest: document`.
 * The headers are only trusted when the browser sends them; curl, undici and
 * anything else non-browser send no `Sec-Fetch-Site` at all and are unaffected.
 *
 * That check cannot be the whole answer, and no tightening of it could be. The
 * provider's own redirect is a cross-site top-level navigation, so a page that
 * simply navigates the user to `http://127.0.0.1:1455/callback?error=...`
 * sends a byte-identical request — same `Sec-Fetch-Site: cross-site`, same
 * `navigate`, same `document` — and there is nothing in the metadata left to
 * tell them apart. `Sec-Fetch-User` is not it either: a provider that
 * auto-approves an already-consented app redirects without a gesture and sends
 * none. Only `state` separates the two.
 *
 * So the callback is also matched to the attempt, by the `state` read out of
 * the authorization URL this receiver was handed. One that disagrees — or that
 * carries no `state` where a state was presented — is refused without settling
 * the promise, and the server keeps listening for the real redirect. The
 * comparison runs in constant time because it now sits on a security boundary.
 *
 * The match starts when the port does, not when `present()` runs. `start()`
 * binds before the client has so much as minted a `state`, and a callback
 * landing in that window cannot be answering an authorization URL nobody has
 * been given — but the receiver cannot tell on its own whether a `state` is
 * still coming, so `ReceiverContext.presents` says. `login()` sets it and its
 * receiver refuses everything until it has presented; a caller driving
 * `start()` itself sets nothing, may never present, and takes callbacks as they
 * come as it always has. That gap is left open deliberately: unlike a deep-link
 * channel there is no pre-existing route for a stray callback to have arrived
 * on, and requiring `present()` would break every such caller outright.
 *
 * A provider declaring `echoesState: false` is the other deliberate gap: it has
 * said no `state` will come back, so holding it to a comparison it cannot
 * satisfy would reject the only callback it can send. The `Sec-Fetch-*` check
 * above is what covers both, and it is why that check runs first and stays.
 *
 * The callback promise is given a no-op `catch` at construction because it is
 * consumed only in `wait()`; without it, a callback that fails before anyone
 * calls `wait()` would surface as an unhandled rejection.
 */
export function loopbackReceiver(options: LoopbackReceiverOptions = {}): CallbackReceiver {
  return {
    id: 'loopback',
    async start(context: ReceiverContext) {
      const { provider } = context
      // Normalised once, here, and used for both the URI that is advertised and
      // the comparison every request is matched against. `buildLoopbackRedirectUri`
      // adds the leading slash when it builds the URI, so a `path` of `cb` was
      // advertised as `/cb` and then compared against `cb` — which no request
      // can match, so every request 404d, the genuine callback included.
      const rawPath = options.path ?? provider.redirect.loopbackPath ?? '/callback'
      const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
      const bindHost = bindAddress(options.host ?? '127.0.0.1')
      const primaryHost = loopbackNames.has(bindHost) ? '127.0.0.1' : bindHost
      const requestedPort = options.port ?? provider.redirect.loopbackPort ?? 0
      // What the authorization server will be told, and the address form of the
      // same thing. These are what the bind below has to live up to.
      const advertisedAddress = bindAddress(
        options.redirectHost ?? provider.redirect.loopbackHost ?? 'localhost',
      )
      const advertisedHost = uriHost(advertisedAddress)

      /**
       * The base an incoming request path is resolved against.
       *
       * Only `pathname` and `search` are read back out of the result, so this
       * is a syntactic placeholder and any valid host does the job. It is built
       * from `primaryHost` rather than the raw option because that is the value
       * that actually reached `listen()`, and it goes through
       * {@link uriHost} because `host: '::1'` — the only spelling that
       * can bind the IPv6 loopback interface at all — is not a legal authority
       * unbracketed. Computed once here rather than per request: it cannot
       * change, and a throw down in the `request` handler has nowhere to go.
       */
      const requestBase = `http://${uriHost(primaryHost)}`

      let resolveCallback: (result: CallbackResult) => void
      let rejectCallback: (error: unknown) => void
      const callbackPromise = new Promise<CallbackResult>((resolve, reject) => {
        resolveCallback = resolve
        rejectCallback = reject
      })
      callbackPromise.catch(() => {})

      let settled = false

      /**
       * The `state` of the authorization this receiver actually presented,
       * learned from the URL it was handed rather than tracked separately, so
       * the two cannot disagree.
       *
       * Undefined means either that `present()` has not run or that the URL it
       * was handed carried no `state` at all; `presented` below is what tells
       * those apart, and `context.presents` says what the first of them means
       * — see `belongsToThisAttempt`.
       */
      let presentedState: string | undefined

      /**
       * Whether `present()` has run at all, tracked apart from the `state` it
       * found.
       *
       * The two are not the same question, and collapsing them is a mistake
       * the popup and deep-link receivers already avoid. An authorization URL
       * that carries no `state` — a third-party `buildAuthParams` that drops
       * it, or an `extraAuthParams` entry emptied out and filtered from the
       * query — leaves `presentedState` undefined *after* presenting, which is
       * indistinguishable from not having presented yet. Without this flag a
       * presenting caller in that position would refuse every callback it ever
       * received and hang until its timeout, which is a worse failure than the
       * one the refusal exists to prevent.
       */
      let presented = false

      /**
       * The provider's own read of the callback query, with the failure it may
       * represent held rather than thrown.
       *
       * The `state` has to come from the same parser the client will use:
       * providers disagree about where the callback params live, and
       * `parseCallback` is the only thing that knows which. Settling is held
       * back so ownership can be decided first — `readCallback` throws on an
       * `error=` callback, and that rejection is exactly what a page trying to
       * cancel this login would like to hand us.
       */
      const read = (
        search: string,
      ):
        | { state: string | undefined; result: CallbackResult }
        | { state: string | undefined; detail: string; failure: unknown } => {
        try {
          const result = readCallback(provider, search)

          return { state: result.state, result }
        } catch (error) {
          // `readCallback` carries the `state` its parse found onto the error
          // it throws, so even a refusal still says whose it is.
          const detail =
            error instanceof OAuthError
              ? (error.providerErrorDescription ?? error.providerError ?? error.message)
              : String(error)

          return { state: isOAuthError(error) ? error.state : undefined, detail, failure: error }
        }
      }

      /**
       * Whether a callback belongs to *this* receiver's attempt.
       *
       * Where nothing was presented there is nothing to compare and the
       * callback is taken as it comes; where a `state` was, silence is a
       * disagreement like any other, because a callback that cannot be shown to
       * be ours is exactly what a drive-by navigation produces. RFC 6749
       * §4.1.2.1 requires `state` to be echoed on an error response as well as
       * a successful one, so nothing conforming is turned away.
       *
       * "Nothing was presented" is only allowed to mean "and never will be".
       * `start()` binds the port before `login()` builds the authorization URL,
       * and that gap is real time — a `createAuthorization()` that mints a
       * `state`, derives a PKCE pair and writes both to storage. A caller
       * flooding a published fixed port (openai's 1455, xai's 56121) with
       * `?error=access_denied` lands inside it often enough to matter, and
       * winning that race settles the promise, closes the port, and frees it to
       * be rebound before the browser arrives — at which point the genuine
       * authorization code is delivered to whoever took it. So a context that
       * has told us it will present is held to its `state` from the moment the
       * port is bound: no URL has been handed to anyone yet, so there is no
       * legitimate callback that could be arriving. A caller driving `start()`
       * on its own says nothing, and keeps the old behaviour — it may never
       * present, and refusing everything it receives would break it.
       *
       * A provider declaring `echoesState: false` is the "nothing to compare"
       * case even though the authorization URL carried a `state`, because it
       * has said the callback will not bring one back. The client draws the
       * same exception at the same boundary, with the same caveat: such a
       * provider cannot tell two concurrent attempts apart, which is fine for a
       * CLI and is not safe in a multi-user server.
       *
       * The pre-`present()` refusal is spelled as its own branch rather than by
       * comparing against an empty `state`, because those are not the same
       * answer. A callback that carries no `state` would match `''` and be
       * waved through — and no `state` is exactly the shape of the
       * `?error=access_denied` this is here to turn away.
       */
      const belongsToThisAttempt = (state: string | undefined): boolean => {
        if (provider.echoesState === false) {
          return true
        }

        if (!presented && context.presents === true) {
          return false
        }

        if (presentedState === undefined) {
          return true
        }

        return timingSafeEqual(state ?? '', presentedState)
      }

      /**
       * Settles the callback exactly once and then retires the server, so the
       * receiver really does serve one callback and no more: a second request
       * cannot overwrite the first result, and after the port is gone it cannot
       * arrive at all. Closing waits for the response to flush, because
       * `close()` destroys the sockets and would otherwise cut off the page the
       * user is looking at.
       */
      const settle = (response: ServerResponse, done: () => void): void => {
        if (settled) {
          return
        }

        settled = true
        done()

        if (response.writableFinished) {
          void close()

          return
        }

        response.once('close', () => void close())
      }

      const serveRequest = (request: IncomingMessage, response: ServerResponse): void => {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          response.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain' })
          response.end('Method not allowed')

          return
        }

        // A browser labels the provider's redirect `Sec-Fetch-Mode: navigate`
        // and `Sec-Fetch-Dest: document`. `<img>`, `fetch()` and friends carry
        // `no-cors`/`cors` instead, so a page cannot use one to settle — and
        // thereby cancel — a live login. `none` is a typed-in URL, which is
        // legitimate; a missing header means a non-browser client, which this
        // check has no opinion about.
        //
        // The destination is load-bearing, not belt-and-braces. A hidden
        // cross-origin `<iframe>` is a navigation too, so mode alone lets it
        // through, and `http://127.0.0.1` counts as a potentially trustworthy
        // origin — mixed content does not block one embedded in an https page.
        // That is the same drive-by with nothing for the user to notice. Only
        // `document` is a real redirect back from the provider; `iframe`,
        // `frame`, `object` and `embed` are not, and neither is a request that
        // labels itself a browser's and then omits the destination: every
        // engine that sends `Sec-Fetch-Site` sends `Sec-Fetch-Dest` with it, so
        // once the exemption above no longer applies all three are required.
        const fetchSite = request.headers['sec-fetch-site']
        const fetchDest = request.headers['sec-fetch-dest']

        if (
          typeof fetchSite === 'string' &&
          fetchSite !== 'none' &&
          (request.headers['sec-fetch-mode'] !== 'navigate' || fetchDest !== 'document')
        ) {
          response.writeHead(403, { ...securityHeaders, 'Content-Type': 'text/plain' })
          response.end('Forbidden')

          return
        }

        // `request.url` is the raw request target off the wire — attacker input
        // long before it is a URL — and `new URL(target, base)` is the wrong
        // primitive to hand one to. A target beginning `//` (or `/\`, which a
        // special scheme treats identically) is a *protocol-relative*
        // reference, so the parser looks for an authority in what can only ever
        // be a path: `//evil.com/callback` parses as the host `evil.com` with
        // the path this server expects, and a bare `//` names no authority at
        // all and throws `ERR_INVALID_URL`. Nothing in `node:http` catches what
        // a request listener throws, so that exception reaches the default
        // `uncaughtException` handler and takes the whole host process down —
        // and it is reached *after* the method and `Sec-Fetch-*` gates above,
        // so passing them is no protection. Two of the bundled providers bind a
        // fixed, published port, which makes
        // `location = 'http://127.0.0.1:1455//'` on any page the user happens
        // to have open enough to kill the CLI mid-login.
        //
        // So the target is held to origin-form first — one leading slash, and
        // nothing that could donate an authority to a parse that wants only a
        // pathname and a query — and the parse is guarded besides, because the
        // list of inputs `URL` rejects is the parser's business and not
        // something worth mirroring here.
        const target = request.url ?? '/'

        if (!isOriginFormTarget(target)) {
          response.writeHead(400, { ...securityHeaders, 'Content-Type': 'text/plain' })
          response.end('Bad request')

          return
        }

        let url: URL

        try {
          url = new URL(target, requestBase)
        } catch {
          // Refused like the 405/403/404 above: answered, and then forgotten.
          // The pending callback is left alone and the server keeps listening,
          // because the genuine redirect may still be on its way and settling
          // — or closing — is what would lose it.
          response.writeHead(400, { ...securityHeaders, 'Content-Type': 'text/plain' })
          response.end('Bad request')

          return
        }

        // Belt to the guard's braces, and the part that does not depend on who
        // parsed the request line. The URL parser strips tab, CR and LF before
        // it looks at anything, so `/\t/evil.com/callback` reads as
        // protocol-relative to it while passing a check on the first two
        // characters. Node's own parser rejects those bytes in a request target
        // before this handler ever runs, so there is nothing reachable to fix
        // today — but that is llhttp's promise, not this function's, and it
        // would stop covering us behind a proxy that normalised targets
        // differently. A host that is not the one we bound cannot have come
        // from an origin-form target at all.
        if (url.host !== new URL(requestBase).host) {
          response.writeHead(400, { ...securityHeaders, 'Content-Type': 'text/plain' })
          response.end('Bad request')

          return
        }

        if (url.pathname !== path) {
          response.writeHead(404, { ...securityHeaders, 'Content-Type': 'text/plain' })
          response.end('Not found')

          return
        }

        // Read before responding, so ownership is decided before anything is
        // written and before anything is settled. A callback that is not ours
        // must leave the pending promise and the server exactly as it found
        // them — the damage a drive-by does is not the response it gets, it is
        // that settling closes the port the real redirect is about to arrive
        // on.
        const callback = read(url.search)

        if (!belongsToThisAttempt(callback.state)) {
          response.writeHead(403, { ...securityHeaders, 'Content-Type': 'text/plain' })
          response.end('Forbidden')

          return
        }

        if ('failure' in callback) {
          response.writeHead(400, { ...securityHeaders, 'Content-Type': 'text/html; charset=utf-8' })
          response.end((options.failureHtml ?? defaultFailureHtml)(callback.detail))
          settle(response, () => rejectCallback(callback.failure))

          return
        }

        response.writeHead(200, { ...securityHeaders, 'Content-Type': 'text/html; charset=utf-8' })
        response.end(options.successHtml ?? DEFAULT_SUCCESS_HTML)
        settle(response, () => resolveCallback(callback.result))
      }

      /**
       * Serves one request, and never lets a throw escape into the `request`
       * event.
       *
       * Nothing on that stack can catch one. There is no `try` above it; the
       * server's `error` event reports socket failures, not handler throws; and
       * `login()`'s own `try` sits on a different stack that returned the
       * moment `start()` resolved. So an exception here reaches Node's uncaught
       * handler and takes the process down — a CLI exiting 1 with a stack trace
       * in the middle of a sign-in it was moments from completing.
       *
       * The refusal is deliberately inert. It writes a 400 and leaves the
       * pending promise and the bound port exactly as it found them, which is
       * the same posture the drive-by refusals above take and for the same
       * reason: a request this receiver could not make sense of must not cancel
       * a login whose real redirect is still on its way. `settle()` is what
       * retires the server, so not calling it is what keeps "one callback, then
       * close" meaning one *callback* rather than one request.
       *
       * Headers already on the wire are left alone — writing them twice throws
       * `ERR_HTTP_HEADERS_SENT`, from a `catch` with nowhere left to report to
       * — and a response already ended is not ended again. Either way the
       * socket is not left hanging.
       */
      const handleRequest = (request: IncomingMessage, response: ServerResponse): void => {
        try {
          serveRequest(request, response)
        } catch {
          if (response.writableEnded) {
            return
          }

          if (!response.headersSent) {
            response.writeHead(400, { ...securityHeaders, 'Content-Type': 'text/plain' })
          }

          response.end('Bad request')
        }
      }

      const server = createServer(handleRequest)
      /* Every address currently answering for the advertised name. */
      const servers: Server[] = [server]

      /**
       * Safe to call more than once, which it now is: `settle()` closes the
       * server as soon as a callback has been served, and the caller closes it
       * again in `login()`'s `finally`. `server.close()` on a server that has
       * already gone still invokes its callback — with an
       * `ERR_SERVER_NOT_RUNNING` there is nothing to do about — so the second
       * call resolves rather than hanging.
       */
      const close = async (): Promise<void> => {
        await Promise.all(servers.map(closeServer))
      }

      /**
       * Binds every address the advertised host resolves to, not just one.
       *
       * The receiver binds `127.0.0.1`, but the redirect URI it hands the
       * authorization server names `localhost` for four of the five bundled
       * providers. On a dual-stack machine `localhost` resolves to `::1` as
       * well — Chromium puts `::1` first and Happy Eyeballs tries it first — so
       * another local user can bind `[::1]:<port>` and receive the callback
       * while our own bind succeeds and the login looks entirely normal. Port
       * reservation is per address, not per name, so the `EADDRINUSE` guard
       * below never sees it. RFC 8252 §7.3 recommends the IP literal for
       * exactly this reason, but OpenAI registered the `localhost` form, so the
       * fix has to be to own the name rather than to stop using it.
       *
       * Failing to bind the sibling is only an error when something is *holding*
       * it. A host with IPv6 disabled cannot resolve `localhost` to `::1`
       * either, so there is nothing there to take and IPv4 alone is complete.
       *
       * An address the URI names *outright* is the opposite: there is no other
       * address the browser might use instead, so "this machine has no IPv6" is
       * not a degraded case to wave through — it is a login that could only
       * hang. `redirectHost: '[::1]'` with the default bind, or a provider
       * declaring `loopbackHost: '[::1]'`, is exactly that arrangement, and it
       * is refused at setup with a diagnostic rather than started.
       *
       * A fixed published port gets one attempt, because a squatted sibling is
       * the attack and there is no other port to move to. An ephemeral port may
       * simply have collided with something already there, so it takes another —
       * an attacker holding a wide swathe of the range makes this likely enough
       * to matter, and each retry is a fresh draw.
       */
      const listenOnEveryAddress = async (): Promise<number> => {
        const extras = extraAddresses(advertisedAddress, primaryHost)

        if (extras.length === 0) {
          return listen(server, requestedPort, primaryHost)
        }

        const attempts = requestedPort === 0 ? EPHEMERAL_BIND_ATTEMPTS : 1

        /* Anything thrown from here escapes `start()`, and a caller that never
           received a receiver has nothing to call `close()` on — `login()` binds
           `started` outside its own `try`. So a failure that leaves the primary
           listening would hold the port for the life of the process: the CLI,
           which sets `process.exitCode` rather than calling `process.exit`,
           would never terminate, and a second attempt would collide with our own
           socket and report "already in use" instead of the real reason. */
        try {
          for (let attempt = 1; attempt <= attempts; attempt++) {
            const port = await listen(server, requestedPort, primaryHost)
            const bound: Server[] = []
            let fatal: OAuthError | undefined
            let contested: ExtraAddress | undefined

            for (const extra of extras) {
              const other = createServer(handleRequest)
              const outcome = await tryListen(other, port, extra.host)

              if (outcome === 'bound') {
                bound.push(other)

                continue
              }

              if (outcome === 'no-family') {
                if (!extra.required) {
                  continue
                }

                /* No port will conjure an address family, so this one does not
                   retry: the redirect URI names an address this machine cannot
                   have, and a login started under it could only hang. */
                fatal = new OAuthError(
                  'configuration_error',
                  `The redirect URI for this login names "${advertisedHost}", but ${extra.host} ` +
                    'is not available on this machine. The browser would be sent to an address ' +
                    'nothing can listen on, so this login was refused rather than started. ' +
                    'Advertise a host this machine has — `127.0.0.1`, or `localhost` — with ' +
                    "`redirectHost`, or enable IPv6.",
                )
                break
              }

              contested = extra
              break
            }

            if (fatal) {
              await Promise.all(bound.map(closeServer))

              throw fatal
            }

            if (!contested) {
              servers.push(...bound)

              return port
            }

            await Promise.all(bound.map(closeServer))

            if (attempt === attempts) {
              /* The remedy differs with the case, because advising the address
                 the URI already names would send the reader in a circle. Where
                 the URI names the contested address outright there is no other
                 host to advertise — only a free port, or a different one. */
              throw new OAuthError(
                'configuration_error',
                `Port ${port} on ${contested.host} is held by another process, but the redirect ` +
                  `URI for this login names "${advertisedHost}", which ` +
                  (contested.required
                    ? `is that address. The browser would hand the authorization code straight ` +
                      'to whoever holds it, so this login was refused rather than started. Free ' +
                      'that port, or pass a different `port` (or 0 to pick a free one) if the ' +
                      'provider allows it.'
                    : `resolves to both ${primaryHost} and ${contested.host}. The browser may ` +
                      'hand the authorization code to whoever holds the other address, so this ' +
                      'login was refused rather than started. Free that port, or pass ' +
                      `\`redirectHost: '${uriHost(primaryHost)}'\` to loopbackReceiver() if the ` +
                      'provider accepts the IP literal.'),
              )
            }

            /* Release the port we took so the retry is a genuinely fresh draw. */
            await closeServer(server)
          }

          /* Unreachable: the loop either returns or throws on its last attempt. */
          throw new OAuthError('configuration_error', 'Could not bind a loopback port.')
        } catch (error) {
          await close()

          throw error
        }
      }

      const boundPort = await listenOnEveryAddress()

      const onAbort = () => {
        settled = true
        rejectCallback(new OAuthError('aborted', 'Login was aborted.'))
        void close()
      }
      context.signal?.addEventListener('abort', onAbort, { once: true })

      const redirectProvider = {
        ...provider,
        redirect: {
          ...provider.redirect,
          // The normalised forms, so what is advertised is exactly what was
          // reasoned about above — and is a URL: an IPv6 literal needs its
          // brackets here however it arrived.
          loopbackHost: advertisedHost,
          loopbackPath: path,
        },
      }

      return {
        redirectUri: buildLoopbackRedirectUri(redirectProvider, boundPort),
        async present(url) {
          // Read from the URL the client built rather than tracked alongside
          // it, so what this receiver believes its attempt is can never drift
          // from what it actually sent the user to.
          presentedState = stateOfAuthorizationUrl(url)
          presented = true

          options.onAuthorizationUrl?.(url)

          if (context.openUrl) {
            await context.openUrl(url)
          } else if (options.openBrowser !== false) {
            openBrowser(url)
          }
        },
        wait: () => callbackPromise,
        async close() {
          context.signal?.removeEventListener('abort', onAbort)
          await close()
        },
      }
    },
  }
}
