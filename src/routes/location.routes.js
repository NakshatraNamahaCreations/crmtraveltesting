import { Router } from 'express';
import { City } from '../models/City.js';
import { State } from '../models/State.js';
import { Destination } from '../models/Destination.js';
import { crudFactory } from '../utils/crudFactory.js';
import { escapeRx } from '../utils/search.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { ok } from '../utils/apiResponse.js';
import { makeCrudRouter } from './_crudRouter.js';
import { authorize, can } from '../middleware/auth.js';
import { countrySummary, deleteCountry } from '../controllers/location.controller.js';

const W = { perm: 'masterdata' };
const stampCreator = (req) => ({ createdBy: req.user._id });

// Countries are stored as names on states and destinations ("Vietnam"), so
// they are matched ignoring case and surrounding spaces.
const countryRx = (v) => new RegExp(`^\\s*${escapeRx(String(v).trim())}\\s*$`, 'i');
const isId = (v) => /^[a-f\d]{24}$/i.test(String(v || ''));

// ?country=Vietnam → states of that country.
export const stateRoutes = makeCrudRouter(
  crudFactory(State, {
    searchFields: ['name', 'country'],
    sort: 'name',
    injectOnCreate: stampCreator,
    advancedFilter: (q) => (q.country ? { country: countryRx(q.country) } : {}),
  }),
  W
);

// ?state=<id> | ?state=none (cities with no state) | ?country=Vietnam (cities in that country's states)
export const cityRoutes = makeCrudRouter(
  crudFactory(City, {
    searchFields: ['name'],
    populate: [{ path: 'state', select: 'name country' }],
    sort: 'name',
    injectOnCreate: stampCreator,
    advancedFilter: async (q) => {
      if (q.state === 'none') return { $and: [{ $or: [{ state: null }, { state: { $exists: false } }] }] };
      if (isId(q.state)) return { state: q.state };
      if (q.country) {
        // Cities in the country's states, plus cities linked to its destinations.
        const [states, dests] = await Promise.all([
          State.find({ country: countryRx(q.country) }).select('_id').lean(),
          Destination.find({ country: countryRx(q.country) }).select('cities').lean(),
        ]);
        const linked = dests.flatMap((d) => d.cities || []);
        return { $and: [{ $or: [{ state: { $in: states.map((s) => s._id) } }, { _id: { $in: linked } }] }] };
      }
      return {};
    },
  }),
  W
);

// GET /api/locations/countries — every country used by a state or destination,
// with how many states, cities and destinations it has. Drives the left column
// of Settings › Destinations & Places.
export const locationRoutes = Router();
locationRoutes.get(
  '/countries',
  asyncHandler(async (req, res) => {
    const norm = (c) => String(c || '').trim();
    const [states, dests, cityCounts] = await Promise.all([
      State.find().select('country').lean(),
      Destination.find().select('country').lean(),
      City.aggregate([{ $match: { state: { $ne: null } } }, { $group: { _id: '$state', n: { $sum: 1 } } }]),
    ]);
    const cityByState = Object.fromEntries(cityCounts.map((c) => [String(c._id), c.n]));
    const stateCountry = {};
    const rows = new Map();
    const row = (name) => {
      const key = name.toLowerCase();
      if (!rows.has(key)) rows.set(key, { country: name, states: 0, cities: 0, destinations: 0 });
      return rows.get(key);
    };
    for (const s of states) {
      const c = norm(s.country) || 'No country';
      stateCountry[String(s._id)] = c;
      row(c).states += 1;
    }
    for (const [stateId, n] of Object.entries(cityByState)) {
      const c = stateCountry[stateId];
      if (c) row(c).cities += n;
    }
    for (const d of dests) row(norm(d.country) || 'No country').destinations += 1;
    const unassignedCities = await City.countDocuments({ $or: [{ state: null }, { state: { $exists: false } }] });
    const list = [...rows.values()].sort((a, b) => (a.country === 'No country') - (b.country === 'No country') || a.country.localeCompare(b.country));
    return ok(res, { countries: list, unassignedCities });
  })
);

// Deleting a whole country (its states, cities, destinations and tour packages).
// Admins and managers only, and only with the master-data delete permission.
const countryGuard = [authorize('admin', 'manager'), can('masterdata.delete')];
locationRoutes.get('/countries/:country/summary', countryGuard, countrySummary);
locationRoutes.delete('/countries/:country', countryGuard, deleteCountry);
