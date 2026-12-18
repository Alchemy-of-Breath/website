// GoHighLevel calendar API for the call booked inside the facilitator application
// (/facilitator-application/ → /api/call/slots, /api/call/book and /api/call/reschedule).
//
// Needs one Cloudflare Pages secret: GHL_API_TOKEN, a Private Integration token of the Alchemy of
// Breath sub-account (GHL: Settings → Private Integrations) with the scopes
//   calendars.readonly · calendars/events.write · contacts.write
// and, optionally, calendars/events.readonly: if GHL adds the Zoom link a moment after the booking
// rather than in its reply, that scope lets /api/call/book read it back so the page can show it.
// Without it both endpoints answer 503 not_configured and the page sends people to the
// speak-with-a-graduate booking page instead, as before.
//
// The calendar is "Your free Facilitator Training call (30 to 45 min)" (round robin, Zoom). GHL picks
// the host and makes the Zoom link, exactly as for a booking made on its own widget.
import { logError, timeoutSignal, timingSafeEqual } from './core.js';

export const GHL_API = 'https://services.leadconnectorhq.com';
export const GHL_VERSION = 'v3';
export const LOCATION_ID = '5lz2Wm44CNDwLSZWgAPf';
export const CALL_CALENDAR_ID = 'dgEobqDTFs9zKBhq7G6j';
export const CALL_MINUTES = 45;
const LOOKAHEAD_DAYS = 7; // the calendar itself only opens 4 days ahead; GHL leaves the rest out

export const callsEnabled = env => !!(env && typeof env.GHL_API_TOKEN === 'string' && env.GHL_API_TOKEN.length >= 20);
export const calendarId = env => (env && env.GHL_CALL_CALENDAR_ID) || CALL_CALENDAR_ID;

/* One GHL request. Resolves { ok, status, data }; never throws. */
export async function ghl(env, method, path, { query, body } = {}) {
  const u = new URL(GHL_API + path);
  if (query) Object.keys(query).forEach(k => { if (query[k] != null) u.searchParams.set(k, String(query[k])); });
  let r;
  try {
    r = await fetch(u, {
      method,
      headers: {
        Authorization: 'Bearer ' + env.GHL_API_TOKEN, Version: GHL_VERSION, Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: timeoutSignal(8000),
    });
  } catch (e) {
    return { ok: false, status: 0, data: null };
  }
  const data = await r.json().catch(() => null);
  return { ok: r.ok, status: r.status, data };
}

/* Free start times (epoch ms, ascending) from now on. Cached for a minute per isolate unless fresh. */
let cache = null; // { at, slots }
export async function freeSlots(env, { fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && cache && now - cache.at < 60 * 1000) return { ok: true, slots: cache.slots.filter(t => t > now) };
  const res = await ghl(env, 'GET', `/calendars/${encodeURIComponent(calendarId(env))}/free-slots`, {
    query: { startDate: now, endDate: now + LOOKAHEAD_DAYS * 864e5, timezone: 'UTC' },
  });
  if (!res.ok || !res.data || typeof res.data !== 'object') {
    logError('call.slots.ghl', { status: res.status, type: 'ghl_error' });
    return { ok: false, status: res.status };
  }
  const slots = [];
  Object.keys(res.data).forEach(day => {
    const d = res.data[day];
    if (!d || !Array.isArray(d.slots)) return; // skips traceId and anything else that isn't a day
    d.slots.forEach(s => { const t = Date.parse(s); if (Number.isFinite(t) && t > now) slots.push(t); });
  });
  const list = Array.from(new Set(slots)).sort((a, b) => a - b).slice(0, 400);
  cache = { at: now, slots: list };
  return { ok: true, slots: list };
}

/* Create or update the contact by email/phone (follows the location's duplicate-contact setting). */
export async function upsertContact(env, c) {
  const body = {
    locationId: LOCATION_ID, firstName: c.first, lastName: c.last, name: `${c.first} ${c.last}`.trim(),
    email: c.email, source: c.source,
  };
  if (c.phone) body.phone = c.phone;
  if (c.timezone) body.timezone = c.timezone;
  const res = await ghl(env, 'POST', '/contacts/upsert', { body });
  const id = res.data && res.data.contact && res.data.contact.id;
  if (!res.ok || !id) { logError('call.contact.ghl', { status: res.status, type: 'ghl_error' }); return null; }
  return id;
}

/* The appointment's Zoom join link: GHL keeps it in `address`. Anything else is ignored. */
export const zoomUrl = a => (typeof a === 'string' && /^https:\/\/([a-z0-9-]+\.)*zoom\.us\/[^\s"'<>]+$/i.test(a) ? a : '');

/* Read the Zoom link of a just-booked appointment, for when GHL's booking reply didn't carry it yet. */
export async function meetingUrlOf(env, appointmentId) {
  if (!appointmentId) return '';
  await new Promise(r => setTimeout(r, 1500));
  const res = await ghl(env, 'GET', `/calendars/events/appointments/${encodeURIComponent(appointmentId)}`);
  const appt = res.data && (res.data.appointment || res.data.event || res.data);
  const url = res.ok && appt ? zoomUrl(appt.address) : '';
  if (!url) logError('call.zoom.ghl', { status: res.status, type: res.ok ? 'no_link' : 'ghl_error' });
  return url;
}

/* Book the call. No host is named, so the round robin assigns one and its Zoom link is used. */
export async function createAppointment(env, { contactId, start, name }) {
  const res = await ghl(env, 'POST', '/calendars/events/appointments', {
    body: {
      calendarId: calendarId(env), locationId: LOCATION_ID, contactId,
      startTime: new Date(start).toISOString(), endTime: new Date(start + CALL_MINUTES * 60000).toISOString(),
      title: `Alchemy of Breath & ${name}`.trim(), appointmentStatus: 'confirmed', toNotify: true,
    },
  });
  if (!res.ok || !res.data || !res.data.id) logError('call.book.ghl', { status: res.status, type: 'ghl_error' });
  return res;
}

/* Which of the token's scopes really work. Every request names a record that doesn't exist, so nothing can
   be created or changed: GHL answers 401/403 when the scope is missing and another 4xx when it is there. */
export async function callScopes(env) {
  const none = 'scope-check-000000000';
  const word = r => (r.status === 401 || r.status === 403 ? 'missing' : r.status >= 400 && r.status < 500 ? 'ok' : 'unknown') + ' (' + r.status + ')';
  const [contacts, write, read] = await Promise.all([
    ghl(env, 'PUT', '/contacts/' + none, { body: { source: 'scope-check' } }),
    ghl(env, 'PUT', '/calendars/events/appointments/' + none, { body: { title: 'scope-check' } }),
    ghl(env, 'GET', '/calendars/events/appointments/' + none),
  ]);
  return { 'contacts.write': word(contacts), 'calendars/events.write': word(write), 'calendars/events.readonly': word(read) };
}

/* Move a booked call. GHL keeps the host and the Zoom meeting, and sends its usual reschedule notice. */
export async function moveAppointment(env, id, start) {
  const res = await ghl(env, 'PUT', `/calendars/events/appointments/${encodeURIComponent(id)}`, {
    body: { startTime: new Date(start).toISOString(), endTime: new Date(start + CALL_MINUTES * 60000).toISOString(), toNotify: true },
  });
  if (!res.ok) logError('call.move.ghl', { status: res.status, type: 'ghl_error' });
  return res;
}

/* Cancel a call: the old one, once a moved call has been booked again with another host. */
export async function cancelAppointment(env, id) {
  const res = await ghl(env, 'PUT', `/calendars/events/appointments/${encodeURIComponent(id)}`, {
    body: { appointmentStatus: 'cancelled', toNotify: false },
  });
  if (!res.ok) logError('call.cancel.ghl', { status: res.status, type: 'ghl_error' });
  return res;
}

/* The key that lets the booking page move its own call: the appointment, contact, start and name,
   signed with a key derived from GHL_API_TOKEN, so only calls booked through the page can be moved. */
const utf8 = new TextEncoder();
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function signKey(env, body) {
  const k = await crypto.subtle.importKey('raw', utf8.encode('aob-call-move|' + env.GHL_API_TOKEN), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(new Uint8Array(await crypto.subtle.sign('HMAC', k, utf8.encode(body))));
}
export async function moveKey(env, { id, contactId, start, name }) {
  const body = b64u(utf8.encode(JSON.stringify({ i: id, c: contactId, s: start, n: name || '' })));
  return body + '.' + await signKey(env, body);
}
export async function readMoveKey(env, key) {
  if (typeof key !== 'string' || key.length > 1500 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key)) return null;
  const [body, sig] = key.split('.');
  if (!timingSafeEqual(sig, await signKey(env, body))) return null;
  try {
    const raw = atob(body.replace(/-/g, '+').replace(/_/g, '/'));
    const o = JSON.parse(new TextDecoder().decode(Uint8Array.from(raw, c => c.charCodeAt(0))));
    if (o && typeof o.i === 'string' && typeof o.c === 'string' && Number.isFinite(o.s)) return { id: o.i, contactId: o.c, start: o.s, name: typeof o.n === 'string' ? o.n : '' };
  } catch {}
  return null;
}
