import mongoose from 'mongoose';
import { tenantPlugin } from '../tenant/tenantPlugin.js';

// A predefined tour package, e.g. "The Perfect Thai Gateway 4N/5D —
// 2N Pattaya • 2N Bangkok", with highlights, a starting price per person and
// a full day-wise itinerary (day 1 = index 0). Offered on quotes whose
// destinations and nights match, so the itinerary need not be typed again.
const tourPackageSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 150 },
    country: { type: String, trim: true },
    // Guided order in the editor: country → cities → places (destinations).
    cities: [{ type: mongoose.Schema.Types.ObjectId, ref: 'City' }],
    destinations: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Destination' }],
    nights: {
      type: Number, required: true, min: 0, max: 365,
      validate: { validator: Number.isInteger, message: 'Nights must be a whole number' },
    },
    // How the nights are split, e.g. [{ Pattaya, 2 }, { Bangkok, 2 }].
    stays: [{
      destination: { type: mongoose.Schema.Types.ObjectId, ref: 'Destination' },
      nights: { type: Number, min: 0, default: null }, // optional
      _id: false,
    }],
    highlights: [{ type: String, trim: true }],
    includes: [{ type: String, trim: true }], // Hotels, Breakfast, Transfer…
    startingPrice: { type: Number, min: 0, default: 0 }, // per person
    currency: { type: String, trim: true, default: 'INR' },
    // Day N = index N-1; `places` are the package's places visited that day.
    itinerary: [{
      title: { type: String, trim: true },
      sightseeing: { type: String, trim: true },
      description: { type: String, trim: true },
      places: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Destination' }],
      _id: false,
    }],
    inclusions: [{ type: String, trim: true }],
    exclusions: [{ type: String, trim: true }],
    imageUrl: { type: String, trim: true },
    notes: { type: String, trim: true },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

tourPackageSchema.plugin(tenantPlugin);
tourPackageSchema.index({ organization: 1, nights: 1 });
tourPackageSchema.index({ organization: 1, destinations: 1 });
tourPackageSchema.index({ organization: 1, 'itinerary.places': 1 });
tourPackageSchema.set('toJSON', { virtuals: true });

export const TourPackage = mongoose.model('TourPackage', tourPackageSchema);
