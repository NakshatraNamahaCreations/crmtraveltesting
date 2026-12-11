// Turn a landing-page address (+ referrer) into one "touch": campaign tags and ad click IDs.
const cut = (v, n = 300) => (v == null ? undefined : String(v).trim().slice(0, n) || undefined);

export function parseTouch(url, referrer, capture = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    u = null;
  }
  const p = u ? u.searchParams : new URLSearchParams();
  const lc = (v) => (v ? String(v).trim().toLowerCase() : undefined);
  return {
    source: cut(lc(p.get('utm_source'))),
    medium: cut(lc(p.get('utm_medium'))),
    campaign: cut(p.get('utm_campaign')),
    content: cut(p.get('utm_content')),
    term: cut(p.get('utm_term')),
    campaignId: cut(p.get('utm_id')),
    clickIds: {
      google: cut(p.get('gclid') || p.get('gbraid') || p.get('wbraid')),
      meta: cut(p.get('fbclid')),
      whatsapp: cut(p.get('ctwa_clid')),
      bing: cut(p.get('msclkid')),
      linkedin: cut(p.get('li_fat_id')),
    },
    blogCta: cut(p.get(capture.blogParam || 'ref')),
    landingPage: u ? cut(`${u.hostname}${u.pathname}`, 500) : undefined,
    referrer: cut(referrer, 500),
  };
}

/** Clean a touch that arrived from a browser (the tracking script or the enquiry form). */
export function cleanTouch(t) {
  if (!t || typeof t !== 'object') return undefined;
  const ids = t.clickIds || {};
  const at = t.at ? new Date(t.at) : undefined;
  return {
    source: cut(t.source && String(t.source).toLowerCase()),
    medium: cut(t.medium && String(t.medium).toLowerCase()),
    campaign: cut(t.campaign),
    content: cut(t.content),
    term: cut(t.term),
    campaignId: cut(t.campaignId),
    clickIds: { google: cut(ids.google), meta: cut(ids.meta), whatsapp: cut(ids.whatsapp), bing: cut(ids.bing), linkedin: cut(ids.linkedin) },
    blogCta: cut(t.blogCta),
    landingPage: cut(t.landingPage, 500),
    referrer: cut(t.referrer, 500),
    at: at && !Number.isNaN(at.getTime()) ? at : undefined,
  };
}
