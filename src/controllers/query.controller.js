import XLSX from 'xlsx';
import { Query } from '../models/Query.js';
import { Destination } from '../models/Destination.js';
import { Comment } from '../models/Comment.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { ok, created, paginate } from '../utils/apiResponse.js';
import { QUERY_STATUSES, QUERY_STATUS_VALUES } from '../constants/queryStatus.js';
import { Quote } from '../models/Quote.js';
import { User } from '../models/User.js';
import { logActivity } from './activity.controller.js';
import { sendWhatsAppTemplate } from '../utils/whatsapp.js';
import { ownScope, applyScope } from '../utils/ownScope.js';
import { parseSearch, guestOr, userIdsMatching } from '../utils/search.js';
import { tripBalance, tripBalances, pendingMessage } from '../utils/tripBalance.js';

const LABEL = Object.fromEntries(QUERY_STATUSES.map((s) => [s.value, s.label]));

const POPULATE = [
  { path: 'source', select: 'name' },
  { path: 'salesTeam', select: 'name' },
  { path: 'tags', select: 'name color' },
  { path: 'destinations', select: 'name country' },
  { path: 'owner', select: 'name email' },
];

async function buildFilter(query, user) {
  const filter = {};

  // Status tab. 'all' (or missing) returns everything.
  if (query.status && query.status !== 'all') {
    if (!QUERY_STATUS_VALUES.includes(query.status)) {
      throw ApiError.badRequest(`Unknown status: ${query.status}`);
    }
    filter.status = query.status;
  }

  // Search by trip number, guest name / email / phone (any format), reference, city or salesperson.
  const s = parseSearch(query.search);
  if (s) {
    const or = [...guestOr(s), { referenceId: s.rx }, { 'guest.location': s.rx }];
    if (s.number != null) or.push({ queryNumber: s.number });
    const owners = await userIdsMatching(s);
    if (owners.length) or.push({ owner: { $in: owners } });
    filter.$or = or;
  }

  // Comma-separated id lists → exact match (single) or $in (multiple).
  const idList = (v) => String(v).split(',').map((s) => s.trim()).filter(Boolean);
  const oneOrMany = (v) => { const ids = idList(v); return ids.length > 1 ? { $in: ids } : ids[0]; };
  const dateRange = (after, before) => {
    const r = {};
    if (after) r.$gte = new Date(after);
    if (before) r.$lte = new Date(new Date(before).setHours(23, 59, 59, 999));
    return r;
  };

  if (query.owner) filter.owner = oneOrMany(query.owner);
  if (query.salesTeam) filter.salesTeam = query.salesTeam;
  if (query.source) filter.source = oneOrMany(query.source);
  if (query.destination) filter.destinations = oneOrMany(query.destination);
  if (query.tags) filter.tags = { $in: idList(query.tags) };
  if (query.createdAfter || query.createdBefore) filter.createdAt = dateRange(query.createdAfter, query.createdBefore);
  if (query.startAfter || query.startBefore) filter.startDate = dateRange(query.startAfter, query.startBefore);

  // Sales reps only see their own queries unless they're managers/admins.
  if (user && ['sales', 'operations'].includes(user.role) && query.mine !== 'false') {
    // default scope: own queries
  }
  return filter;
}

/* ---- Automatic date-based stage rolling ----
   converted → on_trip once the start date arrives, and
   converted/on_trip → past once the trip has ended (start + nights).
   Runs lazily (throttled) whenever the trips list / stats are viewed. */
let lastRollAt = 0;
async function rollTripStatuses() {
  const now = Date.now();
  if (now - lastRollAt < 5 * 60 * 1000) return; // at most every 5 minutes
  lastRollAt = now;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  // Trip end = startDate + nights days (checkout day counts as still on trip).
  const endExpr = { $add: ['$startDate', { $multiply: [{ $ifNull: ['$nights', 0] }, 86400000] }] };
  try {
    // Ended trips become Completed (past) only when the customer has paid
    // everything; ended trips with money still due stay On Trip.
    const ended = await Query.find(
      { status: { $in: ['converted', 'on_trip'] }, startDate: { $ne: null }, $expr: { $lt: [endExpr, today] } }
    ).select('_id').lean();
    if (ended.length) {
      const ids = ended.map((x) => x._id);
      const bal = await tripBalances(ids);
      const settled = ids.filter((x) => !(bal.get(String(x))?.pending > 0));
      const owing = ids.filter((x) => bal.get(String(x))?.pending > 0);
      if (settled.length) await Query.updateMany({ _id: { $in: settled } }, { status: 'past' });
      if (owing.length) await Query.updateMany({ _id: { $in: owing }, status: 'converted' }, { status: 'on_trip' });
    }
    await Query.updateMany(
      { status: 'converted', startDate: { $ne: null, $lte: new Date() }, $expr: { $gte: [endExpr, today] } },
      { status: 'on_trip' }
    );
  } catch {
    /* non-fatal — the list still renders with current statuses */
  }
}

// GET /api/queries
export const listQueries = asyncHandler(async (req, res) => {
  await rollTripStatuses();
  // Non-admin/manager users see only trips they own or created.
  const filter = applyScope(await buildFilter(req.query, req.user), ownScope(req.user));
  const sortParam = req.query.sort || '-createdAt';

  let items;
  let meta;
  if (sortParam === 'followupAsc' || sortParam === 'followupDesc') {
    // Follow-up date lives on Comment, not Query, so a field sort can't do it.
    // Rank all matching ids by their latest comment (no comment = oldest),
    // paginate the ranked ids, then fetch just that page.
    const allIds = (await Query.find(filter).select('_id')).map((d) => d._id);
    const rows = allIds.length
      ? await Comment.aggregate([
          { $match: { query: { $in: allIds } } },
          { $sort: { createdAt: -1 } },
          { $group: { _id: '$query', createdAt: { $first: '$createdAt' } } },
        ])
      : [];
    const at = Object.fromEntries(rows.map((r) => [String(r._id), new Date(r.createdAt).getTime()]));
    const dir = sortParam === 'followupAsc' ? 1 : -1;
    allIds.sort((a, b) => ((at[String(a)] || 0) - (at[String(b)] || 0)) * dir);
    meta = paginate(req.query, allIds.length);
    const pageIds = allIds.slice(meta.skip, meta.skip + meta.limit);
    const order = new Map(pageIds.map((id, i) => [String(id), i]));
    items = await Query.find({ _id: { $in: pageIds } }).populate(POPULATE);
    items.sort((a, b) => order.get(String(a._id)) - order.get(String(b._id)));
  } else {
    const total = await Query.countDocuments(filter);
    meta = paginate(req.query, total);
    items = await Query.find(filter)
      .populate(POPULATE)
      .sort(sortParam)
      .skip(meta.skip)
      .limit(meta.limit);
  }

  // Latest comment per query, for the list's Follow-up column.
  const ids = items.map((i) => i._id);
  let lastByQuery = {};
  const quoteByQuery = {};
  if (ids.length) {
    const rows = await Comment.aggregate([
      { $match: { query: { $in: ids } } },
      { $sort: { createdAt: -1 } },
      { $group: { _id: '$query', body: { $first: '$body' }, createdAt: { $first: '$createdAt' }, createdBy: { $first: '$createdBy' } } },
    ]);
    const userIds = [...new Set(rows.map((r) => String(r.createdBy)).filter((v) => v && v !== 'undefined'))];
    const users = userIds.length ? await User.find({ _id: { $in: userIds } }).select('name') : [];
    const nameOf = Object.fromEntries(users.map((u) => [String(u._id), u.name]));
    lastByQuery = Object.fromEntries(rows.map((r) => [String(r._id), { body: r.body, createdAt: r.createdAt, by: nameOf[String(r.createdBy)] || '' }]));

    // Latest quote per query — amount, author and time for the list cards.
    const quotes = await Quote.find({ query: { $in: ids } })
      .select('query pricing.total createdAt createdBy')
      .sort('-createdAt')
      .populate('createdBy', 'name');
    for (const qt of quotes) {
      const k = String(qt.query);
      if (!quoteByQuery[k]) quoteByQuery[k] = { total: qt.pricing?.total || 0, createdAt: qt.createdAt, by: qt.createdBy?.name || '' };
    }
  }
  // Duplicate enquiries: other trips with the same phone (last 10 digits) or email.
  const last10 = (n) => String(n || '').replace(/\D/g, '').slice(-10);
  const phonesOf = (q) => (q.guest?.phones || []).map((ph) => last10(ph.number)).filter((d) => d.length >= 7);
  const emailOf = (q) => String(q.guest?.email || '').trim().toLowerCase();
  const allPhones = [...new Set(items.flatMap(phonesOf))];
  const allEmails = [...new Set(items.map(emailOf).filter(Boolean))];
  const dupByQuery = {};
  if (allPhones.length || allEmails.length) {
    const or = [];
    if (allPhones.length) or.push({ 'guest.phones.number': { $in: allPhones.map((d) => new RegExp(d + '$')) } });
    if (allEmails.length) or.push({ 'guest.email': { $in: allEmails } });
    const matches = await Query.find({ $or: or })
      .select('queryNumber status guest.phones guest.email guest.name createdAt')
      .sort('-createdAt')
      .limit(500)
      .lean();
    for (const i of items) {
      const mine = new Set(phonesOf(i));
      const email = emailOf(i);
      dupByQuery[String(i._id)] = matches
        .filter((m) => String(m._id) !== String(i._id) && (phonesOf(m).some((d) => mine.has(d)) || (email && emailOf(m) === email)))
        .slice(0, 5)
        .map((m) => ({ _id: m._id, queryNumber: m.queryNumber, status: m.status, createdAt: m.createdAt, name: m.guest?.name }));
    }
  }
  const out = items.map((i) => {
    const o = i.toObject({ virtuals: true });
    o.lastComment = lastByQuery[String(i._id)] || null;
    o.latestQuote = quoteByQuery[String(i._id)] || null;
    o.duplicates = dupByQuery[String(i._id)] || [];
    return o;
  });
  return ok(res, out, meta);
});

// GET /api/queries/export?status=&search=&…same filters as the list
// Every matching trip (not just one page) as flat rows for a CSV download,
// with what a follow-up needs: last comment and the next open task.
const EXPORT_LIMIT = 5000;
export const exportQueries = asyncHandler(async (req, res) => {
  await rollTripStatuses();
  const filter = applyScope(await buildFilter(req.query, req.user), ownScope(req.user));
  const sortParam = ['followupAsc', 'followupDesc'].includes(req.query.sort) ? '-createdAt' : (req.query.sort || '-createdAt');
  const total = await Query.countDocuments(filter);
  const items = await Query.find(filter).populate(POPULATE).sort(sortParam).limit(EXPORT_LIMIT);
  const ids = items.map((i) => i._id);

  const [lastRows, nextRows, quotes] = ids.length ? await Promise.all([
    Comment.aggregate([
      { $match: { query: { $in: ids } } },
      { $sort: { createdAt: -1 } },
      { $group: { _id: '$query', body: { $first: '$body' }, createdAt: { $first: '$createdAt' }, createdBy: { $first: '$createdBy' } } },
    ]),
    // Next follow-up = earliest still-open actionable task.
    Comment.aggregate([
      { $match: { query: { $in: ids }, isActionable: true, isResolved: { $ne: true }, dueDate: { $ne: null } } },
      { $sort: { dueDate: 1 } },
      { $group: { _id: '$query', body: { $first: '$body' }, dueDate: { $first: '$dueDate' }, assignedTo: { $first: '$assignedTo' } } },
    ]),
    Quote.find({ query: { $in: ids } }).select('query pricing.total createdAt').sort('-createdAt'),
  ]) : [[], [], []];

  const userIds = [...new Set([...lastRows.map((r) => r.createdBy), ...nextRows.map((r) => r.assignedTo)].filter(Boolean).map(String))];
  const users = userIds.length ? await User.find({ _id: { $in: userIds } }).select('name') : [];
  const nameOf = Object.fromEntries(users.map((u) => [String(u._id), u.name]));
  const lastBy = Object.fromEntries(lastRows.map((r) => [String(r._id), r]));
  const nextBy = Object.fromEntries(nextRows.map((r) => [String(r._id), r]));
  const quoteInfo = {};
  for (const qt of quotes) {
    const k = String(qt.query);
    if (!quoteInfo[k]) quoteInfo[k] = { latest: qt.pricing?.total || 0, latestAt: qt.createdAt, count: 0 };
    quoteInfo[k].count += 1;
  }

  const rows = items.map((q) => {
    const k = String(q._id);
    const last = lastBy[k];
    const next = nextBy[k];
    const qi = quoteInfo[k] || {};
    const phone = (q.guest?.phones || []).find((p) => p.isPrimary) || (q.guest?.phones || [])[0];
    return {
      _id: q._id,
      queryNumber: q.queryNumber,
      status: q.status,
      guest: [q.guest?.salutation, q.guest?.name].filter(Boolean).join(' '),
      phone: phone ? `+${phone.countryCode || ''} ${phone.number}`.trim() : '',
      email: q.guest?.email || '',
      location: q.guest?.location || '',
      destinations: (q.destinations || []).map((d) => d.name).join('; '),
      startDate: q.startDate,
      nights: q.nights,
      adults: q.pax?.adults || 0,
      children: (q.pax?.children || []).length,
      source: q.source?.name || '',
      referenceId: q.referenceId || '',
      salesPerson: q.owner?.name || '',
      salesTeam: q.salesTeam?.name || '',
      tags: (q.tags || []).map((t) => t.name).join('; '),
      quotes: qi.count || 0,
      latestQuote: qi.latest || 0,
      latestQuoteAt: qi.latestAt || null,
      bookedAmount: q.bookedAmount || 0,
      createdAt: q.createdAt,
      convertedAt: q.convertedAt || null,
      reminderOn: q.reminderOn || null,
      lostReason: q.lostReason || '',
      lastComment: last?.body || '',
      lastCommentAt: last?.createdAt || null,
      lastCommentBy: last ? nameOf[String(last.createdBy)] || '' : '',
      nextFollowUp: next?.dueDate || null,
      nextFollowUpTask: next?.body || '',
      nextFollowUpAssignee: next ? nameOf[String(next.assignedTo)] || '' : '',
    };
  });
  return ok(res, { rows, total, truncated: total > rows.length });
});

// GET /api/queries/stats  — counts per pipeline status (for the sidebar tabs)
export const queryStats = asyncHandler(async (req, res) => {
  await rollTripStatuses();
  const scope = ownScope(req.user);
  const rows = await Query.aggregate([
    ...(Object.keys(scope).length ? [{ $match: scope }] : []),
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]);
  const byStatus = Object.fromEntries(rows.map((r) => [r._id, r.count]));
  const counts = QUERY_STATUSES.map((s) => ({
    ...s,
    count: byStatus[s.value] || 0,
  }));
  const all = rows.reduce((sum, r) => sum + r.count, 0);
  return ok(res, { counts, all });
});

// GET /api/queries/:id
export const getQuery = asyncHandler(async (req, res) => {
  const item = await Query.findById(req.params.id)
    .populate(POPULATE)
    .populate('createdBy', 'name');
  if (!item) throw ApiError.notFound('Query not found');
  // Converted trips carry the customer balance (same numbers as the
  // Accounting > Payments tab) so the UI can explain why the trip is not
  // Completed yet.
  if (CONVERTED_STATUSES.includes(item.status)) {
    const balance = await tripBalance({ queryId: item._id });
    return ok(res, { ...item.toJSON(), balance });
  }
  return ok(res, item);
});

// POST /api/queries
export const createQuery = asyncHandler(async (req, res) => {
  if (!req.body.startDate) throw ApiError.badRequest('Start Date is required');
  const payload = {
    ...req.body,
    createdBy: req.user._id,
    owner: req.body.owner || req.user._id,
  };
  const item = await Query.create(payload);
  await logActivity(item._id, req.user._id, 'created the query', 'created');
  const populated = await item.populate(POPULATE);
  return created(res, populated);
});

// --- CSV bulk upload ---
// Hand-rolled CSV parser (RFC-4180-ish) — avoids xlsx coercing values like
// a "6,8" children cell into the number 68.
function parseCsvText(text) {
  const rows = [];
  let field = '', row = [], inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}
const normKey = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
function rowMap(row) {
  const o = {};
  for (const k of Object.keys(row)) o[normKey(k)] = row[k];
  return o;
}
function parseCsvDate(s) {
  if (s == null || s === '') return undefined;
  const str = String(s).trim();
  const m = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/); // DD-MM-YYYY
  if (m) {
    let [, d, mo, y] = m;
    if (y.length === 2) y = '20' + y;
    const dt = new Date(Date.UTC(+y, +mo - 1, +d));
    return Number.isNaN(dt.getTime()) ? undefined : dt;
  }
  const dt = new Date(str);
  return Number.isNaN(dt.getTime()) ? undefined : dt;
}
async function resolveDestinations(namesStr, cache) {
  const names = String(namesStr || '').split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  const ids = [];
  for (const name of names) {
    const key = name.toLowerCase();
    if (cache.has(key)) { ids.push(cache.get(key)); continue; }
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let d = await Destination.findOne({ name: new RegExp(`^${esc}$`, 'i') });
    if (!d) d = await Destination.create({ name, region: 'Imported' });
    cache.set(key, d._id);
    ids.push(d._id);
  }
  return ids;
}

// POST /api/queries/upload-csv  (multipart: file, optional source, owner)
export const uploadQueriesCsv = asyncHandler(async (req, res) => {
  if (!req.file) throw ApiError.badRequest('File field is required');
  let rows;
  try {
    const name = req.file.originalname || '';
    if (/\.(xlsx|xls)$/i.test(name)) {
      const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
      rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '', raw: false });
    } else {
      const matrix = parseCsvText(req.file.buffer.toString('utf8')).filter((r) => r.some((c) => String(c).trim() !== ''));
      const headers = (matrix[0] || []).map((h) => String(h).trim());
      rows = matrix.slice(1).map((r) => Object.fromEntries(headers.map((h, idx) => [h, r[idx] ?? ''])));
    }
  } catch {
    throw ApiError.badRequest('Could not read the CSV file');
  }
  if (!rows.length) throw ApiError.badRequest('The file has no data rows');

  const destCache = new Map();
  const createdNumbers = [];
  const errors = [];
  let rowNum = 1; // header = row 1

  for (const raw of rows) {
    rowNum += 1;
    const r = rowMap(raw);
    if (!r.destination && !r.guestname && !r.phonenumber && !r.tripid) continue; // blank row
    try {
      const destinations = await resolveDestinations(r.destination, destCache);
      const children = String(r.children || '')
        .split(/[,;]/).map((s) => s.trim()).filter(Boolean)
        .map((a) => ({ age: Number(a) || 0 }));
      const phones = r.phonenumber
        ? [{ countryCode: '91', number: String(r.phonenumber).trim(), isPrimary: true }]
        : [];
      const q = await Query.create({
        source: req.body.source || undefined,
        attribution: { channel: 'import', capturePoint: 'csv' },
        owner: req.body.owner || req.user._id,
        createdBy: req.user._id,
        referenceId: r.tripid ? String(r.tripid).trim() : undefined,
        country: r.country ? String(r.country).trim() : undefined, // optional column
        destinations,
        startDate: parseCsvDate(r.startdate),
        nights: Number(r.noofnights) || 0,
        pax: { adults: Number(r.noofadults) || 1, children },
        guest: {
          name: r.guestname ? String(r.guestname).trim() : undefined,
          email: r.email ? String(r.email).trim() : undefined,
          phones,
        },
        comments: r.comments ? String(r.comments).trim() : undefined,
      });
      createdNumbers.push(q.queryNumber);
    } catch (e) {
      errors.push({ row: rowNum, error: e.message });
    }
  }

  return ok(res, { created: createdNumbers.length, queryNumbers: createdNumbers, errors, totalRows: rows.length });
});

const CONVERTED_STATUSES = ['converted', 'on_trip', 'past'];
const sameDay = (a, b) => (a ? new Date(a).toISOString().slice(0, 10) : '') === (b ? new Date(b).toISOString().slice(0, 10) : '');
const samePax = (a, b) => (a?.adults || 0) === (b?.adults || 0)
  && JSON.stringify((a?.children || []).map((c) => Number(c.age) || 0)) === JSON.stringify((b?.children || []).map((c) => Number(c.age) || 0));

// PUT /api/queries/:id
export const updateQuery = asyncHandler(async (req, res) => {
  // Once a trip is converted, its dates / nights / pax are owned by the
  // converted quote (the booking, instalments and hotel lines all follow
  // it). Editing them here would put the trip out of step again, so those
  // changes are refused with a pointer to the right place.
  const current = await Query.findById(req.params.id).select('status startDate nights pax');
  if (!current) throw ApiError.notFound('Query not found');
  if (req.body.status === 'past' && current.status !== 'past') {
    const bal = await tripBalance({ queryId: current._id });
    if (bal.pending > 0) throw ApiError.badRequest(pendingMessage(bal));
  }
  if (CONVERTED_STATUSES.includes(current.status)) {
    const wantsStart = req.body.startDate !== undefined && !sameDay(req.body.startDate, current.startDate);
    const wantsNights = req.body.nights !== undefined && Number(req.body.nights) !== current.nights;
    const wantsPax = req.body.pax !== undefined && !samePax(req.body.pax, current.pax);
    if (wantsStart || wantsNights || wantsPax) {
      throw ApiError.badRequest('This trip is converted: change its dates, nights or pax on the converted quote (All Quotes → Edit Quote). The trip, booking and hotel lines follow that quote.');
    }
    delete req.body.startDate;
    delete req.body.nights;
    delete req.body.pax;
  }

  const item = await Query.findByIdAndUpdate(req.params.id, req.body, {
    new: true,
    runValidators: true,
  }).populate(POPULATE);
  if (!item) throw ApiError.notFound('Query not found');
  // Keep open quotes in step with the trip's edited basics — start date,
  // duration and traveller count flow into draft/sent quotes (via save() so
  // pricing recomputes and the itinerary tops up new days). Accepted
  // (converted) quotes keep the configuration they were sold with.
  if (req.body.pax || req.body.nights !== undefined || req.body.startDate !== undefined) {
    const openQuotes = await Quote.find({ query: item._id, status: { $in: ['draft', 'sent'] } });
    for (const qt of openQuotes) {
      if (req.body.pax) qt.pax = item.pax;
      if (req.body.nights !== undefined) qt.nights = item.nights;
      if (req.body.startDate !== undefined) qt.startDate = item.startDate;
      await qt.save();
    }
  }
  return ok(res, item);
});

// PATCH /api/queries/:id/status
// Lifecycle rules: a query is dropped only *before* conversion; cancelled only *after*.
const BEFORE_CONVERT = ['new_query', 'in_progress'];
const AFTER_CONVERT = ['converted', 'on_trip'];

export const updateStatus = asyncHandler(async (req, res) => {
  const { status, lostReason, reminderOn } = req.body;
  if (!QUERY_STATUS_VALUES.includes(status)) {
    throw ApiError.badRequest(`Unknown status: ${status}`);
  }

  const current = await Query.findById(req.params.id);
  if (!current) throw ApiError.notFound('Query not found');

  if (status === 'dropped' && !BEFORE_CONVERT.includes(current.status)) {
    throw ApiError.badRequest('A query can only be dropped before it is converted.');
  }
  if (status === 'canceled' && !AFTER_CONVERT.includes(current.status)) {
    throw ApiError.badRequest('A trip can only be cancelled after it is converted.');
  }

  // "Past Trips" is the trip's Completed stage: only once the customer has
  // paid everything due.
  if (status === 'past' && current.status !== 'past') {
    const bal = await tripBalance({ queryId: current._id });
    if (bal.pending > 0) throw ApiError.badRequest(pendingMessage(bal));
  }

  const update = { status };
  if (['canceled', 'dropped'].includes(status) && lostReason) update.lostReason = lostReason;
  if (reminderOn !== undefined) update.reminderOn = reminderOn || undefined;
  const item = await Query.findByIdAndUpdate(req.params.id, update, { new: true }).populate(
    POPULATE
  );
  if (current.status !== status) {
    await logActivity(item._id, req.user._id, `updated stage from ${LABEL[current.status] || current.status} to ${LABEL[status] || status}`, 'stage');
  }
  return ok(res, item);
});

// DELETE /api/queries/:id  (admin/manager)
export const deleteQuery = asyncHandler(async (req, res) => {
  const item = await Query.findByIdAndDelete(req.params.id);
  if (!item) throw ApiError.notFound('Query not found');
  return ok(res, { id: req.params.id });
});

// POST /api/queries/:id/whatsapp-template  { templateName, bodyValues }
// Sends any approved Gallabox template to the trip's guest. Trip-scoped
// (rather than per-instalment) so every stage template — quotation,
// follow-up, confirmation, travel documents, review — sends the same way.
export const sendQueryWhatsAppTemplate = asyncHandler(async (req, res) => {
  const query = await Query.findById(req.params.id).select('guest queryNumber');
  if (!query) throw ApiError.notFound('Query not found');

  const { templateName, bodyValues } = req.body;
  if (!String(templateName || '').trim()) throw ApiError.badRequest('Template name is required');

  const phone0 = (query.guest?.phones || []).find((p) => p.isPrimary) || query.guest?.phones?.[0];
  const phone = phone0 ? `${phone0.countryCode || '91'}${phone0.number || ''}` : '';
  if (!phone) throw ApiError.badRequest('This trip has no guest phone number to message');
  const guestName = [query.guest?.salutation, query.guest?.name].filter(Boolean).join(' ') || 'Guest';

  const result = await sendWhatsAppTemplate({ phone, name: guestName, templateName, bodyValues });
  await logActivity(query._id, req.user._id, `sent WhatsApp template "${templateName}"`, 'note');
  return ok(res, { sent: true, ...result });
});
