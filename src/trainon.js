// TrainOn Partner API: live club data, caller lookup by phone, leads, tours, class and court bookings.
// Everything here is inert until TRAINON_API_KEY is set. One key covers every club in the brand.
// Docs: TrainOn-Partner-API.pdf (Dec 19 2026). Base URL defaults to TrainOn's staging copy, which
// never texts or emails real members; set TRAINON_BASE_URL to the production URL at go-live.
import { config, knowledge } from './config.js';

const PREFIX = '/api/v1/third-party';
const DAY_KEYS = { MONDAY: 'mon', TUESDAY: 'tue', WEDNESDAY: 'wed', THURSDAY: 'thu', FRIDAY: 'fri', SATURDAY: 'sat', SUNDAY: 'sun' };

let fetchImpl = (...a) => fetch(...a);
export function setTrainonFetch(f) { fetchImpl = f; }

// TrainOn's staging copy: bookings there never reach a real club calendar.
export function trainonIsStaging() {
  return /staging|dokploy|\bdev\b/i.test(config.trainonBaseUrl);
}

export function trainonReady() {
  return Boolean(config.trainonApiKey);
}

// One API call. Never throws: returns { ok, status, data, message }. Calls happen mid-conversation,
// so they time out quickly and the assistant falls back to taking a message.
export async function trainon(method, path, { query, body, timeoutMs = config.trainonTimeoutMs } = {}) {
  if (!trainonReady()) return { ok: false, status: 0, data: null, message: 'TrainOn is not connected' };
  const url = new URL(config.trainonBaseUrl + PREFIX + path);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  try {
    const res = await fetchImpl(url, {
      method,
      headers: { 'X-Api-Key': config.trainonApiKey, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    let json = null;
    try { json = await res.json(); } catch { /* empty or non-JSON body */ }
    const message = json?.message || json?.error?.message || (typeof json?.error === 'string' ? json.error : '') || `HTTP ${res.status}`;
    if (!res.ok) console.error('TRAINON', method, path, res.status, message);
    return { ok: res.ok, status: res.status, data: json?.data ?? null, message };
  } catch (err) {
    console.error('TRAINON', method, path, 'failed', err.message);
    return { ok: false, status: 0, data: null, message: err.name === 'TimeoutError' ? 'TrainOn took too long to answer' : err.message };
  }
}

// ---- Club data, refreshed daily with the website ----

const state = { clubs: [], byOurId: {}, byTrainonId: {}, plans: {}, courts: {}, assumedHours: {}, hoursSets: 0, fetchedAt: null };
export function trainonSnapshot() { return state; }

// Match TrainOn clubs ("Fitness Depot Laurel") to our club ids by name, unless TRAINON_CLUB_IDS
// pins them (laurel=abc123,wiggins=def456). Clubs still on ABC simply have no TrainOn match.
export function mapClubs(trainonClubs, pinned = config.trainonClubIds) {
  const byOurId = {};
  for (const [ourId, tid] of Object.entries(pinned)) if (trainonClubs.some((c) => c.id === tid)) byOurId[ourId] = tid;
  for (const [ourId, club] of Object.entries(knowledge.clubs)) {
    if (byOurId[ourId]) continue;
    const word = new RegExp(`\\b${club.name.toLowerCase()}\\b`);
    const hit = trainonClubs.find((c) => !c.comingSoon && word.test(String(c.name).toLowerCase()));
    if (hit) byOurId[ourId] = hit.id;
  }
  return byOurId;
}

export function hoursFromTrainon(staffedHours = []) {
  const out = {};
  for (const d of staffedHours) {
    const key = DAY_KEYS[String(d.day).toUpperCase()];
    const w = d.open?.[0];
    if (key && w?.start && w?.end) out[key] = [w.start, w.end];
  }
  return out;
}

const spokenTime = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  const suffix = h < 12 || h === 24 ? 'AM' : 'PM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${suffix}`;
};

export function hoursText(staffedHours = []) {
  return staffedHours.map((d) => {
    const day = String(d.day).charAt(0) + String(d.day).slice(1).toLowerCase();
    const open = (d.open || []).map((w) => `${spokenTime(w.start)} to ${spokenTime(w.end)}`).join(' and ');
    return `${day} ${open || 'closed'}`;
  }).join(', ');
}

export async function refreshTrainon() {
  if (!trainonReady()) return;
  const res = await trainon('GET', '/clubs', { timeoutMs: 15000 });
  if (!res.ok || !Array.isArray(res.data)) return;
  state.clubs = res.data;
  state.byOurId = mapClubs(res.data);
  state.byTrainonId = Object.fromEntries(Object.entries(state.byOurId).map(([o, t]) => [t, o]));
  const missingHours = [];
  for (const [ourId, tid] of Object.entries(state.byOurId)) {
    const tc = res.data.find((c) => c.id === tid);
    const hours = hoursFromTrainon(tc.staffedHours);
    // TrainOn is the system of record for desk hours at its clubs: use them for "staffed now" too.
    if (Object.keys(hours).length) knowledge.clubs[ourId].staffedHours = hours;
    else missingHours.push(ourId);
    const [plans, courts] = await Promise.all([
      trainon('GET', `/clubs/${tid}/plans`, { timeoutMs: 15000 }),
      trainon('GET', `/clubs/${tid}/courts`, { timeoutMs: 15000 }),
    ]);
    if (plans.ok && Array.isArray(plans.data)) state.plans[ourId] = plans.data;
    if (courts.ok && Array.isArray(courts.data)) state.courts[ourId] = courts.data;
  }
  // A TrainOn club with no desk hours entered (Wiggins, Dec 2026) borrows another club's TrainOn
  // hours: by default its own desk hours from fdgyms.com (clubs.json); TRAINON_HOURS_FROM=laurel borrows Laurel's. Real hours win once entered.
  const sets = new Set(Object.keys(state.byOurId).filter((id) => !missingHours.includes(id)).map((id) => JSON.stringify(knowledge.clubs[id].staffedHours)));
  state.hoursSets = sets.size;
  state.assumedHours = {};
  const donor = config.trainonHoursFrom;
  for (const id of missingHours.filter((c) => config.trainonAssumeHours.includes(c))) {
    // 'website' (default): keep the desk hours from clubs.json, which match the club's page on fdgyms.com.
    if (donor === 'website' && knowledge.clubs[id].staffedHours) state.assumedHours[id] = 'website';
    else if (donor && state.byOurId[donor] && !missingHours.includes(donor)) {
      knowledge.clubs[id].staffedHours = structuredClone(knowledge.clubs[donor].staffedHours);
      state.assumedHours[id] = donor;
    }
  }
  state.fetchedAt = new Date();
  console.log('TRAINON_REFRESH', JSON.stringify({ clubs: Object.keys(state.byOurId), plans: Object.keys(state.plans).length, assumedHours: Object.keys(state.assumedHours), distinctHourSets: state.hoursSets }));
}

export function startTrainonRefresh() {
  if (!trainonReady()) return;
  refreshTrainon();
  setInterval(refreshTrainon, config.websiteRefreshHours * 3600 * 1000).unref();
}

const money = (v) => (v == null ? null : `$${v}`);
function planLine(p) {
  const bits = [
    p.dues && `${money(p.dues)} ${String(p.billingFrequency || '').toLowerCase().replace(/_/g, ' ')}`.trim(),
    p.billingType === 'PIF' && 'paid in full',
    p.enrollmentFee && `enrollment fee ${money(p.enrollmentFee)}`,
    p.annualFee && `annual fee ${money(p.annualFee)}`,
    p.dueToday && `due at sign-up ${money(p.dueToday)}`,
    p.memberLimit > 1 && `up to ${p.memberLimit} members`,
  ].filter(Boolean);
  return `- ${p.name} (${String(p.type || '').toLowerCase()}): ${bits.join(', ')}`;
}

// Prompt block with TrainOn's live hours, plans and courts. Empty when TrainOn isn't connected.
export function trainonBlock() {
  if (!state.fetchedAt || !Object.keys(state.byOurId).length) return '';
  const parts = [`## TrainOn (Fitness Depot's membership system, read ${state.fetchedAt.toISOString().slice(0, 16)} UTC)
Desk hours from TrainOn are already in the call context. Plan prices are before tax. For specials and joining-fee deals, the website pages and the marketing team's promotions win; if a regular price here disagrees with the website, give the website price.`];
  for (const [ourId, tid] of Object.entries(state.byOurId)) {
    const tc = state.clubs.find((c) => c.id === tid);
    const lines = [`### ${knowledge.clubs[ourId].name} (club_id: ${ourId})`];
    const plans = state.plans[ourId] || [];
    if (plans.length) lines.push('Plans sold online:', ...plans.map(planLine));
    const courts = state.courts[ourId] || [];
    if (courts.length) lines.push(`Bookable courts: ${courts.map((c) => `${c.name}${c.activities?.length ? ` (${c.activities.map((a) => a.name).join(', ')})` : ''}, ${c.sessionMinutes}-minute sessions${c.feePerHour ? `, ${money(c.feePerHour)} an hour` : ', fee not listed (don\'t say it\'s free)'}`).join('; ')}.`);
    if (lines.length > 1) parts.push(lines.join('\n'));
  }
  return parts.join('\n\n');
}

export const clubForCourt = (courtId) => Object.keys(state.courts).find((id) => state.courts[id].some((c) => c.id === courtId)) || null;
export const trainonClubId = (ourId) => state.byOurId[ourId] || null;
export const ourClubId = (trainonId) => state.byTrainonId[trainonId] || null;

// ---- Per call ----

// Who TrainOn has on file for this phone number (members and prospects, up to 10).
export async function lookupCaller(phone) {
  if (!trainonReady() || !phone) return [];
  const res = await trainon('GET', '/members', { query: { phone }, timeoutMs: 3000 });
  return res.ok && Array.isArray(res.data) ? res.data : [];
}

// What the assistant is told about a caller-ID match. Never the plan details to read out:
// caller ID can be shared by a family or spoofed, so it's a hint, not proof of who is calling.
export function callerContext(people) {
  if (!people.length) return 'TrainOn has no one on file with the caller\'s number: treat them as a likely new prospect.';
  const lines = people.map((p) => {
    const club = ourClubId(p.club?.id) ? knowledge.clubs[ourClubId(p.club.id)].name : p.club?.name;
    const status = p.membership ? `${p.membership.plan}, ${p.membership.statusLabel || p.membership.status}` : 'no membership';
    return `- ${p.firstName} ${p.lastName?.charAt(0) || ''}. (${p.type}${club ? ` at ${club}` : ''}; ${status}${p.banned ? '; flagged at the club, internal only' : ''}) [person_id ${p.id}]`;
  });
  return `TrainOn records with the caller's phone number (internal, do not read aloud):\n${lines.join('\n')}
Use this to personalize, not to verify: you may ask "Am I speaking with ${people[0].firstName}?" Never read out someone's plan, status or account details, and never tell a caller whose number matched a record anything about another person on it. Account, billing and cancel questions still go to staff. A record that's a member with an active plan is a current member: no join pitch, but referral, family and add-on openings are fine. A former member (cancelled or expired plan) or a prospect is a great lead: welcome them back and offer a tour or the join link. If a record is flagged at the club, don't pitch or book anything; help with general info and take a message.`;
}

// "2026-12-23T15:00" in the club's time zone -> ISO 8601 with its offset (handles daylight saving).
export function localToIso(local, timeZone = knowledge.timezone) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(local || '');
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const offsetMin = (at) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(at)).map((x) => [x.type, x.value]));
    return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - at) / 60000;
  };
  const off = offsetMin(guess - offsetMin(guess) * 60000);
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off);
  return `${local.slice(0, 16)}:00${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

export function splitName(full = '') {
  const parts = String(full).trim().split(/\s+/).filter(Boolean);
  return { firstName: parts[0] || 'Caller', lastName: parts.slice(1).join(' ') || undefined };
}

// Create (or find) the caller as a prospect at a club. Returns { clientId } or { error }.
export async function createLead({ clubId, name, phone, note }) {
  const locationId = trainonClubId(clubId);
  if (!locationId) return { error: 'that club is not on TrainOn yet' };
  const res = await trainon('POST', '/leads', {
    body: { locationId, ...splitName(name), phone, source: note ? `Phone call (AI assistant): ${note}` : 'Phone call (AI assistant)' },
  });
  if (!res.ok || !res.data?.clientId) return { error: res.message };
  return { clientId: res.data.clientId, created: res.data.created, isProspect: res.data.isProspect };
}

export async function bookTour({ clubId, clientId, startLocal }) {
  const locationId = trainonClubId(clubId);
  if (!locationId) return { error: 'that club is not on TrainOn yet' };
  const startTime = localToIso(startLocal);
  if (!startTime) return { error: 'start_time must look like 2026-12-23T15:00' };
  const res = await trainon('POST', '/tours', { body: { clientId, locationId, startTime } });
  if (!res.ok) return { error: res.message, status: res.status };
  return { tourId: res.data?.tourId, startAt: res.data?.startAt };
}

// Upcoming classes at a club, as short lines the assistant can read from.
export async function classSchedule(clubId, days = 7) {
  const tid = trainonClubId(clubId);
  if (!tid) return { error: 'that club is not on TrainOn yet' };
  const res = await trainon('GET', `/clubs/${tid}/classes`, { query: { days } });
  if (!res.ok) return { error: res.message };
  const classes = res.data?.classes || [];
  return { lines: classes.slice(0, 40).map((c) => `${c.localDate} ${c.localTime} ${c.name}${c.instructor ? ` with ${c.instructor}` : ''} [class_id ${c.id}]: ${c.spotsLeft == null ? 'open' : `${c.spotsLeft} spots left`}${c.free ? ', free' : c.dropInPrice ? `, drop-in $${c.dropInPrice}` : ''}`) };
}

// ISO instant -> "YYYY-MM-DDTHH:MM" on the club's clock.
export function isoToLocal(iso, timeZone = knowledge.timezone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

// TrainOn has no desk hours for this club, so it lists no tour slots: offer every half hour
// inside the assumed hours instead (later than now, ending by close).
export function assumedTourSlots(clubId, date, now = new Date()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || '');
  if (!m) return 'date must look like 2027-01-04.';
  const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay()];
  const w = knowledge.clubs[clubId]?.staffedHours?.[day];
  if (!w) return `No tours that day: the desk isn't staffed.`;
  const nowLocal = isoToLocal(now.toISOString());
  const toMin = (t) => +t.slice(0, 2) * 60 + +t.slice(3, 5);
  const out = [];
  for (let t = toMin(w[0]); t + 30 <= toMin(w[1]); t += 30) {
    const hhmm = `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
    const local = `${date}T${hhmm}`;
    if (local <= nowLocal) continue;
    const h = Math.floor(t / 60);
    out.push(`${h % 12 || 12}:${String(t % 60).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'} [start_time ${local}]`);
  }
  return out.length ? `Open tour times on ${date} (book with book_tour using the start_time shown): ${out.join('; ')}` : `No open tour times on ${date}.`;
}

// Open tour times on a club day (30-minute slots inside staffed hours, host's calendar checked).
export async function tourSlots(clubId, date) {
  const tid = trainonClubId(clubId);
  if (!tid) return { error: 'that club is not on TrainOn yet' };
  if (state.assumedHours[clubId]) return { lines: [assumedTourSlots(clubId, date)] };
  const res = await trainon('GET', `/clubs/${tid}/tour-slots`, { query: { date } });
  if (!res.ok) return { error: res.message };
  if (res.data?.closedReason) return { lines: [`No tours that day: ${res.data.closedReason}`] };
  const open = (res.data?.slots || []).filter((s) => s.available);
  return { lines: open.length
    ? [`Open tour times on ${date} (book with book_tour using the start_time shown): ${open.map((s) => `${s.label} [start_time ${isoToLocal(s.startAt)}]`).join('; ')}`]
    : [`No open tour times on ${date}.`] };
}

// Open court slots on a club calendar day (YYYY-MM-DD).
export async function courtSlots(clubId, date) {
  const courts = state.courts[clubId] || [];
  if (!trainonClubId(clubId)) return { error: 'that club is not on TrainOn yet' };
  if (!courts.length) return { error: 'no bookable courts listed for that club' };
  const all = await Promise.all(courts.map(async (c) => {
    const res = await trainon('GET', `/courts/${c.id}/availability`, { query: { date } });
    if (!res.ok) return `${c.name}: couldn't load (${res.message})`;
    if (res.data?.closedReason) return `${c.name}: closed (${res.data.closedReason})`;
    const open = (res.data?.slots || []).filter((s) => s.available);
    return `${c.name} [court_id ${c.id}]: ${open.length ? open.map((s) => `${s.label} [start ${s.startAt}, end ${s.endAt}]`).join('; ') : 'fully booked'}`;
  }));
  return { lines: all };
}

export async function bookClass({ classId, clientId }) {
  const res = await trainon('POST', '/bookings/classes', { body: { classId, clientId } });
  if (!res.ok) return { error: res.message, status: res.status };
  return { already: res.status === 200 };
}

export async function bookCourt({ courtId, clientId, startTime, endTime }) {
  const res = await trainon('POST', '/bookings/courts', { body: { courtId, clientId, startTime, endTime } });
  if (!res.ok) return { error: res.message, status: res.status };
  return { reservationId: res.data?.reservationId };
}
