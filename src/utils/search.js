// One way to read a search box, used by every list.
//   "Mr. Rohit"          → name "Rohit"
//   "+91 98765 43210"    → phone digits "9876543210" (last 10 digits)
//   "#0021", "Trip 21"   → number 21
//   "INV-12"             → number 12
//   "rohit@example.com"  → email
import { User } from '../models/User.js';

export const escapeRx = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const SALUTATION = /^(mr|mrs|ms|miss|dr|master|mx)\.?\s+/i;

export function parseSearch(raw) {
  const text = String(raw ?? '').trim().slice(0, 100);
  if (!text) return null;
  const name = text.replace(SALUTATION, '').trim() || text;
  const rx = new RegExp(escapeRx(name).replace(/\s+/g, '\\s+'), 'i');
  // Words in any order: "Rohit Malhotra" also finds "Malhotra, Rohit".
  const words = name.split(/\s+/).filter((w) => w.length > 1);
  const allWords = words.length > 1 ? words.map((w) => new RegExp(escapeRx(w), 'i')) : null;

  // Looks like a phone or a number: only digits, spaces, + - ( ) # and a short prefix.
  const numberish = text.replace(/^(trip|tr|booking|bk|inv|invoice|pi|proforma|txn|q|query)\s*[-#:]?\s*/i, '');
  const digitsOnly = /^[+#\d\s()./-]+$/.test(numberish) ? numberish.replace(/\D/g, '') : '';
  const number = digitsOnly && digitsOnly.length <= 9 ? Number(digitsOnly) : null;
  const phone = digitsOnly.length >= 4 ? (digitsOnly.length > 10 ? digitsOnly.slice(-10) : digitsOnly) : '';
  const phoneRx = phone ? new RegExp(escapeRx(phone)) : null;

  return { text, name, rx, allWords, number, digits: digitsOnly, phoneRx, isEmail: text.includes('@') };
}

/** $or clauses for a guest block (guest.name / guest.email / guest.phones.number). */
export function guestOr(s, prefix = 'guest') {
  const or = [{ [`${prefix}.name`]: s.rx }, { [`${prefix}.email`]: s.rx }];
  if (s.allWords) or.push({ $and: s.allWords.map((w) => ({ [`${prefix}.name`]: w })) });
  or.push({ [`${prefix}.phones.number`]: s.phoneRx || s.rx });
  return or;
}

/** Ids of users whose name matches (to search by salesperson / assignee). */
export async function userIdsMatching(s) {
  if (!s || s.digits) return [];
  return (await User.find({ name: s.rx }).select('_id').limit(50).lean()).map((u) => u._id);
}

/**
 * $or clauses for Booking lists (bookings, hotel bookings, quote diff, invoices):
 * guest, booking no., trip no., title, salesperson, hotels/services booked,
 * proforma / GST invoice numbers.
 */
export async function bookingSearchOr(s) {
  const [{ Query }, { ServiceBooking }, { ProformaInvoice }, { GstInvoice }] = await Promise.all([
    import('../models/Query.js'),
    import('../models/ServiceBooking.js'),
    import('../models/ProformaInvoice.js'),
    import('../models/GstInvoice.js'),
  ]);
  const or = [...guestOr(s), { title: s.rx }];
  const queryIds = new Set();
  if (s.number != null) {
    or.push({ bookingNumber: s.number });
    const [q, pi, gi] = await Promise.all([
      Query.find({ queryNumber: s.number }).select('_id').lean(),
      ProformaInvoice.find({ invoiceNumber: s.number }).select('query').lean(),
      GstInvoice.find({ invoiceNumber: s.number }).select('query').lean(),
    ]);
    [...q.map((x) => x._id), ...pi.map((x) => x.query), ...gi.map((x) => x.query)].filter(Boolean).forEach((id) => queryIds.add(String(id)));
  }
  if (!s.digits) {
    const svc = await ServiceBooking.find({ $or: [{ name: s.rx }, { city: s.rx }] }).select('query').limit(300).lean();
    svc.forEach((x) => x.query && queryIds.add(String(x.query)));
    const owners = await userIdsMatching(s);
    if (owners.length) or.push({ owner: { $in: owners } });
  }
  if (queryIds.size) or.push({ query: { $in: [...queryIds] } });
  return or;
}
