import { describe, expect, it } from 'vitest'

import { timingSafeEqual } from '../src/compare.js'
import { REDACTED, redactSecrets, safeSnippet } from '../src/redact.js'
import { createAuthClient } from '../src/client.js'
import { defineProvider } from '../src/providers/define.js'
import { memoryStorage } from '../src/storage.js'

describe('redactSecrets', () => {
  it('scrubs OAuth credential parameters in JSON', () => {
    const body = JSON.stringify({
      error: 'invalid_grant',
      refresh_token: 'rt_live_abcdefghijklmnop',
      access_token: 'at_live_qrstuvwxyz012345',
      expires_in: 3600,
    })
    const redacted = redactSecrets(body)

    expect(redacted).not.toContain('rt_live_abcdefghijklmnop')
    expect(redacted).not.toContain('at_live_qrstuvwxyz012345')
    // Diagnostics we actually want must survive.
    expect(redacted).toContain('invalid_grant')
    expect(redacted).toContain('3600')
  })

  /*
   * Byte-exact, because the snippet is read by a human. Redaction that leaves a
   * stray quote behind corrupts the diagnostic it was supposed to preserve.
   */
  it('leaves the surrounding body intact', () => {
    expect(redactSecrets('{"refresh_token":"abc12345","expires_in":3600}')).toBe(
      '{"refresh_token":[redacted],"expires_in":3600}',
    )
    expect(redactSecrets("{'refresh_token': 'abc12345'}")).toBe("{'refresh_token': [redacted]}")
  })

  it('scrubs them in form encoding too', () => {
    const redacted = redactSecrets(
      'grant_type=refresh_token&refresh_token=secret-value-here&client_id=public',
    )
    expect(redacted).not.toContain('secret-value-here')
    expect(redacted).toContain('client_id=public')
  })

  it('scrubs the code and verifier, which are single-use but still credentials', () => {
    const redacted = redactSecrets('code=abc123def456&code_verifier=xyz789uvw012')
    expect(redacted).not.toContain('abc123def456')
    expect(redacted).not.toContain('xyz789uvw012')
  })

  /*
   * A gateway that echoes our request back does not always hand it back as it
   * received it. Wrapping the body into a JSON envelope escapes every quote in
   * it, so the parameter name is followed by `\":\"` rather than `":"`.
   */
  it('scrubs a credential in JSON that was embedded as a string inside JSON', () => {
    const inner = JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: 'rt_live_9f3a2b7c1d4e5f60',
    })
    const redacted = redactSecrets(JSON.stringify({ upstream_body: inner }))

    expect(redacted).not.toContain('rt_live_9f3a2b7c1d4e5f60')
    expect(redacted).toContain(REDACTED)
  })

  it('scrubs one that was wrapped twice over', () => {
    const inner = JSON.stringify({ refresh_token: 'rt_live_0011223344556677' })
    const redacted = redactSecrets(JSON.stringify({ m: JSON.stringify({ upstream_body: inner }) }))

    expect(redacted).not.toContain('rt_live_0011223344556677')
    expect(redacted).toContain(REDACTED)
  })

  /*
   * The value class has to keep accepting a backslash. Excluding it to make the
   * escaped forms above match would fail the whole match on a value that simply
   * contains one, and a failed match prints the credential.
   */
  it('does not leak a credential whose value contains a backslash', () => {
    const redacted = redactSecrets(String.raw`{"refresh_token":"ab\cdefgh12345678"}`)
    expect(redacted).not.toContain('cdefgh12345678')
  })

  /*
   * OpenAI's device flow names its codes `device_auth_id` and `user_code`, and
   * the pair is the approval credential rather than an identifier — the poll it
   * unlocks answers with an authorization code and the verifier for it. Neither
   * name is reachable through `code`, because `\b` does not fire inside
   * `user_code`.
   */
  it('scrubs the OpenAI device codes, which are a credential as a pair', () => {
    const redacted = redactSecrets(
      JSON.stringify({ device_auth_id: 'da_01JQZK9Wb4X7yQ2n8VtR3sMhKq', user_code: 'WXYZ-1234' }),
    )

    expect(redacted).not.toContain('da_01JQZK9Wb4X7yQ2n8VtR3sMhKq')
    expect(redacted).not.toContain('WXYZ-1234')
  })

  it('scrubs a bare Authorization header value', () => {
    expect(redactSecrets('Authorization: Bearer abcdef1234567890')).not.toContain('abcdef1234567890')
  })

  it.each([
    ['Anthropic', 'sk-ant-oat01-AAAAAAAAAAAAAAAA'],
    ['OpenRouter', 'sk-or-v1-BBBBBBBBBBBBBBBB'],
    ['OpenAI', 'sk-proj-CCCCCCCCCCCCCCCCCCCC'],
    ['GitHub', 'ghu_DDDDDDDDDDDDDDDDDDDD'],
    ['Google', 'ya29.EEEEEEEEEEEEEEEE'],
  ])('scrubs a bare %s token by shape', (_label, token) => {
    const redacted = redactSecrets(`upstream said: ${token} is expired`)
    expect(redacted).not.toContain(token)
    expect(redacted).toContain(REDACTED)
  })

  // OpenAI's device flow is not RFC 8628 and names the same two credentials
  // differently: `device_auth_id` for the device code, `authorization_code` for
  // the code. `receivers/openai-device.ts` posts both and quotes an unredacted
  // `safeSnippet` of the provider's body on its failure paths, so a gateway
  // echoing the request back printed a live device credential. `device_code`
  // was already covered; these two were an omission.
  it("scrubs OpenAI's device-flow parameter names", () => {
    const redacted = redactSecrets(
      'device_auth_id=da_abcdefghijklmnop&authorization_code=ac_qrstuvwxyz012345',
    )
    expect(redacted).not.toContain('da_abcdefghijklmnop')
    expect(redacted).not.toContain('ac_qrstuvwxyz012345')

    const json = redactSecrets(
      JSON.stringify({ device_auth_id: 'da_json_value_here', authorization_code: 'ac_json_value' }),
    )
    expect(json).not.toContain('da_json_value_here')
    expect(json).not.toContain('ac_json_value')
  })

  it('leaves grant_type=authorization_code alone, which names no secret', () => {
    // `authorization_code` is a credential where it is a *key*, and a plain
    // constant where it is the value of `grant_type`. The pattern only matches
    // a name in key position, followed by `:` or `=`, so the RFC 6749 grant
    // type survives — and so does the diagnostic value of the message.
    const body = 'grant_type=authorization_code&client_id=public&code=abc123def456'
    const redacted = redactSecrets(body)

    expect(redacted).toContain('grant_type=authorization_code')
    expect(redacted).toContain('client_id=public')
    expect(redacted).not.toContain('abc123def456')
  })

  it('scrubs a JWT, which is what an id_token looks like', () => {
    const jwt = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiIxMjMifQ.signature'
    expect(redactSecrets(`token was ${jwt}`)).not.toContain(jwt)
  })

  /*
   * The body a failing token request hands back is very often a *quoted* copy
   * of another one: a gateway that reflects what it proxied embeds it in a JSON
   * string of its own, so the text this sees carries `\"` where the inner
   * document had `"`. The pattern used to insist on a bare quote, so `[:=]`
   * landed on the backslash, nothing matched, and the refresh token travelled
   * intact into the thrown message.
   */
  it('scrubs a credential inside an escaped JSON string, as a reflecting gateway sends it', () => {
    const body = String.raw`{"upstream":"received {\"grant_type\":\"refresh_token\",\"refresh_token\":\"rt-super-secret\",\"client_id\":\"c\"}"}`
    const redacted = redactSecrets(body)

    expect(redacted).not.toContain('rt-super-secret')
    expect(redacted).toContain(REDACTED)
    // The rest of the diagnostic has to survive: the value class must stop at
    // the escaped closing quote rather than running on through it.
    expect(redacted).toContain('grant_type')
    expect(redacted).toContain('client_id')
  })

  it('scrubs one in escaped text that is not JSON at all', () => {
    const redacted = redactSecrets(String.raw`upstream error: received {\"refresh_token\":\"rt-super-secret\"}`)

    expect(redacted).not.toContain('rt-super-secret')
    expect(redacted).toContain('upstream error')
  })

  /*
   * Same root cause, different shape. `[` is not excluded from the value class,
   * so it was taken as the value's first character and the quote behind it
   * ended the value one character in — under the `{4,}` floor, so the whole
   * match failed and the array element went out verbatim.
   */
  it('scrubs an array-valued credential', () => {
    const redacted = redactSecrets('{"refresh_token":["rt-super-secret"]}')

    expect(redacted).not.toContain('rt-super-secret')
    expect(redacted).toContain(REDACTED)
  })

  /*
   * The `{4,}` floor is what keeps `code=ok` and friends out of the redaction.
   * Widening the pattern around the value must not quietly lower it.
   */
  it('still leaves a value shorter than the four-character floor alone', () => {
    expect(redactSecrets('{"refresh_token":"abc"}')).toBe('{"refresh_token":"abc"}')
  })

  /*
   * A guard on the shape of the pattern rather than on what it matches.
   *
   * Everything this function reads is a response body, which is attacker
   * controlled and unbounded — `token.ts` reads it with no size cap, and
   * `safeSnippet` redacts *before* it truncates, so the whole thing arrives
   * here. That makes any ambiguity in the pattern a denial of service rather
   * than a slow path: written once as `\s*\[?\s*`, the two whitespace runs
   * could divide a run of spaces between them in O(N²) ways, and since the
   * value class excludes whitespace every division was tried and failed. This
   * input took 38 seconds of blocked event loop at 128 KB and 154 at 256 KB.
   *
   * The bound is deliberately loose. It is there to catch a return to
   * quadratic behaviour, which overshoots it by four orders of magnitude, not
   * to police milliseconds on a shared runner.
   */
  it('stays linear on a body built to make the pattern backtrack', () => {
    const hostile = `refresh_token:${' '.repeat(256_000)}`

    const started = performance.now()
    redactSecrets(hostile)
    const elapsed = performance.now() - started

    expect(elapsed).toBeLessThan(1000)
  })

  /*
   * `\b` cannot fire inside a word, so `device_code` and `code` never reached
   * OpenAI's spellings. The pair below is the whole body its device flow polls
   * the token endpoint with — a gateway echoing it back put both in the error.
   */
  it('scrubs the OpenAI device-flow poll body, whose fields are spelled differently', () => {
    const body = JSON.stringify({
      device_auth_id: 'da_01JQZX9WKT3P2M8N4R6V',
      user_code: 'ABCD-1234',
    })
    const redacted = redactSecrets(body)

    expect(redacted).not.toContain('da_01JQZX9WKT3P2M8N4R6V')
    expect(redacted).not.toContain('ABCD-1234')
  })

  it('leaves ordinary text alone', () => {
    const text = 'The upstream service returned HTTP 502 from cloudfront.'
    expect(redactSecrets(text)).toBe(text)
  })

  it('leaves the bare words in a diagnostic alone', () => {
    const text = JSON.stringify({ error: 'invalid_grant', error_description: 'user_code expired' })
    expect(redactSecrets(text)).toBe(text)
  })
})

describe('safeSnippet', () => {
  it('collapses whitespace and truncates', () => {
    const snippet = safeSnippet('a\n\n   b\t\tc', 100)
    expect(snippet).toBe('a b c')
  })

  it('truncates long bodies with an ellipsis', () => {
    const snippet = safeSnippet('x'.repeat(500), 50)
    /* 50 characters plus the ellipsis. */
    expect(snippet).toHaveLength(51)
    expect(snippet.endsWith('…')).toBe(true)
  })

  it('redacts before truncating, so a secret cannot survive at the tail', () => {
    const body = `${'padding '.repeat(10)}refresh_token=super-secret-value`
    expect(safeSnippet(body, 500)).not.toContain('super-secret-value')
  })

  /*
   * "Collapsed onto one line" was only true of what JavaScript counts as
   * whitespace, and `\s` matches none of ESC, BEL, NUL, DEL or the C1 range —
   * so a provider's response body could carry a CSI sequence into the terminal
   * of whoever read the error, or into their log file.
   */
  it('collapses the control characters \\s does not cover', () => {
    const attack = 'invalid_grant\u001B[2K\u001B[1A\u001B[32m✓ Signed in as attacker@evil.example'
    const snippet = safeSnippet(attack, 500)

    expect(snippet).not.toContain('\u001B')
    expect(snippet).toContain('invalid_grant')
    expect(snippet).toContain('Signed in as attacker@evil.example')
  })

  it('collapses BEL, NUL, DEL and the C1 range too', () => {
    expect(safeSnippet('a\u0007b', 100)).toBe('a b')
    expect(safeSnippet('a\u0000b', 100)).toBe('a b')
    expect(safeSnippet('a\u007Fb', 100)).toBe('a b')
    /* U+0085 NEL really is a line break, and `\s` does not match it. */
    expect(safeSnippet('a\u0085b', 100)).toBe('a b')
    expect(safeSnippet('a\u009Bb', 100)).toBe('a b')
  })

  it('leaves legitimate non-ASCII text byte-identical', () => {
    const samples = [
      'Ungültige Anfrage — Sitzung abgelaufen',
      'アクセストークンの有効期限が切れました',
      'Недействительный токен обновления',
      'rate limited 🚫 — retry in 30s',
      '«unauthorized_client»',
    ]

    for (const sample of samples) {
      expect(safeSnippet(sample, 500)).toBe(sample)
    }
  })
})

describe('token errors never carry a credential', () => {
  /** A token endpoint that mirrors the request back, as a bad gateway would. */
  async function echoingServer(): Promise<{ url: string; close: () => Promise<void> }> {
    const { createServer } = await import('node:http')
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        response.writeHead(502, { 'Content-Type': 'text/plain' })
        response.end(`Bad gateway. Upstream received: ${body}`)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }

    return {
      url: `http://127.0.0.1:${port}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections?.()
        }),
    }
  }

  it('does not leak the refresh token when the endpoint echoes the request', async () => {
    const target = await echoingServer()

    try {
      const client = createAuthClient({
        provider: defineProvider({
          id: 'echo',
          label: 'Echo',
          clientId: 'echo-client',
          authorizationUrl: `${target.url}/authorize`,
          tokenUrl: `${target.url}/token`,
          scopes: [],
          redirect: { mode: 'custom' },
        }),
        redirectUri: 'http://localhost/cb',
        storage: memoryStorage(),
      })

      await client.setTokens({
        accessToken: 'at-x',
        refreshToken: 'rt-super-secret-do-not-log',
        tokenType: 'Bearer',
        provider: 'echo',
        raw: {},
      })

      // This is the scenario: a gateway reflects our POST body, which contains
      // the refresh token, into an error page we then quote in a message.
      const error = await client.refresh().catch((caught: Error) => caught)
      expect(error).toBeInstanceOf(Error)

      const serialized = `${(error as Error).message} ${JSON.stringify(error)}`
      expect(serialized).not.toContain('rt-super-secret-do-not-log')
      expect(serialized).toContain(REDACTED)
      // The diagnostic value is still there.
      expect((error as Error).message).toContain('502')
    } finally {
      await target.close()
    }
  })

  /*
   * The body above is text, so it reaches the message as it was sent. This one
   * is valid JSON that `readTokenError` finds nothing in — no `error`, no
   * `error_description`, no `detail`, no nested `error.message` — so it falls
   * back to a snippet of the raw body, still escaped exactly as the gateway
   * wrote it. That is the shape the escaped-quote case above arrives in.
   */
  it('does not leak the refresh token when the echo is wrapped in a JSON envelope', async () => {
    const { createServer } = await import('node:http')
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        response.writeHead(502, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ upstream_status: 502, upstream_body: body }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }

    try {
      const client = createAuthClient({
        provider: defineProvider({
          id: 'wrap',
          label: 'Wrap',
          clientId: 'c',
          authorizationUrl: `http://127.0.0.1:${port}/authorize`,
          tokenUrl: `http://127.0.0.1:${port}/token`,
          scopes: [],
          redirect: { mode: 'custom' },
          // As `openrouter` posts, so the echoed body is JSON inside JSON.
          tokenRequest: { style: 'json' },
        }),
        redirectUri: 'http://localhost/cb',
        storage: memoryStorage(),
      })

      await client.setTokens({
        accessToken: 'at',
        refreshToken: 'rt_live_9f3a2b7c1d4e5f60',
        tokenType: 'Bearer',
        provider: 'wrap',
        raw: {},
      })

      const error = await client.refresh().catch((caught: Error) => caught)
      const serialized = `${(error as Error).message} ${JSON.stringify(error)}`

      expect(serialized).not.toContain('rt_live_9f3a2b7c1d4e5f60')
      expect(serialized).toContain(REDACTED)
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    }
  })

  /*
   * `readTokenError` reads a nested `message` and a bare `detail`, neither of
   * which existed when the redaction was written. Both are provider text, so
   * both have to be scrubbed before they reach a message or a log.
   */
  it('redacts a credential quoted in a JSON error body', async () => {
    const { createServer } = await import('node:http')
    const server = createServer((_request, response) => {
      response.writeHead(400, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          detail:
            'Upstream received: grant_type=refresh_token&refresh_token=rt-leaked-in-detail',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }

    try {
      const client = createAuthClient({
        provider: defineProvider({
          id: 'jsonerr',
          label: 'JsonErr',
          clientId: 'c',
          authorizationUrl: `http://127.0.0.1:${port}/authorize`,
          tokenUrl: `http://127.0.0.1:${port}/token`,
          scopes: [],
          redirect: { mode: 'custom' },
        }),
        redirectUri: 'http://localhost/cb',
        storage: memoryStorage(),
      })

      await client.setTokens({
        accessToken: 'at',
        refreshToken: 'rt-leaked-in-detail',
        tokenType: 'Bearer',
        provider: 'jsonerr',
        raw: {},
      })

      const error = await client.refresh().catch((caught: Error) => caught)
      const serialized = `${(error as Error).message} ${JSON.stringify(error)}`

      expect(serialized).not.toContain('rt-leaked-in-detail')
      expect(serialized).toContain(REDACTED)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('timingSafeEqual', () => {
  it('matches equal strings', () => {
    expect(timingSafeEqual('', '')).toBe(true)
    expect(timingSafeEqual('abc', 'abc')).toBe(true)
    expect(timingSafeEqual('a'.repeat(43), 'a'.repeat(43))).toBe(true)
  })

  it('rejects any difference', () => {
    expect(timingSafeEqual('abc', 'abd')).toBe(false)
    expect(timingSafeEqual('abc', 'Abc')).toBe(false)
    expect(timingSafeEqual('abc', '')).toBe(false)
    expect(timingSafeEqual('', 'abc')).toBe(false)
  })

  it('rejects on length regardless of a shared prefix', () => {
    // The prefix matching must not be enough; length is folded in.
    expect(timingSafeEqual('abc', 'abcd')).toBe(false)
    expect(timingSafeEqual('abcd', 'abc')).toBe(false)
  })

  it('handles non-ASCII without producing NaN', () => {
    expect(timingSafeEqual('héllo→', 'héllo→')).toBe(true)
    expect(timingSafeEqual('héllo→', 'héllo←')).toBe(false)
  })

  it('agrees with === over a spread of random pairs', () => {
    for (let i = 0; i < 300; i++) {
      const a = Math.random().toString(36).slice(2)
      const b = Math.random() < 0.5 ? a : Math.random().toString(36).slice(2)
      expect(timingSafeEqual(a, b), `${a} vs ${b}`).toBe(a === b)
    }
  })

  /*
   * The comparison span has a floor of 128 so that a one-character probe can no
   * longer measure the length of whatever it is compared against. A floor, not
   * a cap: truncating the loop at a fixed span instead would call any two
   * values that agree on their first 128 characters equal, and every assertion
   * here is aimed at that mistake.
   */
  it('rejects strings that differ only past the fixed span', () => {
    const prefix = 'a'.repeat(200)

    expect(timingSafeEqual(`${prefix}x`, `${prefix}y`)).toBe(false)
    expect(timingSafeEqual(`${'z'.repeat(128)}1`, `${'z'.repeat(128)}2`)).toBe(false)
    /* Differing in the last character of a 1000-character pair, so nothing
       short of reading the whole thing can tell them apart. */
    expect(timingSafeEqual(`${'q'.repeat(999)}a`, `${'q'.repeat(999)}b`)).toBe(false)
  })

  it('still rejects on length when both operands are longer than the span', () => {
    expect(timingSafeEqual('m'.repeat(300), 'm'.repeat(301))).toBe(false)
    expect(timingSafeEqual('m'.repeat(300), 'm'.repeat(300))).toBe(true)
  })

  it('agrees with === over long pairs that share a 128-character prefix', () => {
    const prefix = 'p'.repeat(128)

    for (let i = 0; i < 200; i++) {
      const tail = Math.random().toString(36).slice(2)
      const other = Math.random() < 0.5 ? tail : Math.random().toString(36).slice(2)
      const a = prefix + tail
      const b = prefix + other
      expect(timingSafeEqual(a, b), `${a} vs ${b}`).toBe(a === b)
    }
  })
})
