// GoHighLevel calendar API for the call booked inside the facilitator application
// (/facilitator-application/ → /api/call/slots, /api/call/book and /api/call/reschedule).
//
// Needs one Cloudflare Pages secret: GHL_API_TOKEN, a Private Integration token of the Alchemy of
// Breath sub-account (GHL: Settings → Private Integrations) with the scopes
//   calendars.readonly · calendars/events.write · contacts.write
// and, recommended, calendars/events.readonly. With it /api/call/book can read a booking back: for the
// Zoom link or the host if GHL's reply didn't carry them, and to find out whether a call was booked when
// GHL took too long to answer. GET /api/booking/health?check=calls shows which scopes the token has.
// Without it both endpoints answer 503 not_configured and the page sends people to the
// speak-with-a-graduate booking page instead, as before.
//
// Two calendars, both round robin with Zoom and the same hosts. GHL picks the host and makes the Zoom
// link, exactly as for a booking made on its own widget:
//   ''          "Your free Facilitator Training call (30 to 45 min)": the facilitator application (default)
//   'discovery' "Alchemy of Breath — Discovery Call": the Book a Conversation page, /book-a-conversation/
// A request names its calendar with cal=discovery (slots: query string; book: body; reschedule: the key).
import { logError, timeoutSignal, timingSafeEqual } from './core.js';

export const GHL_API = 'https://services.leadconnectorhq.com';
export const GHL_VERSION = 'v3';
export const LOCATION_ID = '5lz2Wm44CNDwLSZWgAPf';
export const CALL_CALENDAR_ID = 'dgEobqDTFs9zKBhq7G6j';
export const DISCOVERY_CALENDAR_ID = 'nqi9d8dd3lS6nCTgGIbU';
export const CALL_MINUTES = 45;
const SLOW = 25000; // GHL makes the Zoom meeting before it answers a booking, which can take well over 8 s
const LOOKAHEAD_DAYS = 7; // the calendar itself only opens 4 days ahead; GHL leaves the rest out

export const callsEnabled = env => !!(env && typeof env.GHL_API_TOKEN === 'string' && env.GHL_API_TOKEN.length >= 20);
/* The calendar's hosts, by GHL user id, for the booked screen. Add a line when someone joins the round
   robin; a host who isn't here is shown as "an Alchemy of Breath graduate". No photo: their initials.
   video (optional): an upright clip shown beside the booking; src on files.leadconnectorhq.com or /assets/. */
const HOSTS = {
  C4vaxui3ROulRGr6G0mz: {
    name: 'Kate Stephens', photo: '/assets/booking/advisors/kate-stephens.jpg',
    video: {
      src: 'https://files.leadconnectorhq.com/file/6b250aa74654d87179ae9374/video-2026-06-08-17-30-29-2.mp4',
      poster: '/assets/booking/advisors/kate-stephens-video.jpg', seconds: 50,
    },
  },
  uo2znkh4hAV7mWMLiGOI: { name: 'Rhiannon Silver-Gilmore', photo: '/assets/booking/advisors/rhiannon-silver-gilmore.jpg' },
  SdiAHkFlQDuOL9Se1RO9: { name: 'Daphne Cohn', photo: '' },
};
export const hostOf = id => (typeof id === 'string' && Object.hasOwn(HOSTS, id) ? HOSTS[id] : null);

/* Which calendar a request is for: 'discovery', or '' (anything else) for the facilitator call. */
export const calendarKey = v => (v === 'discovery' ? 'discovery' : '');
export const calendarId = (env, cal) => (cal === 'discovery'
  ? (env && env.GHL_DISCOVERY_CALENDAR_ID) || DISCOVERY_CALENDAR_ID
  : (env && env.GHL_CALL_CALENDAR_ID) || CALL_CALENDAR_ID);

/* One GHL request. Resolves { ok, status, data }; never throws. Status 0: no answer in time. */
export async function ghl(env, method, path, { query, body, wait = 8000 } = {}) {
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
      signal: timeoutSignal(wait),
    });
  } catch (e) {
    return { ok: false, status: 0, data: null };
  }
  const data = await r.json().catch(() => null);
  return { ok: r.ok, status: r.status, data };
}

/* Free start times (epoch ms, ascending) from now on. Cached for a minute per isolate unless fresh. */
const caches = {}; // calendar key → { at, slots }
export async function freeSlots(env, { fresh = false, cal = '' } = {}) {
  const now = Date.now(), cache = caches[cal];
  if (!fresh && cache && now - cache.at < 60 * 1000) return { ok: true, slots: cache.slots.filter(t => t > now) };
  const res = await ghl(env, 'GET', `/calendars/${encodeURIComponent(calendarId(env, cal))}/free-slots`, {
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
  caches[cal] = { at: now, slots: list };
  return { ok: true, slots: list };
}

/* GHL gave no usable answer, so whether it did the work is unknown. */
export const noAnswer = res => res.status === 0 || res.status >= 500;

/* GHL contact field "Facilitator application: phone as typed". */
const PHONE_TYPED_FIELD = 'KggYOIVOX7aVrh817hIR';

/* Create or update the contact by email/phone (follows the location's duplicate-contact setting). */
export async function upsertContact(env, c) {
  const body = {
    locationId: LOCATION_ID, firstName: c.first, lastName: c.last, name: `${c.first} ${c.last}`.trim(),
    email: c.email, source: c.source,
  };
  if (c.phone) body.phone = c.phone;
  if (c.timezone) body.timezone = c.timezone;
  if (c.phoneTyped) body.customFields = [{ id: PHONE_TYPED_FIELD, fieldValue: c.phoneTyped }];
  let res = await ghl(env, 'POST', '/contacts/upsert', { body, wait: 12000 });
  // Safe to send twice: the second one updates the same contact.
  if (noAnswer(res) || res.status === 429) res = await ghl(env, 'POST', '/contacts/upsert', { body, wait: 12000 });
  // A phone GHL won't take mustn't cost them the call: the number stays in the "as typed" field.
  if ([400, 422].includes(res.status) && body.phone) {
    logError('call.contact.phone', { status: res.status, type: 'ghl_error' });
    delete body.phone;
    res = await ghl(env, 'POST', '/contacts/upsert', { body, wait: 12000 });
  }
  const id = res.data && res.data.contact && res.data.contact.id;
  if (!res.ok || !id) { logError('call.contact.ghl', { status: res.status, type: 'ghl_error' }); return null; }
  return id;
}

/* The appointment's Zoom join link: GHL keeps it in `address`. Anything else is ignored. */
export const zoomUrl = a => (typeof a === 'string' && /^https:\/\/([a-z0-9-]+\.)*zoom\.us\/[^\s"'<>]+$/i.test(a) ? a : '');

/* One appointment as GHL has it now, or null (needs calendars/events.readonly). */
export async function readAppointment(env, id) {
  const res = await ghl(env, 'GET', `/calendars/events/appointments/${encodeURIComponent(id)}`);
  return (res.ok && res.data && (res.data.appointment || res.data.event || res.data)) || null;
}

/* What the booked screen shows besides the time: the Zoom link and who the call is with. Both come from
   GHL's reply; if one is missing (GHL can add them a moment later) the appointment is read once more. */
export async function callDetails(env, appt, id) {
  let url = zoomUrl(appt && appt.address), userId = (appt && appt.assignedUserId) || '';
  if (!url || !userId) {
    await new Promise(r => setTimeout(r, 1500));
    const now = await readAppointment(env, id);
    if (now) { url = url || zoomUrl(now.address); userId = userId || now.assignedUserId || ''; }
    if (!url) logError('call.zoom.ghl', { type: now ? 'no_link' : 'not_readable' });
  }
  if (userId && !hostOf(userId)) logError('call.host', { type: 'unknown_host' });
  return { meetingUrl: url, host: hostOf(userId) };
}

/* Did a booking GHL never answered go through? Resolves the appointment, null if there is none, or
   undefined if that can't be told (no calendars/events.readonly scope, or GHL still isn't answering). */
export async function findAppointment(env, { contactId, start, cal = '' }) {
  const res = await ghl(env, 'GET', '/calendars/events', {
    query: { locationId: LOCATION_ID, calendarId: calendarId(env, cal), startTime: start - 60000, endTime: start + CALL_MINUTES * 60000 },
  });
  if (!res.ok || !res.data || !Array.isArray(res.data.events)) return undefined;
  return res.data.events.find(e => e && e.contactId === contactId && Date.parse(e.startTime) === start &&
    !e.deleted && e.appointmentStatus !== 'cancelled') || null;
}

/* The answer when it can't be told whether a call was booked or moved. */
export const UNSURE = {
  ok: false, code: 'unsure',
  error: 'Our calendar is slow to answer, so your call may already be booked. Check your email for a confirmation before you choose another time.',
};

/* Book the call. No host is named, so the round robin assigns one and its Zoom link is used. */
export async function createAppointment(env, { contactId, start, name, cal = '' }) {
  const res = await ghl(env, 'POST', '/calendars/events/appointments', {
    wait: SLOW,
    body: {
      calendarId: calendarId(env, cal), locationId: LOCATION_ID, contactId,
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
    wait: SLOW,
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

/* The key that lets the booking page move its own call: the appointment, contact, start, name and
   calendar (k, only when it isn't the facilitator call, so older keys still read the same), signed with a key derived from GHL_API_TOKEN, so only calls booked through the page can be moved. */
const utf8 = new TextEncoder();
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function signKey(env, body) {
  const k = await crypto.subtle.importKey('raw', utf8.encode('aob-call-move|' + env.GHL_API_TOKEN), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(new Uint8Array(await crypto.subtle.sign('HMAC', k, utf8.encode(body))));
}
export async function moveKey(env, { id, contactId, start, name, cal = '' }) {
  const o = { i: id, c: contactId, s: start, n: name || '' };
  if (cal) o.k = cal;
  const body = b64u(utf8.encode(JSON.stringify(o)));
  return body + '.' + await signKey(env, body);
}
export async function readMoveKey(env, key) {
  if (typeof key !== 'string' || key.length > 1500 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key)) return null;
  const [body, sig] = key.split('.');
  if (!timingSafeEqual(sig, await signKey(env, body))) return null;
  try {
    const raw = atob(body.replace(/-/g, '+').replace(/_/g, '/'));
    const o = JSON.parse(new TextDecoder().decode(Uint8Array.from(raw, c => c.charCodeAt(0))));
    if (o && typeof o.i === 'string' && typeof o.c === 'string' && Number.isFinite(o.s)) return { id: o.i, contactId: o.c, start: o.s, name: typeof o.n === 'string' ? o.n : '', cal: calendarKey(o.k) };
  } catch {}
  return null;
}
