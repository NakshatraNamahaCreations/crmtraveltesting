import { asyncHandler } from '../utils/asyncHandler.js';
import { ApiError } from '../utils/ApiError.js';
import { ok, created } from '../utils/apiResponse.js';
import { runWithTenant } from '../tenant/context.js';
import { Query } from '../models/Query.js';
import { User } from '../models/User.js';
import { Organization } from '../models/Organization.js';
import { Destination } from '../models/Destination.js';
import { QuerySource } from '../models/QuerySource.js';
import { LeadSettings } from '../models/LeadSettings.js';
import { channelLabel, classifyTouch } from '../constants/leadChannels.js';
import { cleanTouch } from '../utils/leadTouch.js';
import { assignLead } from '../services/leadAssignment.js';
import { createNotification } from './notification.controller.js';

// Public lead capture. No login: the org's capture token in the URL identifies it.
async function settingsFor(token) {
  if (!/^[a-f0-9]{20,64}$/.test(String(token || ''))) throw ApiError.notFound('Unknown link');
  const s = await LeadSettings.findOne({ 'capture.token': token });
  if (!s) throw ApiError.notFound('This link is no longer active');
  return s;
}

// ─── Tracking script ────────────────────────────────────────────────────────
// GET /api/public/track/:token/t.js — remembers first and last visit, fills a hidden
// `tcrm_attribution` field in every form, and offers window.TravelCRM.submit(lead).
export const trackerScript = asyncHandler(async (req, res) => {
  res.set('Content-Type', 'application/javascript; charset=utf-8');
  res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  res.set('Cache-Control', 'public, max-age=300');
  let s;
  try {
    s = await settingsFor(req.params.token);
  } catch {
    return res.send('/* Travel CRM: unknown tracking token */');
  }
  if (!s.capture.enabled) return res.send('/* Travel CRM: capture is switched off */');
  // The address this script was served from, so it works on any host (Vercel, VPS, local).
  const api = `${req.protocol}://${req.get('host')}/api/public`;
  const cfg = {
    track: `${api}/track/${s.capture.token}`,
    leads: `${api}/leads/${s.capture.token}`,
    rememberDays: s.capture.rememberDays || 90,
    directKeepsCredit: s.capture.directKeepsCredit !== false,
    blogParam: s.capture.blogParam || 'ref',
    domains: s.capture.domains || [],
  };
  return res.send(`/* Travel CRM lead tracking */
(function () {
  var C = ${JSON.stringify(cfg)}, K = 'tcrm_attr';
  function rd() { try { return JSON.parse(localStorage.getItem(K)) || {}; } catch (e) { return {}; } }
  function wr(s) { try { localStorage.setItem(K, JSON.stringify(s)); } catch (e) {} }
  var q = new URLSearchParams(location.search);
  function g(k) { return q.get(k) || undefined; }
  var t = { source: g('utm_source'), medium: g('utm_medium'), campaign: g('utm_campaign'), content: g('utm_content'),
    term: g('utm_term'), campaignId: g('utm_id'),
    clickIds: { google: g('gclid') || g('gbraid') || g('wbraid'), meta: g('fbclid'), whatsapp: g('ctwa_clid'), bing: g('msclkid'), linkedin: g('li_fat_id') },
    blogCta: g(C.blogParam), landingPage: location.hostname + location.pathname, referrer: document.referrer || undefined, at: new Date().toISOString() };
  var ref = ''; try { ref = new URL(document.referrer).hostname.replace(/^www\\./, ''); } catch (e) {}
  var own = location.hostname.replace(/^www\\./, '');
  var internal = !!ref && (ref === own || C.domains.some(function (d) { return ref === d || ref.slice(-d.length - 1) === '.' + d; }));
  var ids = t.clickIds, tagged = !!(t.source || t.medium || t.campaign || t.blogCta || ids.google || ids.meta || ids.whatsapp || ids.bing || ids.linkedin);
  var s = rd();
  if (s.lastAt && Date.now() - new Date(s.lastAt).getTime() > C.rememberDays * 864e5) s = {};
  if (!internal || tagged) {
    if (!s.first) s.first = t;
    var direct = !tagged && !ref;
    if (!direct || !s.last || !C.directKeepsCredit) s.last = t;
  }
  try { if (!sessionStorage.getItem('tcrm_v')) { sessionStorage.setItem('tcrm_v', '1'); s.visits = (s.visits || 0) + 1;
    new Image().src = C.track + '/seen?h=' + encodeURIComponent(location.hostname); } } catch (e) {}
  s.lastAt = new Date().toISOString(); wr(s);
  function data() { var x = rd(); return { first: x.first, last: x.last, visitCount: x.visits,
    formPage: location.hostname + location.pathname, device: /Mobi|Android/i.test(navigator.userAgent) ? 'Mobile' : 'Desktop' }; }
  function fill() { var fs = document.querySelectorAll('form'); for (var i = 0; i < fs.length; i++) { var f = fs[i];
    var el = f.querySelector('input[name="tcrm_attribution"]');
    if (!el) { el = document.createElement('input'); el.type = 'hidden'; el.name = 'tcrm_attribution'; f.appendChild(el); }
    el.value = JSON.stringify(data()); } }
  document.addEventListener('submit', fill, true);
  if (document.readyState !== 'loading') fill(); else document.addEventListener('DOMContentLoaded', fill);
  window.TravelCRM = { attribution: data, submit: function (lead) {
    return fetch(C.leads, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({}, lead, { attribution: data(), capturePoint: 'website_form' })) }).then(function (r) { return r.json(); }); } };
})();
`);
});

// GET /api/public/track/:token/seen?h=host — the script reports that it is installed.
export const trackerSeen = asyncHandler(async (req, res) => {
  const s = await LeadSettings.findOne({ 'capture.token': req.params.token }).catch(() => null);
  if (s) {
    s.capture.lastSeenAt = new Date();
    s.capture.lastSeenHost = String(req.query.h || '').slice(0, 120);
    await s.save().catch(() => {});
  }
  res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  res.set('Content-Type', 'image/gif');
  return res.send(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
});

// ─── Enquiry form ───────────────────────────────────────────────────────────
// GET /api/public/enquiry/:token — what the public form needs.
export const enquiryConfig = asyncHandler(async (req, res) => {
  const s = await settingsFor(req.params.token);
  const org = await Organization.findById(s.organization).select('name').lean();
  const destinations = await runWithTenant(s.organization, () => Destination.find().select('name').sort({ name: 1 }).limit(200).lean());
  return ok(res, { orgName: org?.name || 'Travel CRM', destinations: destinations.map((d) => d.name) });
});

const str = (v, n = 200) => (v == null ? '' : String(v).trim().slice(0, n));
const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// POST /api/public/leads/:token — a new enquiry from the enquiry form, the tracking
// script or any website form (JSON or a normal form post).
export const submitLead = asyncHandler(async (req, res) => {
  const s = await settingsFor(req.params.token);
  const b = req.body || {};
  const isForm = req.is('application/x-www-form-urlencoded');
  if (b.website) return ok(res, { received: true }); // honeypot: bots fill every field

  const name = str(b.name, 120);
  const phone = str(b.phone, 20).replace(/[^\d]/g, '').replace(/^0+/, '');
  const email = str(b.email, 160).toLowerCase();
  if (!name) throw ApiError.badRequest('Please enter your name');
  if (phone.length < 7 && !/^\S+@\S+\.\S+$/.test(email)) throw ApiError.badRequest('Please enter a phone number or email');

  let attr = b.attribution ?? b.tcrm_attribution;
  if (typeof attr === 'string') {
    try {
      attr = JSON.parse(attr);
    } catch {
      attr = null;
    }
  }
  attr = attr && typeof attr === 'object' ? attr : {};
  const ownDomains = s.capture.domains || [];
  const first = cleanTouch(attr.first);
  const last = cleanTouch(attr.last) || first;
  if (first) first.channel = classifyTouch(first, { ownDomains });
  if (last) last.channel = classifyTouch(last, { ownDomains });
  const channel = (s.capture.model === 'first' ? first?.channel : last?.channel) || 'direct';
  const capturePoint = ['enquiry_form', 'website_form'].includes(b.capturePoint) ? b.capturePoint : 'website_form';

  const result = await runWithTenant(s.organization, async () => {
    const windowDays = s.assignment?.mergeWindowDays || 0;
    // A repeat enquiry from the same phone inside the window updates the open lead.
    if (phone && windowDays > 0) {
      const prev = await Query.findOne({
        'guest.phones.number': phone,
        status: { $in: ['new_query', 'in_progress'] },
        createdAt: { $gte: new Date(Date.now() - windowDays * 86400000) },
      });
      if (prev) {
        const note = `Enquired again on ${new Date().toLocaleDateString('en-GB')}${b.message ? `: ${str(b.message, 1000)}` : ''}`;
        prev.comments = [prev.comments, note].filter(Boolean).join('\n');
        await prev.save();
        if (prev.owner) {
          await createNotification({ recipient: prev.owner, type: 'lead_repeat', title: 'A guest enquired again', body: `${name} — trip #${String(prev.queryNumber).padStart(4, '0')}`, link: `/trips/${prev._id}` });
        }
        return { merged: true, number: prev.queryNumber };
      }
    }

    const destNames = (Array.isArray(b.destination) ? b.destination : String(b.destination || '').split(',')).map((x) => str(x, 80)).filter(Boolean);
    const destinations = [];
    for (const n of destNames.slice(0, 5)) {
      const d = await Destination.findOne({ name: new RegExp(`^${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).select('_id');
      if (d) destinations.push(d._id);
    }
    const label = channelLabel(channel);
    const source = (await QuerySource.findOne({ name: label })) || (await QuerySource.create({ name: label }).catch(() => QuerySource.findOne({ name: label })));
    const start = b.startDate ? new Date(b.startDate) : null;
    const children = Math.min(Math.max(Number(b.children) || 0, 0), 10);
    const extra = destNames.length > destinations.length ? `Destination asked: ${destNames.join(', ')}` : '';

    const q = await Query.create({
      source: source?._id,
      destinations,
      startDate: start && !Number.isNaN(start.getTime()) ? start : undefined,
      nights: Math.min(Math.max(Number(b.nights) || 1, 0), 60),
      pax: { adults: Math.min(Math.max(Number(b.adults) || 2, 1), 50), children: Array.from({ length: children }, () => ({ age: 8 })) },
      guest: { name, email: email || undefined, location: str(b.city, 80) || undefined, phones: phone ? [{ countryCode: str(b.countryCode, 4) || '91', number: phone, isPrimary: true }] : [] },
      comments: [str(b.message, 2000), extra].filter(Boolean).join('\n') || undefined,
      attribution: { channel, first, last, capturePoint, formPage: str(attr.formPage, 300) || undefined, visitCount: Number(attr.visitCount) || undefined, device: str(attr.device, 20) || undefined },
    });

    const d = await assignLead(q, { settings: s });
    if (!d.user) {
      // Nobody got it automatically: tell the admins and managers.
      const bosses = await User.find({ role: { $in: ['admin', 'manager'] } }).select('_id').lean();
      await Promise.all(bosses.map((u) => createNotification({ recipient: u._id, type: 'lead_waiting', title: 'New lead waiting for a person', body: `${name} from ${label}`, link: `/trips/${q._id}` })));
    }
    return { merged: false, number: q.queryNumber };
  });

  if (isForm) {
    const back = str(b.redirect, 500);
    if (/^https?:\/\//.test(back)) return res.redirect(303, back);
    return res
      .status(201)
      .send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Thank you</title><body style="font-family:system-ui;display:grid;place-items:center;min-height:90vh;color:#0b1a33"><div style="text-align:center"><h2>Thank you, ${esc(name)}!</h2><p>We have your enquiry and will call you shortly.</p></div></body>`);
  }
  return created(res, { received: true, ...result });
});
