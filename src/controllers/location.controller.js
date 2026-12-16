import { City } from '../models/City.js';
import { State } from '../models/State.js';
import { Destination } from '../models/Destination.js';
import { TourPackage } from '../models/TourPackage.js';
import { Hotel } from '../models/Hotel.js';
import { TransportService } from '../models/TransportService.js';
import { TravelActivity } from '../models/TravelActivity.js';
import { InclusionExclusion } from '../models/InclusionExclusion.js';
import { Option } from '../models/Option.js';
import { AssignmentRule } from '../models/LeadModels.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { ok } from '../utils/apiResponse.js';
import { ApiError } from '../utils/ApiError.js';
import { escapeRx } from '../utils/search.js';

// Country names live as plain strings on states, destinations and packages,
// so a country is matched exactly but ignoring case and surrounding spaces.
const countryRx = (v) => new RegExp(`^\\s*${escapeRx(String(v).trim())}\\s*$`, 'i');

// Everything that belongs to a country: its states, the cities in those states,
// its destinations, and the tour packages of that country or whose places are
// all among those destinations. All queries run inside the caller's tenant
// context (tenantPlugin), so only the caller's organization is touched.
async function countryFootprint(country) {
  const rx = countryRx(country);
  const [states, dests] = await Promise.all([
    State.find({ country: rx }).select('_id').lean(),
    Destination.find({ country: rx }).select('_id cities').lean(),
  ]);
  const stateIds = states.map((s) => s._id);
  const destIds = dests.map((d) => d._id);
  // Cities in its states, plus state-less cities linked only to its destinations.
  const linked = [...new Set(dests.flatMap((d) => (d.cities || []).map(String)))];
  const [inStates, looseLinked, usedElsewhere] = await Promise.all([
    City.find({ state: { $in: stateIds } }).select('_id').lean(),
    linked.length ? City.find({ _id: { $in: linked }, $or: [{ state: null }, { state: { $exists: false } }] }).select('_id').lean() : [],
    linked.length ? Destination.distinct('cities', { _id: { $nin: destIds }, cities: { $in: linked } }) : [],
  ]);
  const elsewhere = new Set(usedElsewhere.map(String));
  const cityIds = [...inStates, ...looseLinked.filter((c) => !elsewhere.has(String(c._id)))].map((c) => c._id);

  const pkgOr = [{ country: rx }];
  if (destIds.length) {
    // Packages with at least one place, none of them outside the deleted set.
    pkgOr.push({ $and: [{ 'destinations.0': { $exists: true } }, { destinations: { $not: { $elemMatch: { $nin: destIds } } } }] });
  }
  const pkgs = await TourPackage.find({ $or: pkgOr }).select('_id').lean();
  return { stateIds, destIds, cityIds, pkgIds: pkgs.map((p) => p._id) };
}

const countsOf = (f) => ({
  states: f.stateIds.length,
  cities: f.cityIds.length,
  destinations: f.destIds.length,
  packages: f.pkgIds.length,
});

function countryParam(req) {
  const country = String(req.params.country || '').trim();
  if (!country || country.toLowerCase() === 'no country') throw ApiError.badRequest('Pick a country to delete');
  return country;
}

// GET /api/locations/countries/:country/summary — what deleting it would remove.
export const countrySummary = asyncHandler(async (req, res) => {
  const country = countryParam(req);
  return ok(res, { country, ...countsOf(await countryFootprint(country)) });
});

// DELETE /api/locations/countries/:country — removes the country's states,
// cities, destinations and tour packages, and drops the deleted places from
// everything else that lists them (hotels, transport, activities, inclusion /
// exclusion presets, vehicle types, lead-assignment rules, other packages).
// Trips, quotes and bookings keep their historical references untouched.
export const deleteCountry = asyncHandler(async (req, res) => {
  const country = countryParam(req);
  const f = await countryFootprint(country);
  const { destIds, cityIds, stateIds, pkgIds } = f;

  const pulled = {};
  if (destIds.length) {
    const inDest = { $in: destIds };
    const pull = { $pull: { destinations: inDest } };
    const [hotels, transport, activities, presets, options, rules] = await Promise.all([
      Hotel.updateMany({ destinations: inDest }, pull),
      TransportService.updateMany({ destinations: inDest }, pull),
      TravelActivity.updateMany({ destinations: inDest }, pull),
      InclusionExclusion.updateMany({ destinations: inDest }, pull),
      Option.updateMany({ destinations: inDest }, pull),
      AssignmentRule.updateMany({ 'conditions.destinations': inDest }, { $pull: { 'conditions.destinations': inDest } }),
    ]);
    // Packages that are kept (other countries) but also listed one of these places.
    const keptPkgs = await TourPackage.updateMany(
      { _id: { $nin: pkgIds }, $or: [{ destinations: inDest }, { 'stays.destination': inDest }] },
      { $pull: { destinations: inDest, stays: { destination: inDest } } }
    );
    // ($[] needs the array to exist, so day places are pulled only where listed.)
    await TourPackage.updateMany({ _id: { $nin: pkgIds }, 'itinerary.places': inDest }, { $pull: { 'itinerary.$[].places': inDest } });
    Object.assign(pulled, {
      hotels: hotels.modifiedCount,
      transport: transport.modifiedCount,
      activities: activities.modifiedCount,
      inclusionsExclusions: presets.modifiedCount,
      vehicleTypes: options.modifiedCount,
      assignmentRules: rules.modifiedCount,
      packages: keptPkgs.modifiedCount,
    });
  }
  if (cityIds.length) {
    const inCity = { $in: cityIds };
    await Promise.all([
      TourPackage.updateMany({ _id: { $nin: pkgIds }, cities: inCity }, { $pull: { cities: inCity } }),
      Destination.updateMany({ _id: { $nin: destIds }, cities: inCity }, { $pull: { cities: inCity } }),
      Hotel.updateMany({ 'location.cityRef': inCity }, { $unset: { 'location.cityRef': 1 } }),
    ]);
  }
  if (stateIds.length) {
    const inState = { $in: stateIds };
    await Promise.all([
      Destination.updateMany({ _id: { $nin: destIds }, state: inState }, { $unset: { state: 1 } }),
      Hotel.updateMany({ 'location.stateRef': inState }, { $unset: { 'location.stateRef': 1 } }),
    ]);
  }

  const [pk, ds, ct, st] = await Promise.all([
    pkgIds.length ? TourPackage.deleteMany({ _id: { $in: pkgIds } }) : { deletedCount: 0 },
    destIds.length ? Destination.deleteMany({ _id: { $in: destIds } }) : { deletedCount: 0 },
    cityIds.length ? City.deleteMany({ _id: { $in: cityIds } }) : { deletedCount: 0 },
    stateIds.length ? State.deleteMany({ _id: { $in: stateIds } }) : { deletedCount: 0 },
  ]);

  return ok(res, {
    country,
    deleted: { states: st.deletedCount, cities: ct.deletedCount, destinations: ds.deletedCount, packages: pk.deletedCount },
    pulled,
  });
});
