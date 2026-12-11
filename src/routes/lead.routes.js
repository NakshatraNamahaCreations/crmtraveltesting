import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authorize } from '../middleware/auth.js';
import * as L from '../controllers/lead.controller.js';
import { trackerScript, trackerSeen, enquiryConfig, submitLead } from '../controllers/leadPublic.controller.js';

// Staff-only lead tools (admins and managers). Mounted at /api/leads.
const router = Router();
router.use(authorize('admin', 'manager'));

router.get('/report', L.leadReport);
router.get('/recent', L.recentLeads);
router.get('/ad-spend', L.listAdSpend);
router.put('/ad-spend', L.saveAdSpend);

router.get('/capture', L.getCapture);
router.patch('/capture', L.updateCapture);
router.post('/capture/rotate-token', L.rotateCaptureToken);
router.post('/capture/test', L.testCapture);

router.get('/tracking-links', L.listLinks);
router.post('/tracking-links', L.createLink);
router.patch('/tracking-links/:id', L.updateLink);
router.delete('/tracking-links/:id', L.removeLink);

router.get('/assignment/settings', L.getAssignSettings);
router.patch('/assignment/settings', L.updateAssignSettings);
router.get('/assignment/rules', L.listRules);
router.post('/assignment/rules', L.createRule);
router.patch('/assignment/rules/reorder', L.reorderRules); // before '/:id'
router.patch('/assignment/rules/:id', L.updateRule);
router.delete('/assignment/rules/:id', L.removeRule);
router.get('/assignment/team', L.getTeam);
router.patch('/assignment/team/:userId', L.updateRep);
router.post('/assignment/simulate', L.simulate);
router.get('/assignment/log', L.assignmentLog);
router.post('/assignment/reassign/:queryId', L.reassign);
router.get('/assignment/meta', L.assignmentMeta);

router.get('/setup', L.setupChecklist);
router.get('/:id/journey', L.leadJourney);

export default router;

// Public capture endpoints (no login; the org's capture token is the credential).
export const publicLeadRoutes = Router();
const submitLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false });
publicLeadRoutes.get('/track/:token/t.js', trackerScript);
publicLeadRoutes.get('/track/:token/seen', trackerSeen);
publicLeadRoutes.get('/enquiry/:token', enquiryConfig);
publicLeadRoutes.post('/leads/:token', submitLimit, submitLead);
