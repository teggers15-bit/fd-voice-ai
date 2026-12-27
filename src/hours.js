const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

// Returns { dayKey, hhmm, label } for "now" in the club's time zone.
export function localNow(timeZone, date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      year: 'numeric', month: 'long', day: 'numeric',
    }).formatToParts(date).map((p) => [p.type, p.value]),
  );
  const dayKey = parts.weekday.toLowerCase().slice(0, 3);
  const hhmm = `${parts.hour}:${parts.minute}`;
  const label = new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(date);
  return { dayKey, hhmm, label };
}

export function isStaffed(club, timeZone, date = new Date()) {
  const { dayKey, hhmm } = localNow(timeZone, date);
  const window = club.staffedHours?.[dayKey];
  if (!window) return false;
  return hhmm >= window[0] && hhmm < window[1];
}

export { DAYS };

const DAY_NAMES = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
function spoken(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 || h === 24 ? 'AM' : 'PM'}`;
}
// "Monday 6 AM to 9 PM, ..., Sunday closed" from { mon: ['06:00','21:00'], ... }.
export function staffedHoursText(staffedHours = {}) {
  return Object.keys(DAY_NAMES).map((k) => {
    const w = staffedHours[k];
    return `${DAY_NAMES[k]} ${w ? `${spoken(w[0])} to ${spoken(w[1])}` : 'closed'}`;
  }).join(', ');
}
