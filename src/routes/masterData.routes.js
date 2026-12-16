import { Destination } from '../models/Destination.js';
import { QuerySource } from '../models/QuerySource.js';
import { Tag } from '../models/Tag.js';
import { InclusionExclusion } from '../models/InclusionExclusion.js';
import { crudFactory } from '../utils/crudFactory.js';
import { escapeRx } from '../utils/search.js';
import { ApiError } from '../utils/ApiError.js';
import { makeCrudRouter } from './_crudRouter.js';

// Sales reps may create destinations/sources/tags on the fly from the query form.
const openWrite = { perm: 'masterdata' };

// Day-wise itineraries per trip length: trimmed, nights a whole number, and
// one itinerary per (nights, name) — two of the same length need different
// names. Saving `itineraries` also clears the legacy single `itinerary`
// (the client sends it migrated as one of the entries).
const cleanDay = (d) => ({
  title: String(d?.title ?? '').trim(), sightseeing: String(d?.sightseeing ?? '').trim(), description: String(d?.description ?? '').trim(),
});
function destinationBeforeWrite(body) {
  const b = { ...body };
  if (Array.isArray(b.itinerary)) b.itinerary = b.itinerary.map(cleanDay);
  if (b.itineraries === undefined) return b;
  if (!Array.isArray(b.itineraries)) throw ApiError.badRequest('Itineraries must be a list', [{ field: 'itineraries', message: 'Itineraries must be a list' }]);
  const seen = new Map();
  const details = [];
  b.itineraries = b.itineraries.map((it, i) => {
    const nights = Number(it?.nights);
    if (it?.nights === '' || it?.nights == null || !Number.isInteger(nights) || nights < 0 || nights > 60) {
      details.push({ field: `itineraries.${i}.nights`, message: 'Nights must be a whole number from 0 to 60' });
    }
    const name = String(it?.name ?? '').trim();
    const key = `${nights}|${name.toLowerCase()}`;
    if (seen.has(key)) {
      details.push({ field: `itineraries.${i}.name`, message: `There is already a ${nights}N/${nights + 1}D itinerary${name ? ` named “${name}”` : ' without a name'} — give this one a different name` });
    }
    seen.set(key, i);
    const out = { nights, name, days: (Array.isArray(it?.days) ? it.days : []).map(cleanDay) };
    if (it?._id && /^[a-f\d]{24}$/i.test(String(it._id))) out._id = it._id;
    return out;
  });
  if (details.length) throw ApiError.badRequest(details.map((d) => d.message).join('; '), details);
  b.itineraries.sort((x, y) => x.nights - y.nights || x.name.localeCompare(y.name));
  b.itinerary = [];
  return b;
}

export const destinationRoutes = makeCrudRouter(
  crudFactory(Destination, {
    beforeWrite: destinationBeforeWrite,
    searchFields: ['name', 'country', 'region'],
    filterFields: ['region'],
    sort: 'name',
    populate: [{ path: 'state', select: 'name' }, { path: 'cities', select: 'name' }],
    // ?country=Vietnam (or "No country"), ?state=<id>, ?cities=<id,id> (linked to any of them)
    advancedFilter: (q) => {
      const f = {};
      if (q.country === 'No country') f.$and = [{ $or: [{ country: null }, { country: '' }, { country: { $exists: false } }] }];
      else if (q.country) f.country = exactI(q.country);
      if (q.state && isId(q.state)) f.state = q.state;
      const cityIds = String(q.cities || '').split(',').map((x) => x.trim()).filter(isId);
      if (cityIds.length) f.cities = { $in: cityIds };
      return f;
    },
  }),
  { perm: 'masterdata' }
);

export const querySourceRoutes = makeCrudRouter(crudFactory(QuerySource), openWrite);

export const tagRoutes = makeCrudRouter(
  crudFactory(Tag, { beforeWrite: (body) => ({ ...body, name: String(body.name).toLowerCase().trim() }) }),
  openWrite
);

// Inclusion / exclusion lines.
//  Settings page filters: ?country=Vietnam &destination=<id> &nights=5
//  Quote defaults:        ?forDestinations=<id,id> &forNights=5
//    → a line is used when (its destinations include one of the trip's) OR
//      (it names no destination AND its country is the trip's country or empty),
//      AND its package lengths include the quote's nights (or it lists none).
const isId = (x) => /^[a-f\d]{24}$/i.test(String(x));
const exactI = (v) => new RegExp(`^\\s*${escapeRx(String(v).trim())}\\s*$`, 'i');
const noList = (f) => [{ [f]: { $size: 0 } }, { [f]: { $exists: false } }];

async function incExcFilter(q) {
  const and = [];
  if (q.country) and.push({ country: exactI(q.country) });
  if (q.destination && isId(q.destination)) and.push({ destinations: q.destination });
  if (q.nights !== undefined && q.nights !== '' && !Number.isNaN(Number(q.nights))) and.push({ nights: Number(q.nights) });

  const ids = String(q.forDestinations || '').split(',').map((x) => x.trim()).filter(isId);
  if (ids.length) {
    const countries = [...new Set((await Destination.find({ _id: { $in: ids } }).select('country').lean()).map((d) => d.country).filter(Boolean))];
    and.push({
      $or: [
        { destinations: { $in: ids } },
        {
          $and: [
            { $or: noList('destinations') },
            { $or: [{ country: { $in: countries.map(exactI) } }, { country: { $in: [null, ''] } }, { country: { $exists: false } }] },
          ],
        },
      ],
    });
  }
  if (q.forNights !== undefined && q.forNights !== '' && !Number.isNaN(Number(q.forNights))) {
    and.push({ $or: [...noList('nights'), { nights: Number(q.forNights) }] });
  }
  return and.length ? { $and: and } : {};
}

export const inclusionExclusionRoutes = makeCrudRouter(
  crudFactory(InclusionExclusion, {
    searchFields: ['text', 'country'],
    filterFields: ['type'],
    sort: 'country -type order createdAt',
    populate: [{ path: 'destinations', select: 'name country' }],
    advancedFilter: incExcFilter,
  }),
  { perm: 'masterdata' }
);
