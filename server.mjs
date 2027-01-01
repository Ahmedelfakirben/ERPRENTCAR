import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { GoogleGenerativeAI } from '@google/generative-ai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load local .env file if present (never overrides existing runtime env vars like Coolify)
function loadLocalEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    const content = fs.readFileSync(envPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch (err) {
    console.warn(`[${new Date().toISOString()}] [WARN] [SERVER] Could not read local .env:`, err.message);
  }
}

loadLocalEnv();

const IS_PROD = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT || (IS_PROD ? 80 : 3001));
const DIST_DIR = path.resolve(__dirname, 'dist');
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
const GEMINI_FALLBACK_MODEL = (
  process.env.GEMINI_FALLBACK_MODEL ||
  (GEMINI_MODEL === 'gemini-3.5-flash-lite' ? 'gemini-3.5-flash' : 'gemini-3.5-flash-lite')
).trim();
const GEMINI_TIMEOUT_MS = 45_000;
const SUPABASE_URL = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_ANON_KEY = (process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '').trim();

const MAX_BODY_BYTES = 40 * 1024 * 1024; // 40 MB (up to 6 high-res document photos)
const MAX_IMAGES = 6;
const AUTH_TIMEOUT_MS = 10_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_PER_USER = 20;
const RATE_LIMIT_MAX_PER_IP = 60;

const genAI = GEMINI_API_KEY ? new GoogleGenerativeAI(GEMINI_API_KEY) : null;

const OCR_PROMPT = `
  You are an expert OCR system specialized in Moroccan identity documents.
  You are receiving between 1 and 6 images. Each image may be a DIFFERENT document:
    - Moroccan National ID Card (CIN) - front or back
    - Moroccan Driver's License (Permis de Conduire) - front or back
    - Passport - any page

  CRITICAL INSTRUCTIONS:
  1. Analyze EVERY single image provided, regardless of its orientation (horizontal/landscape images are common for driver's licenses - STILL READ THEM).
  2. Merge all information found across ALL images into ONE JSON object.
  3. Return ONLY valid JSON. No markdown, no backticks, no explanation.

  WHAT TO LOOK FOR IN EACH DOCUMENT TYPE:
  - CIN FRONT: full_name (in Latin script, uppercase), cin number (format: 1-2 letters + 5-6 digits e.g. L541131), birth_date, and birth_place (Lieu de naissance / مكان الولادة) if present.
  - CIN BACK: address (residential address in French/Latin script)
  - DRIVER'S LICENSE FRONT: driver_license number (Permis N° or N° Permis), license_delivery_date (Délivré le / Date de délivrance), license_expiry_date (Valable jusqu'au / Expire le / Expiration date)
  - PASSPORT: passport number (starts with letters like AB, P, etc.), birth_place (Lieu de naissance / Place of birth), and any address listed in it (which represents the foreign_address / residential address abroad).

  OUTPUT FIELDS (use null if not found):
  - "full_name": Person's full name in UPPERCASE
  - "cin": National ID number, no spaces (e.g. "L541131")
  - "birth_date": Date of birth as YYYY-MM-DD
  - "address": Full residential address in Morocco, from back of CIN
  - "driver_license": Driver's license number (e.g. "12/345678")
  - "license_delivery_date": License issue date as YYYY-MM-DD
  - "license_expiry_date": License expiration date as YYYY-MM-DD
  - "passport": Passport number (e.g. "AB1234567")
  - "birth_place": Place of birth (Lieu de naissance / مكان الولادة) extracted from CIN or Passport
  - "foreign_address": Full residential address/domicile abroad, extracted from Passport pages (e.g. address on passport or visa)

  EXAMPLE OUTPUT:
  {
    "full_name": "AHMED EL FAKIR",
    "cin": "L541131",
    "birth_date": "1994-08-06",
    "address": "AV ALLAMA MHAND OURIAGHLI RES YOUSEF B N0 04 TETOUAN",
    "driver_license": "12/345678",
    "license_delivery_date": "2020-01-15",
    "license_expiry_date": "2030-01-15",
    "passport": "AB1234567",
    "birth_place": "TETOUAN",
    "foreign_address": "12 RUE DE LA PAIX, 75002 PARIS, FRANCE"
  }
`;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function log(level, scope, message, meta) {
  const ts = new Date().toISOString();
  const suffix = meta ? ` ${JSON.stringify(meta)}` : '';
  const line = `[${ts}] [${level}] [${scope}] ${message}${suffix}`;
  if (level === 'ERROR') {
    console.error(line);
  } else if (level === 'WARN') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

// Simple sliding-window rate limiter in memory
const rateBuckets = new Map();
function checkRateLimit(key, maxRequests) {
  const now = Date.now();
  const timestamps = (rateBuckets.get(key) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (timestamps.length >= maxRequests) {
    rateBuckets.set(key, timestamps);
    return { allowed: false, count: timestamps.length };
  }
  timestamps.push(now);
  rateBuckets.set(key, timestamps);
  return { allowed: true, count: timestamps.length };
}

// Periodic cleanup so rateBuckets never grows unbounded
setInterval(() => {
  const now = Date.now();
  for (const [key, timestamps] of rateBuckets.entries()) {
    const active = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (active.length === 0) {
      rateBuckets.delete(key);
    } else {
      rateBuckets.set(key, active);
    }
  }
}, 5 * 60_000).unref();

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        aborted = true;
        const err = new Error(`Payload exceeds limit of ${Math.round(maxBytes / (1024 * 1024))}MB`);
        err.statusCode = 413;
        err.code = 'PAYLOAD_TOO_LARGE';
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({ data: JSON.parse(raw), bytes: totalBytes });
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        err.code = 'INVALID_JSON';
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (aborted) return;
      aborted = true;
      reject(err);
    });
  });
}

async function verifySupabaseToken(token, reqId) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    log('ERROR', 'OCR', `[${reqId}] Supabase auth verification is not configured on server`, {
      hasSupabaseUrl: Boolean(SUPABASE_URL),
      hasSupabaseAnonKey: Boolean(SUPABASE_ANON_KEY),
    });
    const err = new Error('Server authentication configuration missing');
    err.statusCode = 500;
    err.code = 'SERVER_AUTH_NOT_CONFIGURED';
    throw err;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS);
  const start = Date.now();

  try {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: SUPABASE_ANON_KEY,
      },
      signal: controller.signal,
    });

    const elapsedMs = Date.now() - start;
    if (!response.ok) {
      log('WARN', 'OCR', `[${reqId}] Supabase rejected token`, {
        status: response.status,
        elapsedMs,
      });
      const err = new Error('Invalid or expired session');
      err.statusCode = 401;
      err.code = 'INVALID_SESSION';
      throw err;
    }

    const user = await response.json();
    return { user, elapsedMs };
  } catch (err) {
    if (err.statusCode) throw err;
    const elapsedMs = Date.now() - start;
    log('ERROR', 'OCR', `[${reqId}] Failed reaching Supabase auth service`, {
      elapsedMs,
      message: err.name === 'AbortError' ? 'Auth request timed out' : err.message,
    });
    const wrapped = new Error('Authentication service unavailable');
    wrapped.statusCode = 502;
    wrapped.code = 'AUTH_UPSTREAM_ERROR';
    throw wrapped;
  } finally {
    clearTimeout(timeout);
  }
}

async function handleOcr(req, res) {
  const reqId = `ocr_${crypto.randomBytes(4).toString('hex')}`;
  const reqStart = Date.now();
  const ip = getClientIp(req);

  log('INFO', 'OCR', `[${reqId}] Incoming request`, {
    ip,
    contentLength: req.headers['content-length'] || null,
  });

  // 1. Check server Gemini configuration
  if (!genAI) {
    log('ERROR', 'OCR', `[${reqId}] GEMINI_API_KEY is missing in runtime environment`);
    return sendJson(res, 503, {
      error: 'OCR service is not configured on the server (missing GEMINI_API_KEY)',
      code: 'OCR_NOT_CONFIGURED',
      requestId: reqId,
    });
  }

  // 2. IP-level rate limit
  const ipLimit = checkRateLimit(`ip:${ip}`, RATE_LIMIT_MAX_PER_IP);
  if (!ipLimit.allowed) {
    log('WARN', 'OCR', `[${reqId}] IP rate limit exceeded`, { ip, count: ipLimit.count });
    return sendJson(res, 429, {
      error: 'Too many OCR requests. Please wait a minute and try again.',
      code: 'RATE_LIMITED',
      requestId: reqId,
    });
  }

  // 3. Authenticate ERP user via Supabase JWT
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    log('WARN', 'OCR', `[${reqId}] Missing Authorization Bearer header`, { ip });
    return sendJson(res, 401, {
      error: 'Authentication required',
      code: 'MISSING_AUTH',
      requestId: reqId,
    });
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    log('WARN', 'OCR', `[${reqId}] Empty Bearer token`, { ip });
    return sendJson(res, 401, {
      error: 'Authentication required',
      code: 'MISSING_AUTH',
      requestId: reqId,
    });
  }

  let user;
  try {
    const authResult = await verifySupabaseToken(token, reqId);
    user = authResult.user;
    log('INFO', 'OCR', `[${reqId}] Auth OK`, {
      userId: user.id,
      email: user.email || 'unknown',
      authMs: authResult.elapsedMs,
    });
  } catch (err) {
    return sendJson(res, err.statusCode || 401, {
      error: err.message,
      code: err.code || 'AUTH_ERROR',
      requestId: reqId,
    });
  }

  // 4. User-level rate limit
  const userLimit = checkRateLimit(`user:${user.id}`, RATE_LIMIT_MAX_PER_USER);
  if (!userLimit.allowed) {
    log('WARN', 'OCR', `[${reqId}] User rate limit exceeded`, {
      userId: user.id,
      email: user.email,
      count: userLimit.count,
    });
    return sendJson(res, 429, {
      error: 'Too many OCR scans in a short time. Please wait a minute.',
      code: 'USER_RATE_LIMITED',
      requestId: reqId,
    });
  }

  // 5. Parse & validate JSON payload
  let body;
  let bodyBytes = 0;
  try {
    const parsed = await readJsonBody(req, MAX_BODY_BYTES);
    body = parsed.data;
    bodyBytes = parsed.bytes;
  } catch (err) {
    log('WARN', 'OCR', `[${reqId}] Invalid request body`, {
      code: err.code,
      message: err.message,
    });
    return sendJson(res, err.statusCode || 400, {
      error: err.message,
      code: err.code || 'BAD_REQUEST',
      requestId: reqId,
    });
  }

  const images = Array.isArray(body?.images) ? body.images : [];
  if (images.length === 0 || images.length > MAX_IMAGES) {
    log('WARN', 'OCR', `[${reqId}] Invalid images count`, { count: images.length });
    return sendJson(res, 400, {
      error: `Expected between 1 and ${MAX_IMAGES} images`,
      code: 'INVALID_IMAGES',
      requestId: reqId,
    });
  }

  const imageParts = [];
  const mimeList = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img || typeof img.data !== 'string' || !img.data.trim()) {
      log('WARN', 'OCR', `[${reqId}] Image at index ${i} missing base64 data`);
      return sendJson(res, 400, {
        error: `Image #${i + 1} is empty or invalid`,
        code: 'INVALID_IMAGE_DATA',
        requestId: reqId,
      });
    }
    const mimeType = typeof img.mimeType === 'string' && img.mimeType.trim() ? img.mimeType.trim() : 'image/jpeg';
    if (!mimeType.startsWith('image/') && mimeType !== 'application/pdf') {
      log('WARN', 'OCR', `[${reqId}] Unsupported mimeType at index ${i}`, { mimeType });
      return sendJson(res, 400, {
        error: `Unsupported file type: ${mimeType}`,
        code: 'UNSUPPORTED_MIME_TYPE',
        requestId: reqId,
      });
    }
    mimeList.push(mimeType);
    imageParts.push({
      inlineData: {
        data: img.data,
        mimeType,
      },
    });
  }

  log('INFO', 'OCR', `[${reqId}] Calling Gemini`, {
    model: GEMINI_MODEL,
    imageCount: imageParts.length,
    payloadKB: Math.round(bodyBytes / 1024),
    mimeTypes: mimeList,
  });

  // 6. Call Gemini API server-side (with automatic fallback on transient 503/429)
  const modelsToTry = [GEMINI_MODEL];
  if (GEMINI_FALLBACK_MODEL && GEMINI_FALLBACK_MODEL !== GEMINI_MODEL) {
    modelsToTry.push(GEMINI_FALLBACK_MODEL);
  }

  let lastErr = null;
  let usedModel = GEMINI_MODEL;
  let responseText = null;
  const geminiStart = Date.now();

  for (let attempt = 0; attempt < modelsToTry.length; attempt++) {
    const modelName = modelsToTry[attempt];
    usedModel = modelName;
    const attemptStart = Date.now();
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        generationConfig: {
          responseMimeType: 'application/json',
        },
      });

      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => {
          const timeoutErr = new Error(`Gemini request timed out after ${GEMINI_TIMEOUT_MS}ms`);
          timeoutErr.status = 504;
          reject(timeoutErr);
        }, GEMINI_TIMEOUT_MS);
      });

      const result = await Promise.race([
        model.generateContent([OCR_PROMPT, ...imageParts]),
        timeoutPromise,
      ]);

      responseText = result.response.text();
      break;
    } catch (err) {
      lastErr = err;
      const status = err?.status || err?.statusCode || null;
      const isRetryable = status === 503 || status === 429 || status === 504;
      log('WARN', 'OCR', `[${reqId}] Model attempt failed`, {
        model: modelName,
        attempt: attempt + 1,
        attemptMs: Date.now() - attemptStart,
        upstreamStatus: status,
        willFallback: isRetryable && attempt + 1 < modelsToTry.length,
        message: err?.message || String(err),
      });
      if (!isRetryable) {
        break;
      }
    }
  }

  const geminiMs = Date.now() - geminiStart;

  if (responseText === null) {
    const err = lastErr;
    const upstreamStatus = err?.status || err?.statusCode || null;
    const errorMessage = err?.message || 'Unknown Gemini API error';

    let errorCode = 'GEMINI_ERROR';
    let clientStatus = 502;
    if (upstreamStatus === 400 && /API key not valid/i.test(errorMessage)) {
      errorCode = 'GEMINI_INVALID_API_KEY';
      clientStatus = 503;
    } else if (upstreamStatus === 403) {
      errorCode = 'GEMINI_FORBIDDEN_OR_SUSPENDED';
      clientStatus = 503;
    } else if (upstreamStatus === 429) {
      errorCode = 'GEMINI_QUOTA_EXCEEDED';
      clientStatus = 429;
    } else if (upstreamStatus === 503) {
      errorCode = 'GEMINI_OVERLOADED';
      clientStatus = 503;
    } else if (upstreamStatus === 504) {
      errorCode = 'GEMINI_TIMEOUT';
      clientStatus = 504;
    }

    log('ERROR', 'OCR', `[${reqId}] Gemini call failed`, {
      model: usedModel,
      geminiMs,
      totalMs: Date.now() - reqStart,
      upstreamStatus,
      errorCode,
      message: errorMessage,
      errorDetails: err?.errorDetails || undefined,
    });

    return sendJson(res, clientStatus, {
      error: 'AI OCR provider error',
      code: errorCode,
      requestId: reqId,
    });
  }

  const jsonStr = responseText.replace(/```json/gi, '').replace(/```/g, '').trim();

  let parsedResult;
  try {
    parsedResult = JSON.parse(jsonStr);
  } catch (parseErr) {
    log('ERROR', 'OCR', `[${reqId}] Failed to parse Gemini JSON output`, {
      model: usedModel,
      geminiMs,
      responseLength: responseText.length,
      preview: jsonStr.slice(0, 200),
      parseError: parseErr.message,
    });
    return sendJson(res, 502, {
      error: 'Gemini returned an unreadable OCR response',
      code: 'GEMINI_INVALID_JSON',
      requestId: reqId,
    });
  }

  const extractedFields = Object.entries(parsedResult)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([key]) => key);

  log('INFO', 'OCR', `[${reqId}] Completed successfully`, {
    model: usedModel,
    geminiMs,
    totalMs: Date.now() - reqStart,
    extractedFields,
  });

  return sendJson(res, 200, {
    data: parsedResult,
    requestId: reqId,
  });
}

async function serveStatic(req, res, pathname) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  const relativePath = decodedPath.replace(/^\/+/, '');
  let targetPath = path.resolve(DIST_DIR, relativePath || 'index.html');

  // Guard against path traversal
  if (targetPath !== DIST_DIR && !targetPath.startsWith(DIST_DIR + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  let stat;
  try {
    stat = await fsp.stat(targetPath);
    if (stat.isDirectory()) {
      targetPath = path.join(targetPath, 'index.html');
      stat = await fsp.stat(targetPath);
    }
  } catch {
    // SPA fallback: serve dist/index.html (equivalent to Nginx try_files $uri $uri/ /index.html)
    targetPath = path.join(DIST_DIR, 'index.html');
    try {
      stat = await fsp.stat(targetPath);
    } catch {
      log('ERROR', 'SERVER', 'dist/index.html not found. Did you run npm run build?', { distDir: DIST_DIR });
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Application bundle not found');
      return;
    }
  }

  const ext = path.extname(targetPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const isHtml = ext === '.html';
  const isHashedAsset = targetPath.includes(`${path.sep}assets${path.sep}`);

  const cacheControl = isHtml
    ? 'no-cache'
    : isHashedAsset
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=3600';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Cache-Control': cacheControl,
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(targetPath);
  stream.on('error', (err) => {
    log('ERROR', 'SERVER', 'Error streaming static file', { targetPath, message: err.message });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end();
  });
  stream.pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (pathname === '/api/health' && (req.method === 'GET' || req.method === 'HEAD')) {
      const payload = {
        status: 'ok',
        ocrConfigured: Boolean(GEMINI_API_KEY),
        authConfigured: Boolean(SUPABASE_URL && SUPABASE_ANON_KEY),
        model: GEMINI_MODEL,
        timestamp: new Date().toISOString(),
      };
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end();
        return;
      }
      return sendJson(res, 200, payload);
    }

    if (pathname === '/api/ocr') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' });
      }
      return await handleOcr(req, res);
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'API route not found', code: 'NOT_FOUND' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    return await serveStatic(req, res, pathname);
  } catch (err) {
    log('ERROR', 'SERVER', 'Unhandled request error', {
      method: req.method,
      url: req.url,
      message: err?.message || String(err),
    });
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Internal server error', code: 'INTERNAL_ERROR' });
    }
  }
});

// Log safe startup diagnostics (never prints full secrets)
function logStartupDiagnostics() {
  const isKnownKeyFormat = GEMINI_API_KEY.startsWith('AIza') || GEMINI_API_KEY.startsWith('AQ.');
  const keyStatus = !GEMINI_API_KEY
    ? 'MISSING'
    : isKnownKeyFormat
      ? `configured (${GEMINI_API_KEY.slice(0, 4)}..., len=${GEMINI_API_KEY.length})`
      : `UNEXPECTED_FORMAT (starts with "${GEMINI_API_KEY.slice(0, 3)}...", len=${GEMINI_API_KEY.length})`;

  log('INFO', 'SERVER', `ERP Rentacar server listening on port ${PORT}`, {
    nodeEnv: process.env.NODE_ENV || 'development',
    distExists: fs.existsSync(path.join(DIST_DIR, 'index.html')),
    geminiModel: GEMINI_MODEL,
    geminiKeyStatus: keyStatus,
    supabaseUrlConfigured: Boolean(SUPABASE_URL),
    supabaseAnonKeyConfigured: Boolean(SUPABASE_ANON_KEY),
  });

  if (!GEMINI_API_KEY) {
    log('WARN', 'SERVER', 'GEMINI_API_KEY is not set. /api/ocr will return 503 until configured in runtime env.');
  } else if (!isKnownKeyFormat) {
    log(
      'WARN',
      'SERVER',
      'GEMINI_API_KEY has an unexpected prefix (expected "AQ." or "AIza"). Verify the key from Google AI Studio.'
    );
  }

  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    log(
      'WARN',
      'SERVER',
      'SUPABASE_URL / SUPABASE_ANON_KEY (or VITE_SUPABASE_*) not set in runtime env. /api/ocr auth verification will fail.'
    );
  }
}

server.listen(PORT, '0.0.0.0', logStartupDiagnostics);

function shutdown(signal) {
  log('INFO', 'SERVER', `Received ${signal}, shutting down gracefully...`);
  server.close(() => {
    log('INFO', 'SERVER', 'HTTP server closed');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  log('ERROR', 'SERVER', 'Uncaught exception', { message: err.message, stack: err.stack });
});
process.on('unhandledRejection', (reason) => {
  log('ERROR', 'SERVER', 'Unhandled promise rejection', {
    reason: reason instanceof Error ? reason.message : String(reason),
  });
});
