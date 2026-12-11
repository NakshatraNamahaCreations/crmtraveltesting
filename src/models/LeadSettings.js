import crypto from 'crypto';
import mongoose from 'mongoose';
import { tenantPlugin } from '../tenant/tenantPlugin.js';

export const newCaptureToken = () => crypto.randomBytes(24).toString('hex');

const repSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    available: { type: Boolean, default: true },
    dailyLimit: { type: Number, default: 0, min: 0 }, // 0 = no limit
    nightShift: { type: Boolean, default: false },
    leaveUntil: { type: Date },
  },
  { _id: false }
);

// One document per organization: website capture + automatic assignment settings.
const leadSettingsSchema = new mongoose.Schema(
  {
    capture: {
      enabled: { type: Boolean, default: true },
      token: { type: String, index: true },
      model: { type: String, enum: ['first_last', 'first', 'last'], default: 'first_last' },
      rememberDays: { type: Number, default: 90 },
      directKeepsCredit: { type: Boolean, default: true }, // a later direct visit does not replace an ad
      domains: [{ type: String, trim: true, lowercase: true }],
      excludeIps: [{ type: String, trim: true }],
      blogParam: { type: String, default: 'ref', trim: true },
      campaignPrefix: { type: String, default: 'crm', trim: true },
      lastSeenAt: { type: Date },
      lastSeenHost: { type: String },
    },
    assignment: {
      enabled: { type: Boolean, default: false },
      callTargetMins: { type: Number, default: 15 },
      officeStart: { type: String, default: '09:00' },
      officeEnd: { type: String, default: '20:00' },
      afterHours: { type: String, enum: ['assign', 'hold', 'night_shift'], default: 'assign' },
      returningToSame: { type: Boolean, default: true },
      mergeWindowDays: { type: Number, default: 30 },
      managersCanReassign: { type: Boolean, default: true },
      logSkips: { type: Boolean, default: true },
    },
    reps: [repSchema],
  },
  { timestamps: true }
);

leadSettingsSchema.plugin(tenantPlugin);

// The org's settings, created on first use.
leadSettingsSchema.statics.forOrg = async function forOrg() {
  let doc = await this.findOne();
  if (!doc) doc = await this.create({ capture: { token: newCaptureToken() } });
  if (!doc.capture?.token) {
    doc.capture.token = newCaptureToken();
    await doc.save();
  }
  return doc;
};

export const LeadSettings = mongoose.model('LeadSettings', leadSettingsSchema);
