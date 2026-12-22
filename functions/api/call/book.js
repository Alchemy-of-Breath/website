// POST /api/call/book — books the facilitator call chosen inside /facilitator-application/, or with
// cal 'discovery' the discovery call chosen on /book-a-conversation/.
// Body: { first_name, last_name, email, phone, phone_typed, start (ISO), timezone, source, cal, website (honeypot, empty) }
// Creates/updates the GHL contact, then the appointment on the round-robin calendar (GHL assigns the
// host, makes the Zoom link and sends its usual confirmation). Answers:
//   200 { ok, start, end, minutes, meetingUrl, host, key }   booked (meetingUrl '' if GHL hasn't made it
//                                    yet; host { name, photo } or null; key lets the page move the call:
//                                    /api/call/reschedule)
//   409 { code: 'slot_taken' }       the time is no longer free: the page reloads the times
//   422 { fields }                   details to fix
//   502 { code: 'unsure', error }    GHL didn't answer in time and the call may be booked: no second try
//   502/503 { code }                 GHL unreachable or not set up: the page falls back to the booking page
import {
  json, preflight, guardPost, readBody, clientIp, ipHash, rateLimited, str, validEmail, nameError,
  normalizePhone, phoneError,
} from '../../../booking-lib/core.js';
import {
  callsEnabled, freeSlots, upsertContact, createAppointment, callDetails, findAppointment,
  noAnswer, moveKey, calendarKey, CALL_MINUTES, UNSURE,
} from '../../../booking-lib/ghl-calls.js';

export const onRequestOptions = ({ request, env }) => preflight(request, env);

const SOURCES = ['facilitator-application', 'facilitator-application-coaches', 'book-a-conversation'];
const validZone = z => { try { return !!z && !!new Intl.DateTimeFormat('en', { timeZone: z }).format(0); } catch { return false; } };

export async function onRequestPost({ request, env }) {
  const send = (d, s = 200) => json(request, d, s, env);
  const bad = guardPost(request, env);
  if (bad) return bad;
  if (!callsEnabled(env)) return send({ ok: false, code: 'not_configured' }, 503);
  const body = await readBody(request);
  if (!body) return send({ ok: false, error: 'Invalid request.' }, 400);
  if (str(body.website, 200)) return send({ ok: false, error: 'Invalid request.' }, 400); // honeypot

  const iph = await ipHash(env, clientIp(request));
  if (iph && rateLimited('call-book:' + iph, 6, 10 * 60 * 1000)) {
    return send({ ok: false, code: 'too_many', error: 'Too many attempts. Please try again in a few minutes.' }, 429);
  }

  const first = str(body.first_name, 60), last = str(body.last_name, 60);
  const email = str(body.email, 120).toLowerCase();
  const fields = {};
  if (nameError(first)) fields.first_name = nameError(first);
  if (last && nameError(last)) fields.last_name = nameError(last);
  if (!validEmail(email)) fields.email = 'Please add a valid email address.';
  const start = Date.parse(str(body.start, 40));
  if (!Number.isFinite(start)) fields.start = 'Please choose a time.';
  if (Object.keys(fields).length) return send({ ok: false, error: 'Please check your details.', fields }, 422);
  if (rateLimited('call-book-email:' + email, 3, 24 * 3600 * 1000)) {
    return send({ ok: false, code: 'too_many', error: 'You have already booked a call today. Check your email for the details.' }, 429);
  }

  // Only a time that is free right now (fresh from GHL, not the one-minute cache).
  const cal = calendarKey(body.cal);
  const free = await freeSlots(env, { fresh: true, cal });
  if (!free.ok) return send({ ok: false, code: 'unavailable' }, 502);
  if (!free.slots.includes(start)) return send({ ok: false, code: 'slot_taken', error: 'That time has just been taken. Please choose another.' }, 409);

  const phone = normalizePhone(body.phone);
  const timezone = validZone(str(body.timezone, 64)) ? str(body.timezone, 64) : '';
  const source = SOURCES.includes(body.source) ? body.source : SOURCES[0];
  const contactId = await upsertContact(env, { first, last, email, phone: phoneError(phone) ? '' : phone, phoneTyped: str(body.phone_typed, 120), timezone, source });
  if (!contactId) return send({ ok: false, code: 'unavailable', step: 'contact' }, 502);

  const res = await createAppointment(env, { contactId, start, name: `${first} ${last}`.trim(), cal });
  let appt = res.ok && res.data && res.data.id ? res.data : null;
  if (!appt && noAnswer(res)) { // it may be booked all the same: look before telling anyone it isn't
    appt = await findAppointment(env, { contactId, start, cal });
    if (appt === undefined) return send(UNSURE, 502);
  }
  if (appt) {
    const { meetingUrl, host } = await callDetails(env, appt, appt.id);
    return send({
      ok: true, start: new Date(start).toISOString(), end: new Date(start + CALL_MINUTES * 60000).toISOString(),
      minutes: CALL_MINUTES, meetingUrl, host,
      key: await moveKey(env, { id: appt.id, contactId, start, name: `${first} ${last}`.trim(), cal }),
    });
  }
  // GHL refuses a time it no longer has free with a 4xx; anything else is an outage or a setup problem.
  if ([400, 409, 422].includes(res.status)) return send({ ok: false, code: 'slot_taken', error: 'That time has just been taken. Please choose another.' }, 409);
  return send({ ok: false, code: 'unavailable', step: 'appointment', status: res.status }, 502);
}
