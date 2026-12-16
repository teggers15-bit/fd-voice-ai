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
