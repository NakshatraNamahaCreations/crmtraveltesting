/* Demo data for every CRM page — trips in every pipeline stage, quotes built
   from the real imported hotel/transport/activity rates, bookings, payment
   schedules (paid / verified / overdue / upcoming), supplier payments,
   accounts + transactions, proforma & GST invoices, tasks, hotel notes and
   extra staff users.

   Goes through the REST API (not the models) so every side effect the app
   normally produces — instalments, service bookings, notifications, activity
   log, query sync — happens exactly as it would for a real user.

   Prereqs: `npm run seed` + `npm run import:all` done, and the API running.
   Usage:   npm run seed:demo            (API_URL defaults to http://localhost:$PORT/api)
   Re-run safe: trips are tagged referenceId DEMO-xxx and skipped if present. */
import 'dotenv/config';

const BASE = process.env.API_URL || `http://localhost:${process.env.PORT || 5000}/api`;
let AUTH = {};

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...AUTH },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${json.message || JSON.stringify(json)}`);
  return json;
}
const get = async (p) => (await api(p)).data;
const post = async (p, body) => (await api(p, { method: 'POST', body })).data;
const patch = async (p, body) => (await api(p, { method: 'PATCH', body })).data;
// List endpoints cap `limit` at 100 — walk every page.
async function getAll(p) {
  const out = [];
  for (let page = 1; ; page++) {
    const r = await api(`${p}${p.includes('?') ? '&' : '?'}limit=100&page=${page}`);
    out.push(...(r.data || []));
    if (!r.meta || page >= r.meta.totalPages) return out;
  }
}

// ---------- date helpers (relative to today so the data always looks "live") ----------
const TODAY = new Date();
TODAY.setHours(0, 0, 0, 0);
const day = (offset) => {
  const d = new Date(TODAY);
  d.setDate(d.getDate() + offset);
  return d;
};
const iso = (d) => d.toISOString();

// Deterministic pseudo-random so re-runs on an empty DB produce the same data.
let seed = 42;
const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

// ---------- the guests ----------
// stage: where the trip should end up. offset: trip start relative to today.
const TRIPS = [
  // New leads — no quote yet
  { stage: 'new_query', name: 'Ananya Iyer', sal: 'Ms.', city: 'Bengaluru', adults: 2, kids: [], nights: 5, offset: 45, src: 'Website', tags: ['honeymoon'] },
  { stage: 'new_query', name: 'Rohit Malhotra', sal: 'Mr.', city: 'Delhi', adults: 4, kids: [9, 6], nights: 6, offset: 60, src: 'Google Ads', tags: ['family'] },
  { stage: 'new_query', name: 'Priya Nair', sal: 'Mrs.', city: 'Kochi', adults: 2, kids: [4], nights: 4, offset: 75, src: 'Instagram', tags: ['family'] },
  { stage: 'new_query', name: 'Vikram Desai', sal: 'Mr.', city: 'Pune', adults: 10, kids: [], nights: 5, offset: 90, src: 'B2B', tags: ['group'] },
  { stage: 'new_query', name: 'Sneha Kulkarni', sal: 'Ms.', city: 'Mumbai', adults: 2, kids: [], nights: 4, offset: 38, src: 'WhatsApp', tags: ['budget'] },
  // Quoting in progress
  { stage: 'in_progress', name: 'Arjun Mehta', sal: 'Mr.', city: 'Ahmedabad', adults: 2, kids: [], nights: 5, offset: 28, src: 'Website', tags: ['honeymoon', 'luxury'], quotes: 2 },
  { stage: 'in_progress', name: 'Kavya Reddy', sal: 'Mrs.', city: 'Hyderabad', adults: 3, kids: [11], nights: 6, offset: 35, src: 'Referral', tags: ['family'], quotes: 1 },
  { stage: 'in_progress', name: 'Siddharth Rao', sal: 'Mr.', city: 'Chennai', adults: 2, kids: [], nights: 3, offset: 20, src: 'Instagram', tags: ['budget'], quotes: 1 },
  { stage: 'in_progress', name: 'Meera Joshi', sal: 'Ms.', city: 'Jaipur', adults: 6, kids: [8, 12], nights: 5, offset: 50, src: 'Google Ads', tags: ['family', 'group'], quotes: 2 },
  { stage: 'in_progress', name: 'Karan Singh', sal: 'Mr.', city: 'Chandigarh', adults: 2, kids: [], nights: 4, offset: 24, src: 'WhatsApp', tags: ['honeymoon'], quotes: 1 },
  { stage: 'in_progress', name: 'Neha Gupta', sal: 'Mrs.', city: 'Lucknow', adults: 2, kids: [7], nights: 5, offset: 42, src: 'Walk-in', tags: ['family'], quotes: 1 },
  // Converted (booked, upcoming)
  { stage: 'converted', name: 'Rahul Verma', sal: 'Mr.', city: 'Delhi', adults: 2, kids: [], nights: 5, offset: 12, src: 'Website', tags: ['honeymoon'], pay: 'half' },
  { stage: 'converted', name: 'Divya Menon', sal: 'Mrs.', city: 'Bengaluru', adults: 4, kids: [10], nights: 6, offset: 18, src: 'Referral', tags: ['family'], pay: 'half_unverified' },
  { stage: 'converted', name: 'Aditya Banerjee', sal: 'Mr.', city: 'Kolkata', adults: 2, kids: [], nights: 4, offset: 7, src: 'Google Ads', tags: ['luxury'], pay: 'none_overdue' },
  { stage: 'converted', name: 'Pooja Shah', sal: 'Ms.', city: 'Surat', adults: 8, kids: [], nights: 5, offset: 30, src: 'B2B', tags: ['group'], pay: 'half' },
  { stage: 'converted', name: 'Manish Tiwari', sal: 'Mr.', city: 'Bhopal', adults: 2, kids: [5], nights: 4, offset: 22, src: 'WhatsApp', tags: ['family'], pay: 'full' },
  // On trip right now
  { stage: 'on_trip', name: 'Ritika Chawla', sal: 'Mrs.', city: 'Gurugram', adults: 2, kids: [], nights: 5, offset: -2, src: 'Instagram', tags: ['honeymoon'], pay: 'full' },
  { stage: 'on_trip', name: 'Saurabh Pandey', sal: 'Mr.', city: 'Varanasi', adults: 5, kids: [9, 13], nights: 6, offset: -3, src: 'Referral', tags: ['family'], pay: 'half' },
  // Past trips
  { stage: 'past', name: 'Nikhil Agarwal', sal: 'Mr.', city: 'Indore', adults: 2, kids: [], nights: 5, offset: -40, src: 'Website', tags: ['honeymoon'], pay: 'full' },
  { stage: 'past', name: 'Shreya Das', sal: 'Ms.', city: 'Guwahati', adults: 4, kids: [], nights: 4, offset: -25, src: 'Google Ads', tags: ['group'], pay: 'full' },
  { stage: 'past', name: 'Amit Saxena', sal: 'Mr.', city: 'Noida', adults: 3, kids: [8], nights: 6, offset: -60, src: 'B2B', tags: ['family'], pay: 'full' },
  // Lost
  { stage: 'canceled', name: 'Tanvi Bhatt', sal: 'Ms.', city: 'Vadodara', adults: 2, kids: [], nights: 4, offset: 25, src: 'Website', tags: ['budget'], lost: 'Medical emergency in the family' },
  { stage: 'dropped', name: 'Harsh Vardhan', sal: 'Mr.', city: 'Patna', adults: 2, kids: [], nights: 5, offset: 40, src: 'Instagram', tags: ['budget'], quotes: 1, lost: 'Chose a cheaper operator' },
  { stage: 'dropped', name: 'Ishita Kapoor', sal: 'Ms.', city: 'Amritsar', adults: 3, kids: [], nights: 4, offset: 55, src: 'Google Ads', tags: [], lost: 'Not responding after follow-ups' },
];

// ---------- package builder from real imported rates ----------
let RATES = null;
async function loadRates() {
  const [hotelPrices, transportPrices, activityPrices] = await Promise.all([
    getAll('/hotel-prices'),
    getAll('/transport-prices'),
    getAll('/travel-activity-prices'),
  ]);
  const byCity = { 'Port Blair': [], Havelock: [], Neil: [] };
  for (const p of hotelPrices) {
    if (!p.hotel?._id || !(p.basePrice > 0)) continue;
    const c = p.hotel.location?.city || '';
    const key = /havelock|swaraj/i.test(c) ? 'Havelock' : /neil|shaheed/i.test(c) ? 'Neil' : /port blair/i.test(c) ? 'Port Blair' : null;
    if (key) byCity[key].push(p);
  }
  const ferries = activityPrices.filter((p) => p.price > 0 && p.activity?.name && /adult/i.test(p.config || ''));
  RATES = { byCity, transport: transportPrices.filter((p) => p.price > 0 && p.service?._id), ferries };
  console.log(`[demo] Rates loaded — hotels PB:${byCity['Port Blair'].length} HL:${byCity.Havelock.length} NL:${byCity.Neil.length}, transport:${RATES.transport.length}, ferry/activity:${ferries.length}`);
}

function buildPackage(name, trip, tier) {
  const { adults, kids, nights } = trip;
  const rooms = Math.max(1, Math.ceil(adults / 2));
  const aweb = adults % 2; // odd adult takes an extra bed
  // Split nights across islands: PB → Havelock → (Neil) → PB
  const plan = nights >= 5 ? [['Port Blair', 2], ['Havelock', nights - 3], ['Neil', 1]] : [['Port Blair', 1], ['Havelock', nights - 1]];
  const hotels = [];
  let n = 1;
  for (const [city, count] of plan) {
    if (count <= 0) continue;
    const pool = [...RATES.byCity[city]].sort((a, b) => a.basePrice - b.basePrice);
    if (!pool.length) continue;
    // tier 0 = budget (lower third), 1 = premium (upper third)
    const slice = tier ? pool.slice(Math.floor(pool.length * 0.66)) : pool.slice(0, Math.max(1, Math.floor(pool.length * 0.33)));
    const r = pick(slice);
    hotels.push({
      nights: Array.from({ length: count }, () => n++),
      hotel: r.hotel._id,
      hotelName: r.hotel.name,
      city,
      mealPlan: r.mealPlan,
      roomType: r.roomType,
      paxPerRoom: 2,
      rooms,
      aweb,
      cnb: kids.length,
      ratePerNight: r.basePrice,
      awebRate: r.aweb || 0,
      cnbRate: r.cwoeb || 0,
    });
  }

  const vehicle = adults + kids.length > 6 ? '17 Seater Tempo Traveller' : adults + kids.length > 4 ? 'SUV (Xylo/Ertiga)' : 'Sedan (Dzire/Etios)';
  const transports = [];
  const uniqTransport = [...new Map(RATES.transport.map((t) => [`${t.service._id}|${t.itemName}`, t])).values()];
  uniqTransport.slice(0, Math.min(3, nights)).forEach((t, i) => {
    transports.push({
      day: i + 1,
      days: [i + 1],
      service: t.service._id,
      serviceLocation: t.service.routeLabel || t.service.name,
      serviceType: t.itemName,
      startTime: i === 0 ? '10:00' : '09:00',
      items: [{ type: vehicle, qty: adults + kids.length > 10 ? 2 : 1, rate: t.price }],
    });
  });

  const activities = [];
  const ferry = RATES.ferries.find((f) => /havelock/i.test(f.activity.name)) || RATES.ferries[0];
  if (ferry) {
    activities.push({
      days: [plan[0][1] + 1],
      activity: ferry.activity._id,
      name: ferry.activity.name,
      ticketType: ferry.service,
      slot: '08:00',
      items: [
        { type: 'Adult', qty: adults, rate: ferry.price },
        ...(kids.length ? [{ type: 'Child (2-12)', qty: kids.length, rate: Math.round(ferry.price * 0.8) }] : []),
      ],
    });
  }

  return {
    name,
    hotels,
    transports,
    activities,
    markupType: 'percent',
    markupValue: tier ? 18 : 12,
    taxName: 'GST',
    taxPercent: 5,
    taxApplied: true,
    customerRemarks: tier ? 'Premium sea-facing stays with private transfers.' : 'Comfortable value stays, all transfers included.',
  };
}

// ---------- main ----------
async function run() {
  const login = await post('/auth/login', { email: 'admin@travelcrm.test', password: 'admin123' });
  AUTH = { Authorization: `Bearer ${login.token}` };
  const admin = login.user;
  console.log(`[demo] Logged in as ${admin.email} → ${BASE}`);

  const existing = await getAll('/queries?status=all');
  const doneRefs = new Set(existing.map((q) => q.referenceId).filter(Boolean));

  // --- master lookups ---
  const [sources, tags, teams, dests] = await Promise.all([get('/query-sources?limit=50'), get('/tags?limit=50'), get('/teams?limit=50'), get('/destinations?limit=50')]);
  const srcId = Object.fromEntries(sources.map((s) => [s.name, s._id]));
  const tagId = Object.fromEntries(tags.map((t) => [t.name, t._id]));
  const andaman = dests.find((d) => d.name === 'Andaman') || dests[0];
  const teamId = Object.fromEntries(teams.map((t) => [t.name, t._id]));

  // --- staff users ---
  const STAFF = [
    { name: 'Riya Sharma', email: 'manager@travelcrm.test', password: 'manager123', role: 'manager', team: teamId['Inbound Sales'] },
    { name: 'Aman Khan', email: 'sales2@travelcrm.test', password: 'sales123', role: 'sales', team: teamId['Inbound Sales'] },
    { name: 'Deepak Yadav', email: 'ops@travelcrm.test', password: 'ops123', role: 'operations', team: teamId['Outbound Sales'] },
    { name: 'Lata Pillai', email: 'accounts@travelcrm.test', password: 'accounts123', role: 'accounts' },
  ];
  const users = await getAll('/users');
  for (const s of STAFF) {
    if (users.some((u) => u.email === s.email)) continue;
    await post('/users', s);
    console.log(`[demo] User ${s.email} / ${s.password} (${s.role})`);
  }
  const allUsers = await getAll('/users');
  const sellers = allUsers.filter((u) => ['admin', 'sales', 'manager'].includes(u.role));

  // --- accounting: ledger accounts ---
  const accounts = await getAll('/accounts');
  const ACCTS = [
    { name: 'ICICI Current A/c', kind: 'bank', openingBalance: 500000, tags: ['primary'] },
    { name: 'HDFC Savings A/c', kind: 'bank', openingBalance: 150000 },
    { name: 'Cash in Hand', kind: 'company', openingBalance: 25000 },
    { name: 'Razorpay Settlements', kind: 'gateway' },
    { name: 'Office Rent', kind: 'third_party', tags: ['expense'] },
    { name: 'Marketing - Google Ads', kind: 'third_party', tags: ['expense'] },
    { name: 'Makruzz Ferries', kind: 'third_party', tags: ['supplier'] },
    { name: 'Riya Sharma (Salary)', kind: 'employee' },
    { name: 'Deepak Yadav (Salary)', kind: 'employee' },
  ];
  const acct = Object.fromEntries(accounts.map((a) => [a.name, a._id]));
  for (const a of ACCTS) {
    if (!acct[a.name]) acct[a.name] = (await post('/accounts', a))._id;
  }
  const txns = await get('/transactions?limit=5');
  if (!txns.length) {
    const T = [
      ['Office Rent', 'ICICI Current A/c', 45000, -38, 'Office rent — October'],
      ['Office Rent', 'ICICI Current A/c', 45000, -8, 'Office rent — November'],
      ['Marketing - Google Ads', 'HDFC Savings A/c', 18500, -20, 'Google Ads campaign — Andaman winter'],
      ['Riya Sharma (Salary)', 'ICICI Current A/c', 42000, -9, 'Salary — November'],
      ['Deepak Yadav (Salary)', 'ICICI Current A/c', 28000, -9, 'Salary — November'],
      ['ICICI Current A/c', 'Razorpay Settlements', 86400, -5, 'Razorpay settlement batch'],
      ['Cash in Hand', 'ICICI Current A/c', 20000, -3, 'Cash withdrawal for on-ground expenses'],
      ['Makruzz Ferries', 'ICICI Current A/c', 64000, -12, 'Ferry tickets advance block booking'],
    ];
    for (const [dr, cr, amount, off, narration] of T) {
      await post('/transactions', { debitAccount: acct[dr], creditAccount: acct[cr], amount, date: iso(day(off)), narration, refId: `UTR${Math.floor(rnd() * 1e9)}` });
    }
    console.log(`[demo] ${T.length} ledger transactions`);
  }

  // --- hotel notes ---
  const notes = await get('/hotel-notes?limit=5');
  if (!notes.length) {
    await post('/hotel-notes', { shareWith: 'Quotation and Voucher', general: true, notes: 'Standard check-in 12:00 PM, check-out 10:00 AM. Early check-in subject to availability.' });
    await post('/hotel-notes', { shareWith: 'Quotation', general: false, mealPlans: ['MAP', 'AP'], dateRange: { start: iso(day(10)), end: iso(day(30)) }, notes: 'Mandatory Christmas / New Year gala dinner supplement applies on 24th & 31st Dec.' });
    console.log('[demo] 2 hotel notes');
  }

  await loadRates();

  // --- trips ---
  let i = 0;
  for (const t of TRIPS) {
    i++;
    const ref = `DEMO-${String(i).padStart(3, '0')}`;
    if (doneRefs.has(ref)) continue;
    const owner = sellers[i % sellers.length];
    const first = t.name.split(' ')[0].toLowerCase();
    const q = await post('/queries', {
      referenceId: ref,
      source: srcId[t.src],
      salesTeam: owner.team?._id || owner.team || undefined,
      tags: t.tags.map((x) => tagId[x]).filter(Boolean),
      destinations: andaman ? [andaman._id] : [],
      startDate: iso(day(t.offset)),
      nights: t.nights,
      pax: { adults: t.adults, children: t.kids.map((age) => ({ age })) },
      guest: {
        salutation: t.sal,
        name: t.name,
        email: `${first}.${t.name.split(' ')[1].toLowerCase()}@example.com`,
        location: t.city,
        nationality: 'Indian',
        phones: [{ countryCode: '91', number: `98${String(10000000 + Math.floor(rnd() * 89999999))}`, isPrimary: true }],
      },
      comments: pick(['Wants sea-view rooms.', 'Prefers early morning ferries.', 'Interested in scuba diving at Havelock.', 'Vegetarian meals only.', 'Celebrating anniversary — arrange cake.', 'Budget flexible for good hotels.']),
      owner: owner._id,
      arrival: t.offset > -1 ? { mode: 'Flight', reference: `6E ${100 + Math.floor(rnd() * 800)}`, date: iso(day(t.offset)), time: '10:35' } : undefined,
    });

    // A follow-up task on most trips (Tasks page)
    if (t.stage !== 'past') {
      await post('/comments', {
        query: q._id,
        body: t.stage === 'new_query' ? `Call ${t.name} to understand requirements` : t.stage === 'in_progress' ? 'Follow up on the quotation sent' : t.stage === 'converted' ? 'Share hotel vouchers & ferry tickets' : 'Courtesy call — check trip experience',
        isActionable: true,
        dueDate: iso(day(t.stage === 'converted' ? -1 : Math.floor(rnd() * 5))), // some overdue
        assignedTo: owner._id,
      });
    }
    await post('/comments', { query: q._id, body: pick(['Guest called, asked about weather in December.', 'Shared sample itinerary on WhatsApp.', 'Guest wants to add one more night at Havelock.', 'Spoke to guest, very positive.']) });

    const nQuotes = t.quotes || (['converted', 'on_trip', 'past', 'canceled'].includes(t.stage) ? 1 : 0);
    let lastQuote = null;
    for (let k = 0; k < nQuotes; k++) {
      const quote = await post('/quotes', {
        query: q._id,
        title: `Andaman ${t.nights}N/${t.nights + 1}D ${t.tags.includes('honeymoon') ? 'Honeymoon' : t.tags.includes('family') ? 'Family' : 'Holiday'} Package`,
        packages: [buildPackage('Option 1: Value', t, 0), buildPackage('Option 2: Premium', t, 1)],
        selectedPackageIndex: k % 2,
        inclusions: ['Accommodation as per itinerary', 'All transfers by private A/C vehicle', 'Ferry tickets Port Blair ⇄ Havelock', 'Daily breakfast'],
        exclusions: ['Airfare', 'Personal expenses', 'Camera fees at monuments'],
      });
      const qStatus = k === nQuotes - 1 && t.stage !== 'in_progress' ? 'sent' : pick(['draft', 'sent']);
      if (qStatus !== 'draft') await patch(`/quotes/${quote._id}/status`, { status: qStatus });
      lastQuote = quote;
    }

    // Convert → booking with a 50/50 instalment schedule
    if (['converted', 'on_trip', 'past', 'canceled'].includes(t.stage) && lastQuote) {
      const total = lastQuote.pricing?.total || 0;
      const adv = Math.round(total / 2);
      const advDue = t.pay === 'none_overdue' ? day(-4) : day(Math.min(-1, t.offset - 30));
      const booking = await post(`/bookings/from-quote/${lastQuote._id}`, {
        instalments: [
          { amount: adv, dueDate: iso(advDue) },
          { amount: total - adv, dueDate: iso(day(t.offset - 1)) },
        ],
        comment: 'Advance 50% to confirm, balance before arrival.',
      });

      const insts = (await get(`/installments?booking=${booking._id}&limit=50`)).sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate));
      const incoming = insts.filter((x) => x.direction === 'incoming');
      const outgoing = insts.filter((x) => x.direction === 'outgoing');
      const mode = pick(['UPI', 'Bank Transfer', 'Card']);
      const payIn = async (inst, verify) => {
        await post(`/installments/${inst._id}/log-payment`, { paidAmount: inst.amount, mode, reference: `TXN${Math.floor(rnd() * 1e9)}`, paidOn: iso(day(Math.min(-1, t.offset - 25))), creditAccount: 'ICICI Current A/c' });
        if (verify) await patch(`/installments/${inst._id}/verify`, {});
      };
      if (['half', 'half_unverified', 'full'].includes(t.pay) && incoming[0]) await payIn(incoming[0], t.pay !== 'half_unverified');
      if (t.pay === 'full' && incoming[1]) await payIn(incoming[1], true);
      // Supplier paid out for completed / running trips
      if (['past', 'on_trip'].includes(t.stage) && outgoing[0]) {
        await post(`/installments/${outgoing[0]._id}/log-payment`, { paidAmount: outgoing[0].amount, mode: 'Bank Transfer', paidOn: iso(day(t.offset - 2)), debitAccount: 'ICICI Current A/c' });
        await patch(`/installments/${outgoing[0]._id}/verify`, {});
      }

      if (t.stage === 'on_trip') await patch(`/bookings/${booking._id}/status`, { status: 'on_trip' });
      if (t.stage === 'past') await patch(`/bookings/${booking._id}/status`, { status: 'completed' });
      if (t.stage === 'canceled') {
        // Trip first (records the reason), then the booking — which would
        // otherwise move the trip to canceled itself and block the reason.
        await patch(`/queries/${q._id}/status`, { status: 'canceled', lostReason: t.lost });
        await patch(`/bookings/${booking._id}/status`, { status: 'cancelled' });
      }

      // Proforma invoice for upcoming bookings, GST invoice once paid
      const seller = { name: 'Andaman TravelCare', address: '22 AK Anarkali Street, Port Blair - 744102', phone: '+91 89009 12121', email: 'info@andamantravelcare.com', gstin: '35BTEPK8670E1ZK' };
      if (t.stage === 'converted') {
        await post('/proforma-invoices', {
          query: q._id,
          seller,
          buyer: { name: `${t.sal} ${t.name}`, address: t.city },
          placeOfSupply: 'Andaman and Nicobar Islands',
          dueDate: iso(day(t.offset - 1)),
          overview: lastQuote.title,
          items: [{ particular: `${lastQuote.title} — ${t.adults} adult(s)${t.kids.length ? `, ${t.kids.length} child` : ''}`, qty: 1, amount: total, hsn: '998555' }],
          terms: '50% advance to confirm, balance before arrival.',
        });
      }
      if (['past', 'on_trip'].includes(t.stage) || t.pay === 'full') {
        const paidInst = incoming[0];
        await post('/gst-invoices', {
          query: q._id,
          booking: booking._id,
          installment: paidInst?._id,
          invoiceDate: iso(day(Math.min(0, t.offset))),
          seller: { ...seller, pan: 'BTEPK8670E' },
          buyer: { name: `${t.sal} ${t.name}`, address: t.city },
          placeOfSupply: 'Andaman and Nicobar Islands',
          paymentDate: iso(day(Math.min(-1, t.offset - 25))),
          paymentMode: mode,
          particulars: `Tour package — ${lastQuote.title}`,
          hsn: '998555',
          taxableValue: Math.round(total / 1.05),
          gstPercent: 5,
          taxType: 'inter',
        });
      }
    }

    // Lost before conversion
    if (t.stage === 'dropped') await patch(`/queries/${q._id}/status`, { status: 'dropped', lostReason: t.lost });

    console.log(`[demo] ${ref} ${t.name.padEnd(18)} → ${t.stage}${nQuotes ? ` (${nQuotes} quote${nQuotes > 1 ? 's' : ''})` : ''}`);
  }

  console.log('[demo] Done.');
}

run().catch((err) => {
  console.error('[demo] Failed:', err.message);
  process.exit(1);
});
