import {
  OAuthError,
  isOAuthError,
  parseQuery,
  readCallback,
  timingSafeEqual,
  type CallbackReceiver,
  type CallbackResult,
  type ReceiverContext,
} from '@ai-oauth-sdk/core'

import type { LinkingLike, WebBrowserLike } from './deps.js'

export interface DeepLinkReceiverOptions {
  /** `Linking` from `react-native`. */
  linking: LinkingLike
  /** Your app's callback URL, e.g. `myapp://auth/callback`. */
  redirectUri: string
}

/**
 * Everything in a URL before its query and its fragment.
 *
 * Used to decide whether a deep link is the callback at all. Comparing whole
 * paths rather than testing a prefix, because `myapp://auth/callbackXYZ`
 * starts with `myapp://auth/callback` and is a different screen.
 */
function pathOfUrl(url: string): string {
  return url.split('#')[0]!.split('?')[0]!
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
 *
 * `parseQuery` rather than `URLSearchParams`, which bare React Native does not
 * reliably have — the reason core carries its own query handling at all.
 */
function stateOfAuthorizationUrl(url: string): string | undefined {
  const questionMark = url.indexOf('?')

  if (questionMark === -1) {
    return undefined
  }

  return parseQuery(url.slice(questionMark + 1).split('#')[0]!)['state']
}

/**
 * Receives the callback as an app deep link.
 *
 * Opens the system browser and waits for the OS to route the redirect back into
 * the app.
 *
 * A custom URL scheme is not a private channel: any other app on the device,
 * and any web page the user follows a link from, can send
 * `myapp://auth/callback?...` straight into this handler. So a callback is
 * matched to the attempt this receiver actually presented, by `state`, and one
 * that disagrees is dropped rather than settling the login. Without that, a
 * single unsolicited `?error=access_denied` cancels a sign-in on demand: the
 * client's own `state` comparison only guards the success path, so a `wait()`
 * that rejects is a failed login whatever the callback was.
 *
 * A callback carrying no `state` at all, where one was presented, is dropped
 * too: it cannot be shown to be ours, and on a custom scheme "not ours" is the
 * default rather than the exception. RFC 6749 §4.1.2.1 requires `state` to be
 * echoed on an error response as well as a successful one, so nothing
 * legitimate is turned away; a provider that ignores that rule leaves the login
 * pending instead of failing it, which is what `timeoutMs` and `signal` on
 * `login()` are for. Nothing to compare is not a mismatch, though: a provider
 * that sends no `state` in the first place (OpenRouter builds an authorization
 * URL without one) leaves this receiver with no attempt to tell callbacks apart
 * by, and one is taken as it comes — a successful one, that is. A deep link
 * that reads as a failure settles nothing unless its `state` matches, so a
 * denial from such a provider leaves the login to its timeout rather than
 * letting any app on the device end it.
 *
 * `wait()` also reads `getInitialURL()`, which is where the OS leaves a
 * redirect it delivered as a launch rather than as a `url` event. The same
 * `state` test decides it: a launch URL belonging to this attempt completes the
 * login, and one left over from an earlier attempt is dropped. That second half
 * is why the test has to be here — `getInitialURL()` does not drain, it keeps
 * returning the launch URL for the life of the process, so an unbound callback
 * would otherwise be replayed into every later login.
 *
 * What this cannot do is resume a `login()` the OS killed mid-flow. The
 * relaunched app calls `createAuthorization()` again, which mints a fresh
 * `state`, so the URL from before the kill belongs to an attempt that no longer
 * exists and is dropped like any other stale one. To finish a flow the OS
 * interrupted, hand the URL to the client yourself, with storage that survives
 * the restart and within the authorization TTL:
 *
 * ```ts
 * const callbackUrl = await Linking.getInitialURL()
 *
 * if (callbackUrl?.startsWith('myapp://auth/callback')) {
 *   await client.completeAuthorization({ callbackUrl })
 * }
 * ```
 */
export function deepLinkReceiver(options: DeepLinkReceiverOptions): CallbackReceiver {
  return {
    id: 'deep-link',
    async start(context: ReceiverContext) {
      let resolveCallback: (result: CallbackResult) => void
      let rejectCallback: (error: unknown) => void
      const callbackPromise = new Promise<CallbackResult>((resolve, reject) => {
        resolveCallback = resolve
        rejectCallback = reject
      })
      callbackPromise.catch(() => {})

      /**
       * The `state` of the authorization this receiver actually presented,
       * learned from the URL it was handed rather than tracked separately, so
       * the two cannot disagree.
       */
      let presentedState: string | undefined

      /**
       * Whether `present()` has run.
       *
       * `start()` and `present()` are separated by the client's
       * `createAuthorization()`, which does real storage I/O. Until the second
       * one runs this receiver has no attempt of its own, so it has nothing to
       * hold a deep link against — and a deep link arriving in that window is
       * the same unsolicited URL as any other, not an early callback.
       */
      let presented = false

      /**
       * The provider's own read of a deep link, with the failure it may
       * represent held rather than thrown.
       *
       * The `state` has to come from the same parser the client will use:
       * providers disagree about where the callback params live, and
       * `parseCallback` is the only thing that knows which. Settling is held
       * back so ownership can be decided first — `readCallback` throws on an
       * `error=` callback, and that rejection is exactly what an unrelated app
       * would like to hand us.
       */
      const read = (
        url: string,
      ): { state: string | undefined; failed: boolean; settle: () => void } => {
        try {
          const result = readCallback(context.provider, url)

          return { state: result.state, failed: false, settle: () => resolveCallback(result) }
        } catch (error) {
          // `readCallback` carries the `state` its parse found onto the error
          // it throws, so even a refusal still says whose it is.
          return {
            state: isOAuthError(error) ? error.state : undefined,
            failed: true,
            settle: () => rejectCallback(error),
          }
        }
      }

      const handleUrl = (url: string) => {
        if (!presented || pathOfUrl(url) !== pathOfUrl(options.redirectUri)) {
          return
        }

        const callback = read(url)

        // Only a `state` that was presented can be answered for. Where none
        // was, there is nothing to compare and the callback is taken as it
        // comes; where one was, silence is a disagreement like any other.
        //
        // A provider declaring `echoesState: false` is the first case even
        // where the URL carried a `state`, because it has said the callback
        // will not bring one back — holding it to a comparison it has already
        // said it cannot satisfy would reject the only callback it can send.
        // The client draws the same exception, with the same caveat: a
        // provider that echoes nothing cannot tell two concurrent attempts
        // apart, so this is for a CLI or a single-flow app rather than a
        // multi-user server.
        //
        // `timingSafeEqual` rather than `!==`, matching `loopbackReceiver` and
        // the client's own check. A deep link is delivered in-process, so there
        // is no realistic timing channel to exploit here — but `SECURITY.md`
        // states plainly that `state` is verified in constant time on every
        // callback, and a `!==` in one of the three places that verify it made
        // that untrue. The claim is worth more accurate than caveated.
        if (
          presentedState !== undefined &&
          context.provider.echoesState !== false &&
          !timingSafeEqual(callback.state ?? '', presentedState)
        ) {
          return
        }

        // Both of those exceptions say "nothing to compare", and nothing to
        // compare is not enough to *fail* a login. A deep link that reads as a
        // failure has to be shown to be ours first, or any app on the device
        // could cancel a sign-in against a provider that echoes no `state` by
        // sending one unsolicited `?error=access_denied`. The `?code=` callback
        // such a provider does send still lands; a genuine denial from one no
        // longer fails fast, and the login runs to its `timeoutMs` or `signal`
        // instead.
        if (callback.failed && (presentedState === undefined || callback.state !== presentedState)) {
          return
        }

        callback.settle()
      }

      const subscription = options.linking.addEventListener('url', (event) => handleUrl(event.url))

      const onAbort = () => rejectCallback(new OAuthError('aborted', 'Login was aborted.'))
      context.signal?.addEventListener('abort', onAbort, { once: true })

      return {
        redirectUri: options.redirectUri,
        async present(url) {
          // Read from the URL the client built rather than tracked alongside
          // it, so what this receiver believes its attempt is can never drift
          // from what it actually sent the user to.
          presentedState = stateOfAuthorizationUrl(url)
          presented = true

          await options.linking.openURL(url)
        },
        async wait() {
          const initial = await options.linking.getInitialURL()

          if (initial) {
            handleUrl(initial)
          }

          return callbackPromise
        },
        async close() {
          subscription.remove()
          context.signal?.removeEventListener('abort', onAbort)
        },
      }
    },
  }
}

export interface AuthSessionReceiverOptions {
  /** The `expo-web-browser` module. */
  webBrowser: WebBrowserLike
  /** Your app's callback URL, from `AuthSession.makeRedirectUri()`. */
  redirectUri: string
  /** Extra options forwarded to `openAuthSessionAsync`. */
  browserOptions?: Record<string, unknown>
}

/**
 * Receives the callback through an in-app auth session (Expo).
 *
 * Preferred over deep links on Expo: it uses `SFAuthenticationSession` /
 * Custom Tabs, so the user keeps their provider cookies and the OS closes the
 * sheet automatically on redirect. `openAuthSessionAsync` both presents the URL
 * and returns the result, so `present()` starts it and `wait()` awaits it.
 *
 * The result is matched to the attempt this receiver presented, by `state`, the
 * same way a deep link is, because on Android it arrives by the same route. No
 * Android version has the native session, so `openAuthSessionAsync` falls back
 * to a JavaScript polyfill that opens a Custom Tab and then resolves from the
 * first `Linking` event whose URL starts with the redirect URI. Any app on the
 * device, and any web page the user follows a link from, can fire that. On iOS
 * and on web the native `ASWebAuthenticationSession` returns the redirect it
 * saw itself, and nothing else can reach this.
 *
 * A result that disagrees with the presented `state`, or that carries none
 * where one was presented, is refused as `state_mismatch` rather than read as
 * our callback — so an unsolicited `?error=access_denied` can no longer fail a
 * live sign-in as the provider's own `authorization_denied`. A provider
 * declaring `echoesState: false` is exempt, as it is for deep links: it has
 * said its callback brings no `state` back, and holding it to that comparison
 * would reject the only result it can send.
 *
 * Unlike the deep-link receiver, a foreign URL cannot be dropped in favour of
 * waiting for the real one. The polyfill removes its `Linking` subscription and
 * settles its promise the moment it matches, so once any matching deep link has
 * fired there is nothing left listening for the genuine redirect, and waiting
 * would only hang the login until `timeoutMs`. It fails fast instead. The
 * denial-of-sign-in therefore still succeeds on Android and `login()` has to be
 * retried; what this buys is that a URL belonging to someone else is not parsed
 * as ours and the failure is not misreported as the provider's.
 */
export function authSessionReceiver(options: AuthSessionReceiverOptions): CallbackReceiver {
  return {
    id: 'auth-session',
    async start(context: ReceiverContext) {
      let pending: Promise<CallbackResult> | undefined

      /**
       * The `state` of the authorization this receiver actually presented,
       * learned from the URL it was handed rather than tracked separately, so
       * the two cannot disagree.
       */
      let presentedState: string | undefined

      /**
       * The provider's own read of the result URL, with the failure it may
       * represent held rather than thrown.
       *
       * The `state` has to come from the same parser the client will use:
       * providers disagree about where the callback params live, and
       * `parseCallback` is the only thing that knows which. Settling is held
       * back so ownership can be decided first — `readCallback` throws on an
       * `error=` callback, and that rejection is exactly what an unrelated app
       * would like the session to end on.
       */
      const read = (url: string): { state: string | undefined; settle: () => CallbackResult } => {
        try {
          const result = readCallback(context.provider, url)

          return { state: result.state, settle: () => result }
        } catch (error) {
          // `readCallback` carries the `state` its parse found onto the error
          // it throws, so even a refusal still says whose it is.
          return {
            state: isOAuthError(error) ? error.state : undefined,
            settle: () => {
              throw error
            },
          }
        }
      }

      /** Once only: an abort is followed by `close()`, and both ask for this. */
      let dismissed = false
      const dismiss = () => {
        if (!dismissed) {
          dismissed = true
          options.webBrowser.dismissAuthSession?.()
        }
      }
      const onAbort = () => dismiss()
      context.signal?.addEventListener('abort', onAbort, { once: true })

      return {
        redirectUri: options.redirectUri,
        async present(url) {
          // Read from the URL the client built rather than tracked alongside
          // it, so what this receiver believes its attempt is can never drift
          // from what it actually sent the user to.
          presentedState = stateOfAuthorizationUrl(url)

          pending = options.webBrowser
            .openAuthSessionAsync(url, options.redirectUri, options.browserOptions)
            .then((result) => {
              if (result.type !== 'success' || !result.url) {
                throw new OAuthError(
                  'aborted',
                  `Sign-in did not complete (${result.type}).`,
                )
              }

              const callback = read(result.url)

              // Only a `state` that was presented can be answered for. Where
              // none was, there is nothing to compare and the result is taken
              // as it comes; where one was, silence is a disagreement like any
              // other — the Android polyfill resolves from any deep link whose
              // URL starts with the redirect URI, so "not ours" is a shape it
              // can be handed rather than a shape only the provider produces.
              //
              // A provider declaring `echoesState: false` is the first case
              // even where the URL carried a `state`, because it has said the
              // callback will not bring one back.
              //
              // Refused rather than dropped: the polyfill has already removed
              // its `Linking` subscription and settled, so there is no longer
              // anything listening for the genuine redirect and waiting on it
              // would hang the login until `timeoutMs`. The sign-in is lost
              // either way and has to be retried; refusing here at least keeps
              // a foreign URL from being read as our callback, and keeps the
              // failure from being reported as the provider's own denial.
              if (
                presentedState !== undefined &&
                context.provider.echoesState !== false &&
                callback.state !== presentedState
              ) {
                throw new OAuthError(
                  'state_mismatch',
                  'A deep link that does not belong to this sign-in ended the auth session.',
                )
              }

              return callback.settle()
            })
        },
        async wait() {
          if (!pending) {
            throw new OAuthError('configuration_error', 'present() must be called before wait().')
          }

          return pending
        },
        async close() {
          context.signal?.removeEventListener('abort', onAbort)
          // `timeoutMs` ends a login without aborting the signal, and so does a
          // failure before the sheet settles. Without this the sheet stays up
          // over a login that is already over.
          dismiss()
        },
      }
    },
  }
}
