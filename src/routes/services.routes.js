import { Hotel } from '../models/Hotel.js';
import { HotelPrice } from '../models/HotelPrice.js';
import { TransportService } from '../models/TransportService.js';
import { TransportPrice } from '../models/TransportPrice.js';
import { TravelActivity } from '../models/TravelActivity.js';
import { TravelActivityPrice } from '../models/TravelActivityPrice.js';
import { Quote } from '../models/Quote.js';
import { Booking } from '../models/Booking.js';
import { Installment } from '../models/Installment.js';
import { State } from '../models/State.js';
import { City } from '../models/City.js';
import { Destination } from '../models/Destination.js';
import { crudFactory } from '../utils/crudFactory.js';
import { ApiError } from '../utils/ApiError.js';
import { makeCrudRouter } from './_crudRouter.js';
import { authorize, can } from '../middleware/auth.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { ok } from '../utils/apiResponse.js';
import { mergeHotels } from '../controllers/hotel.controller.js';
import { logEntityActivity } from '../controllers/activity.controller.js';
import { destinationClause, addClause } from '../utils/destinationMatch.js';

// Bulk-delete handler factory: removes every doc whose _id is in body.ids.
const bulkDelete = (Model) =>
  asyncHandler(async (req, res) => {
    const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
    if (!ids.length) return ok(res, { deleted: 0 });
    const r = await Model.deleteMany({ _id: { $in: ids } });
    return ok(res, { deleted: r.deletedCount });
  });

// Inventory is maintained by ops + management. Writes are gated per-module by
// fine-grained permissions (hotels.* / transport.* / activities.*).
const W = { writeRoles: ['admin', 'manager', 'operations'] };
const stampCreator = (req) => ({ createdBy: req.user._id });

const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const asArray = (v) => String(v).split(',').map((x) => x.trim()).filter(Boolean);

// Advanced filters for the Hotels list (driven by the filter drawer).
async function hotelAdvancedFilter(q) {
  const f = {};
  addClause(f, await destinationClause('hotel', q.forDestinations));
  addClause(f, await countryDestinationClause('hotel', q));
  if (q.destinations) f.destinations = { $in: asArray(q.destinations) };
  if (q.location) f['location.city'] = new RegExp(escapeRx(q.location.trim()), 'i');
  if (q.roomTypes) f['roomTypes.name'] = { $in: asArray(q.roomTypes) };
  if (q.mealPlans) f.mealPlans = { $in: asArray(q.mealPlans) };
  if (q.stars) {
    const stars = asArray(q.stars).map(Number).filter((n) => !Number.isNaN(n));
    if (stars.length) f.stars = { $in: stars };
  }
  if (q.updatedFrom || q.updatedTo) {
    const range = {};
    if (q.updatedFrom) range.$gte = new Date(q.updatedFrom);
    if (q.updatedTo) { const d = new Date(q.updatedTo); d.setHours(23, 59, 59, 999); range.$lte = d; }
    f.updatedAt = range;
  }
  return f;
}

// Country → Destination filter bar (hotel / transport / activity lists and prices):
// ?destination=<id> wins; otherwise ?country=<name> → records whose own stored
// country is that country (case-insensitive) OR that belong to any destination
// of that country. Returns a filter clause for `kind`, or null.
const COUNTRY_FIELDS = { hotel: ['country', 'location.country'], transport: ['country'], activity: ['country'] };
async function countryDestinationClause(kind, q) {
  if (q.destination && /^[a-f\d]{24}$/i.test(String(q.destination))) return destinationClause(kind, String(q.destination));
  const country = String(q.country || '').trim();
  if (!country) return null;
  const rx = new RegExp(`^\\s*${escapeRx(country)}\\s*$`, 'i');
  const or = (COUNTRY_FIELDS[kind] || []).map((f) => ({ [f]: rx }));
  const dests = await Destination.find({ country: rx }).select('_id').lean();
  if (dests.length) or.push(...(await destinationClause(kind, dests.map((d) => String(d._id)))).$or);
  return { $or: or };
}

// The record's country: the picked one, else (hotels) the address country.
// A hotel keeps location.country in step with it.
function syncCountry(body, { hotel = false } = {}) {
  if (!body || typeof body !== 'object') return body;
  const next = { ...body };
  if ('country' in next) next.country = String(next.country ?? '').trim();
  if (hotel) {
    const loc = next.location && typeof next.location === 'object' ? next.location : null;
    if (!('country' in next) && loc?.country) next.country = String(loc.country).trim();
    if ('country' in next && next.country && loc) next.location = { ...loc, country: next.country };
  }
  return next;
}

// Price lists: ?activeOn=YYYY-MM-DD → rows whose season covers that date.
// Price rows of the hotels / services / activities that belong to
// ?forDestinations= and/or the ?country= / ?destination= filter bar.
const parentPriceFilter = (kind, Model, field) => async (q) => {
  const f = priceAdvancedFilter(q);
  const clauses = [await destinationClause(kind, q.forDestinations), await countryDestinationClause(kind, q)].filter(Boolean);
  if (clauses.length) {
    const ids = await Model.find(clauses.length === 1 ? clauses[0] : { $and: clauses }).select('_id').limit(2000).lean();
    // In $and so it composes with an exact ?hotel= / ?service= / ?activity= filter.
    f.$and = [...(f.$and || []), { [field]: { $in: ids.map((d) => d._id) } }];
  }
  return f;
};

function priceAdvancedFilter(q) {
  const f = {};
  if (q.activeOn) {
    const d = new Date(q.activeOn);
    f.startDate = { $lte: d };
    f.endDate = { $gte: d };
  }
  return f;
}

// Advanced filters for the Travel Activities list.
async function activityAdvancedFilter(q) {
  const f = {};
  const destC = await destinationClause('activity', q.forDestinations);
  if (q.destinations) f.destinations = { $in: asArray(q.destinations) };
  if (q.kind) f.kind = q.kind; // 'ticket' | 'activity'
  addClause(f, await countryDestinationClause('activity', q));
  // ?city= matches the activity name or its pickup/drop locations ($and so it
  // composes with the search $or built by crudFactory).
  if (q.city) {
    const rx = new RegExp(escapeRx(q.city.trim()), 'i');
    addClause(f, { $or: [{ name: rx }, { pickupLocations: rx }, { dropLocations: rx }] });
  }
  addClause(f, destC);
  if (q.isActive === 'false') f.isActive = false;
  return f;
}

// Advanced filters for the Transport Services list.
async function transportAdvancedFilter(q) {
  const f = {};
  addClause(f, await destinationClause('transport', q.forDestinations));
  addClause(f, await countryDestinationClause('transport', q));
  if (q.destinations) f.destinations = { $in: asArray(q.destinations) };
  if (q.from) f.from = new RegExp(escapeRx(q.from.trim()), 'i');
  if (q.to) f.to = new RegExp(escapeRx(q.to.trim()), 'i');
  if (q.updatedFrom || q.updatedTo) {
    const range = {};
    if (q.updatedFrom) range.$gte = new Date(q.updatedFrom);
    if (q.updatedTo) { const d = new Date(q.updatedTo); d.setHours(23, 59, 59, 999); range.$lte = d; }
    f.updatedAt = range;
  }
  return f;
}

// Hotels imported from Excel carry the state/city as plain text with no link
// to a State/City record, and the form then sent that NAME as the ref ("Invalid
// location.stateRef: Andaman and Nicobar Islands"). Resolve each ref to a real
// record by name (creating it if missing); a blank one is dropped.
const isObjectId = (v) => typeof v === 'string' ? /^[a-f\d]{24}$/i.test(v) : !!v?._bsontype;
const rxExact = (s) => new RegExp(`^${String(s).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
async function resolveRef(Model, ref, name, extra = {}) {
  if (isObjectId(ref)) return ref;
  const label = String((typeof ref === 'string' && ref.trim()) || name || '').trim();
  if (!label) return undefined;
  const found = await Model.findOne({ name: rxExact(label) }).select('_id');
  return (found || (await Model.create({ name: label, ...extra })))._id;
}
// One record per hotel: refuse a create (or a rename) whose name matches
// another hotel of this company, ignoring case and spacing. Without this a
// second save, a re-import or a retyped name silently made a duplicate.
const hotelNameRx = (s) =>
  new RegExp(`^\\s*${String(s).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}\\s*$`, 'i');
async function guardHotelDuplicate(body, req) {
  const name = String(body?.name ?? '').trim();
  if (!name) return;
  const filter = { name: hotelNameRx(name) };
  if (req.params?.id) filter._id = { $ne: req.params.id };
  const clash = await Hotel.findOne(filter).select('name');
  if (clash) {
    throw Object.assign(ApiError.conflict(`A hotel named "${clash.name}" already exists. Open it from the Hotels list and edit it instead of adding a new one.`), { existingId: String(clash._id) });
  }
}
async function prepareHotelWrite(body, req) {
  await guardHotelDuplicate(body, req);
  return normalizeHotelLocation(syncCountry(body, { hotel: true }));
}
async function normalizeHotelLocation(body) {
  const loc = body?.location;
  if (!loc || typeof loc !== 'object') return body;
  const next = { ...loc };
  if ('stateRef' in loc || loc.state) next.stateRef = await resolveRef(State, loc.stateRef, loc.state);
  if ('cityRef' in loc || loc.city) next.cityRef = await resolveRef(City, loc.cityRef, loc.city, next.stateRef ? { state: next.stateRef } : {});
  for (const k of ['stateRef', 'cityRef']) if (next[k] === undefined) delete next[k];
  return { ...body, location: next };
}

export const hotelRoutes = makeCrudRouter(
  crudFactory(Hotel, {
    beforeWrite: prepareHotelWrite,
    searchFields: ['name', 'groupName', 'location.city', 'location.label', 'location.state', 'location.locality', 'address', 'roomTypes.name', 'mealPlans', 'paymentPreference', 'email', 'phones.number'],
    populate: [{ path: 'destinations', select: 'name country' }],
    injectOnCreate: stampCreator,
    advancedFilter: hotelAdvancedFilter,
  }),
  { ...W, perm: 'hotels' }
);
// Custom: merge a duplicate hotel into a primary one (POST /hotels/merge).
hotelRoutes.post('/merge', authorize(...W.writeRoles), mergeHotels);
// Custom: bulk-delete selected hotels (POST /hotels/bulk-delete).
hotelRoutes.post('/bulk-delete', can('hotels.delete'), bulkDelete(Hotel));

// Helper: get booking IDs for quotes that include a given hotel.
async function bookingIdsForHotel(hotelId) {
  const quotes = await Quote.find({ 'packages.hotels.hotel': hotelId }, { _id: 1 });
  const qIds = quotes.map((q) => q._id);
  if (!qIds.length) return [];
  const bookings = await Booking.find({ quote: { $in: qIds } }, { _id: 1 });
  return bookings.map((b) => b._id);
}

// GET /hotels/:id/bookings — all bookings that used this hotel in their quote.
hotelRoutes.get('/:id/bookings', authorize('admin', 'manager', 'operations', 'sales'), asyncHandler(async (req, res) => {
  const quotes = await Quote.find(
    { 'packages.hotels.hotel': req.params.id },
    { _id: 1, packages: 1, selectedPackageIndex: 1 }
  );
  const qIds = quotes.map((q) => q._id);
  if (!qIds.length) return ok(res, []);

  const bookings = await Booking.find({ quote: { $in: qIds } })
    .populate([
      { path: 'destinations', select: 'name' },
      { path: 'query', select: 'queryNumber source' },
    ])
    .sort('-startDate')
    .limit(200);

  // Attach hotel-specific stay info from the quote.
  const quoteMap = {};
  for (const q of quotes) quoteMap[String(q._id)] = q;

  const items = bookings.map((b) => {
    const q = quoteMap[String(b.quote)];
    const pkg = q?.packages?.[q.selectedPackageIndex || 0] || q?.packages?.[0];
    const stays = (pkg?.hotels || []).filter((h) => String(h.hotel) === String(req.params.id));
    return {
      _id: b._id,
      bookingNumber: b.bookingNumber,
      title: b.title,
      guest: b.guest,
      query: b.query,
      destinations: b.destinations,
      startDate: b.startDate,
      endDate: b.endDate,
      nights: b.nights,
      status: b.status,
      totalAmount: b.totalAmount,
      currency: b.currency || 'INR',
      stays,
    };
  });
  return ok(res, items);
}));

// GET /hotels/:id/payments — installments for bookings using this hotel.
hotelRoutes.get('/:id/payments', authorize('admin', 'manager', 'operations', 'sales'), asyncHandler(async (req, res) => {
  const bookingIds = await bookingIdsForHotel(req.params.id);
  if (!bookingIds.length) return ok(res, [], { total: 0 });

  const filter = { booking: { $in: bookingIds } };
  if (req.query.direction) filter.direction = req.query.direction;

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const f = req.query.filter;
  if (f === 'upcoming') { filter.paid = false; filter.dueDate = { $gte: today }; }
  else if (f === 'past7') { filter.updatedAt = { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) }; }
  else if (f === 'unverified') { filter.paid = true; filter.verified = false; }
  else if (f === 'paid') { filter.paid = true; filter.verified = true; }
  else if (f === 'overdue') { filter.paid = false; filter.dueDate = { $lt: today }; }

  const rows = await Installment.find(filter).sort('-createdAt').limit(200);
  return ok(res, rows, { total: rows.length });
}));

export const hotelPriceRoutes = makeCrudRouter(
  crudFactory(HotelPrice, {
    searchFields: ['mealPlan', 'roomType'],
    searchRefs: [{ path: 'hotel', model: Hotel, fields: ['name', 'location.city', 'location.label'] }],
    filterFields: ['hotel', 'mealPlan', 'roomType'],
    containsFields: ['roomType'],
    populate: [{ path: 'hotel', select: 'name location stars destinations', populate: { path: 'destinations', select: 'name' } }],
    // One hotel's prices together; within it rows valid today first, then
    // newest start date first (current → previous seasons going down).
    currentFirstBy: 'hotel',
    injectOnCreate: stampCreator,
    advancedFilter: parentPriceFilter('hotel', Hotel, 'hotel'),
  }),
  { ...W, perm: 'hotels' }
);

export const transportRoutes = makeCrudRouter(
  crudFactory(TransportService, {
    searchFields: ['name', 'from', 'to', 'shortCode', 'items.name', 'items.serviceCode'],
    searchRefs: [{ path: 'destinations', model: Destination, fields: ['name'] }],
    sort: 'from to name', // A→Z by route, not newest-first
    populate: [{ path: 'destinations', select: 'name country' }, { path: 'createdBy', select: 'name' }],
    beforeWrite: (body) => syncCountry(body),
    injectOnCreate: stampCreator,
    advancedFilter: transportAdvancedFilter,
    onChange: (req, doc, action) => logEntityActivity('transport', doc._id, req.user?._id, `${action} ${doc.name}`, action),
  }),
  { ...W, perm: 'transport' }
);
// Custom: bulk-disable every active transport service.
transportRoutes.post('/bulk-disable', authorize(...W.writeRoles), asyncHandler(async (req, res) => {
  const r = await TransportService.updateMany({ isActive: true }, { isActive: false });
  return ok(res, { disabled: r.modifiedCount });
}));
// Custom: bulk-delete selected transport services (POST /transport-services/bulk-delete).
transportRoutes.post('/bulk-delete', can('transport.delete'), bulkDelete(TransportService));

export const transportPriceRoutes = makeCrudRouter(
  crudFactory(TransportPrice, {
    searchFields: ['config', 'itemName'],
    searchRefs: [{ path: 'service', model: TransportService, fields: ['name', 'from', 'to'] }],
    filterFields: ['service'],
    populate: [{ path: 'service', select: 'name from to destinations', populate: { path: 'destinations', select: 'name' } }],
    currentFirstBy: 'service',
    injectOnCreate: stampCreator,
    advancedFilter: parentPriceFilter('transport', TransportService, 'service'),
  }),
  { ...W, perm: 'transport' }
);

export const activityRoutes = makeCrudRouter(
  crudFactory(TravelActivity, {
    searchFields: ['name', 'ageConfig', 'ticketTypes.name', 'ticketTypes.internalRefCode'],
    searchRefs: [{ path: 'destinations', model: Destination, fields: ['name'] }],
    populate: [{ path: 'destinations', select: 'name country' }],
    beforeWrite: (body) => syncCountry(body),
    injectOnCreate: stampCreator,
    advancedFilter: activityAdvancedFilter,
  }),
  { ...W, perm: 'activities' }
);
// Custom: bulk-disable every active travel activity.
activityRoutes.post('/bulk-disable', authorize(...W.writeRoles), asyncHandler(async (req, res) => {
  const r = await TravelActivity.updateMany({ isActive: { $ne: false } }, { isActive: false });
  return ok(res, { disabled: r.modifiedCount });
}));

export const activityPriceRoutes = makeCrudRouter(
  crudFactory(TravelActivityPrice, {
    searchFields: ['service', 'config'],
    searchRefs: [{ path: 'activity', model: TravelActivity, fields: ['name'] }],
    filterFields: ['activity', 'service', 'config'],
    containsFields: ['service', 'config'],
    populate: [{ path: 'activity', select: 'name destinations', populate: { path: 'destinations', select: 'name' } }],
    currentFirstBy: 'activity',
    injectOnCreate: stampCreator,
    advancedFilter: parentPriceFilter('activity', TravelActivity, 'activity'),
  }),
  { ...W, perm: 'activities' }
);
