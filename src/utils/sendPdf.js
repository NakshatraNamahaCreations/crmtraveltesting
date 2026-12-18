import zlib from 'node:zlib';

/*
 * Send a rendered PDF, gzip-compressed when the client accepts it.
 *
 * Chrome's PDFs carry thousands of small uncompressed objects (gradient
 * patterns, masks, structure tags), so a 4MB quotation gzips to ~2MB.
 * That matters on Vercel, where a function response over 4.5MB fails
 * outright (FUNCTION_PAYLOAD_TOO_LARGE) — the browser just sees an error.
 * Browsers decompress transparently, so the client code is unchanged.
 */
export function sendPdf(req, res, pdf) {
  const buf = Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf);
  res.setHeader('Content-Type', 'application/pdf');
  res.append('Vary', 'Accept-Encoding');
  if (/\bgzip\b/i.test(req.headers['accept-encoding'] || '') && buf.length > 64 * 1024) {
    const gz = zlib.gzipSync(buf, { level: 6 });
    if (gz.length < buf.length) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', gz.length);
      return res.end(gz);
    }
  }
  res.setHeader('Content-Length', buf.length);
  return res.end(buf);
}
