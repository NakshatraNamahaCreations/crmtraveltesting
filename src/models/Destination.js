import mongoose from 'mongoose';
import { tenantPlugin } from '../tenant/tenantPlugin.js';

const daySchema = new mongoose.Schema(
  {
    title: { type: String, trim: true, maxlength: 150 },
    sightseeing: { type: String, trim: true, maxlength: 500 },
    description: { type: String, trim: true, maxlength: 5000 },
  },
  { _id: false }
);

const itinerarySchema = new mongoose.Schema({
  nights: {
    type: Number, required: true, min: 0, max: 60,
    validate: { validator: Number.isInteger, message: 'Nights must be a whole number' },
  },
  name: { type: String, trim: true, maxlength: 60 }, // optional, e.g. "Classic"
  days: [daySchema],
});

const destinationSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    country: { type: String, trim: true },
    region: { type: String, trim: true },
    // Where it sits: Country → State → Cities (all optional).
    state: { type: mongoose.Schema.Types.ObjectId, ref: 'State' },
    cities: [{ type: mongoose.Schema.Types.ObjectId, ref: 'City' }],
    // Day-wise sample itineraries, one per trip length (2N/3D, 3N/4D …), offered
    // when a quote is built for this destination: the one matching the quote's
    // nights (else the nearest) is used. Several of one length are told apart by
    // name ("Classic", "Relaxed"). A length's days are Day 1 … Day nights+1.
    itineraries: [itinerarySchema],
    // Legacy single itinerary (before lengths existed). Read as one entry of
    // nights = days − 1 while `itineraries` is empty; moved into `itineraries`
    // (and cleared here) the first time the itineraries are saved.
    itinerary: [daySchema],
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

destinationSchema.plugin(tenantPlugin);
destinationSchema.index({ organization: 1, name: 1 }, { unique: true });
destinationSchema.index({ name: 'text' });
destinationSchema.set('toJSON', { virtuals: true });

export const Destination = mongoose.model('Destination', destinationSchema);
