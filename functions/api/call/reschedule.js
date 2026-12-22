// POST /api/call/reschedule — moves a call booked inside /facilitator-application/ (or /book-a-conversation/:
// the key names its calendar) to a new time
// ("Wrong time? Reschedule" on the booked screen). Body: { key, start (ISO) }
// The key comes from /api/call/book (or an earlier move). It is signed, so only calls booked through
// the page can be moved here, and only until they start. GHL keeps the host and sends its reschedule
// notice. If GHL refuses because that host is not free at the new time, the call is booked again (the
// round robin picks a free host) and the old one is cancelled without a notice.
//   200 { ok, start, end, minutes, meetingUrl, host, key }   moved (key: for moving it again)
//   409 { code: 'slot_taken' }        the time is no longer free: the page reloads the times
//   409 { code: 'started' }           the call has already started
//   400 { code: 'invalid' }           not a key this server made
//   429 { code: 'too_many' }          too many moves
//   502 { code: 'unsure', error }     GHL didn't answer in time and the call may be moved
//   502/503 { code }                  GHL unreachable or not set up: the page points to the confirmation email
import {
  json, preflight, guardPost, readBody, clientIp, ipHash, rateLimited, str,
} from '../../../booking-lib/core.js';
import {
  callsEnabled, freeSlots, createAppointment, moveAppointment, cancelAppointment, readMoveKey, moveKey,
  readAppointment, callDetails, findAppointment, noAnswer, CALL_MINUTES, UNSURE,
} from '../../../booking-lib/ghl-calls.js';

export const onRequestOptions = ({ request, env }) => preflight(request, env);

const TAKEN = { ok: false, code: 'slot_taken', error: 'That time has just been taken. Please choose another.' };
const UNSURE_MOVE = { ...UNSURE, error: 'Our calendar is slow to answer, so your call may already be moved. Check your email for the new time before you try again.' };
const refused = status => [400, 409, 422].includes(status); // GHL's answer for a time it can't give

export async function onRequestPost({ request, env }) {
  const send = (d, s = 200) => json(request, d, s, env);
  const bad = guardPost(request, env);
  if (bad) return bad;
  if (!callsEnabled(env)) return send({ ok: false, code: 'not_configured' }, 503);
  const body = await readBody(request);
  if (!body) return send({ ok: false, error: 'Invalid request.' }, 400);

  const iph = await ipHash(env, clientIp(request));
  if (iph && rateLimited('call-move:' + iph, 6, 10 * 60 * 1000)) {
    return send({ ok: false, code: 'too_many', error: 'Too many attempts. Please try again in a few minutes.' }, 429);
  }

  const call = await readMoveKey(env, typeof body.key === 'string' ? body.key : '');
  if (!call) return send({ ok: false, code: 'invalid', error: 'This call can’t be changed here.' }, 400);
  if (call.start <= Date.now()) return send({ ok: false, code: 'started', error: 'This call has already started.' }, 409);
  const start = Date.parse(str(body.start, 40));
  if (!Number.isFinite(start)) return send({ ok: false, error: 'Please choose a time.', fields: { start: 'Please choose a time.' } }, 422);
  if (start === call.start) return send({ ok: false, code: 'same', error: 'That is already your call time.' }, 422);

  // Only a time that is free right now (fresh from GHL, not the one-minute cache).
  const free = await freeSlots(env, { fresh: true, cal: call.cal });
  if (!free.ok) return send({ ok: false, code: 'unavailable' }, 502);
  if (!free.slots.includes(start)) return send(TAKEN, 409);
  // At most three moves of one call a day (a taken time doesn't count).
  if (rateLimited('call-move-id:' + call.id, 3, 24 * 3600 * 1000)) {
    return send({ ok: false, code: 'too_many', error: 'This call has been moved a few times today. Use the reschedule link in your confirmation email.' }, 429);
  }

  let id = call.id;
  let res = await moveAppointment(env, id, start);
  let appt = res.ok ? (res.data && (res.data.appointment || res.data)) || {} : null;
  if (!appt && noAnswer(res)) { // it may have moved all the same
    const now = await readAppointment(env, id);
    if (!now) return send(UNSURE_MOVE, 502);
    if (Date.parse(now.startTime) !== start) return send({ ok: false, code: 'unavailable' }, 502);
    appt = now;
  }
  if (!appt) {
    if (!refused(res.status)) return send({ ok: false, code: 'unavailable' }, 502);
    // The host isn't free then, though someone else is: book the new time, then cancel the old call.
    res = await createAppointment(env, { contactId: call.contactId, start, name: call.name, cal: call.cal });
    appt = res.ok && res.data && res.data.id ? res.data : null;
    if (!appt && noAnswer(res)) {
      appt = await findAppointment(env, { contactId: call.contactId, start, cal: call.cal });
      if (appt === undefined) return send(UNSURE_MOVE, 502);
    }
    if (!appt) return refused(res.status) ? send(TAKEN, 409) : send({ ok: false, code: 'unavailable' }, 502);
    id = appt.id;
    await cancelAppointment(env, call.id); // logged if it fails; the new call stands either way
  }
  const { meetingUrl, host } = await callDetails(env, appt, id);
  return send({
    ok: true, start: new Date(start).toISOString(), end: new Date(start + CALL_MINUTES * 60000).toISOString(),
    minutes: CALL_MINUTES, meetingUrl, host,
    key: await moveKey(env, { id, contactId: call.contactId, start, name: call.name, cal: call.cal }),
  });
}
