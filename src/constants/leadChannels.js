// Lead channels: where a lead came from, decided from its tracking data.
export const LEAD_CHANNELS = [
  { key: 'google_ads', label: 'Google Ads', paid: true },
  { key: 'meta_ads', label: 'Facebook & Instagram', paid: true },
  { key: 'organic', label: 'Google Search (free)' },
  { key: 'blog', label: 'Blog articles' },
  { key: 'referral', label: 'Referrals' },
  { key: 'offline', label: 'WhatsApp, SMS & Offline' },
  { key: 'import', label: 'Excel / Google Sheet' },
  { key: 'direct', label: 'Direct / Unknown' },
];
export const LEAD_CHANNEL_KEYS = LEAD_CHANNELS.map((c) => c.key);
export const channelLabel = (key) => LEAD_CHANNELS.find((c) => c.key === key)?.label || 'Direct / Unknown';

const low = (v) => String(v || '').trim().toLowerCase();
const SEARCH_ENGINES = /(^|\.)(google|bing|yahoo|duckduckgo|yandex|baidu|ecosia)\./;
const PAID_MEDIUM = /^(cpc|ppc|paid|paid_search|paid_social|paidsocial|cpm|display|ads?)$/;

const hostOf = (url) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
};

/**
 * Decide the channel of one visit ("touch"). Checked top to bottom, the first match wins:
 * Google ad click → Meta ad click → WhatsApp/email/SMS/QR → partner link → blog →
 * search engine without an ad → another website → direct.
 */
export function classifyTouch(t = {}, { ownDomains = [] } = {}) {
  const src = low(t.source);
  const med = low(t.medium);
  const ids = t.clickIds || {};
  if (ids.google || ids.bing || (/(google|adwords|bing)/.test(src) && PAID_MEDIUM.test(med))) return 'google_ads';
  if (ids.meta || ids.whatsapp || /(facebook|^fb$|instagram|^ig$|meta|messenger)/.test(src)) return 'meta_ads';
  if (/(whatsapp|sms|email|e-mail|newsletter|qr|offline|print|flyer|broadcast)/.test(`${src} ${med}`)) return 'offline';
  if (/(referral|partner|affiliate|influencer)/.test(med)) return 'referral';
  if (med === 'blog' || src === 'blog' || t.blogCta || /\/blog(\/|$)/.test(low(t.landingPage))) return 'blog';
  if (src || med) return 'referral'; // tagged by some other site or partner
  const ref = hostOf(t.referrer);
  if (ref && SEARCH_ENGINES.test(`.${ref}`)) return 'organic';
  if (ref && !ownDomains.some((d) => ref === d || ref.endsWith(`.${d}`))) return 'referral';
  return 'direct';
}

/** Fallback for leads typed in by staff: guess the channel from the Source picked on the trip. */
export function channelFromSourceName(name) {
  const n = low(name);
  if (!n) return null;
  if (/google ?ads|adwords|ppc/.test(n)) return 'google_ads';
  if (/facebook|instagram|meta|\bfb\b|\big\b/.test(n)) return 'meta_ads';
  if (/seo|organic|google search|google/.test(n)) return 'organic';
  if (/blog/.test(n)) return 'blog';
  if (/whatsapp|sms|walk|phone|call|offline|flyer|qr|email|mail/.test(n)) return 'offline';
  if (/import|excel|sheet|csv/.test(n)) return 'import';
  if (/refer|partner|agent|b2b|influencer|affiliate/.test(n)) return 'referral';
  return 'direct';
}
