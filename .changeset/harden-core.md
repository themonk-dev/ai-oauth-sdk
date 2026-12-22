---
'@ai-oauth-sdk/core': minor
---

Harden sign-in, refresh and sign-out.

- `logout()` returns what the revocation did (`revoked`, `failed`, `unsupported`, `nothing-to-revoke` or `not-requested`). It also cancels a refresh or login still in flight, clears credentials stored under an old provider id, and revokes the access token when there is no refresh token.
- A refresh no longer restores a session that another process signed out of. If a refresh fails because another process already rotated the token, the newer stored token is used.
- Token, refresh, revocation and device-flow requests refuse redirects, so the secrets in their body are never replayed to another host.
- A `400` from a revocation endpoint counts as revoked only when the token was already invalid.
- Logins that time out, are aborted or fail the `state` check delete their pending record and PKCE verifier.
- A provider that sends no `state` gets a deadline of ten minutes by default. A denial from one ends as `timeout`.
- One authorization code is exchanged once per process, even across separate clients.
- PKCE stays on for plain descriptors and `undefined` overrides. An empty `scopes` list no longer drops the provider's scopes.
- Discovery refuses endpoints with control characters, keeps a pinned `deviceAuthorizationUrl` and ignores a malformed `scopes_supported`.
- `expires_in` sent as a string is read, and a malformed or empty token field no longer replaces a good one.
- Azure no longer reports a revocation, because Entra has no revocation endpoint.
- More credentials are redacted from error messages.
- New exports: `reservedProviderIds` and the `LogoutResult` type. `manualReceiver()` takes a `retry` option.
