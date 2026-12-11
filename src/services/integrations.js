import crypto from 'crypto';
import { Integration } from '../models/Integration.js';
import { LeadSettings } from '../models/LeadSettings.js';
import { classifyTouch } from '../constants/leadChannels.js';
import { cleanTouch } from '../utils/leadTouch.js';
import { intakeLead, pickLead } from './leadIntake.js';

const GRAPH = 'https://graph.facebook.com/v21.0';
const CHANNEL = { google_ads: 'google_ads', meta: 'meta_ads', google_sheet: 'import' };

/** Options every integration lead shares: channel, defaults, dedupe key. */
function leadOpts(integ, settings, extra = {}) {
  return {
    settings,
    channel: CHANNEL[integ.type] || 'direct',
    capturePoint: 'integration',
    formPage: integ.name,
    integration: integ._id,
    owner: integ.defaults?.owner || undefined,
    defaultDestinations: integ.defaults?.destination ? [integ.defaults.destination] : [],
    ...extra,
  };
}

async function record(integ, result, label) {
  if (!result.duplicate) {
    integ.stats.leads = (integ.stats.leads || 0) + (result.merged ? 0 : 1);
    integ.stats.lastLeadAt = new Date();
  }
  integ.log('lead', true, result.duplicate ? `${label}: already received` : result.merged ? `${label}: merged into trip #${String(result.number).padStart(4, '0')}` : `${label}: trip #${String(result.number).padStart(4, '0')} created`);
}

// ─── CSV / Google Sheet ─────────────────────────────────────────────────────
export function parseCsv(text) {
  const rows = [];
  let field = '';
  let row = [];
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false;
      } else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((x) => String(x).trim() !== ''));
}

/** Pull the spreadsheet ID and tab (gid) out of any Google Sheets link. Google hosts only. */
export function sheetIds(url) {
  let u;
  try {
    u = new URL(String(url).trim());
  } catch {
    throw new Error('That is not a link. Copy the address of the Google Sheet from the browser.');
  }
  if (u.hostname !== 'docs.google.com') throw new Error('Only Google Sheets links (docs.google.com) are supported.');
  const m = u.pathname.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/);
  if (!m) throw new Error('This does not look like a Google Sheets link.');
  const gid = u.searchParams.get('gid') || (u.hash.match(/gid=(\d+)/) || [])[1] || '0';
  return { spreadsheetId: m[1], gid };
}

export async function fetchSheet(url) {
  const { spreadsheetId, gid } = sheetIds(url);
  let r;
  try {
    r = await fetch(`https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=${gid}`, { redirect: 'follow', signal: AbortSignal.timeout(20000) });
  } catch {
    throw new Error('Google Sheets did not answer. Try again in a minute.');
  }
  const type = r.headers.get('content-type') || '';
  if (!r.ok || !type.includes('csv')) {
    throw new Error('The sheet could not be read. In Google Sheets click Share → General access → "Anyone with the link" → Viewer.');
  }
  const rows = parseCsv(await r.text());
  const headers = (rows[0] || []).map((h) => String(h).trim());
  return { spreadsheetId, gid, headers, rows: rows.slice(1) };
}

/** Read new rows (below the ones already read) and turn each into a lead. */
export async function syncSheet(integ, settings) {
  const sum = { added: 0, merged: 0, skipped: 0, failed: 0 };
  try {
    const { headers, rows } = await fetchSheet(integ.sheet.url);
    const start = Math.min(integ.sheet.doneRows || 0, rows.length);
    for (let i = start; i < rows.length; i++) {
      const pairs = headers.map((h, c) => [h || `Column ${c + 1}`, rows[i][c]]);
      const lead = pickLead(pairs, integ.sheet.map || {});
      const hash = crypto.createHash('sha1').update(JSON.stringify(rows[i])).digest('hex').slice(0, 16);
      try {
        const res = await intakeLead(lead, leadOpts(integ, settings, { externalId: `row-${hash}` }));
        if (res.duplicate) sum.skipped++;
        else if (res.merged) sum.merged++;
        else sum.added++;
        if (!res.duplicate) await record(integ, res, `Row ${i + 2}`);
      } catch (e) {
        sum.failed++;
        integ.log('error', false, `Row ${i + 2}: ${e.message}`);
      }
    }
    integ.sheet.doneRows = rows.length;
    integ.sheet.lastError = undefined;
    if (sum.added || sum.merged || sum.failed) integ.log('sync', !sum.failed, `Read the sheet: ${sum.added} new, ${sum.merged} merged, ${sum.failed} failed`);
  } catch (e) {
    integ.sheet.lastError = e.message;
    integ.log('error', false, e.message);
  }
  integ.sheet.lastSyncAt = new Date();
  await integ.save();
  return sum;
}

/** Sheets not read for 5 minutes are read again. Called from lead pages (no cron needed). */
export async function syncDueSheets() {
  const due = await Integration.find({
    type: 'google_sheet',
    enabled: true,
    'sheet.url': { $ne: null },
    $or: [{ 'sheet.lastSyncAt': null }, { 'sheet.lastSyncAt': { $lt: new Date(Date.now() - 5 * 60000) } }],
  }).limit(5);
  if (!due.length) return;
  const settings = await LeadSettings.forOrg();
  for (const integ of due) await syncSheet(integ, settings).catch(() => {});
}

// ─── Google Ads lead form webhook ───────────────────────────────────────────
const GOOGLE_COLUMNS = {
  FULL_NAME: 'name', FIRST_NAME: 'firstName', LAST_NAME: 'lastName', PHONE_NUMBER: 'phone', EMAIL: 'email',
  CITY: 'city', REGION: 'city', WORK_EMAIL: 'email', WORK_PHONE: 'phone',
};
export function googleAdsLead(body) {
  const pairs = [];
  const map = {};
  for (const c of body.user_column_data || []) {
    const label = c.column_name || c.column_id || 'Answer';
    pairs.push([label, c.string_value]);
    if (GOOGLE_COLUMNS[c.column_id]) map[label] = GOOGLE_COLUMNS[c.column_id];
  }
  const lead = pickLead(pairs, map);
  return lead;
}

// ─── Meta (Facebook / Instagram) lead ads ───────────────────────────────────
export async function graph(path, token, params = {}, method = 'GET') {
  const u = new URL(`${GRAPH}/${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  u.searchParams.set('access_token', token);
  let r;
  try {
    r = await fetch(u, { method, signal: AbortSignal.timeout(20000) });
  } catch {
    throw new Error('Facebook did not answer. Try again in a minute.');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error?.message || `Facebook error ${r.status}`);
  return j;
}

export const verifyMetaSignature = (appSecret, raw, header) => {
  if (!appSecret || !raw || !header?.startsWith('sha256=')) return false;
  const want = crypto.createHmac('sha256', appSecret).update(raw).digest('hex');
  const got = header.slice(7);
  return want.length === got.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got));
};

const LEAD_FIELDS = 'created_time,field_data,ad_name,adset_name,campaign_name,form_id,platform,is_organic';

async function storeMetaLead(integ, settings, data, label) {
  const lead = pickLead((data.field_data || []).map((f) => [f.name, (f.values || []).join(', ')]));
  const res = await intakeLead(lead, leadOpts(integ, settings, { externalId: data.id, campaign: data.campaign_name, ad: data.ad_name }));
  if (!res.duplicate) await record(integ, res, label);
  return res;
}

/** One leadgen event from the webhook: fetch the answers with the Page token and store. */
export async function receiveMetaLead(integ, settings, { leadgen_id: leadId, page_id: pageId }) {
  const page = integ.meta.pages.find((p) => p.pageId === String(pageId) && p.enabled);
  if (!page?.accessToken) throw new Error(`Lead for Page ${pageId}, which is not connected here`);
  const data = await graph(leadId, page.accessToken, { fields: LEAD_FIELDS });
  return storeMetaLead(integ, settings, { ...data, id: leadId }, `Meta lead ${leadId}`);
}

/** Check a Page token, read the Page name and subscribe the app to its lead events. */
export async function connectPage(integ, pageId, accessToken) {
  const info = await graph(String(pageId), accessToken, { fields: 'id,name' });
  const page = { pageId: info.id, name: info.name, accessToken, enabled: true, subscribed: false };
  try {
    await graph(`${info.id}/subscribed_apps`, accessToken, { subscribed_fields: 'leadgen' }, 'POST');
    page.subscribed = true;
  } catch (e) {
    page.lastError = `Connected, but could not subscribe to leads: ${e.message}`;
  }
  integ.meta.pages = [...integ.meta.pages.filter((p) => p.pageId !== info.id), page];
  integ.log('setup', !page.lastError, page.lastError || `Page "${info.name}" connected`);
  return page;
}

/** Re-import the last `days` days of leads from every connected Page's lead forms. */
export async function metaBackfill(integ, settings, days = 30) {
  const since = Math.floor((Date.now() - days * 86400000) / 1000);
  const sum = { added: 0, merged: 0, skipped: 0, failed: 0 };
  for (const page of integ.meta.pages.filter((p) => p.enabled && p.accessToken)) {
    try {
      const forms = await graph(`${page.pageId}/leadgen_forms`, page.accessToken, { fields: 'id,name', limit: '100' });
      for (const form of forms.data || []) {
        let next = null;
        let first = true;
        for (let guard = 0; guard < 20 && (first || next); guard++) {
          first = false;
          const res = next
            ? await fetch(next, { signal: AbortSignal.timeout(20000) }).then((r) => r.json())
            : await graph(`${form.id}/leads`, page.accessToken, { fields: `id,${LEAD_FIELDS}`, limit: '100', filtering: [{ field: 'time_created', operator: 'GREATER_THAN', value: since }] });
          if (res.error) throw new Error(res.error.message);
          for (const l of res.data || []) {
            try {
              const r = await storeMetaLead(integ, settings, l, `Meta lead ${l.id}`);
              if (r.duplicate) sum.skipped++;
              else if (r.merged) sum.merged++;
              else sum.added++;
            } catch (e) {
              sum.failed++;
              integ.log('error', false, `Meta lead ${l.id}: ${e.message}`);
            }
          }
          next = res.paging?.next || null;
        }
      }
    } catch (e) {
      sum.failed++;
      page.lastError = e.message;
      integ.log('error', false, `Page ${page.name || page.pageId}: ${e.message}`);
    }
  }
  integ.log('sync', !sum.failed, `Re-import of ${days} days: ${sum.added} new, ${sum.merged} merged, ${sum.skipped} already here`);
  await integ.save();
  return sum;
}

// ─── Generic webhook (Zapier, Make, Pabbly, chatbot, own website) ──────────
const flatten = (obj, prefix = '', out = []) => {
  for (const [k, v] of Object.entries(obj || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
    else out.push([prefix ? `${prefix}.${k}` : k, v]);
  }
  return out;
};
export function webhookLead(body, ownDomains = []) {
  const pairs = flatten(body).filter(([k]) => !/^(utm_|gclid|fbclid|key$|secret$|referrer$|landing_?page$)/i.test(k.split('.').pop()));
  const lead = pickLead(pairs.map(([k, v]) => [k.split('.').pop(), v]));
  const touch = cleanTouch({
    source: body.utm_source, medium: body.utm_medium, campaign: body.utm_campaign, content: body.utm_content, term: body.utm_term,
    clickIds: { google: body.gclid, meta: body.fbclid }, landingPage: body.landing_page || body.landingPage, referrer: body.referrer,
  });
  const tagged = touch && (touch.source || touch.medium || touch.clickIds.google || touch.clickIds.meta || touch.referrer);
  if (tagged) touch.channel = classifyTouch(touch, { ownDomains });
  return { lead, touch: tagged ? touch : null };
}

/** Body that "Send test data" posts for each type. */
export function samplePayload(integ) {
  const n = Date.now().toString().slice(-6);
  if (integ.type === 'google_ads') {
    return {
      lead_id: `TEST-${n}`, google_key: integ.secret, is_test: true, campaign_id: 123, form_id: 456,
      user_column_data: [
        { column_id: 'FULL_NAME', column_name: 'Full Name', string_value: 'Test Lead (Google Ads)' },
        { column_id: 'PHONE_NUMBER', column_name: 'User Phone', string_value: `+9190000${n.slice(-5)}` },
        { column_id: 'CITY', column_name: 'City', string_value: 'Chennai' },
        { column_name: 'When do you want to travel?', string_value: 'Next month' },
      ],
    };
  }
  return { name: 'Test Lead (Webhook)', phone: `+9190000${n.slice(-5)}`, email: 'test@example.com', destination: 'Andaman', message: 'Sent from Send test data', utm_source: 'zapier', utm_medium: 'webhook' };
}

/** Google Ads / webhook body → lead. Used by the public endpoint and by "Send test data". */
export async function receivePost(integ, settings, body, { isTest = false } = {}) {
  if (integ.type === 'google_ads') {
    if (!body.google_key || body.google_key !== integ.secret) {
      integ.log('error', false, 'A Google Ads lead arrived with the wrong key');
      await integ.save();
      const e = new Error('Wrong key');
      e.statusCode = 401;
      throw e;
    }
    const lead = googleAdsLead(body);
    const test = isTest || !!body.is_test;
    const res = await intakeLead(lead, leadOpts(integ, settings, { externalId: body.lead_id, campaign: body.campaign_id ? `Campaign ${body.campaign_id}` : undefined, isTest: test }));
    if (!res.duplicate) await record(integ, res, test ? 'Test lead' : `Google lead ${body.lead_id || ''}`.trim());
    await integ.save();
    return res;
  }
  const { lead, touch } = webhookLead(body, settings.capture?.domains || []);
  const res = await intakeLead(lead, leadOpts(integ, settings, {
    externalId: body.lead_id || body.id || undefined,
    channel: touch?.channel || 'direct',
    first: touch || undefined,
    last: touch || undefined,
    isTest,
  }));
  if (!res.duplicate) await record(integ, res, isTest ? 'Test lead' : 'Webhook lead');
  await integ.save();
  return res;
}
