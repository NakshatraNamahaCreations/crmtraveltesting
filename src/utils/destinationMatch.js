import mongoose from 'mongoose';
import { Destination } from '../models/Destination.js';
import { escapeRx } from './search.js';

// "Does this hotel / transport / activity belong to these trip destinations?"
// Tags are not always set (or set wrongly by old imports), so a record also
// matches when its city / route / name mentions the destination's name.

const toIds = (v) =>
  (Array.isArray(v) ? v : String(v || '').split(','))
    .map((s) => String(s).trim())
    .filter((s) => mongoose.isValidObjectId(s));

const FIELDS = {
  hotel: ['name', 'location.city', 'location.label', 'location.state', 'location.country', 'location.locality'],
  transport: ['from', 'to', 'name'],
  activity: ['name', 'pickupLocations', 'dropLocations'],
};

/** A `{ $or: [...] }` matching records of `kind` for the given destination ids, or null. */
export async function destinationClause(kind, rawIds) {
  const ids = toIds(rawIds);
  if (!ids.length) return null;
  const dests = await Destination.find({ _id: { $in: ids } }).select('name').lean();
  const or = [{ destinations: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } }];
  for (const d of dests) {
    const name = String(d.name || '').trim();
    if (name.length < 3) continue;
    const rx = new RegExp(`\\b${escapeRx(name)}\\b`, 'i');
    for (const f of FIELDS[kind] || []) or.push({ [f]: rx });
  }
  return { $or: or };
}

/** Adds the clause to a filter without clobbering an existing search $or. */
export function addClause(filter, clause) {
  if (!clause) return filter;
  filter.$and = [...(filter.$and || []), clause];
  return filter;
}
