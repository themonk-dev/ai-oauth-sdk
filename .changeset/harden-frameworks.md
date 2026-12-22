---
'@ai-oauth-sdk/react': minor
'@ai-oauth-sdk/vue': minor
'@ai-oauth-sdk/svelte': minor
'@ai-oauth-sdk/solid': minor
---

Keep the client in step with its options.

- `useAuth()` in React rebuilds the client when the provider endpoints, extra auth params, state TTL or expiry skew change.
- React takes a `storageKey` for storage scoped per signed-in user, and warns in development when `storage` changes without one.
- `logout()` returns the revocation result, and a login that was replaced by a newer one no longer writes its state.
