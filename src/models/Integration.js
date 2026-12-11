import crypto from 'crypto';
import mongoose from 'mongoose';
import { tenantPlugin } from '../tenant/tenantPlugin.js';

const { ObjectId, Mixed } = mongoose.Schema.Types;
export const INTEGRATION_TYPES = ['google_ads', 'meta', 'google_sheet', 'webhook'];
export const randomHex = (bytes) => crypto.randomBytes(bytes).toString('hex');

const pageSchema = new mongoose.Schema(
  {
    pageId: { type: String, required: true },
    name: String,
    accessToken: String, // never sent to the browser (see toJSON)
    enabled: { type: Boolean, default: true },
    subscribed: { type: Boolean, default: false },
    lastError: String,
  },
  { _id: false }
);

// A connection that brings leads in from outside: an ad platform, a sheet or a webhook.
const integrationSchema = new mongoose.Schema(
  {
    type: { type: String, enum: INTEGRATION_TYPES, required: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    enabled: { type: Boolean, default: true },
    key: { type: String, index: true, default: () => randomHex(16) }, // in the public webhook URL
    secret: { type: String, default: () => randomHex(12) }, // Google Ads "key"
    defaults: {
      destination: { type: ObjectId, ref: 'Destination' }, // used when the lead names none
      owner: { type: ObjectId, ref: 'User' }, // empty = automatic assignment rules
    },
    sheet: {
      url: String,
      spreadsheetId: String,
      gid: String,
      map: { type: Mixed, default: {} }, // { header: field | 'ignore' }
      doneRows: { type: Number, default: 0 }, // data rows already read
      lastSyncAt: Date,
      lastError: String,
    },
    meta: {
      appId: String,
      appSecret: String, // never sent to the browser
      verifyToken: { type: String, default: () => randomHex(12) },
      pages: [pageSchema],
    },
    stats: { leads: { type: Number, default: 0 }, lastLeadAt: Date, lastError: String, lastErrorAt: Date },
    activity: [{ at: { type: Date, default: Date.now }, ok: Boolean, kind: String, message: String, _id: false }],
  },
  { timestamps: true }
);

integrationSchema.plugin(tenantPlugin);

// Secrets stay on the server: the browser only learns whether they are set.
integrationSchema.set('toJSON', {
  virtuals: true,
  transform(doc, ret) {
    if (ret.meta) {
      ret.meta.hasAppSecret = !!ret.meta.appSecret;
      delete ret.meta.appSecret;
      ret.meta.pages = (ret.meta.pages || []).map(({ accessToken, ...p }) => ({ ...p, hasToken: !!accessToken }));
    }
    return ret;
  },
});

/** Remember what happened (newest first, last 30). */
integrationSchema.methods.log = function log(kind, ok, message) {
  this.activity.unshift({ at: new Date(), kind, ok, message: String(message).slice(0, 300) });
  this.activity = this.activity.slice(0, 30);
  if (!ok) {
    this.stats.lastError = String(message).slice(0, 300);
    this.stats.lastErrorAt = new Date();
  }
};

export const Integration = mongoose.model('Integration', integrationSchema);
