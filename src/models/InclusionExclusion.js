import mongoose from 'mongoose';
import { tenantPlugin } from '../tenant/tenantPlugin.js';

// Master list of default inclusion / exclusion lines shown on quotations.
// Quotes can still override with their own lists; these are the defaults.
const inclusionExclusionSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, trim: true },
    type: { type: String, enum: ['inclusion', 'exclusion'], required: true, index: true },
    order: { type: Number, default: 0 },
    // Which quotes get this line by default — Country → Destination → Package length:
    //   country: e.g. "Vietnam" (empty = any country)
    //   destinations: specific places (empty = every destination of that country)
    //   nights: package lengths, e.g. [2] for 2N/3D, [5] for 5N/6D (empty = any length)
    country: { type: String, trim: true },
    destinations: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Destination' }],
    nights: [{ type: Number, min: 0, max: 90 }],
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

inclusionExclusionSchema.set('toJSON', { virtuals: true });

inclusionExclusionSchema.plugin(tenantPlugin);

export const InclusionExclusion = mongoose.model('InclusionExclusion', inclusionExclusionSchema);
