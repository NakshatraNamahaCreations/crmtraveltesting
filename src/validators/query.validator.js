import { z } from 'zod';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

const phone = z.object({
  countryCode: z.string().default('91'),
  number: z.string().min(4),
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

  destinations: z.array(objectId).optional(),
  startDate: z.coerce.date().optional(),
  nights: z.coerce.number().int().min(0).optional(),
  pax: z
    .object({
      adults: z.coerce.number().int().min(1).default(1),
      children: z.array(z.object({ age: z.coerce.number().int().min(0).max(17) })).optional(),
    })
    .optional(),
  foc: z.coerce.number().min(0).optional(),

  guest: z
    .object({
      salutation: z.string().optional(),
      name: z.string().optional(),
      email: z.string().email().optional().or(z.literal('')),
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
