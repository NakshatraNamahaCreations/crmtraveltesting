import mongoose from 'mongoose';
import { asyncHandler } from '../utils/asyncHandler.js';
import { ApiError } from '../utils/ApiError.js';
import { ok, created } from '../utils/apiResponse.js';
import { Query } from '../models/Query.js';
import { User } from '../models/User.js';
import { Team } from '../models/Team.js';
import { Destination } from '../models/Destination.js';
import { LeadSettings, newCaptureToken } from '../models/LeadSettings.js';
import { AssignmentRule, AssignmentLog, AdSpend, TrackingLink } from '../models/LeadModels.js';
import { LEAD_CHANNELS, LEAD_CHANNEL_KEYS, channelFromSourceName, classifyTouch } from '../constants/leadChannels.js';
import { OPEN_STATUSES, assignLead, decide, releaseHeld } from '../services/leadAssignment.js';
import { parseTouch } from '../utils/leadTouch.js';
import { syncDueSheets } from '../services/integrations.js';

const DAY = 86400000;
const CUSTOMER = ['converted', 'on_trip', 'past'];
const fmtDay = (d) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
const startOfDay = (d = new Date()) => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};

/** Channel credited to a lead: tracked visit first, then the Source picked by staff. */
export function channelOf(q, credit = 'last') {
  const a = q.attribution || {};
  return (credit === 'first' && a.first?.channel) || a.channel || channelFromSourceName(q.source?.name) || 'direct';
}

const periodOf = (req) => {
  const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const to = new Date();
  return { days, to, from: new Date(to.getTime() - days * DAY) };
};

// Ad spend in a window, prorated by the days of each month that fall inside it.
async function spendIn(from, to) {
  const months = [];
  for (let d = new Date(from.getFullYear(), from.getMonth(), 1); d <= to; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) {
    months.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  const rows = await AdSpend.find({ month: { $in: months } }).lean();
  const out = {};
  for (const r of rows) {
    const [y, m] = r.month.split('-').map(Number);
    const ms = new Date(y, m - 1, 1);
    const me = new Date(y, m, 1);
    const overlap = Math.max(0, Math.min(me, to) - Math.max(ms, from));
    out[r.channel] = (out[r.channel] || 0) + (r.amount * overlap) / (me - ms);
  }
  return out;
}

// ─── Lead Sources report ────────────────────────────────────────────────────
// GET /api/leads/report?days=30&credit=last|first
export const leadReport = asyncHandler(async (req, res) => {
  await syncDueSheets().catch(() => {}); // linked Google Sheets catch up before counting
  const { days, from, to } = periodOf(req);
  const credit = req.query.credit === 'first' ? 'first' : 'last';
  const [rows, prevLeads, spend] = await Promise.all([
    Query.find({ createdAt: { $gte: from, $lte: to } }).select('attribution source status bookedAmount createdAt').populate('source', 'name').lean(),
    Query.countDocuments({ createdAt: { $gte: new Date(from.getTime() - days * DAY), $lt: from } }),
    spendIn(from, to),
  ]);

  const by = Object.fromEntries(LEAD_CHANNEL_KEYS.map((k) => [k, { leads: 0, customers: 0, revenue: 0 }]));
  let untracked = 0;
  const step = days <= 7 ? DAY : 7 * DAY;
  const buckets = [];
  for (let s = from.getTime(); s < to.getTime(); s += step) {
    const e = Math.min(s + step, to.getTime());
    buckets.push({ from: s, to: e, label: step === DAY ? fmtDay(new Date(s)) : `${fmtDay(new Date(s))} to ${fmtDay(new Date(e))}`, counts: {} });
  }
  for (const q of rows) {
    const ch = channelOf(q, credit);
    const c = by[ch] || by.direct;
    c.leads += 1;
    if (CUSTOMER.includes(q.status)) {
      c.customers += 1;
      c.revenue += q.bookedAmount || 0;
    }
    if (!q.attribution?.channel && !q.source) untracked += 1;
    const t = new Date(q.createdAt).getTime();
    const b = buckets.find((x) => t >= x.from && t < x.to) || buckets[buckets.length - 1];
    if (b) b.counts[ch] = (b.counts[ch] || 0) + 1;
  }

  const channels = LEAD_CHANNELS.map((c) => {
    const v = by[c.key];
    const sp = Math.round(spend[c.key] || 0);
    return { ...c, ...v, spend: sp, costPerLead: c.paid ? (sp && v.leads ? Math.round(sp / v.leads) : null) : 0 };
  });
  const totals = channels.reduce(
    (t, c) => ({ leads: t.leads + c.leads, customers: t.customers + c.customers, revenue: t.revenue + c.revenue, spend: t.spend + c.spend }),
    { leads: 0, customers: 0, revenue: 0, spend: 0 }
  );
  return ok(res, {
    range: { from, to, days, credit },
    totals: { ...totals, prevLeads, untracked },
    channels,
    weeks: buckets.map(({ label, counts }) => ({ label, counts })),
  });
});

// GET /api/leads/recent?channel=&days=&limit=
export const recentLeads = asyncHandler(async (req, res) => {
  const { from } = periodOf(req);
  const limit = Math.min(Number(req.query.limit) || 15, 50);
  const credit = req.query.credit === 'first' ? 'first' : 'last';
  const rows = await Query.find({ createdAt: { $gte: from } })
    .sort({ createdAt: -1 })
    .limit(req.query.channel ? 500 : limit)
    .select('queryNumber guest status attribution source owner createdAt assignedAt quality')
    .populate('source', 'name')
    .populate('owner', 'name')
    .lean();
  const list = rows
    .map((q) => ({ ...q, channel: channelOf(q, credit), campaign: q.attribution?.[credit]?.campaign || q.attribution?.last?.campaign || '' }))
    .filter((q) => !req.query.channel || q.channel === req.query.channel)
    .slice(0, limit);
  return ok(res, list);
});

// GET /api/leads/:id/journey
export const leadJourney = asyncHandler(async (req, res) => {
  const q = await Query.findById(req.params.id).select('attribution source owner createdAt').populate('source', 'name').lean();
  if (!q) throw ApiError.notFound('Lead not found');
  const log = await AssignmentLog.find({ query: q._id }).sort({ createdAt: 1 }).populate('assignedTo', 'name').populate('skipped.user', 'name').lean();
  return ok(res, { channel: channelOf(q), attribution: q.attribution || null, log });
});

// PATCH /api/queries/:id/quality  { quality: 'qualified' | 'not_qualified' | 'not_answered' | null }
export const setQuality = asyncHandler(async (req, res) => {
  const v = req.body.quality;
  if (v && !['qualified', 'not_qualified', 'not_answered'].includes(v)) throw ApiError.badRequest('Unknown lead quality');
  const q = await Query.findByIdAndUpdate(
    req.params.id,
    v ? { $set: { quality: { status: v, at: new Date(), by: req.user._id } } } : { $unset: { quality: 1 } },
    { new: true }
  ).select('quality');
  if (!q) throw ApiError.notFound('Trip not found');
  return ok(res, q.quality || null);
});

// ─── Ad spend ───────────────────────────────────────────────────────────────
export const listAdSpend = asyncHandler(async (req, res) => ok(res, await AdSpend.find().sort({ month: -1 }).limit(60).lean()));
export const saveAdSpend = asyncHandler(async (req, res) => {
  const { month, channel, amount } = req.body;
  if (!/^\d{4}-\d{2}$/.test(month || '')) throw ApiError.badRequest('Month must look like 2026-12');
  if (!LEAD_CHANNELS.find((c) => c.key === channel && c.paid)) throw ApiError.badRequest('Ad spend is only for paid channels');
  const doc = await AdSpend.findOneAndUpdate({ month, channel }, { $set: { amount: Math.max(0, Number(amount) || 0) } }, { upsert: true, new: true });
  return ok(res, doc);
});

// ─── UTM capture ────────────────────────────────────────────────────────────
const CAPTURE_FIELDS = ['enabled', 'model', 'rememberDays', 'directKeepsCredit', 'domains', 'excludeIps', 'blogParam', 'campaignPrefix'];

export const getCapture = asyncHandler(async (req, res) => {
  const s = await LeadSettings.forOrg();
  const since = new Date(Date.now() - 30 * DAY);
  const [total, tracked, points] = await Promise.all([
    Query.countDocuments({ createdAt: { $gte: since } }),
    Query.countDocuments({ createdAt: { $gte: since }, 'attribution.channel': { $nin: [null, 'direct'] } }),
    Query.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: { point: { $ifNull: ['$attribution.capturePoint', 'manual'] }, page: '$attribution.formPage' }, leads: { $sum: 1 }, tracked: { $sum: { $cond: [{ $ifNull: ['$attribution.last', false] }, 1, 0] } } } },
      { $sort: { leads: -1 } },
    ]),
  ]);
  return ok(res, {
    ...s.capture.toObject(),
    stats: { leads30: total, tracked30: tracked, trackedPct: total ? Math.round((tracked / total) * 100) : 0 },
    points: points.map((p) => ({ point: p._id.point, page: p._id.page || '', leads: p.leads, tracked: p.tracked })),
  });
});

export const updateCapture = asyncHandler(async (req, res) => {
  const s = await LeadSettings.forOrg();
  for (const k of CAPTURE_FIELDS) if (req.body[k] !== undefined) s.capture[k] = req.body[k];
  if (Array.isArray(req.body.domains)) {
    s.capture.domains = req.body.domains.map((d) => String(d).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')).filter(Boolean);
  }
  await s.save();
  return ok(res, s.capture);
});

export const rotateCaptureToken = asyncHandler(async (req, res) => {
  const s = await LeadSettings.forOrg();
  s.capture.token = newCaptureToken();
  await s.save();
  return ok(res, { token: s.capture.token });
});

// POST /api/leads/capture/test { url, referrer } → what the tracker would store.
export const testCapture = asyncHandler(async (req, res) => {
  const s = await LeadSettings.forOrg();
  const touch = parseTouch(req.body.url, req.body.referrer, s.capture);
  return ok(res, { touch, channel: classifyTouch(touch, { ownDomains: s.capture.domains }) });
});

// ─── Tracking links ─────────────────────────────────────────────────────────
export const listLinks = asyncHandler(async (req, res) => ok(res, await TrackingLink.find().sort({ createdAt: -1 }).limit(100).populate('createdBy', 'name').lean()));
export const createLink = asyncHandler(async (req, res) => {
  const { kind, pageUrl, url } = req.body;
  if (!kind || !pageUrl || !url) throw ApiError.badRequest('Pick a channel and enter the page address');
  const doc = await TrackingLink.create({ ...req.body, createdBy: req.user._id });
  return created(res, doc);
});
export const updateLink = asyncHandler(async (req, res) => {
  const doc = await TrackingLink.findByIdAndUpdate(req.params.id, req.body, { new: true });
  if (!doc) throw ApiError.notFound('Link not found');
  return ok(res, doc);
});
export const removeLink = asyncHandler(async (req, res) => {
  await TrackingLink.findByIdAndDelete(req.params.id);
  return ok(res, { deleted: true });
});

// ─── Assignment ─────────────────────────────────────────────────────────────
const ASSIGN_FIELDS = ['enabled', 'callTargetMins', 'officeStart', 'officeEnd', 'afterHours', 'returningToSame', 'mergeWindowDays', 'managersCanReassign', 'logSkips'];

export const getAssignSettings = asyncHandler(async (req, res) => {
  await releaseHeld();
  const s = await LeadSettings.forOrg();
  const today = startOfDay();
  const [leadsToday, routedToday, waiting, held] = await Promise.all([
    Query.countDocuments({ createdAt: { $gte: today } }),
    AssignmentLog.countDocuments({ createdAt: { $gte: today }, assignedTo: { $ne: null }, reason: { $ne: 'manual' } }),
    Query.countDocuments({ owner: null, status: { $in: OPEN_STATUSES } }),
    Query.countDocuments({ owner: null, heldUntil: { $ne: null } }),
  ]);
  return ok(res, { ...s.assignment.toObject(), stats: { leadsToday, routedToday, waiting, held } });
});

export const updateAssignSettings = asyncHandler(async (req, res) => {
  const s = await LeadSettings.forOrg();
  for (const k of ASSIGN_FIELDS) if (req.body[k] !== undefined) s.assignment[k] = req.body[k];
  await s.save();
  // A first switch-on gets a catch-all rule so no lead is left without a person.
  if (s.assignment.enabled && !(await AssignmentRule.exists({ isFallback: true }))) {
    await AssignmentRule.create({ name: 'Everything else', isFallback: true, order: 9999 });
  }
  return ok(res, s.assignment);
});

const RULE_POPULATE = [
  { path: 'target.users', select: 'name' },
  { path: 'target.team', select: 'name' },
  { path: 'conditions.destinations', select: 'name' },
];
const cleanRule = (b) => ({
  name: b.name,
  enabled: b.enabled,
  conditions: b.conditions,
  target: b.target,
  strategy: b.strategy,
  callWithinMins: b.callWithinMins,
});

export const listRules = asyncHandler(async (req, res) => {
  let rules = await AssignmentRule.find().sort({ isFallback: 1, order: 1 }).populate(RULE_POPULATE).lean();
  if (!rules.some((r) => r.isFallback)) {
    await AssignmentRule.create({ name: 'Everything else', isFallback: true, order: 9999 });
    rules = await AssignmentRule.find().sort({ isFallback: 1, order: 1 }).populate(RULE_POPULATE).lean();
  }
  const today = startOfDay();
  const counts = await AssignmentLog.aggregate([{ $match: { createdAt: { $gte: today }, rule: { $ne: null } } }, { $group: { _id: '$rule', n: { $sum: 1 } } }]);
  const m = Object.fromEntries(counts.map((c) => [String(c._id), c.n]));
  return ok(res, rules.map((r) => ({ ...r, today: m[String(r._id)] || 0 })));
});

export const createRule = asyncHandler(async (req, res) => {
  if (!req.body.name?.trim()) throw ApiError.badRequest('Give the rule a name');
  const last = await AssignmentRule.findOne({ isFallback: false }).sort({ order: -1 }).select('order').lean();
  const r = await AssignmentRule.create({ ...cleanRule(req.body), order: (last?.order ?? 0) + 1 });
  return created(res, r);
});

export const updateRule = asyncHandler(async (req, res) => {
  const r = await AssignmentRule.findById(req.params.id);
  if (!r) throw ApiError.notFound('Rule not found');
  const body = cleanRule(req.body);
  if (r.isFallback) delete body.conditions; // the catch-all matches everything
  for (const [k, v] of Object.entries(body)) if (v !== undefined) r.set(k, v);
  await r.save();
  return ok(res, r);
});

export const removeRule = asyncHandler(async (req, res) => {
  const r = await AssignmentRule.findById(req.params.id);
  if (r?.isFallback) throw ApiError.badRequest('The "Everything else" rule cannot be deleted; switch it off instead');
  await AssignmentRule.findByIdAndDelete(req.params.id);
  return ok(res, { deleted: true });
});

export const reorderRules = asyncHandler(async (req, res) => {
  const ids = (req.body.ids || []).filter((id) => mongoose.isValidObjectId(id));
  await Promise.all(ids.map((id, i) => AssignmentRule.updateOne({ _id: id, isFallback: false }, { $set: { order: i + 1 } })));
  return ok(res, { ok: true });
});

// GET /api/leads/assignment/team — sales people with availability and today's load.
export const getTeam = asyncHandler(async (req, res) => {
  const s = await LeadSettings.forOrg();
  const users = await User.find({ role: { $in: ['sales', 'manager', 'admin'] } }).select('name role team +isActive').populate('team', 'name').lean();
  const ids = users.map((u) => u._id);
  const today = startOfDay();
  const since = new Date(Date.now() - 30 * DAY);
  const [open, todayN, conv] = await Promise.all([
    Query.aggregate([{ $match: { owner: { $in: ids }, status: { $in: OPEN_STATUSES } } }, { $group: { _id: '$owner', n: { $sum: 1 } } }]),
    Query.aggregate([{ $match: { owner: { $in: ids }, assignedAt: { $gte: today } } }, { $group: { _id: '$owner', n: { $sum: 1 } } }]),
    Query.aggregate([
      { $match: { owner: { $in: ids }, createdAt: { $gte: since } } },
      { $group: { _id: '$owner', n: { $sum: 1 }, won: { $sum: { $cond: [{ $in: ['$status', CUSTOMER] }, 1, 0] } } } },
    ]),
  ]);
  const get = (arr, id) => arr.find((x) => String(x._id) === String(id));
  const reps = Object.fromEntries((s.reps || []).map((r) => [String(r.user), r]));
  return ok(
    res,
    users
      .filter((u) => u.isActive !== false)
      .map((u) => {
        const r = reps[String(u._id)] || {};
        const c = get(conv, u._id);
        return {
          _id: u._id,
          name: u.name,
          role: u.role,
          team: u.team,
          available: r.available !== false,
          dailyLimit: r.dailyLimit || 0,
          nightShift: !!r.nightShift,
          leaveUntil: r.leaveUntil || null,
          open: get(open, u._id)?.n || 0,
          today: get(todayN, u._id)?.n || 0,
          convertPct: c?.n ? Math.round((c.won / c.n) * 100) : 0,
        };
      })
  );
});

export const updateRep = asyncHandler(async (req, res) => {
  const s = await LeadSettings.forOrg();
  const uid = String(req.params.userId);
  let r = s.reps.find((x) => String(x.user) === uid);
  if (!r) {
    s.reps.push({ user: uid });
    r = s.reps[s.reps.length - 1];
  }
  for (const k of ['available', 'dailyLimit', 'nightShift', 'leaveUntil']) if (req.body[k] !== undefined) r[k] = req.body[k] || (k === 'leaveUntil' ? undefined : req.body[k]);
  await s.save();
  return ok(res, r);
});

// POST /api/leads/assignment/simulate { channel, destination, city, nights, pax, afterHours }
export const simulate = asyncHandler(async (req, res) => {
  const b = req.body || {};
  const s = await LeadSettings.forOrg();
  let at = new Date();
  if (b.afterHours) {
    const [h, m] = (s.assignment.officeEnd || '20:00').split(':').map(Number);
    const ist = new Date(at.getTime() + 330 * 60000);
    at = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), h, m + 135) - 330 * 60000);
  }
  // A dry run must see the switch as ON, otherwise there is nothing to try.
  const settings = s.toObject();
  settings.assignment.enabled = true;
  const d = await decide(
    { channel: b.channel || 'direct', destinations: b.destination ? [b.destination] : [], city: b.city, pax: Number(b.pax) || 1, nights: Number(b.nights) || 0 },
    { at, settings }
  );
  const skippedUsers = await User.find({ _id: { $in: d.skipped.map((x) => x.user) } }).select('name').lean();
  const nameOf = (id) => skippedUsers.find((u) => String(u._id) === String(id))?.name || 'Someone';
  return ok(res, {
    reason: d.reason,
    rule: d.rule ? { _id: d.rule._id, name: d.rule.name, callWithinMins: d.rule.callWithinMins } : null,
    user: d.user ? { _id: d.user._id, name: d.user.name } : null,
    heldUntil: d.heldUntil || null,
    skipped: d.skipped.map((x) => ({ name: nameOf(x.user), why: x.why })),
  });
});

export const assignmentLog = asyncHandler(async (req, res) => {
  const rows = await AssignmentLog.find()
    .sort({ createdAt: -1 })
    .limit(Math.min(Number(req.query.limit) || 30, 100))
    .populate('assignedTo', 'name')
    .populate('by', 'name')
    .populate('query', 'queryNumber guest createdAt')
    .lean();
  return ok(res, rows);
});

// POST /api/leads/assignment/reassign/:queryId { userId? } — by hand, or re-run the rules.
export const reassign = asyncHandler(async (req, res) => {
  const q = await Query.findById(req.params.queryId);
  if (!q) throw ApiError.notFound('Trip not found');
  if (req.body.userId) {
    const u = await User.findById(req.body.userId).select('name');
    if (!u) throw ApiError.badRequest('Pick a person');
    q.owner = u._id;
    q.assignedAt = new Date();
    q.heldUntil = undefined;
    await q.save();
    await AssignmentLog.create({ query: q._id, channel: q.attribution?.channel, assignedTo: u._id, reason: 'manual', by: req.user._id });
    return ok(res, { user: u });
  }
  const d = await assignLead(q, { by: req.user._id });
  return ok(res, { reason: d.reason, user: d.user ? { _id: d.user._id, name: d.user.name } : null });
});

// GET /api/leads/assignment/meta — pick lists for the rule editor.
export const assignmentMeta = asyncHandler(async (req, res) => {
  const [users, teams, destinations] = await Promise.all([
    User.find({ role: { $in: ['sales', 'manager', 'admin'] } }).select('name role').sort({ name: 1 }).lean(),
    Team.find().select('name').sort({ name: 1 }).lean(),
    Destination.find().select('name').sort({ name: 1 }).limit(300).lean(),
  ]);
  return ok(res, { channels: LEAD_CHANNELS, users, teams, destinations });
});

// ─── Setup checklist ────────────────────────────────────────────────────────
export const setupChecklist = asyncHandler(async (req, res) => {
  const s = await LeadSettings.forOrg();
  const since = new Date(Date.now() - 30 * DAY);
  const month = new Date().toISOString().slice(0, 7);
  const [formLeads, rules, links, spend, total, known] = await Promise.all([
    Query.countDocuments({ 'attribution.capturePoint': 'enquiry_form' }),
    AssignmentRule.countDocuments({ isFallback: false }),
    TrackingLink.countDocuments(),
    AdSpend.countDocuments({ month, amount: { $gt: 0 } }),
    Query.countDocuments({ createdAt: { $gte: since } }),
    Query.countDocuments({ createdAt: { $gte: since }, $or: [{ 'attribution.channel': { $ne: null } }, { source: { $ne: null } }] }),
  ]);
  const repsSet = (s.reps || []).length > 0;
  const seen = !!s.capture.lastSeenAt;
  const items = [
    { key: 'domain', title: 'Add your website address', done: s.capture.domains.length > 0, text: 'Tell the CRM which website is yours, so visits inside your own site are not counted as referrals.', to: '/leads/capture' },
    { key: 'script', title: 'Add the tracking code to the website', done: seen, warn: !seen && s.capture.domains.length > 0, text: seen ? `Last seen on ${s.capture.lastSeenHost || 'your website'}.` : 'Nobody has told the CRM which website to track yet. Paste the snippet below before </head>.', to: '/leads/capture', code: 'script' },
    { key: 'form', title: 'Share your enquiry form link', done: formLeads > 0, text: 'No website form of your own? Use this one. Put it in your Instagram bio, send it on WhatsApp or print it as a QR code.', code: 'form' },
    { key: 'links', title: 'Build tracking links for ads and posts', done: links > 0, text: 'Every ad, post or flyer gets its own link, so its leads are counted under the right source.', to: '/leads/tracking-links' },
    { key: 'team', title: 'Set who is available for new leads', done: repsSet, text: 'Switch people on or off, and set daily limits and night shifts.', to: '/leads/assignment' },
    { key: 'rules', title: 'Add a routing rule', done: rules > 0, text: 'For example: paid ad leads go to the fastest callers.', to: '/leads/assignment' },
    { key: 'auto', title: 'Switch on automatic assignment', done: !!s.assignment.enabled, text: 'New leads are given to a person within seconds.', to: '/leads/assignment' },
    { key: 'spend', title: 'Enter this month’s ad spend', done: spend > 0, text: 'Needed for cost per lead on the Lead Sources page.', to: '/leads/sources' },
  ];
  return ok(res, {
    items,
    done: items.filter((i) => i.done).length,
    token: s.capture.token,
    health: { total, known, pct: total ? Math.round((known / total) * 100) : 0, unknown: total - known },
  });
});
