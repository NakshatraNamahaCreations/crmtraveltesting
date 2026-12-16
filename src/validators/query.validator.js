import { z } from 'zod';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

const phone = z.object({
  countryCode: z.string().trim().regex(/^\+?\d{1,4}$/, 'Country code must be 1 to 4 digits').default('91'),
  number: z
    .string()
    .trim()
    .refine((v) => /^[\d\s()+-]+$/.test(v) && v.replace(/\D/g, '').length >= 7 && v.replace(/\D/g, '').length <= 15, 'Enter a valid phone number (7 to 15 digits)'),
  isPrimary: z.boolean().optional(),
});

// Arrival / departure logistics (flight or train). An empty date box means "no date".
const logistics = z.object({
  mode: z.string().optional(),
  reference: z.string().optional(),
  date: z.preprocess((v) => (v === '' || v === undefined ? null : v), z.coerce.date().nullable()).optional(),
  time: z.string().optional(),
  notes: z.string().optional(),
});

export const createQuerySchema = z.object({
  source: objectId.optional(),
  referenceId: z.string().optional(),
  salesTeam: objectId.optional(),
  tags: z.array(objectId).optional(),

  // Optional here so other callers (CSV upload, lead integrations) keep working;
  // the New Query form requires it.
  country: z.string().trim().max(60, 'Country is too long').optional(),
  destinations: z.array(objectId).optional(),
  startDate: z.coerce.date().optional(),
  nights: z.coerce.number().int('Nights must be a whole number').min(0, 'Nights cannot be negative').max(90, 'A trip can be at most 90 nights').optional(),
  pax: z
    .object({
      adults: z.coerce.number().int('Adults must be a whole number').min(1, 'At least 1 adult').max(500, 'At most 500 adults').default(1),
      children: z.array(z.object({ age: z.coerce.number().int().min(0, 'Child age is 0 to 17').max(17, 'Child age is 0 to 17') })).max(50).optional(),
    })
    .optional(),
  foc: z.coerce.number().int().min(0, 'FOC cannot be negative').optional(),

  guest: z
    .object({
      salutation: z.string().optional(),
      name: z.string().trim().max(120, 'Name is too long (120 characters max)').optional(),
      email: z.string().trim().email('Enter a valid email address').optional().or(z.literal('')),
      location: z.string().optional(),
      nationality: z.string().optional(),
      phones: z.array(phone).optional(),
    })
    .optional(),

  comments: z.string().optional(),
  owner: objectId.optional(),
  status: z.string().optional(),
  // Without these, zod silently stripped them and the Arrival/Departure
  // editor reported "Saved" while nothing was stored.
  arrival: logistics.optional(),
  departure: logistics.optional(),
});

// Update reuses the same shape, all optional.
export const updateQuerySchema = createQuerySchema.partial();
