import { TourPackage } from '../models/TourPackage.js';
import { Destination } from '../models/Destination.js';
import { City } from '../models/City.js';
import { crudFactory } from '../utils/crudFactory.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { ok, paginate } from '../utils/apiResponse.js';
import { escapeRx } from '../utils/search.js';
import { Router } from 'express';
import { protect } from '../middleware/auth.js';
import { makeCrudRouter } from './_crudRouter.js';

// Predefined tour packages (name, stays, highlights, starting price, day-wise
// itinerary). Filters on GET /api/tour-packages:
//   ?forDestinations=<id,id>  packages whose destinations, stays or day places include any of them
//   ?nights=N                 exact length
//   ?nightsNear=N             |nights − N| ≤ 1, closest first (then name)
//   ?destination=<id> ?country=Thailand ?noCountry=true ?isActive=true
//   ?search=…  package name, highlight, country, or a place (destination) /
//              city name — matched in destinations, stays and day places
const isId = (x) => /^[a-f\d]{24}$/i.test(String(x));
const idList = (v) => String(v || '').split(',').map((x) => x.trim()).filter(isId);
const isNum = (v) => v !== undefined && v !== '' && !Number.isNaN(Number(v));
const cleanList = (arr) => (Array.isArray(arr) ? arr.map((t) => String(t ?? '').trim()).filter(Boolean) : undefined);
const refId = (v) => (v && typeof v === 'object' ? v._id || v.id : v);

const populate = [
  { path: 'cities', select: 'name' },
  { path: 'destinations', select: 'name country cities' },
  { path: 'stays.destination', select: 'name' },
  { path: 'itinerary.places', select: 'name' },
];

function packageFilter(q) {
  const and = [];
  const ids = idList(q.forDestinations);
  if (ids.length) and.push({ $or: [{ destinations: { $in: ids } }, { 'stays.destination': { $in: ids } }, { 'itinerary.places': { $in: ids } }] });
  if (q.destination && isId(q.destination)) and.push({ $or: [{ destinations: q.destination }, { 'stays.destination': q.destination }, { 'itinerary.places': q.destination }] });
  if (q.noCountry === 'true') and.push({ $or: [{ country: null }, { country: { $exists: false } }, { country: /^\s*$/ }] });
  else if (q.country) and.push({ country: new RegExp(`^\\s*${escapeRx(String(q.country).trim())}\\s*$`, 'i') });
  if (isNum(q.nights)) and.push({ nights: Number(q.nights) });
  if (isNum(q.nightsNear)) { const n = Number(q.nightsNear); and.push({ nights: { $gte: n - 1, $lte: n + 1 } }); }
  return and.length ? { $and: and } : {};
}

// Normalise the payload: trimmed lists without blanks, refs as ids, and every
// stay's destination and day place also listed in `destinations`.
const idsOf = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map(refId).filter(isId).map(String))];
function beforeWrite(body) {
  const b = { ...body };
  for (const k of ['highlights', 'includes', 'inclusions', 'exclusions']) {
    const l = cleanList(b[k]);
    if (l) b[k] = l;
  }
  if (Array.isArray(b.cities)) b.cities = idsOf(b.cities);
  if (Array.isArray(b.itinerary)) {
    b.itinerary = b.itinerary.map((d) => ({
      title: String(d?.title ?? '').trim(), sightseeing: String(d?.sightseeing ?? '').trim(), description: String(d?.description ?? '').trim(),
      places: idsOf(d?.places),
    }));
  }
  if (Array.isArray(b.stays)) {
    b.stays = b.stays
      .map((s) => ({ destination: refId(s?.destination) || undefined, nights: s?.nights === '' || s?.nights == null ? null : Number(s.nights) || 0 }))
      .filter((s) => s.destination);
  }
  // (Only when the places themselves are sent, so a partial update can't drop any.)
  if (Array.isArray(b.destinations) || Array.isArray(b.stays)) {
    const ids = [
      ...(b.destinations || []).map(refId),
      ...(b.stays || []).map((s) => s.destination),
      ...(b.itinerary || []).flatMap((d) => d.places || []),
    ].filter(Boolean).map(String);
    b.destinations = [...new Set(ids)];
  }
  if (b.startingPrice === '' || b.startingPrice == null) delete b.startingPrice;
  return b;
}

// ?search also finds packages by place / city name.
const searchFields = ['name', 'highlights', 'country'];
const searchRefs = [
  { path: 'destinations', model: Destination, fields: ['name'] },
  { path: 'stays.destination', model: Destination, fields: ['name'] },
  { path: 'itinerary.places', model: Destination, fields: ['name'] },
  { path: 'cities', model: City, fields: ['name'] },
];
async function searchOr(search) {
  const rx = new RegExp(escapeRx(String(search).trim()), 'i');
  const or = searchFields.map((f) => ({ [f]: rx }));
  const [destIds, cityIds] = await Promise.all([
    Destination.find({ name: rx }).select('_id').limit(500).lean(),
    City.find({ name: rx }).select('_id').limit(500).lean(),
  ]);
  if (destIds.length) {
    const ids = destIds.map((d) => d._id);
    or.push({ destinations: { $in: ids } }, { 'stays.destination': { $in: ids } }, { 'itinerary.places': { $in: ids } });
  }
  if (cityIds.length) or.push({ cities: { $in: cityIds.map((c) => c._id) } });
  return { $or: or };
}

const crud = crudFactory(TourPackage, {
  searchFields,
  searchRefs,
  sort: 'nights name',
  populate,
  beforeWrite,
  advancedFilter: packageFilter,
});

// ?nightsNear sorts by closeness to N, which Mongo's sort can't express — the
// candidate set is small (±1 night), so it is ordered in memory.
const list = asyncHandler(async (req, res, next) => {
  if (!isNum(req.query.nightsNear)) return crud.list(req, res, next);
  const n = Number(req.query.nightsNear);
  const { nightsNear, ...rest } = req.query;
  const base = { ...packageFilter(rest) };
  const and = [...(base.$and || []), { nights: { $gte: n - 1, $lte: n + 1 } }];
  if (rest.search && String(rest.search).trim()) {
    and.push(await searchOr(rest.search));
  }
  if (rest.isActive !== undefined) and.push({ isActive: rest.isActive === 'true' ? { $ne: false } : false });
  const all = await TourPackage.find({ $and: and }).populate(populate).limit(500);
  all.sort((a, b) => Math.abs(a.nights - n) - Math.abs(b.nights - n) || a.nights - b.nights || String(a.name).localeCompare(String(b.name)));
  const meta = paginate(req.query, all.length);
  return ok(res, all.slice(meta.skip, meta.skip + meta.limit), meta);
});

// GET /api/tour-packages/countries — how many packages each country has
// (names grouped ignoring case / spaces). Drives the Countries column of
// Settings › Tour Packages. Registered before the CRUD routes so it isn't read as an :id.
const countries = asyncHandler(async (req, res) => {
  const groups = await TourPackage.aggregate([
    { $project: { c: { $trim: { input: { $ifNull: ['$country', ''] } } } } },
    { $group: { _id: { $toLower: '$c' }, country: { $first: '$c' }, packages: { $sum: 1 } } },
  ]);
  const list = groups
    .map((g) => ({ country: g.country || 'No country', packages: g.packages }))
    .sort((a, b) => (a.country === 'No country') - (b.country === 'No country') || a.country.localeCompare(b.country));
  return ok(res, { countries: list, total: groups.reduce((s, g) => s + g.packages, 0) });
});

export const tourPackageRoutes = Router();
tourPackageRoutes.get('/countries', protect, countries);
tourPackageRoutes.use(makeCrudRouter({ ...crud, list }, { perm: 'masterdata' }));
