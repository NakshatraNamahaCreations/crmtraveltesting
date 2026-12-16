import mongoose from 'mongoose';
import { emailRule, phoneRule, countryCodeRule } from '../utils/fieldRules.js';
import { Counter } from './Counter.js';
import { tenantPlugin } from '../tenant/tenantPlugin.js';
import { QUERY_STATUS_VALUES } from '../constants/queryStatus.js';

const childSchema = new mongoose.Schema({ age: { type: Number, min: 0, max: 17 } }, { _id: false });

const phoneSchema = new mongoose.Schema(
  {
    countryCode: { type: String, default: '91', validate: countryCodeRule },
    number: { type: String, required: true, trim: true, validate: phoneRule },
    isPrimary: { type: Boolean, default: false },
  },
  { _id: false }
);

const guestSchema = new mongoose.Schema(
  {
    salutation: { type: String, trim: true },
    name: { type: String, trim: true },
    email: { type: String, trim: true, lowercase: true, validate: emailRule },
    location: { type: String, trim: true }, // origin city/state
    nationality: { type: String, trim: true },
    phones: [phoneSchema],
  },
  { _id: false }
);

// One visit to the website with its campaign tags.
const touchSchema = new mongoose.Schema(
  {
    channel: String,
    source: String,
    medium: String,
    campaign: String,
    content: String,
    term: String,
    campaignId: String,
    clickIds: { google: String, meta: String, whatsapp: String, bing: String, linkedin: String },
    landingPage: String,
    referrer: String,
    blogCta: String,
    at: Date,
  },
  { _id: false }
);

const querySchema = new mongoose.Schema(
  {
    queryNumber: { type: Number, index: true }, // unique per-org (compound index below)

    // Source block
    source: { type: mongoose.Schema.Types.ObjectId, ref: 'QuerySource' },
    referenceId: { type: String, trim: true },
    salesTeam: { type: mongoose.Schema.Types.ObjectId, ref: 'Team' },
    tags: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Tag' }],

    // Destination & duration
    country: { type: String, trim: true }, // the trip's country; destinations are picked within it
    destinations: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Destination' }],
    startDate: { type: Date },
    nights: { type: Number, default: 1, min: 0 },
    pax: {
      adults: { type: Number, default: 1, min: 1 },
      children: [childSchema],
    },
    foc: { type: Number, default: 0, min: 0 }, // free-of-cost pax

    // Guest
    guest: { type: guestSchema, default: () => ({}) },

    comments: { type: String, trim: true },

    // Pipeline
    status: { type: String, enum: QUERY_STATUS_VALUES, default: 'new_query', index: true },
    // When the trip last moved into Converted (stamped by the hooks below), so the
    // Converted tab lists the latest conversions first, not the latest leads.
    convertedAt: { type: Date },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true }, // assigned salesperson
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

    // Financials (populated as the query progresses through quote/booking)
    quotedAmount: { type: Number, default: 0 },
    bookedAmount: { type: Number, default: 0 },
    profit: { type: Number, default: 0 },
    currency: { type: String, default: 'INR' },

    lostReason: { type: String, trim: true },
    reminderOn: { type: Date }, // contact reminder for postponed / rescheduled leads

    // Lead tracking: where the guest came from (first and last visit before enquiring).
    attribution: {
      channel: { type: String, index: true }, // credited channel (last visit), see constants/leadChannels.js
      first: { type: touchSchema },
      last: { type: touchSchema },
      capturePoint: { type: String, trim: true }, // enquiry_form | website_form | csv | manual
      formPage: { type: String, trim: true },
      visitCount: { type: Number },
      device: { type: String, trim: true },
    },
    // Lead quality marked by sales: qualified / not_qualified / not_answered.
    quality: {
      status: { type: String, enum: ['qualified', 'not_qualified', 'not_answered'] },
      at: Date,
      by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    },
    // Leads that came from an integration (Google Ads, Meta, Sheet, webhook).
    leadForm: {
      integration: { type: mongoose.Schema.Types.ObjectId, ref: 'Integration', index: true },
      externalId: { type: String },
      answers: [{ q: String, a: String, _id: false }],
      isTest: { type: Boolean },
    },
    assignedAt: { type: Date },
    // Set while a lead that arrived after office hours waits for the morning.
    heldUntil: { type: Date },

    // Arrival / departure logistics (flight/train details for the trip).
    arrival: { mode: String, reference: String, date: Date, time: String, notes: String },
    departure: { mode: String, reference: String, date: Date, time: String, notes: String },
  },
  { timestamps: true }
);

// Derived: total nights/days label, total pax
querySchema.virtual('days').get(function () {
  return (this.nights || 0) + 1;
});
querySchema.virtual('totalPax').get(function () {
  return (this.pax?.adults || 0) + (this.pax?.children?.length || 0);
});

// Tenant scoping — registered BEFORE assignNumber so this.organization is
// stamped when the counter key is built.
querySchema.plugin(tenantPlugin);
querySchema.index({ organization: 1, queryNumber: 1 }, { unique: true });

// Assign a human-friendly sequential query number on first save (starts at 1 → shown as 0001).
querySchema.pre('save', async function assignNumber(next) {
  if (this.isNew && !this.queryNumber) {
    this.queryNumber = await Counter.nextFor(this.organization, 'query', 1);
  }
  next();
});

querySchema.set('toJSON', { virtuals: true });
querySchema.set('toObject', { virtuals: true });

// Helpful compound index for the pipeline list (status + recency).
querySchema.index({ status: 1, createdAt: -1 });
querySchema.index({ status: 1, convertedAt: -1 });

// Stamp convertedAt when a trip moves into Converted from a stage before it
// (New Query, In Progress, Canceled, Dropped). Going on to On Trip / Past, or a
// repeat "converted" from booking updates, keeps the first stamp.
const CONVERTED_OR_LATER = ['converted', 'on_trip', 'past'];
querySchema.pre('save', function stampConverted(next) {
  if (this.isModified('status') && this.status === 'converted') {
    const was = this.isNew ? null : this.$locals.priorStatus;
    if (!this.convertedAt || !CONVERTED_OR_LATER.includes(was)) this.convertedAt = new Date();
  }
  next();
});
querySchema.post('init', function rememberStatus() {
  this.$locals.priorStatus = this.status;
});
querySchema.pre('findOneAndUpdate', async function stampConvertedOnUpdate() {
  const u = this.getUpdate() || {};
  const next = u.status ?? u.$set?.status;
  if (next !== 'converted') return;
  const cur = await this.model.findOne(this.getFilter()).select('status convertedAt').lean();
  if (cur && (!cur.convertedAt || !CONVERTED_OR_LATER.includes(cur.status))) this.set({ convertedAt: new Date() });
});

export const Query = mongoose.model('Query', querySchema);
