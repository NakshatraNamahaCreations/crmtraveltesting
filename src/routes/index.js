import { Router } from 'express';
import authRoutes from './auth.routes.js';
import ownerRoutes from './owner.routes.js';
import { publicDocRoutes, shareLinkRoutes } from './publicShare.routes.js';
import leadRoutes, { publicLeadRoutes } from './lead.routes.js';
import integrationRoutes, { publicIntegrationRoutes } from './integration.routes.js';
import { protect } from '../middleware/auth.js';
import { tenantContext } from '../tenant/middleware.js';
import userRoutes from './user.routes.js';
import { teamRoutes } from './team.routes.js';
import {
  destinationRoutes,
  querySourceRoutes,
  tagRoutes,
  inclusionExclusionRoutes,
} from './masterData.routes.js';
import queryRoutes from './query.routes.js';
import quoteRoutes from './quote.routes.js';
import lookupRoutes from './lookup.routes.js';
import reportRoutes from './report.routes.js';
import bookingRoutes from './booking.routes.js';
import serviceBookingRoutes from './serviceBooking.routes.js';
import paymentRoutes from './payment.routes.js';
import installmentRoutes from './installment.routes.js';
import accountRoutes from './account.routes.js';
import proformaRoutes from './proforma.routes.js';
import gstInvoiceRoutes from './gstInvoice.routes.js';
import orgProfileRoutes from './orgProfile.routes.js';
import transactionRoutes from './transaction.routes.js';
import gatewayRoutes from './gateway.routes.js';
import activityLogRoutes from './activity.routes.js';
import importRoutes from './import.routes.js';
import commentRoutes from './comment.routes.js';
import notificationRoutes from './notification.routes.js';
import optionRoutes from './option.routes.js';
import hotelNoteRoutes from './hotelNote.routes.js';
import uploadRoutes from './upload.routes.js';
import { cityRoutes, stateRoutes, locationRoutes } from './location.routes.js';
import { tourPackageRoutes } from './tourPackage.routes.js';
import {
  hotelRoutes,
  hotelPriceRoutes,
  transportRoutes,
  transportPriceRoutes,
  activityRoutes,
  activityPriceRoutes,
} from './services.routes.js';

const router = Router();

router.get('/', (req, res) =>
  res.json({ name: 'Travel CRM API', version: '0.1.0', status: 'ok' })
);

// Outside the tenant wall: login/me handle org themselves; the owner panel is
// deliberately unscoped (its handlers filter by organization explicitly).
router.use('/auth', authRoutes);
router.use('/owner', ownerRoutes);
// Customer-facing document links (quotation / receipt / GST invoice). No auth
// by design — the random token in the URL is the credential, and the handler
// resolves the document's own organization before rendering.
router.use('/public', publicLeadRoutes); // before the doc catch-all /:kind/:token
router.use('/public', publicIntegrationRoutes);
router.use('/public', publicDocRoutes);
router.use('/share-links', shareLinkRoutes);

// Everything below runs inside the caller's tenant context — tenantPlugin
// scopes every DB query to req.user's organization (owners are rejected).
router.use(protect, tenantContext);

router.use('/users', userRoutes);
router.use('/teams', teamRoutes);
router.use('/destinations', destinationRoutes);
router.use('/query-sources', querySourceRoutes);
router.use('/tags', tagRoutes);
router.use('/inclusion-exclusions', inclusionExclusionRoutes);
router.use('/tour-packages', tourPackageRoutes);
router.use('/queries', queryRoutes);
router.use('/leads', leadRoutes);
router.use('/integrations', integrationRoutes);
router.use('/quotes', quoteRoutes);
router.use('/comments', commentRoutes);
router.use('/notifications', notificationRoutes);
router.use('/options', optionRoutes);
router.use('/lookups', lookupRoutes);
router.use('/reports', reportRoutes);
router.use('/bookings', bookingRoutes);
router.use('/service-bookings', serviceBookingRoutes);
router.use('/payments', paymentRoutes);
router.use('/installments', installmentRoutes);
router.use('/accounts', accountRoutes);
router.use('/proforma-invoices', proformaRoutes);
router.use('/gst-invoices', gstInvoiceRoutes);
router.use('/org-profile', orgProfileRoutes);
router.use('/transactions', transactionRoutes);
router.use('/gateways', gatewayRoutes);
router.use('/activity-log', activityLogRoutes);
router.use('/uploads', uploadRoutes);

// Location master data
router.use('/states', stateRoutes);
router.use('/cities', cityRoutes);
router.use('/locations', locationRoutes);

// Services / supplier inventory
router.use('/hotels', hotelRoutes);
router.use('/hotel-notes', hotelNoteRoutes);
router.use('/hotel-prices', hotelPriceRoutes);
router.use('/transport-services', transportRoutes);
router.use('/transport-prices', transportPriceRoutes);
router.use('/travel-activities', activityRoutes);
router.use('/travel-activity-prices', activityPriceRoutes);
router.use('/services/import', importRoutes);

export default router;
