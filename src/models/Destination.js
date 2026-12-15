import mongoose from 'mongoose';
import { tenantPlugin } from '../tenant/tenantPlugin.js';

const destinationSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    country: { type: String, trim: true },
    region: { type: String, trim: true },
    // Where it sits: Country → State → Cities (all optional).
    state: { type: mongoose.Schema.Types.ObjectId, ref: 'State' },
    cities: [{ type: mongoose.Schema.Types.ObjectId, ref: 'City' }],
    // Day-wise sample itinerary, offered when building a quote for this destination.
    itinerary: [{ title: { type: String, trim: true }, sightseeing: { type: String, trim: true }, description: { type: String, trim: true }, _id: false }],
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

destinationSchema.plugin(tenantPlugin);
destinationSchema.index({ organization: 1, name: 1 }, { unique: true });
destinationSchema.index({ name: 'text' });
destinationSchema.set('toJSON', { virtuals: true });

export const Destination = mongoose.model('Destination', destinationSchema);
