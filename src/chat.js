import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import express from 'express';
import multer from 'multer';

import { extractAccessToken } from './access-auth.js';
import { validateSearchQuery } from './search-common.js';
import { DOCUMENT_MAX_BYTES, DOCUMENT_MAX_CHARS, documentKind, extractDocument } from './document-extractor.js';
import { DOCUMENT_TOOL_MAX_RESULT_CHARS, DocumentToolStore, queryDocument } from './document-tools.js';
import { jsonBodyErrorHandler } from './http-errors.js';
import { runResearch } from './research.js';
import { RateLimiter } from './rate-limit.js';
import { securityHeaders } from './security-headers.js';
import { resolveSearchProvider, runWebSearch } from './web-search.js';
import { fetchWebPage } from './web-fetch.js';
import { DEFAULT_WIKI_ENDPOINT } from './wikipedia-search.js';

const chatPublicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../chat-public');
const vendorDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../node_modules');

const PREVIEW_TTL_MS = 10 * 60 * 1000;
const PREVIEW_MAX_DOCS = 32;
const PREVIEW_MAX_BYTES = 1_100_000;
// Fragmento que se envía al navegador para mostrarlo en la tarjeta del adjunto.
// El texto completo se queda en el servidor y el modelo lo consulta con
// read_document, para no repetir 120.000 caracteres en cada petición.
const ATTACHMENT_EXCERPT_CHARS = 4000;
const PREVIEW_ID_PATTERN = /^[0-9a-f]{36}$/;
const PREVIEW_WRAPPER_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline'",
  "frame-src 'self'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'none'"
].join('; ');
const PREVIEW_FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https:",
  "style-src 'unsafe-inline' https:",
  "img-src data: https: blob:",
  "font-src data: https:",
  "connect-src https:",
  "media-src data: https:",
  "base-uri 'none'",
  "form-action 'none'"
].join('; ');

export function createChatApp({ config, store, rateLimiter: configuredRateLimiter }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeaders(config, {
    'script-src': ["'self'"],
    'style-src': ["'self'"],
    'img-src': ["'self'", 'data:'],
    'connect-src': ["'self'", 'https:', 'http:']
  }));

  const rateLimiter = configuredRateLimiter || new RateLimiter({ limit: config.rateLimitAuthPerMinute || 20 });
  const auth = (req, res, next) => {
    const token = extractAccessToken(req);
    const key = store.findKeyByToken(token, { includeInactive: true });
    if (!key || key.revokedAt) {
      const ip = req.rateLimitAddress || req.socket?.remoteAddress || 'unknown';
      const result = rateLimiter.consume(`auth:${ip}`, { type: 'auth_rate_limit', route: req.path, identity: null, addressFingerprint: rateLimiter.addressFingerprint(req) }, config.rateLimitAuthPerMinute || 20, false);
      if (!result.allowed) {
        const event = { type: 'auth_rate_limit', route: req.path, identity: null, addressFingerprint: rateLimiter.addressFingerprint(req), retryAfterSeconds: result.retryAfterSeconds };
        if (!rateLimiter.shouldLog(event)) return res.set('Retry-After', String(result.retryAfterSeconds)).status(429).json({ error: 'Demasiados intentos de autenticación. Espera antes de volver a intentarlo.', code: 'rate_limited' });
        if (req.securityLog) req.securityLog(event);
        else {
          console.warn(`[seguridad] rate limit activado ${JSON.stringify(event)}`);
          try { store.recordSecurityEvent?.(event); } catch (error) { console.error('No se pudo guardar el evento de seguridad:', error); }
        }
        return res.set('Retry-After', String(result.retryAfterSeconds)).status(429).json({ error: 'Demasiados intentos de autenticación. Espera antes de volver a intentarlo.', code: 'rate_limited' });
      }
    }
    if (!key || key.revokedAt) return res.status(401).json({ error: { message: 'Clave de acceso ausente, revocada o no válida.', type: 'invalid_api_key', code: 'invalid_api_key', param: null } });
    req.accessKey = key;
    return next();
  };
  const applyRateLimit = (req, res, kind) => {
    const key = `key:${req.accessKey.id}:${kind}`;
    const limit = kind === 'inference' ? (config.rateLimitInferencePerMinute || 120) : (config.rateLimitKeyPerMinute || 120);
    const result = rateLimiter.consume(key, { type: `${kind}_rate_limit`, route: req.path, identity: req.accessKey.name, addressFingerprint: rateLimiter.addressFingerprint(req) }, limit, false);
    if (result.allowed) return true;
    const event = { type: `${kind}_rate_limit`, route: req.path, identity: req.accessKey.name, addressFingerprint: rateLimiter.addressFingerprint(req), retryAfterSeconds: result.retryAfterSeconds };
    if (!rateLimiter.shouldLog(event)) {
      res.set('Retry-After', String(result.retryAfterSeconds)).status(429).json({ error: 'Has superado el ritmo máximo de solicitudes. Espera antes de volver a intentarlo.', code: 'rate_limited' });
      return false;
    }
    if (req.securityLog) req.securityLog(event);
    else {
      console.warn(`[seguridad] rate limit activado ${JSON.stringify(event)}`);
      try { store.recordSecurityEvent?.(event); } catch (error) { console.error('No se pudo guardar el evento de seguridad:', error); }
    }
    res.set('Retry-After', String(result.retryAfterSeconds)).status(429).json({ error: 'Has superado el ritmo máximo de solicitudes. Espera antes de volver a intentarlo.', code: 'rate_limited' });
    return false;
  };
  const keyRateLimit = (req, res, next) => applyRateLimit(req, res, 'general') ? next() : undefined;
  const inferenceRateLimit = (req, res, next) => applyRateLimit(req, res, 'inference') ? next() : undefined;
  app.use(express.json({ limit: '16kb' }));
  const braveSettings = () => {
    const settings = store.getSettings();
    return {
      endpoint: settings.braveSearchEndpoint || config.braveSearchEndpoint,
      apiKey: settings.braveSearchApiKey ?? config.braveSearchApiKey,
      provider: settings.webSearchProvider || 'auto',
      searxEndpoint: settings.searxEndpoint || config.searxEndpoint || '',
      wikipediaEndpoint: settings.wikipediaEndpoint || config.wikipediaEndpoint || DEFAULT_WIKI_ENDPOINT
    };
  };
  app.get('/api/branding', (_req, res) => {
    const branding = store.getSettings().branding || {};
    res.set('cache-control', 'no-store').json({
      name: typeof branding.name === 'string' && branding.name.trim() ? branding.name.trim().slice(0, 60) : 'benzIA',
      logoDataUrl: typeof branding.logoDataUrl === 'string' && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(branding.logoDataUrl)
        ? branding.logoDataUrl
        : null
    });
  });
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { files: 1, fileSize: DOCUMENT_MAX_BYTES },
    fileFilter: (_req, file, done) => done(null, Boolean(documentKind(file.originalname)))
  });
  const previewDocs = new Map();
  // Los documentos adjuntos se guardan aquí para que el modelo los consulte por
  // secciones con `read_document` en lugar de recibir el texto completo en cada
  // petición. Cada documento queda ligado a la clave que lo subió.
  const documentTools = new DocumentToolStore();
  const prunePreviews = (now = Date.now()) => {
    for (const [id, doc] of previewDocs) if (doc.expiresAt <= now) previewDocs.delete(id);
    while (previewDocs.size > PREVIEW_MAX_DOCS) previewDocs.delete(previewDocs.keys().next().value);
  };
  const previewStub = '<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Vista previa</title></head><body><p>Vista previa no disponible o expirada.</p></body></html>';
  const previewWrapper = (docId) => `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Vista previa HTML · benzIA</title>
<style>html,body{margin:0;width:100%;height:100%;background:#fff}iframe{display:block;width:100%;height:100%;border:0}</style>
</head>
<body>
<iframe src="preview-frame?doc=${docId}" sandbox="allow-scripts" referrerpolicy="no-referrer" title="Vista previa del contenido HTML generado"></iframe>
</body>
</html>`;
  const sendPreviewDocument = (res, csp) => {
    res.removeHeader('content-security-policy');
    res.removeHeader('x-frame-options');
    res.removeHeader('cross-origin-opener-policy');
    res.setHeader('content-security-policy', csp);
    res.set('cache-control', 'no-store');
    res.set('referrer-policy', 'no-referrer');
    res.type('html');
  };
  const findPreview = (docId) => {
    const doc = PREVIEW_ID_PATTERN.test(String(docId || '')) ? previewDocs.get(String(docId)) : null;
    return doc && doc.expiresAt > Date.now() ? doc : null;
  };
  app.get('/api/config', auth, (req, res) => {
    const settings = braveSettings();
    const provider = resolveSearchProvider({ provider: settings.provider, braveSearchApiKey: settings.apiKey, searxEndpoint: settings.searxEndpoint });
    res.json({
      endpoint: '/v1',
      identity: { id: req.accessKey.id, name: req.accessKey.name },
      // La búsqueda ya nunca depende sólo de Brave: hay gratuitos de reserva.
      webSearchAvailable: true,
      webSearchProvider: provider,
      paused: Boolean(req.accessKey.pausedAt)
    });
  });

  app.post('/api/web-search', auth, keyRateLimit, async (req, res) => {
    let query;
    try {
      query = validateSearchQuery(req.body?.query);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    const settings = braveSettings();
    try {
      const result = await runWebSearch({
        settings: {
          braveSearchEndpoint: settings.endpoint,
          braveSearchApiKey: settings.apiKey,
          webSearchProvider: settings.provider,
          searxEndpoint: settings.searxEndpoint,
          wikipediaEndpoint: settings.wikipediaEndpoint
        },
        query
      });
      return res.json(result);
    } catch (error) {
      return res.status(error.status || 502).json({ error: error.message || 'No se pudo completar la búsqueda web.' });
    }
  });

  app.post('/api/web-fetch', auth, keyRateLimit, async (req, res) => {
    const url = typeof req.body?.url === 'string' ? req.body.url.trim().slice(0, 2048) : '';
    if (!url) return res.status(400).json({ error: 'Indica la dirección de la página que quieres leer.' });
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const page = await fetchWebPage({ url, signal: controller.signal });
      return res.json(page);
    } catch (error) {
      return res.status(error.status || 502).json({ error: error.message || 'No se pudo abrir la página.' });
    }
  });

  app.post('/api/research/stream', auth, inferenceRateLimit, async (req, res) => {
    const model = typeof req.body?.model === 'string' ? req.body.model.trim().slice(0, 200) : '';
    if (!model || !Array.isArray(req.body?.messages)) return res.status(400).json({ error: 'Modelo o conversación de investigación no válidos.' });
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    res.status(200).set({
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });
    res.flushHeaders?.();
    const emit = (type, payload) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify({ type, ...payload })}\n\n`);
    };
    if (req.accessKey.pausedAt) {
      emit('research.status', { step: 'disabled', label: 'La búsqueda web no está disponible para este acceso.' });
      emit('research.complete', { sources: [], context: '' });
      return res.end();
    }
    try {
      await runResearch({ config, store, accessKey: req.accessKey, model, messages: req.body.messages, emit, signal: controller.signal });
    } catch (error) {
      if (!controller.signal.aborted) emit('research.error', { message: error.message || 'No se pudo completar la investigación web.' });
    } finally {
      res.off('close', cancel);
    }
    return res.end();
  });

  app.post('/api/attachments/extract', auth, keyRateLimit, (req, res) => {
    upload.single('file')(req, res, async (uploadError) => {
      if (uploadError instanceof multer.MulterError && uploadError.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'El documento supera el límite de 6 MB.' });
      }
      if (uploadError) return res.status(400).json({ error: 'No se pudo recibir el documento.' });
      if (!req.file) return res.status(400).json({ error: 'Adjunta un documento PDF, DOCX, XLSX, XLSM, TXT, MD, CSV o JSON.' });
      try {
        const extracted = await extractDocument({ buffer: req.file.buffer, filename: req.file.originalname });
        // El texto completo se queda en el servidor: el navegador sólo recibe
        // un extracto para mostrarlo y un ID para consultarlo con read_document.
        const stored = documentTools.put({
          name: path.basename(req.file.originalname),
          kind: extracted.kind,
          text: extracted.text,
          sheets: extracted.sheets,
          keyId: req.accessKey.id
        });
        return res.json({
          name: path.basename(req.file.originalname).slice(0, 160),
          type: req.file.mimetype || 'application/octet-stream',
          size: req.file.size,
          kind: extracted.kind,
          doc: stored.id,
          totalChars: extracted.text.length,
          excerpt: extracted.text.slice(0, ATTACHMENT_EXCERPT_CHARS),
          sheets: extracted.sheets || [],
          truncated: Boolean(extracted.truncated)
        });
      } catch (error) {
        return res.status(422).json({ error: error.message || 'No se pudo leer el documento.' });
      }
    });
  });

  // Texto completo de un documento propio. Se usa sólo cuando el modelo no
  // admite herramientas y hay que enviar el contenido inline; sigue acotado a
  // DOCUMENT_MAX_CHARS y sólo lo obtiene la clave que lo subió.
  app.post('/api/document/text', auth, keyRateLimit, (_req, res) => {
    const doc = documentTools.find(_req.body?.doc, _req.accessKey.id);
    if (!doc) return res.status(404).json({ error: 'El documento ya no está disponible. Vuelve a adjuntarlo.' });
    return res.set('cache-control', 'no-store').json({ doc: doc.id, name: doc.name, kind: doc.kind, text: doc.text, truncated: doc.text.length >= DOCUMENT_MAX_CHARS });
  });

  // Consulta acotada de un documento adjunto. No ejecuta nada del archivo: sólo
  // devuelve secciones de texto ya extraídas, y sólo a la clave que lo subió.
  app.post('/api/document/query', auth, keyRateLimit, (req, res) => {
    const doc = documentTools.find(req.body?.doc, req.accessKey.id);
    if (!doc) return res.status(404).json({ error: 'El documento ya no está disponible. Vuelve a adjuntarlo.' });
    const result = queryDocument({ doc, action: req.body?.action, sheet: req.body?.sheet, offset: req.body?.offset, limit: req.body?.limit, query: req.body?.query });
    const clipped = result.length > DOCUMENT_TOOL_MAX_RESULT_CHARS
      ? `${result.slice(0, DOCUMENT_TOOL_MAX_RESULT_CHARS)}\n…(respuesta recortada)`
      : result;
    return res.set('cache-control', 'no-store').json({ result: clipped, doc: { id: doc.id, name: doc.name, kind: doc.kind } });
  });

  app.post('/api/preview', auth, keyRateLimit, express.text({ limit: '1.2mb', type: 'text/*' }), (req, res) => {
    const html = typeof req.body === 'string' ? req.body : '';
    if (!html.trim()) return res.status(400).json({ error: 'No hay contenido que previsualizar.' });
    if (Buffer.byteLength(html, 'utf8') > PREVIEW_MAX_BYTES) {
      return res.status(413).json({ error: 'El documento supera el límite de la vista previa.' });
    }
    prunePreviews();
    const doc = crypto.randomBytes(18).toString('hex');
    previewDocs.set(doc, { html, expiresAt: Date.now() + PREVIEW_TTL_MS });
    return res.json({ doc });
  });

  app.get('/api/preview', (req, res) => {
    const docId = String(req.query.doc || '');
    if (!findPreview(docId)) return res.status(404).set('cache-control', 'no-store').type('html').send(previewStub);
    sendPreviewDocument(res, PREVIEW_WRAPPER_CSP);
    return res.send(previewWrapper(docId));
  });

  app.get('/api/preview-frame', (req, res) => {
    const docId = String(req.query.doc || '');
    const doc = findPreview(docId);
    if (!doc) return res.status(404).set('cache-control', 'no-store').type('html').send(previewStub);
    sendPreviewDocument(res, PREVIEW_FRAME_CSP);
    return res.send(doc.html);
  });

  app.use((req, res, next) => {
    if (req.path.endsWith('.js')) res.set('cache-control', 'no-store');
    next();
  });
  app.get('/vendor/marked.umd.js', (_req, res) => res.sendFile(path.join(vendorDir, 'marked/lib/marked.umd.js')));
  app.get('/vendor/purify.min.js', (_req, res) => res.sendFile(path.join(vendorDir, 'dompurify/dist/purify.min.js')));
  app.get('/vendor/highlight.min.js', (_req, res) => res.sendFile(path.join(vendorDir, '@highlightjs/cdn-assets/highlight.min.js')));
  app.get('/vendor/github-dark.min.css', (_req, res) => res.sendFile(path.join(vendorDir, '@highlightjs/cdn-assets/styles/github-dark.min.css')));
  app.get('/benzia-logo.png', (_req, res) => res.sendFile(path.join(path.dirname(chatPublicDir), 'public/benzia-logo.png')));
  // El navegador pide /favicon.ico por defecto; sin esta ruta devuelve 404 en
  // cada carga. Se sirve el mismo logo, que además se actualiza con la marca.
  app.get('/favicon.ico', (_req, res) => res.redirect('/chat/benzia-logo.png?v=1'));
  app.use(express.static(chatPublicDir, { index: false, fallthrough: true }));
  app.get('/', (_req, res) => {
    res.set('cache-control', 'no-store');
    res.sendFile(path.join(chatPublicDir, 'index.html'));
  });
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Ruta de chat no encontrada.' }));
  app.get('*', (_req, res) => res.status(404).send('No encontrado'));

  app.use(jsonBodyErrorHandler);

  return app;
}
