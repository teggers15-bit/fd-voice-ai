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
  if (sheet) return `https://docs.google.com/spreadsheets/d/${sheet[1]}/htmlview`;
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
      const text = /<html/i.test(body) ? htmlToText(body) : body.trim();
      promoParts.push(`### Source: ${url}\n${text.slice(0, 20000)}`);
    } catch (err) {
      console.error('promo fetch failed', url, err.message);
    }
  }
  // Keep the last good copy if this pull got nothing.
  if (parts.length) snapshot = { ...snapshot, text: parts.join('\n\n'), fetchedAt: new Date() };
  if (promoParts.length) snapshot = { ...snapshot, promoText: promoParts.join('\n\n') };
  return snapshot;
}

export function startWebsiteRefresh() {
  if (!config.websiteBase && !config.promoUrls.length) return;
  refreshWebsite();
  setInterval(refreshWebsite, config.websiteRefreshHours * 3600 * 1000).unref();
}
