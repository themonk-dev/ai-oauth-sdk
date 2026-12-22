---
'@ai-oauth-sdk/node': minor
'@ai-oauth-sdk/cli': minor
---

Harden the loopback server, the credential file and the CLI.

- The loopback server binds the address it advertises, survives malformed requests, refuses callbacks that arrive before the login page is opened, and works with IPv6 hosts.
- Over SSH or without a display, `defaultReceiver()` accepts either the redirect or a pasted URL. A mistyped paste asks again.
- Writes to one credential file are serialised within a process. A file that will not parse is moved aside instead of being overwritten, and a failed write leaves no temp file.
- An empty `dir` or `AI_OAUTH_SDK_HOME` counts as unset.
- `logout --revoke --json` reports `revoked: true` only when the provider accepted it, and adds `revocation` and `revocationError`.
- Commands refuse endpoint flags that differ from the ones a custom provider signed in with. Each `--account` keeps its own endpoints.
- Unknown single-letter flags and unknown commands are refused, and terminal control characters are stripped from provider text.
- Prompts print to stderr, so stdout holds only the command's output.
