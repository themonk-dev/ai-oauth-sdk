import { defineProvider } from './define.js'

/**
 * Qwen (Alibaba) — device flow, as used by qwen-code.
 *
 * Device-only in practice: the authorization endpoint is not registered for
 * third-party redirects. Use `client.deviceLogin()`.
 *
 * **Discontinued.** Alibaba switched the Qwen OAuth tier off on 15 April 2026 and
 * qwen-code itself now tells users to move to an API key or the Coding Plan. The
 * descriptor stays so existing imports keep compiling. Do not offer it.
 */
export const qwen = defineProvider({
  id: 'qwen',
  label: 'Qwen (Alibaba)',
  authorizationUrl: 'https://chat.qwen.ai/api/v1/oauth2/device/code',
  tokenUrl: 'https://chat.qwen.ai/api/v1/oauth2/token',
  deviceAuthorizationUrl: 'https://chat.qwen.ai/api/v1/oauth2/device/code',
  apiBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  scopes: ['openid', 'profile', 'email', 'model.completion'],
  redirect: { mode: 'custom' },
  tokenRequest: { style: 'form', includeClientIdInBody: true },
  experimental: true,
  access: {
    status: 'discontinued',
    note:
      'Alibaba ended Qwen sign-in on 15 April 2026. Use a Model Studio API key or the Qwen ' +
      'Coding Plan.',
    source: 'https://github.com/QwenLM/qwen-code',
    checkedAt: '2026-12-22',
  },
  note:
    'Supply a clientId — publicClientIds.qwen is the one qwen-code uses. Qwen ' +
    'supports the device flow only, so use client.deviceLogin(). Alibaba ' +
    'discontinued this sign-in on 15 April 2026.',
})
