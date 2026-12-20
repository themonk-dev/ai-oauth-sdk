// The docs are static files. This Worker only answers /api/beacon.js (see beacon.ts);
// every other request goes straight to the files without running it.
import { beaconScript } from './beacon'

type Env = {
  ASSETS: { fetch(request: Request): Promise<Response> }
  CF_BEACON_TOKEN?: { get(): Promise<string> }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname === '/api/beacon.js') return beaconScript(env.CF_BEACON_TOKEN)
    return env.ASSETS.fetch(request)
  },
}
