import mongoose from 'mongoose';
import { tenantPlugin } from '../tenant/tenantPlugin.js';
import { LEAD_CHANNEL_KEYS } from '../constants/leadChannels.js';

const { ObjectId } = mongoose.Schema.Types;

// Routing rule for automatic lead assignment. Checked in `order`, the first match decides.
const ruleSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    order: { type: Number, default: 0 },
    enabled: { type: Boolean, default: true },
    isFallback: { type: Boolean, default: false }, // "Everything else", always last
    conditions: {
      channels: [{ type: String, enum: LEAD_CHANNEL_KEYS }],
      destinations: [{ type: ObjectId, ref: 'Destination' }],
      cities: [{ type: String, trim: true }],
      minPax: { type: Number, default: 0 },
      minNights: { type: Number, default: 0 },
    },
    target: {
      kind: { type: String, enum: ['all_sales', 'users', 'team'], default: 'all_sales' },
      users: [{ type: ObjectId, ref: 'User' }],
      team: { type: ObjectId, ref: 'Team' },
    },
    strategy: { type: String, enum: ['least_busy', 'round_robin'], default: 'least_busy' },
    callWithinMins: { type: Number, default: 0 },
  },
  { timestamps: true }
);
ruleSchema.plugin(tenantPlugin);
export const AssignmentRule = mongoose.model('AssignmentRule', ruleSchema);

// Every automatic decision, with the reason it was made.
const logSchema = new mongoose.Schema(
  {
    query: { type: ObjectId, ref: 'Query', index: true },
    channel: { type: String },
    rule: { type: ObjectId, ref: 'AssignmentRule' },
    ruleName: { type: String },
    assignedTo: { type: ObjectId, ref: 'User' },
    reason: { type: String }, // matched_rule | returning_guest | manual | held_after_hours | nobody_available | no_rule | auto_off
    skipped: [{ user: { type: ObjectId, ref: 'User' }, why: String, _id: false }],
    by: { type: ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
logSchema.plugin(tenantPlugin);
logSchema.index({ createdAt: -1 });
export const AssignmentLog = mongoose.model('AssignmentLog', logSchema);

// Monthly ad spend per paid channel, for cost per lead.
const adSpendSchema = new mongoose.Schema(
  {
    month: { type: String, required: true }, // YYYY-MM
    channel: { type: String, enum: LEAD_CHANNEL_KEYS, required: true },
    amount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true }
);
adSpendSchema.plugin(tenantPlugin);
adSpendSchema.index({ organization: 1, month: 1, channel: 1 }, { unique: true });
export const AdSpend = mongoose.model('AdSpend', adSpendSchema);

// Saved campaign links built on the Tracking Links page.
const linkSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ['meta', 'google', 'whatsapp', 'email', 'qr', 'partner'], required: true },
    pageUrl: { type: String, required: true, trim: true },
    campaign: { type: String, trim: true },
    service: { type: String, trim: true },
    city: { type: String, trim: true },
    variant: { type: String, trim: true },
    url: { type: String, required: true },
    utm: { source: String, medium: String, campaign: String, content: String, term: String },
    createdBy: { type: ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
linkSchema.plugin(tenantPlugin);
export const TrackingLink = mongoose.model('TrackingLink', linkSchema);
