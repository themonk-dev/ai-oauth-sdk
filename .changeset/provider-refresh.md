---
'@ai-oauth-sdk/core': minor
'@ai-oauth-sdk/node': minor
'@ai-oauth-sdk/browser': minor
'@ai-oauth-sdk/cli': minor
'@ai-oauth-sdk/react': minor
'@ai-oauth-sdk/vue': minor
'@ai-oauth-sdk/svelte': minor
'@ai-oauth-sdk/solid': minor
'@ai-oauth-sdk/react-native': minor
'ai-oauth-sdk': minor
---

Add the `chatgpt` provider, OpenAI's own Sign in with ChatGPT for open-source tools, and bring every other provider up to date.

- `chatgpt` signs in under your app's name (`appName`) and calls the public `api.openai.com/v1` on the user's plan. It needs no client id: OpenAI issues one on the first sign-in, and the client keeps it for refresh, revocation and later sign-ins. The `id_token` is verified before anything is stored. `fetchChatgptModels(client)` lists the models the plan includes.
- `provider.access` says where each provider stands on third-party use: `official`, `unofficial`, `restricted` or `discontinued`, with a note, a source and the date it was read. The CLI prints the note on login.
- `xai` now asks for `grok-cli:access`, like every current client that uses a SuperGrok or X Premium plan. **Users signed in to Grok have to sign in again**, because a refresh cannot add a scope.
- `openai` reports Codex 0.179.0 instead of 0.142.5, so newer models are no longer filtered out of the list.
- `github-copilot` sends current editor headers.
- `gemini` and `qwen` say that they no longer work for personal accounts. Google ended Gemini CLI sign-in for free, AI Pro and AI Ultra accounts on 18 June 2026, and Alibaba ended Qwen sign-in on 15 April 2026.
