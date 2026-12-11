import { Query } from '../models/Query.js';
import { ApiError } from '../utils/ApiError.js';
import { User } from '../models/User.js';
import { Destination } from '../models/Destination.js';
import { QuerySource } from '../models/QuerySource.js';
import { channelLabel } from '../constants/leadChannels.js';
import { assignLead } from './leadAssignment.js';
import { createNotification } from '../controllers/notification.controller.js';

// One way in for every outside lead: enquiry form, website forms, Google Ads,
// Meta, Google Sheets and webhooks. Must run inside the org's tenant context.

const str = (v, n = 200) => (v == null ? '' : String(v).trim().slice(0, n));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const cleanPhone = (v) => str(v, 24).replace(/[^\d]/g, '').replace(/^0+/, '');

/** Split "+91 98765 43210" into country code and number (India assumed when unclear). */
function splitPhone(raw, cc) {
  let d = cleanPhone(raw);
  let code = cleanPhone(cc) || '';
  if (!code && d.length > 10) {
    code = d.slice(0, d.length - 10);
    d = d.slice(-10);
  }
  return { countryCode: code || '91', number: d };
}

/** Normalised keys → the lead field they mean. Anything else is kept as a form answer. */
const KEYS = {
  name: ['name', 'fullname', 'full_name', 'yourname', 'guestname', 'customername', 'contactname'],
  firstName: ['firstname', 'first_name', 'fname', 'givenname'],
  lastName: ['lastname', 'last_name', 'lname', 'surname', 'familyname'],
  phone: ['phone', 'phonenumber', 'phone_number', 'mobile', 'mobilenumber', 'mobileno', 'contact', 'contactnumber', 'whatsapp', 'whatsappnumber', 'tel', 'telephone'],
  email: ['email', 'emailaddress', 'mail', 'emailid', 'workemail'],
  city: ['city', 'yourcity', 'location', 'from', 'fromcity', 'hometown', 'state', 'region'],
  destination: ['destination', 'whereto', 'wheretogo', 'place', 'package', 'tour', 'trip', 'destinations', 'travelto'],
  startDate: ['startdate', 'traveldate', 'dateoftravel', 'checkin', 'departure', 'departuredate', 'tripdate', 'date', 'whendoyouwanttotravel', 'whenareyoutravelling'],
  nights: ['nights', 'noofnights', 'numberofnights', 'duration', 'days'],
  adults: ['adults', 'noofadults', 'numberofadults', 'pax', 'travellers', 'travelers', 'noofpeople', 'people', 'guests', 'persons'],
  children: ['children', 'kids', 'child', 'noofchildren', 'numberofchildren'],
  message: ['message', 'notes', 'note', 'comments', 'comment', 'remarks', 'requirements', 'enquiry', 'inquiry', 'details', 'query'],
};
const norm = (k) => String(k || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const FIELD_OF = {};
for (const [field, keys] of Object.entries(KEYS)) for (const k of keys) FIELD_OF[norm(k)] = field;
export const fieldForHeader = (h) => FIELD_OF[norm(h)] || null;

/**
 * Turn loose key/value pairs (a webhook body, a sheet row, Meta field_data) into lead fields.
 * `map` (optional) is { header: field } chosen by the user and wins over the guess.
 */
export function pickLead(pairs, map = {}) {
  // answers: every question as asked (shown on the trip); extras: the ones not mapped to a field.
  const out = { answers: [], extras: [] };
  for (const [k, raw] of pairs) {
    const v = Array.isArray(raw) ? raw.join(', ') : raw;
    if (v == null || v === '' || typeof v === 'object' || map[k] === 'ignore') continue;
    const qa = { q: String(k).slice(0, 120), a: String(v).trim().slice(0, 500) };
    out.answers.push(qa);
    const field = map[k] && map[k] !== 'answer' ? map[k] : map[k] === 'answer' ? null : fieldForHeader(k);
    if (field && out[field] == null) out[field] = qa.a;
    else out.extras.push(qa);
  }
  if (!out.name && (out.firstName || out.lastName)) out.name = [out.firstName, out.lastName].filter(Boolean).join(' ');
  delete out.firstName;
  delete out.lastName;
  return out;
}

/**
 * Create (or merge) one lead and assign it.
 * lead: { name, phone, countryCode, email, city, destination, startDate, nights, adults, children, message, answers }
 * opts: { settings, channel, first, last, capturePoint, formPage, visitCount, device, integration, externalId, campaign, ad, isTest }
 * Returns { merged, duplicate, number, id }.
 */
export async function intakeLead(lead, opts) {
  const s = opts.settings;
  const name = str(lead.name, 120) || 'Unknown guest';
  const ph = lead.phone ? splitPhone(lead.phone, lead.countryCode) : null;
  const phone = ph?.number?.length >= 7 ? ph.number : '';
  const email = str(lead.email, 160).toLowerCase();
  if (!phone && !/^\S+@\S+\.\S+$/.test(email)) {
    throw ApiError.badRequest('The lead has no phone number or email');
  }

  // Platforms retry: the same lead ID from the same integration is stored once.
  if (opts.integration && opts.externalId) {
    const dup = await Query.findOne({ 'leadForm.integration': opts.integration, 'leadForm.externalId': String(opts.externalId) }).select('queryNumber');
    if (dup) return { duplicate: true, number: dup.queryNumber, id: dup._id };
  }

  const start0 = lead.startDate ? new Date(lead.startDate) : null;
  const badDate = start0 && Number.isNaN(start0.getTime());
  // Unmapped answers (and a travel date that is not a real date) go into the trip comments.
  const answersText = [...(lead.extras || []), ...(badDate ? [{ q: 'Travel date', a: lead.startDate }] : [])].map((x) => `${x.q}: ${x.a}`).join('\n');
  const windowDays = s.assignment?.mergeWindowDays || 0;
  if (phone && windowDays > 0 && !opts.isTest) {
    const prev = await Query.findOne({
      'guest.phones.number': phone,
      status: { $in: ['new_query', 'in_progress'] },
      createdAt: { $gte: new Date(Date.now() - windowDays * 86400000) },
    });
    if (prev) {
      const note = `Enquired again on ${new Date().toLocaleDateString('en-GB')}${lead.message ? `: ${str(lead.message, 1000)}` : ''}`;
      prev.comments = [prev.comments, note].filter(Boolean).join('\n');
      await prev.save();
      if (prev.owner) {
        await createNotification({ recipient: prev.owner, type: 'lead_repeat', title: 'A guest enquired again', body: `${name} — trip #${String(prev.queryNumber).padStart(4, '0')}`, link: `/trips/${prev._id}` });
      }
      return { merged: true, number: prev.queryNumber, id: prev._id };
    }
  }

  const destNames = (Array.isArray(lead.destination) ? lead.destination : String(lead.destination || '').split(/[,;/]/)).map((x) => str(x, 80)).filter(Boolean);
  const destinations = [];
  for (const n of destNames.slice(0, 5)) {
    const d = await Destination.findOne({ name: new RegExp(`^${esc(n)}$`, 'i') }).select('_id');
    if (d) destinations.push(d._id);
  }
  for (const id of opts.defaultDestinations || []) if (!destinations.length) destinations.push(id);

  const channel = opts.channel || 'direct';
  const label = channelLabel(channel);
  const source = (await QuerySource.findOne({ name: label })) || (await QuerySource.create({ name: label }).catch(() => QuerySource.findOne({ name: label })));
  const start = lead.startDate ? new Date(lead.startDate) : null;
  const children = Math.min(Math.max(parseInt(lead.children, 10) || 0, 0), 10);
  const extra = destNames.length > destinations.length ? `Destination asked: ${destNames.join(', ')}` : '';

  const q = await Query.create({
    source: source?._id,
    destinations,
    startDate: start && !Number.isNaN(start.getTime()) ? start : undefined,
    nights: Math.min(Math.max(parseInt(lead.nights, 10) || 1, 0), 60),
    pax: { adults: Math.min(Math.max(parseInt(lead.adults, 10) || 2, 1), 50), children: Array.from({ length: children }, () => ({ age: 8 })) },
    guest: { name, email: email || undefined, location: str(lead.city, 80) || undefined, phones: phone ? [{ countryCode: ph.countryCode, number: phone, isPrimary: true }] : [] },
    comments: [str(lead.message, 2000), extra, opts.isTest ? 'TEST LEAD — safe to delete' : ''].filter(Boolean).join('\n') || undefined,
    attribution: {
      channel,
      first: opts.first,
      last: opts.last || (opts.campaign || opts.ad ? { channel, campaign: str(opts.campaign, 200) || undefined, content: str(opts.ad, 200) || undefined, at: new Date() } : undefined),
      capturePoint: opts.capturePoint,
      formPage: str(opts.formPage, 300) || undefined,
      visitCount: Number(opts.visitCount) || undefined,
      device: str(opts.device, 20) || undefined,
    },
    leadForm: opts.integration
      ? { integration: opts.integration, externalId: opts.externalId ? String(opts.externalId) : undefined, answers: (lead.answers || []).slice(0, 40), isTest: !!opts.isTest }
      : undefined,
    ...(opts.owner ? { owner: opts.owner, assignedAt: new Date() } : {}),
  });
  if (answersText) {
    q.comments = [q.comments, answersText].filter(Boolean).join('\n');
  }

  if (opts.owner) {
    await q.save();
    await createNotification({ recipient: opts.owner, type: 'lead_assigned', title: 'New lead assigned to you', body: `${name} from ${label}`, link: `/trips/${q._id}` });
  } else {
    const d = await assignLead(q, { settings: s });
    if (!d.user) {
      const bosses = await User.find({ role: { $in: ['admin', 'manager'] } }).select('_id').lean();
      await Promise.all(bosses.map((u) => createNotification({ recipient: u._id, type: 'lead_waiting', title: 'New lead waiting for a person', body: `${name} from ${label}`, link: `/trips/${q._id}` })));
    }
  }
  return { merged: false, number: q.queryNumber, id: q._id };
}
