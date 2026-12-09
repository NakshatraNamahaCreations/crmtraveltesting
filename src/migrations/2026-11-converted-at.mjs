// Backfill Query.convertedAt for trips converted before the field existed, so
// the Converted tab can list the latest conversions first.
//
// Each trip's time comes from, in order:
//   1. its latest conversion in the activity log ("converted to booking from
//      quote #…" or "updated stage from … to Converted")
//   2. its latest booking's creation time
//   3. its accepted quote's last update
//   4. the trip's own last update
//
// Dry run by default (prints what it would set); --apply writes. Only trips
// without convertedAt are touched, so it is safe to re-run.
//   node src/migrations/2026-11-converted-at.mjs [--apply]
import mongoose from 'mongoose';
import { env } from '../config/env.js';

const APPLY = process.argv.includes('--apply');

await mongoose.connect(env.mongoUri);
const db = mongoose.connection.db;
const queries = db.collection('queries');

const trips = await queries
  .find({ status: { $in: ['converted', 'on_trip', 'past'] }, convertedAt: null })
  .project({ queryNumber: 1, status: 1, updatedAt: 1, organization: 1 })
  .toArray();
const ids = trips.map((t) => t._id);

const latestBy = async (collection, match, field) => {
  const rows = await db.collection(collection).aggregate([
    { $match: { query: { $in: ids }, ...match } },
    { $group: { _id: '$query', at: { $max: `$${field}` } } },
  ]).toArray();
  return new Map(rows.map((r) => [String(r._id), r.at]));
};

const fromActivity = await latestBy('activities', {
  $or: [{ message: /^converted to booking/i }, { message: /to Converted$/i }],
}, 'createdAt');
const fromBooking = await latestBy('bookings', {}, 'createdAt');
const fromQuote = await latestBy('quotes', { status: 'accepted' }, 'updatedAt');

const tally = { activity: 0, booking: 0, quote: 0, updatedAt: 0 };
const ops = trips.map((t) => {
  const id = String(t._id);
  let at; let src;
  if (fromActivity.get(id)) { at = fromActivity.get(id); src = 'activity'; }
  else if (fromBooking.get(id)) { at = fromBooking.get(id); src = 'booking'; }
  else if (fromQuote.get(id)) { at = fromQuote.get(id); src = 'quote'; }
  else { at = t.updatedAt; src = 'updatedAt'; }
  tally[src] += 1;
  if (!APPLY) console.log(`#${String(t.queryNumber).padStart(4, '0')}  ${t.status.padEnd(9)}  ${new Date(at).toISOString()}  (${src})`);
  return { updateOne: { filter: { _id: t._id, convertedAt: null }, update: { $set: { convertedAt: at } } } };
});

console.log(`\n${trips.length} trips without convertedAt — from activity ${tally.activity}, booking ${tally.booking}, quote ${tally.quote}, last update ${tally.updatedAt}`);
if (APPLY && ops.length) {
  const r = await queries.bulkWrite(ops, { ordered: false });
  console.log(`Updated ${r.modifiedCount}.`);
} else if (!APPLY) {
  console.log('Dry run — nothing written. Re-run with --apply to save.');
}
await mongoose.disconnect();
process.exit(0);
