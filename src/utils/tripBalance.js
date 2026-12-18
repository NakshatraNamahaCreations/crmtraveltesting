import { Booking } from '../models/Booking.js';
import { Installment } from '../models/Installment.js';

/*
 * What the customer still owes on a trip — the same numbers the trip's
 * Accounting > Payments tab shows ("+ paid / total"):
 *   total = booking.totalAmount (package + admin-added extras), falling back
 *           to the sum of the incoming instalment schedule;
 *   paid  = sum of paidAmount logged against the incoming instalments.
 * A trip may only be marked Completed once nothing is pending.
 */

const round = (n) => Math.round(Number(n) || 0);

function summarise(booking, insts) {
  const paid = insts.reduce((s, r) => s + (Number(r.paidAmount) || 0), 0);
  const schedule = insts.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const total = Number(booking?.totalAmount) || schedule;
  return { total: round(total), paid: round(paid), pending: Math.max(0, round(total - paid)), currency: booking?.currency || 'INR' };
}

/** Balance of one trip, by query id and/or booking. */
export async function tripBalance({ queryId, booking } = {}) {
  const b = booking || (queryId ? await Booking.findOne({ query: queryId, status: { $ne: 'cancelled' } }).sort('-createdAt').select('totalAmount currency query').lean() : null);
  const qId = queryId || b?.query?._id || b?.query;
  if (!b && !qId) return { total: 0, paid: 0, pending: 0, currency: 'INR' };
  const filter = { direction: 'incoming', ...(qId ? { query: qId } : { booking: b._id }) };
  const insts = await Installment.find(filter).select('amount paidAmount').lean();
  return summarise(b, insts);
}

/** Balances for many trips at once: Map(queryId string -> balance). */
export async function tripBalances(queryIds) {
  const out = new Map();
  if (!queryIds?.length) return out;
  const [bookings, insts] = await Promise.all([
    Booking.find({ query: { $in: queryIds }, status: { $ne: 'cancelled' } }).sort('createdAt').select('totalAmount currency query').lean(),
    Installment.find({ query: { $in: queryIds }, direction: 'incoming' }).select('amount paidAmount query').lean(),
  ]);
  const bookingOf = new Map(bookings.map((b) => [String(b.query), b])); // latest wins
  const instsOf = new Map();
  for (const r of insts) {
    const k = String(r.query);
    if (!instsOf.has(k)) instsOf.set(k, []);
    instsOf.get(k).push(r);
  }
  for (const id of queryIds) out.set(String(id), summarise(bookingOf.get(String(id)), instsOf.get(String(id)) || []));
  return out;
}

const inr = (n, cur = 'INR') => (cur === 'INR' ? `₹${round(n).toLocaleString('en-IN')}` : `${cur} ${round(n).toLocaleString('en-IN')}`);

/** The 400 message used whenever completion is refused. */
export const pendingMessage = (bal) => `Cannot mark as Completed: ${inr(bal.pending, bal.currency)} still pending from the customer (received ${inr(bal.paid, bal.currency)} of ${inr(bal.total, bal.currency)}).`;
