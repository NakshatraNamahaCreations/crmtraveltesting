import { asyncHandler } from './asyncHandler.js';
import { ApiError } from './ApiError.js';
import { ok, created, paginate } from './apiResponse.js';

/**
 * Builds standard list/get/create/update/remove handlers for a Mongoose model.
 *
 * @param {import('mongoose').Model} Model
 * @param {object} opts
 * @param {string[]} [opts.searchFields]  fields matched (case-insensitive) by ?search=
 * @param {string}   [opts.sort]          default sort (default '-createdAt')
 * @param {function} [opts.beforeWrite]   (body, req) => body  — mutate/augment payload
 * @param {Array}    [opts.populate]      populate spec(s) applied to list/get/create/update
 * @param {string[]} [opts.filterFields]  query params copied verbatim into the filter (exact match)
 * @param {function} [opts.advancedFilter] (query) => mongoFilter — extra filter merged into list/count
 * @param {function} [opts.onChange]      (req, doc, action) => void — called after create/update/remove (action: 'created'|'updated'|'deleted')
 */
export function crudFactory(Model, opts = {}) {
  const {
    searchFields = ['name'],
    sort = '-createdAt',
    beforeWrite,
    populate,
    filterFields = [],
    // Text filters matched partially and ignoring case (e.g. roomType "deluxe" → "Deluxe (2P)").
    containsFields = [],
    // The search box also matches linked records, e.g. a price row by its hotel's name:
    // [{ path: 'hotel', model: Hotel, fields: ['name'] }]
    searchRefs = [],
    injectOnCreate,
    advancedFilter,
    onChange,
    // Date-ranged rows: group by this field, then current rows first, then
    // newest startDate first (replaces `sort` on the list endpoint).
    currentFirstBy,
  } = opts;
  const withPopulate = (q) => (populate ? q.populate(populate) : q);
  const fireChange = async (req, doc, action) => {
    if (!onChange || !doc) return;
    try { await onChange(req, doc, action); } catch { /* audit is non-fatal */ }
  };

  const escapeRx = (v) => String(v).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const buildFilter = async (query) => {
    const filter = {};
    if (query.search && String(query.search).trim() && (searchFields.length || searchRefs.length)) {
      const rx = new RegExp(escapeRx(query.search), 'i');
      const or = searchFields.map((f) => ({ [f]: rx }));
      for (const ref of searchRefs) {
        const ids = await ref.model.find({ $or: ref.fields.map((f) => ({ [f]: rx })) }).select('_id').limit(500).lean();
        if (ids.length) or.push({ [ref.path]: { $in: ids.map((d) => d._id) } });
      }
      filter.$or = or.length ? or : [{ _id: null }];
    }
    // isActive=true → everything not explicitly disabled (legacy rows lack the field);
    // isActive=false → only disabled rows.
    if (query.isActive !== undefined) filter.isActive = query.isActive === 'true' ? { $ne: false } : false;
    for (const f of filterFields) {
      if (query[f] === undefined || query[f] === '') continue;
      filter[f] = containsFields.includes(f) ? new RegExp(escapeRx(query[f]), 'i') : query[f];
    }
    if (advancedFilter) {
      const extra = await advancedFilter(query);
      if (extra?.$and && filter.$and) { filter.$and = [...filter.$and, ...extra.$and]; delete extra.$and; }
      Object.assign(filter, extra);
    }
    return filter;
  };

  return {
    list: asyncHandler(async (req, res) => {
      const filter = await buildFilter(req.query);
      const total = await Model.countDocuments(filter);
      const meta = paginate(req.query, total);
      if (currentFirstBy) {
        // Date-ranged rows (prices): grouped by the parent field; within a
        // parent, rows valid today (startDate ≤ today ≤ endDate) first, then
        // newest start date first. Dates are stored as UTC midnights of the
        // picked day, so compare against today's calendar date at UTC midnight.
        const now = new Date();
        const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
        // A few hours' slack either side for dates saved at local (IST) midnight.
        const dayEnd = new Date(today + 86400000 - 1);
        const dayStart = new Date(today - 12 * 3600000);
        const match = Model.find(filter).cast(Model);
        const raw = await Model.aggregate([
          { $match: match },
          { $addFields: { _currentNow: { $cond: [{ $and: [{ $lte: ['$startDate', dayEnd] }, { $gte: ['$endDate', dayStart] }] }, 1, 0] } } },
          { $sort: { [currentFirstBy]: 1, _currentNow: -1, startDate: -1, endDate: -1, _id: 1 } },
          { $skip: meta.skip },
          { $limit: meta.limit },
          { $project: { _currentNow: 0 } },
        ]);
        const docs = raw.map((r) => Model.hydrate(r));
        if (populate) await Model.populate(docs, populate);
        return ok(res, docs, meta);
      }
      const items = await withPopulate(
        Model.find(filter).sort(sort).skip(meta.skip).limit(meta.limit)
      );
      return ok(res, await items, meta);
    }),

    get: asyncHandler(async (req, res) => {
      const item = await withPopulate(Model.findById(req.params.id));
      if (!item) throw ApiError.notFound(`${Model.modelName} not found`);
      return ok(res, item);
    }),

    create: asyncHandler(async (req, res) => {
      let payload = beforeWrite ? await beforeWrite(req.body, req) : req.body;
      if (injectOnCreate) payload = { ...payload, ...injectOnCreate(req) };
      let item = await Model.create(payload);
      if (populate) item = await item.populate(populate);
      await fireChange(req, item, 'created');
      return created(res, item);
    }),

    update: asyncHandler(async (req, res) => {
      const payload = beforeWrite ? await beforeWrite(req.body, req) : req.body;
      const item = await withPopulate(
        Model.findByIdAndUpdate(req.params.id, payload, { new: true, runValidators: true })
      );
      if (!item) throw ApiError.notFound(`${Model.modelName} not found`);
      await fireChange(req, item, 'updated');
      return ok(res, item);
    }),

    remove: asyncHandler(async (req, res) => {
      const item = await Model.findByIdAndDelete(req.params.id);
      if (!item) throw ApiError.notFound(`${Model.modelName} not found`);
      await fireChange(req, item, 'deleted');
      return ok(res, { id: req.params.id });
    }),
  };
}
