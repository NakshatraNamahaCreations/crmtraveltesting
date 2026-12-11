import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authorize } from '../middleware/auth.js';
import * as I from '../controllers/integration.controller.js';

// Staff-only (admins and managers). Mounted at /api/integrations.
const router = Router();
router.use(authorize('admin', 'manager'));
router.get('/', I.listIntegrations);
router.post('/', I.createIntegration);
router.post('/sheet/preview', I.sheetPreview); // before '/:id'
router.get('/:id', I.getIntegration);
router.patch('/:id', I.updateIntegration);
router.delete('/:id', I.removeIntegration);
router.post('/:id/rotate', I.rotateIntegration);
router.get('/:id/leads', I.integrationLeads);
router.post('/:id/test', I.sendTest);
router.delete('/:id/test-leads', I.removeTestLeads);
router.post('/:id/sheet/sync', I.sheetSync);
router.post('/:id/meta/pages', I.metaAddPage);
router.patch('/:id/meta/pages/:pageId', I.metaTogglePage);
router.delete('/:id/meta/pages/:pageId', I.metaRemovePage);
router.post('/:id/meta/sync', I.metaSync);
export default router;

// Public webhooks: called by Google Ads, Meta, Zapier, chatbots. The key in the URL is the credential.
export const publicIntegrationRoutes = Router();
const hookLimit = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false });
publicIntegrationRoutes.post('/integrations/:key', hookLimit, I.publicReceive);
publicIntegrationRoutes.get('/meta/:key', I.metaVerify);
publicIntegrationRoutes.post('/meta/:key', hookLimit, I.metaReceive);
