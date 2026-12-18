import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { env } from './config/env.js';
import './models/index.js'; // register all Mongoose schemas
import apiRouter from './routes/index.js';
import { notFoundHandler, errorHandler } from './middleware/error.js';

const app = express();

// Behind Vercel / nginx the client IP arrives in X-Forwarded-For; without this
// the rate limiter would treat every visitor as the proxy's single IP.
app.set('trust proxy', 1);
app.use(helmet());
// Lead capture is called from client websites, so these public paths accept any origin.
app.use(['/api/public/track', '/api/public/leads', '/api/public/enquiry'], cors({ origin: true, credentials: false }));
app.use(
  cors({
    // Allow whitelisted origins; permit requests with no Origin (curl, server-to-server).
    // Disallowed origins simply get no CORS headers (browser blocks) rather than a 500.
    origin(origin, cb) {
      cb(null, !origin || env.clientUrls.includes(origin));
    },
    credentials: true,
  })
);
// 8mb: org-profile brand images travel as base64 data URIs in JSON.
// rawBody is kept only for Meta webhooks, whose signature covers the exact bytes sent.
app.use(express.json({ limit: '8mb', verify: (req, res, buf) => { if (req.originalUrl.startsWith('/api/public/meta/')) req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
if (!env.isProd) app.use(morgan('dev'));

// Basic rate limit on the API surface
app.use(
  '/api',
  rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 1000,
    standardHeaders: true,
    legacyHeaders: false,
  })
);

app.get('/', (req, res) => res.json({ name: 'Travel CRM API', status: 'ok', docs: 'All endpoints are under /api' }));
app.get('/health', (req, res) => res.json({ status: 'ok', uptime: process.uptime() }));

// PDF rendering depends on a system Chrome/Chromium binary (puppeteer-core
// bundles none). This reports whether one was found and whether it actually
// launches — so a failing deploy says why instead of "Could not generate the PDF".
const pdfHealth = async (req, res) => {
  const { findChrome, htmlToPdf } = await import('./pdf/renderPdf.js');
  const executablePath = findChrome();
  if (!executablePath) {
    return res.status(503).json({ ok: false, stage: 'find', message: 'No Chrome/Chromium found on this server.' });
  }
  try {
    const pdf = await htmlToPdf('<!doctype html><html><body><h1>ok</h1></body></html>');
    return res.json({ ok: true, executablePath, bytes: pdf.length });
  } catch (err) {
    return res.status(500).json({
      ok: false, stage: 'launch', executablePath, message: err.message,
      node: process.versions.node, runtime: process.env.AWS_EXECUTION_ENV || process.env.AWS_LAMBDA_JS_RUNTIME || null,
    });
  }
};
// Registered on both paths: a reverse proxy commonly forwards only /api.
app.get('/health/pdf', pdfHealth);
app.get('/api/health/pdf', pdfHealth);

app.use('/api', apiRouter);

// In production, serve the built client (client/dist) with an SPA fallback —
// only when it exists (a backend-only deploy such as Vercel has no client).
const clientDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/dist');
if (env.isProd && fs.existsSync(path.join(clientDist, 'index.html'))) {
  app.use(express.static(clientDist));
  app.get(/^(?!\/api).*/, (req, res) => res.sendFile(path.join(clientDist, 'index.html')));
} else {
  app.use(notFoundHandler);
}

app.use(errorHandler);

export default app;
