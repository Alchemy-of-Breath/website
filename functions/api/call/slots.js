// GET /api/call/slots — open start times for the facilitator call (UTC ISO strings, ascending);
// ?cal=discovery for the discovery call of /book-a-conversation/. The page groups them by day in the visitor's own time zone. 503 not_configured without GHL_API_TOKEN.
import { json, preflight, clientIp, ipHash, rateLimited } from '../../../booking-lib/core.js';
import { callsEnabled, freeSlots, calendarKey, CALL_MINUTES } from '../../../booking-lib/ghl-calls.js';

export const onRequestOptions = ({ request, env }) => preflight(request, env);

export async function onRequestGet({ request, env }) {
  const send = (d, s = 200) => json(request, d, s, env);
  if (!callsEnabled(env)) return send({ ok: false, code: 'not_configured' }, 503);
  const iph = await ipHash(env, clientIp(request));
  if (iph && rateLimited('call-slots:' + iph, 40, 10 * 60 * 1000)) {
    return send({ ok: false, code: 'too_many', error: 'Too many requests. Please try again in a few minutes.' }, 429);
  }
  const r = await freeSlots(env, { cal: calendarKey(new URL(request.url).searchParams.get('cal')) });
  if (!r.ok) return send({ ok: false, code: 'unavailable' }, 502);
  return send({ ok: true, minutes: CALL_MINUTES, slots: r.slots.map(t => new Date(t).toISOString()) });
}
