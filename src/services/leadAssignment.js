import { Query } from '../models/Query.js';
import { User } from '../models/User.js';
import { LeadSettings } from '../models/LeadSettings.js';
import { AssignmentRule, AssignmentLog } from '../models/LeadModels.js';
import { createNotification } from '../controllers/notification.controller.js';

// Leads still waiting on sales: these count as a person's open load.
export const OPEN_STATUSES = ['new_query', 'in_progress'];

const startOfDay = (d = new Date()) => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};
const minutesOf = (hhmm = '00:00') => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};

/** Is this moment inside office hours? Hours are in India time (IST), where the team works. */
export function isOfficeHours(settings, at = new Date()) {
  const ist = new Date(at.getTime() + 330 * 60000);
  const now = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const s = minutesOf(settings.assignment?.officeStart || '09:00');
  const e = minutesOf(settings.assignment?.officeEnd || '20:00');
  return s <= e ? now >= s && now < e : now >= s || now < e;
}

/** Next office opening (IST) after `at`. */
export function nextOpening(settings, at = new Date()) {
  const s = minutesOf(settings.assignment?.officeStart || '09:00');
  const ist = new Date(at.getTime() + 330 * 60000);
  const open = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 0, s) - 330 * 60000);
  return open > at ? open : new Date(open.getTime() + 86400000);
}

function ruleMatches(rule, lead) {
  const c = rule.conditions || {};
  if (c.channels?.length && !c.channels.includes(lead.channel)) return false;
  if (c.destinations?.length) {
    const want = c.destinations.map(String);
    if (!(lead.destinations || []).some((d) => want.includes(String(d)))) return false;
  }
  if (c.cities?.length) {
    const city = String(lead.city || '').toLowerCase();
    if (!city || !c.cities.some((x) => city.includes(String(x).toLowerCase()))) return false;
  }
  if (c.minPax && (lead.pax || 0) < c.minPax) return false;
  if (c.minNights && (lead.nights || 0) < c.minNights) return false;
  return true;
}

/** The people a rule can hand leads to. */
export async function candidatesFor(rule) {
  const t = rule?.target || { kind: 'all_sales' };
  if (t.kind === 'users' && t.users?.length) return User.find({ _id: { $in: t.users } }).select('name role team +isActive').lean();
  if (t.kind === 'team' && t.team) return User.find({ team: t.team }).select('name role team +isActive').lean();
  return User.find({ role: 'sales' }).select('name role team +isActive').lean();
}

/** Today's numbers per person: open leads, assigned today, last assignment time. */
async function loadFor(userIds) {
  const ids = userIds.map(String);
  const [open, today, last] = await Promise.all([
    Query.aggregate([{ $match: { owner: { $in: userIds }, status: { $in: OPEN_STATUSES } } }, { $group: { _id: '$owner', n: { $sum: 1 } } }]),
    Query.aggregate([{ $match: { owner: { $in: userIds }, assignedAt: { $gte: startOfDay() } } }, { $group: { _id: '$owner', n: { $sum: 1 } } }]),
    Query.aggregate([{ $match: { owner: { $in: userIds }, assignedAt: { $ne: null } } }, { $group: { _id: '$owner', at: { $max: '$assignedAt' } } }]),
  ]);
  const map = Object.fromEntries(ids.map((id) => [id, { open: 0, today: 0, lastAt: 0 }]));
  open.forEach((r) => { if (map[r._id]) map[r._id].open = r.n; });
  today.forEach((r) => { if (map[r._id]) map[r._id].today = r.n; });
  last.forEach((r) => { if (map[r._id]) map[r._id].lastAt = new Date(r.at).getTime(); });
  return map;
}

/**
 * Decide who gets a lead. Pure decision, nothing is saved.
 * `lead`: { channel, destinations, city, pax, nights, phone }
 * Returns { user, rule, reason, skipped, heldUntil }.
 */
export async function decide(lead, { at = new Date(), settings } = {}) {
  settings = settings || (await LeadSettings.forOrg());
  const a = settings.assignment || {};
  if (!a.enabled) return { reason: 'auto_off', skipped: [] };

  const afterHours = !isOfficeHours(settings, at);
  if (afterHours && a.afterHours === 'hold') return { reason: 'held_after_hours', heldUntil: nextOpening(settings, at), skipped: [] };

  const reps = Object.fromEntries((settings.reps || []).map((r) => [String(r.user), r]));
  const usable = (u, skipped, load) => {
    const r = reps[String(u._id)] || {};
    if (u.isActive === false) return skipped.push({ user: u._id, why: 'account inactive' }), false;
    if (r.available === false) return skipped.push({ user: u._id, why: 'switched off' }), false;
    if (r.leaveUntil && new Date(r.leaveUntil) >= startOfDay(at)) return skipped.push({ user: u._id, why: 'on leave' }), false;
    if (r.dailyLimit && (load[String(u._id)]?.today || 0) >= r.dailyLimit) return skipped.push({ user: u._id, why: `reached daily limit (${r.dailyLimit})` }), false;
    if (afterHours && a.afterHours === 'night_shift' && !r.nightShift) return skipped.push({ user: u._id, why: 'not on night shift' }), false;
    return true;
  };

  // A returning guest goes back to the person who already knows them.
  if (a.returningToSame && lead.phone) {
    const prev = await Query.findOne({ 'guest.phones.number': lead.phone, owner: { $ne: null } }).sort({ createdAt: -1 }).select('owner').lean();
    if (prev?.owner) {
      const u = await User.findById(prev.owner).select('name role team +isActive').lean();
      const skipped = [];
      if (u && usable(u, skipped, await loadFor([u._id]))) return { user: u, reason: 'returning_guest', skipped };
    }
  }

  const rules = await AssignmentRule.find({ enabled: true }).sort({ isFallback: 1, order: 1 }).lean();
  const rule = rules.find((r) => r.isFallback || ruleMatches(r, lead));
  if (!rule) return { reason: 'no_rule', skipped: [] };

  const people = await candidatesFor(rule);
  const load = await loadFor(people.map((p) => p._id));
  const skipped = [];
  const ok = people.filter((p) => usable(p, skipped, load));
  if (!ok.length) return { rule, reason: afterHours && a.afterHours === 'night_shift' ? 'no_night_shift' : 'nobody_available', skipped };

  const key = (p) => load[String(p._id)] || {};
  ok.sort((x, y) =>
    rule.strategy === 'round_robin'
      ? key(x).lastAt - key(y).lastAt || key(x).open - key(y).open
      : key(x).open - key(y).open || key(x).lastAt - key(y).lastAt
  );
  return { user: ok[0], rule, reason: 'matched_rule', skipped };
}

/** The lead's facts the rules look at. */
export const leadFacts = (q) => ({
  channel: q.attribution?.channel || 'direct',
  destinations: (q.destinations || []).map((d) => d?._id || d),
  city: q.guest?.location,
  pax: (q.pax?.adults || 0) + (q.pax?.children?.length || 0),
  nights: q.nights,
  phone: q.guest?.phones?.[0]?.number,
});

/** Decide, save the owner and write the log. Returns the decision. */
export async function assignLead(query, { by, settings } = {}) {
  const d = await decide(leadFacts(query), { settings });
  if (d.user) {
    query.owner = d.user._id;
    query.assignedAt = new Date();
    query.heldUntil = undefined;
  } else {
    query.heldUntil = d.heldUntil || undefined; // not held again → leave it for a person
  }
  await query.save();
  const s = settings || (await LeadSettings.forOrg());
  await AssignmentLog.create({
    query: query._id,
    channel: query.attribution?.channel,
    rule: d.rule?._id,
    ruleName: d.reason === 'returning_guest' ? 'Returning guest' : d.rule?.name,
    assignedTo: d.user?._id,
    reason: d.reason,
    skipped: s.assignment?.logSkips === false ? [] : d.skipped,
    by,
  });
  if (d.user) {
    await createNotification({
      recipient: d.user._id,
      type: 'lead_assigned',
      title: 'New lead assigned to you',
      body: `${query.guest?.name || 'A guest'} — trip #${String(query.queryNumber).padStart(4, '0')}`,
      link: `/trips/${query._id}`,
    });
  }
  return d;
}

/** Leads held overnight are assigned once the office opens. Cheap; called from lead pages. */
export async function releaseHeld() {
  const due = await Query.find({ heldUntil: { $lte: new Date() }, owner: null }).limit(50);
  if (!due.length) return 0;
  const settings = await LeadSettings.forOrg();
  for (const q of due) await assignLead(q, { settings });
  return due.length;
}
