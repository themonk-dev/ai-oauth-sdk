// Cloudflare Web Analytics, set up once for every site: the token sits in the account's
// Secrets Store (secret CF_BEACON_TOKEN), not in the code. Pages load /api/beacon.js,
// which adds Cloudflare's cookieless beacon with that token, or does nothing when no
// token is set. "spa" counts page changes inside the app too.

type Secret = { get(): Promise<string> }

const BEACON = 'https://static.cloudflareinsights.com/beacon.min.js'
let token: Promise<string> | undefined

// read once per Worker instance; a failed read (secret missing) is tried again next time
const readToken = (secret: Secret | undefined): Promise<string> => {
  if (!secret) return Promise.resolve('')
  token ??= secret.get().catch(() => {
    token = undefined
    return ''
  })
  return token
}

export const beaconScript = async (secret: Secret | undefined): Promise<Response> => {
  const value = await readToken(secret)
  const config = JSON.stringify({ token: value, spa: true })
  const body = value
    ? `(()=>{const s=document.createElement("script");s.defer=true;s.src=${JSON.stringify(BEACON)};s.setAttribute("data-cf-beacon",${JSON.stringify(config)});document.head.appendChild(s)})();\n`
    : '/* analytics off */\n'
  return new Response(body, {
    headers: {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
