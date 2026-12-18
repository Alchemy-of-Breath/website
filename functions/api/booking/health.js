// GET /api/booking/health — which pieces are configured (never reveals the values).
// GET /api/booking/health?check=calls — also asks GHL which scopes GHL_API_TOKEN has (creates nothing).
import { json, preflight, listPrograms, keyMode, publishableStatus, turnstileSiteKey, turnstileStatus, remindEnabled, clientIp, ipHash, rateLimited } from '../../../booking-lib/core.js';
import { uplistingStatus } from '../../../booking-lib/uplisting.js';
import { callsEnabled, callScopes } from '../../../booking-lib/ghl-calls.js';
export const onRequestOptions = ({ request, env }) => preflight(request, env);
export async function onRequestGet({ request, env }) {
  if (new URL(request.url).searchParams.get('check') === 'calls') {
    if (!callsEnabled(env)) return json(request, { ok: false, calls: false }, 503, env);
    if (rateLimited('scopes:' + await ipHash(env, clientIp(request)), 5, 60 * 1000)) return json(request, { ok: false, code: 'too_many' }, 429, env);
    return json(request, { ok: true, calls: true, scopes: await callScopes(env) }, 200, env);
  }
  const mode = keyMode(env);
  return json(request, {
    ok: true,
    stripe: mode === 'none' ? 'not connected (demo mode)' : mode,
    publishable: publishableStatus(env), // test | live | missing | mismatch (wrong mode for the secret key)
    webhook: !!env.STRIPE_WEBHOOK_SECRET, admin: !!(env.ADMIN_TOKEN && env.ADMIN_TOKEN.length >= 16), ghl: !!env.GHL_WEBHOOK_URL,
    turnstile: !!turnstileSiteKey(env),
    turnstile_status: turnstileStatus(env), // on | off | misconfigured (only one of TURNSTILE_SITE_KEY / TURNSTILE_SECRET set)
    remind: remindEnabled(env),
    uplisting: uplistingStatus(env), // off | on | no_webhook_secret (UPLISTING_API_KEY set, UPLISTING_WEBHOOK_SECRET missing or under 16 characters)
    calls: callsEnabled(env), // GHL_API_TOKEN set: the facilitator application books its call in the page (/api/call/*)
    programs: listPrograms().map(p => p.id),
  }, 200, env);
}
