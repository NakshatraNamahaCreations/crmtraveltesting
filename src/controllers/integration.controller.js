import { asyncHandler } from '../utils/asyncHandler.js';
import { ApiError } from '../utils/ApiError.js';
import { ok, created } from '../utils/apiResponse.js';
import { runWithTenant } from '../tenant/context.js';
import { Query } from '../models/Query.js';
import { LeadSettings } from '../models/LeadSettings.js';
import { Integration, INTEGRATION_TYPES, randomHex } from '../models/Integration.js';
import { fieldForHeader } from '../services/leadIntake.js';
import {
  connectPage, fetchSheet, metaBackfill, receiveMetaLead, receivePost, samplePayload, sheetIds, syncDueSheets, syncSheet, verifyMetaSignature,
} from '../services/integrations.js';

const DEFAULT_NAMES = { google_ads: 'Google Ads', meta: 'Meta Ads', google_sheet: 'Google Sheet leads', webhook: 'Website / Zapier webhook' };
const POP = [{ path: 'defaults.destination', select: 'name' }, { path: 'defaults.owner', select: 'name' }];

const load = async (id) => {
  const i = await Integration.findById(id);
  if (!i) throw ApiError.notFound('Integration not found');
  return i;
};

// GET /api/integrations
export const listIntegrations = asyncHandler(async (req, res) => {
  await syncDueSheets().catch(() => {});
  const list = await Integration.find().sort({ createdAt: -1 }).populate(POP);
  return ok(res, list.map((i) => ({ ...i.toJSON(), activity: undefined })));
});

// GET /api/integrations/:id
export const getIntegration = asyncHandler(async (req, res) => {
  const i = await Integration.findById(req.params.id).populate(POP);
  if (!i) throw ApiError.notFound('Integration not found');
  return ok(res, i);
});

// POST /api/integrations { type, name, description, sheetUrl, map, importExisting }
export const createIntegration = asyncHandler(async (req, res) => {
  const b = req.body || {};
  if (!INTEGRATION_TYPES.includes(b.type)) throw ApiError.badRequest('Pick what to connect');
  const doc = new Integration({ type: b.type, name: b.name?.trim() || DEFAULT_NAMES[b.type], description: b.description });
  if (b.type === 'google_sheet') {
    let sheet;
    try {
      sheet = await fetchSheet(b.sheetUrl);
    } catch (e) {
      throw ApiError.badRequest(e.message);
    }
    doc.sheet = {
      url: b.sheetUrl.trim(),
      spreadsheetId: sheet.spreadsheetId,
      gid: sheet.gid,
      map: b.map || {},
      // "Only new rows" starts after the rows that are already in the sheet.
      doneRows: b.importExisting ? 0 : sheet.rows.length,
    };
    doc.log('setup', true, b.importExisting ? `Linked the sheet, reading ${sheet.rows.length} existing rows` : `Linked the sheet; ${sheet.rows.length} existing rows skipped, new rows will come in`);
  } else {
    doc.log('setup', true, 'Integration created');
  }
  await doc.save();
  if (b.type === 'google_sheet' && b.importExisting) await syncSheet(doc, await LeadSettings.forOrg());
  return created(res, doc);
});

// PATCH /api/integrations/:id
export const updateIntegration = asyncHandler(async (req, res) => {
  const i = await load(req.params.id);
  const b = req.body || {};
  for (const k of ['name', 'description', 'enabled']) if (b[k] !== undefined) i[k] = b[k];
  if (b.defaults) {
    i.defaults.destination = b.defaults.destination || undefined;
    i.defaults.owner = b.defaults.owner || undefined;
  }
  if (i.type === 'google_sheet') {
    if (b.map) i.sheet.map = b.map;
    if (b.sheetUrl && b.sheetUrl !== i.sheet.url) {
      try {
        Object.assign(i.sheet, sheetIds(b.sheetUrl), { url: b.sheetUrl.trim(), doneRows: (await fetchSheet(b.sheetUrl)).rows.length, lastError: undefined });
      } catch (e) {
        throw ApiError.badRequest(e.message);
      }
    }
    i.markModified('sheet');
  }
  if (i.type === 'meta') {
    if (b.appId !== undefined) i.meta.appId = String(b.appId).trim();
    if (b.appSecret) i.meta.appSecret = String(b.appSecret).trim();
  }
  await i.save();
  return ok(res, i);
});

export const removeIntegration = asyncHandler(async (req, res) => {
  await Integration.findByIdAndDelete(req.params.id);
  return ok(res, { deleted: true });
});

// POST /api/integrations/:id/rotate — new webhook address (and Google key).
export const rotateIntegration = asyncHandler(async (req, res) => {
  const i = await load(req.params.id);
  i.key = randomHex(16);
  i.secret = randomHex(12);
  i.log('setup', true, 'New webhook address made; the old one stopped working');
  await i.save();
  return ok(res, i);
});

// GET /api/integrations/:id/leads
export const integrationLeads = asyncHandler(async (req, res) => {
  const rows = await Query.find({ 'leadForm.integration': req.params.id })
    .sort({ createdAt: -1 })
    .limit(Math.min(Number(req.query.limit) || 50, 200))
    .select('queryNumber guest status owner createdAt attribution leadForm quality')
    .populate('owner', 'name')
    .lean();
  return ok(res, rows);
});

// POST /api/integrations/:id/test — sends a sample lead through the real path.
export const sendTest = asyncHandler(async (req, res) => {
  const i = await load(req.params.id);
  if (!['google_ads', 'webhook'].includes(i.type)) throw ApiError.badRequest('Test data is for Google Ads and webhook integrations');
  const r = await receivePost(i, await LeadSettings.forOrg(), samplePayload(i), { isTest: true });
  return ok(res, r);
});

// DELETE /api/integrations/:id/test-leads
export const removeTestLeads = asyncHandler(async (req, res) => {
  const r = await Query.deleteMany({ 'leadForm.integration': req.params.id, 'leadForm.isTest': true, status: 'new_query' });
  return ok(res, { deleted: r.deletedCount });
});

// POST /api/integrations/sheet/preview { url }
export const sheetPreview = asyncHandler(async (req, res) => {
  let s;
  try {
    s = await fetchSheet(req.body.url);
  } catch (e) {
    throw ApiError.badRequest(e.message);
  }
  return ok(res, { headers: s.headers, guess: Object.fromEntries(s.headers.map((h) => [h, fieldForHeader(h) || 'answer'])), sample: s.rows.slice(0, 5), rowCount: s.rows.length });
});

// POST /api/integrations/:id/sheet/sync
export const sheetSync = asyncHandler(async (req, res) => {
  const i = await load(req.params.id);
  if (i.type !== 'google_sheet') throw ApiError.badRequest('Not a sheet integration');
  const sum = await syncSheet(i, await LeadSettings.forOrg());
  if (i.sheet.lastError) throw ApiError.badRequest(i.sheet.lastError);
  return ok(res, sum);
});

// POST /api/integrations/:id/meta/pages { pageId, accessToken }
export const metaAddPage = asyncHandler(async (req, res) => {
  const i = await load(req.params.id);
  if (i.type !== 'meta') throw ApiError.badRequest('Not a Meta integration');
  if (!req.body.pageId || !req.body.accessToken) throw ApiError.badRequest('Enter the Page ID and the Page access token');
  try {
    await connectPage(i, String(req.body.pageId).trim(), String(req.body.accessToken).trim());
  } catch (e) {
    i.log('error', false, e.message);
    await i.save();
    throw ApiError.badRequest(`Facebook said: ${e.message}`);
  }
  await i.save();
  return ok(res, i);
});

export const metaTogglePage = asyncHandler(async (req, res) => {
  const i = await load(req.params.id);
  const p = i.meta.pages.find((x) => x.pageId === req.params.pageId);
  if (!p) throw ApiError.notFound('Page not connected');
  p.enabled = !!req.body.enabled;
  await i.save();
  return ok(res, i);
});

export const metaRemovePage = asyncHandler(async (req, res) => {
  const i = await load(req.params.id);
  i.meta.pages = i.meta.pages.filter((x) => x.pageId !== req.params.pageId);
  await i.save();
  return ok(res, i);
});

// POST /api/integrations/:id/meta/sync { days }
export const metaSync = asyncHandler(async (req, res) => {
  const i = await load(req.params.id);
  if (!i.meta.pages.some((p) => p.accessToken)) throw ApiError.badRequest('Connect a Page first');
  const sum = await metaBackfill(i, await LeadSettings.forOrg(), Math.min(Math.max(Number(req.body.days) || 30, 1), 90));
  return ok(res, sum);
});

// ─── Public endpoints (no login; the key in the URL picks the integration) ──
async function publicIntegration(key) {
  if (!/^[a-f0-9]{32}$/.test(String(key || ''))) return null;
  return Integration.findOne({ key });
}

// POST /api/public/integrations/:key — Google Ads lead form, Zapier, chatbot, own website.
export const publicReceive = asyncHandler(async (req, res) => {
  const i = await publicIntegration(req.params.key);
  if (!i || !i.enabled) throw ApiError.notFound('Unknown or switched-off integration');
  if (!['google_ads', 'webhook'].includes(i.type)) throw ApiError.badRequest('This integration does not take posts');
  const result = await runWithTenant(i.organization, async () => {
    const settings = await LeadSettings.forOrg();
    try {
      return await receivePost(i, settings, req.body || {});
    } catch (e) {
      if (e.statusCode !== 401) {
        i.log('error', false, e.message);
        await i.save();
      }
      throw e;
    }
  });
  return ok(res, { received: true, number: result.number, duplicate: !!result.duplicate });
});

// GET /api/public/meta/:key — Meta's one-time webhook check.
export const metaVerify = asyncHandler(async (req, res) => {
  const i = await publicIntegration(req.params.key);
  if (i && req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === i.meta.verifyToken) {
    await runWithTenant(i.organization, async () => {
      i.log('setup', true, 'Meta verified the webhook');
      await i.save();
    });
    return res.type('text/plain').send(String(req.query['hub.challenge'] || ''));
  }
  return res.status(403).send('Verification failed');
});

// POST /api/public/meta/:key — new lead events from Facebook / Instagram.
export const metaReceive = asyncHandler(async (req, res) => {
  const i = await publicIntegration(req.params.key);
  if (!i || !i.enabled) return res.sendStatus(404);
  if (!verifyMetaSignature(i.meta.appSecret, req.rawBody, req.get('x-hub-signature-256'))) {
    await runWithTenant(i.organization, async () => {
      i.log('error', false, i.meta.appSecret ? 'A webhook call failed the signature check and was ignored' : 'Save the App Secret first: webhook calls cannot be checked without it');
      await i.save();
    });
    return res.sendStatus(401);
  }
  await runWithTenant(i.organization, async () => {
    const settings = await LeadSettings.forOrg();
    for (const entry of req.body?.entry || []) {
      for (const ch of entry.changes || []) {
        if (ch.field !== 'leadgen' || !ch.value?.leadgen_id) continue;
        try {
          await receiveMetaLead(i, settings, ch.value);
        } catch (e) {
          i.log('error', false, e.message);
        }
      }
    }
    await i.save();
  });
  return res.sendStatus(200);
});
