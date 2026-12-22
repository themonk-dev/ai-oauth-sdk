---
'@ai-oauth-sdk/browser': minor
'@ai-oauth-sdk/react-native': minor
---

Match every callback to the login that started it.

- Popup messages and Expo auth session results are checked against `state`, and a failure that cannot be matched no longer ends a login.
- Popups open under a random window name. `pollForClose: false` turns off the closed-popup check for pages that sever the opener.
- The storage adapters refuse on Cloudflare Workers and on servers that have a global `localStorage`, instead of sharing one user's tokens with another.
- The Expo sign-in sheet closes when a login times out.
- The recommended login flow on a plain `http` page is now pasting the code, with a hint to serve the page over `https`.
