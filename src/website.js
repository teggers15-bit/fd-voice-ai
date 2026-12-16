// Live copy of fdgyms.com. Re-read on start and every WEBSITE_REFRESH_HOURS so the phone
// assistant picks up website changes (prices, hours, specials, amenities) without a redeploy.
import { config } from './config.js';

const PAGES = ['', 'wiggins', 'mccomb', 'picayune', 'laurel', 'columbia', 'meridian', 'ellisville', 'faq', 'fitness-classes'];

let snapshot = { text: '', fetchedAt: null };

export function websiteSnapshot() {
  return snapshot;
}

export function htmlToText(html) {
  return html
    .replace(/<(script|style|noscript|svg|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(header|nav|footer)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|section|tr|label|button)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;|&#8217;/g, "'")
    .replace(/&quot;|&ldquo;|&rdquo;/g, '"').replace(/&ndash;|&mdash;/g, '-').replace(/&#x27;/g, "'")
    .replace(/&[a-z]+;|&#\d+;/gi, ' ')
    .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean)
    // Drop form boilerplate and repeated SMS consent text.
    .filter((l) => !/^(\(required\)|First Name|Last Name|Email|Phone|Name|SUBMIT|Keyboard shortcuts|Map data|Terms|Report a map error)$/i.test(l))
    .filter((l) => !/consent to receive text|opt in to SMS/i.test(l))
    .join('\n');
}

// Google Sheets/Docs share links -> a readable form (all tabs of a sheet, plain text of a doc).
export function promoFetchUrl(url) {
  const sheet = /docs\.google\.com\/spreadsheets\/d\/([\w-]+)/.exec(url);
  if (sheet) return `https://docs.google.com/spreadsheets/d/${sheet[1]}/gviz/tq?tqx=out:csv`;
  const doc = /docs\.google\.com\/document\/d\/([\w-]+)/.exec(url);
  if (doc) return `https://docs.google.com/document/d/${doc[1]}/export?format=txt`;
  return url;
}

export async function refreshWebsite(fetchImpl = fetch) {
  const parts = [];
  for (const p of config.websiteBase ? PAGES : []) {
    const url = `${config.websiteBase}/${p}`;
    try {
      const res = await fetchImpl(url, { headers: { 'user-agent': 'FitnessDepotPhoneAssistant/1.0' }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      parts.push(`### Page: ${url}\n${htmlToText(await res.text())}`);
    } catch (err) {
      console.error('website fetch failed', url, err.message);
    }
  }
  const promoParts = [];
  for (const url of config.promoUrls) {
    try {
      const res = await fetchImpl(promoFetchUrl(url), { headers: { 'user-agent': 'FitnessDepotPhoneAssistant/1.0' }, signal: AbortSignal.timeout(20000), redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.text();
      if (/accounts\.google\.com|ServiceLogin/i.test(res.url || '') || /<title>[^<]*Sign in/i.test(body)) throw new Error('not shared publicly (Google sign-in page)');
      if (/<html/i.test(body)) throw new Error('got a web page, not the sheet data');
      promoParts.push(...parseCsv(body));
    } catch (err) {
      console.error('promo fetch failed', url, err.message);
    }
  }
  // Keep the last good copy if this pull got nothing.
  if (parts.length) snapshot = { ...snapshot, text: parts.join('\n\n'), fetchedAt: new Date() };
  if (promoParts.length) snapshot = { ...snapshot, promoRows: promoParts, promosFetchedAt: new Date() };
  return snapshot;
}

export function startWebsiteRefresh() {
  if (!config.websiteBase && !config.promoUrls.length) return;
  refreshWebsite();
  setInterval(refreshWebsite, config.websiteRefreshHours * 3600 * 1000).unref();
}

// Minimal CSV parser (quoted fields). Returns rows as objects keyed by the header row.
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') q = false;
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows;
  if (!head) return [];
  const keys = head.map((h) => h.trim());
  return body
    .map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] || '').trim()]).filter(([k, v]) => k && v)))
    .filter((o) => Object.keys(o).length);
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

// Year for a month/day with no year: the one closest to today (so in December, "1/04" means next January).
function nearestDate(month, day, today) {
  const options = [-1, 0, 1].map((dy) => new Date(today.getFullYear() + dy, month - 1, day));
  return options.sort((a, b) => Math.abs(a - today) - Math.abs(b - today))[0];
}

// Is this promo row running on the given day (club-local date)? Uses the Dates column
// ("12/21-12/31", "3/01/3/29"), else the Month column.
export function promoRunsOn(row, today) {
  const nums = [...String(row.Dates || '').matchAll(/(\d{1,2})\/(\d{1,2})/g)].map((m) => [Number(m[1]), Number(m[2])]);
  const day = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (nums.length >= 2) {
    const start = nearestDate(nums[0][0], nums[0][1], day);
    let end = new Date(start.getFullYear(), nums[1][0] - 1, nums[1][1]);
    if (end < start) end = new Date(start.getFullYear() + 1, nums[1][0] - 1, nums[1][1]);
    return day >= start && day <= end;
  }
  const mi = MONTHS.indexOf(String(row.Month || '').trim().toLowerCase());
  return mi >= 0 && mi === day.getMonth();
}

export function promosRunningOn(today) {
  return (snapshot.promoRows || []).filter((r) => promoRunsOn(r, today));
}
