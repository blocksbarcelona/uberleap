import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  const result = {};
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key) result[key] = val;
  }
  return result;
}

// Load local .env first without overriding explicit environment variables
const localEnv = parseEnvFile(path.join(__dirname, '.env'));
for (const [k, v] of Object.entries(localEnv)) {
  if (process.env[k] === undefined) process.env[k] = v;
}

// Optionally load Telegram bot credentials from main-monitor without duplicating secrets
const telegramEnvPath = process.env.TELEGRAM_ENV_FILE || '';
const telegramFileEnv = parseEnvFile(telegramEnvPath);

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 18770);
const TURNSTILE_SECRET_KEY = (process.env.TURNSTILE_SECRET_KEY || '').trim();
const TELEGRAM_BOT_TOKEN = (
  process.env.TELEGRAM_BOT_TOKEN ||
  telegramFileEnv.TELEGRAM_BOT_TOKEN ||
  ''
).trim();

const chatIdsRaw =
  process.env.TELEGRAM_CHAT_IDS ||
  telegramFileEnv.TELEGRAM_CHAT_ID ||
  '';
const TELEGRAM_CHAT_IDS = [
  ...new Set(
    chatIdsRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  ),
];

const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || 'https://uberleap.com,https://www.uberleap.com')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

const ALLOWED_TURNSTILE_HOSTNAMES = new Set(
  (process.env.ALLOWED_TURNSTILE_HOSTNAMES || 'uberleap.com,www.uberleap.com')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000);
const RATE_LIMIT_MAX_REQUESTS = Number(process.env.RATE_LIMIT_MAX_REQUESTS || 5);
const MIN_FORM_ELAPSED_MS = Number(process.env.MIN_FORM_ELAPSED_MS || 1500);
const MAX_BODY_BYTES = 16 * 1024;
const DATA_DIR = path.join(__dirname, 'data');
const LOG_FILE = path.join(DATA_DIR, 'contacts.jsonl');

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

const ipHits = new Map();

function checkRateLimit(ip) {
  const now = Date.now();
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const list = (ipHits.get(ip) || []).filter((ts) => ts > cutoff);
  if (list.length >= RATE_LIMIT_MAX_REQUESTS) {
    ipHits.set(ip, list);
    return false;
  }
  list.push(now);
  ipHits.set(ip, list);

  if (ipHits.size > 5000) {
    for (const [k, arr] of ipHits.entries()) {
      const fresh = arr.filter((ts) => ts > cutoff);
      if (fresh.length === 0) ipHits.delete(k);
      else ipHits.set(k, fresh);
    }
  }
  return true;
}

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('payload_too_large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parsePayload(rawBody, contentType) {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('application/json')) {
    return JSON.parse(rawBody || '{}');
  }
  if (ct.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(rawBody);
    const obj = {};
    for (const [k, v] of params.entries()) obj[k] = v;
    return obj;
  }
  return JSON.parse(rawBody || '{}');
}

function normalizeSingleLine(value, maxLen) {
  return String(value || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizeMessage(value, maxLen) {
  return String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim()
    .slice(0, maxLen);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

async function verifyTurnstile(token, ip) {
  if (!TURNSTILE_SECRET_KEY) {
    return { ok: false, reason: 'turnstile_not_configured' };
  }
  if (!token || typeof token !== 'string' || token.length > 2048) {
    return { ok: false, reason: 'missing_token' };
  }

  const form = new URLSearchParams();
  form.set('secret', TURNSTILE_SECRET_KEY);
  form.set('response', token.trim());
  if (ip && ip !== 'unknown') form.set('remoteip', ip);

  const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(10000),
  });

  if (!resp.ok) {
    return { ok: false, reason: `siteverify_http_${resp.status}` };
  }

  const data = await resp.json();
  if (!data.success) {
    return { ok: false, reason: 'turnstile_rejected', codes: data['error-codes'] || [] };
  }

  const hostname = String(data.hostname || '').toLowerCase();
  if (ALLOWED_TURNSTILE_HOSTNAMES.size > 0 && hostname && !ALLOWED_TURNSTILE_HOSTNAMES.has(hostname)) {
    return { ok: false, reason: 'hostname_mismatch', hostname };
  }

  return { ok: true, hostname };
}

function formatMadridDate(date) {
  return new Intl.DateTimeFormat('es-ES', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

async function sendTelegramMessage(chatId, text) {
  const params = new URLSearchParams();
  params.set('chat_id', chatId);
  params.set('text', text);
  params.set('disable_web_page_preview', 'true');

  const resp = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
    signal: AbortSignal.timeout(15000),
  });

  const body = await resp.json().catch(() => ({}));
  if (!resp.ok || !body.ok) {
    const desc = body.description || `HTTP ${resp.status}`;
    throw new Error(`Telegram chat ${chatId}: ${desc}`);
  }
  return { chatId, messageId: body.result?.message_id ?? null };
}

async function appendContactLog(record) {
  const line = `${JSON.stringify(record)}\n`;
  await fsp.appendFile(LOG_FILE, line, { encoding: 'utf8', mode: 0o600 });
}

async function handleContact(req, res) {
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return sendJson(res, 403, { ok: false, error: 'forbidden_origin' });
  }

  const ip = getClientIp(req);
  if (!checkRateLimit(ip)) {
    return sendJson(res, 429, { ok: false, error: 'rate_limited' });
  }

  let payload;
  try {
    const raw = await readBody(req);
    payload = parsePayload(raw, req.headers['content-type']);
  } catch (err) {
    if (err && err.status === 413) {
      return sendJson(res, 413, { ok: false, error: 'payload_too_large' });
    }
    return sendJson(res, 400, { ok: false, error: 'invalid_payload' });
  }

  // Honeypot trap: silently accept so automated bots get no feedback
  const honeypot = String(payload.website || '').trim();
  if (honeypot) {
    console.warn(`[contact] honeypot triggered from ${ip}`);
    return sendJson(res, 200, { ok: true });
  }

  // Soft timing check against instant scripted submissions
  const openedAt = Number(payload.openedAt || 0);
  if (Number.isFinite(openedAt) && openedAt > 0) {
    const elapsed = Date.now() - openedAt;
    if (elapsed >= 0 && elapsed < MIN_FORM_ELAPSED_MS) {
      return sendJson(res, 400, { ok: false, error: 'too_fast' });
    }
  }

  const name = normalizeSingleLine(payload.name, 120);
  const email = normalizeSingleLine(payload.email, 200);
  const message = normalizeMessage(payload.message, 3000);
  const langRaw = String(payload.lang || 'en').toLowerCase().slice(0, 2);
  const lang = ['es', 'ca', 'en'].includes(langRaw) ? langRaw : 'en';
  const turnstileToken =
    payload.turnstileToken || payload['cf-turnstile-response'] || '';

  if (name.length < 2) {
    return sendJson(res, 400, { ok: false, error: 'invalid_name' });
  }
  if (!EMAIL_RE.test(email)) {
    return sendJson(res, 400, { ok: false, error: 'invalid_email' });
  }
  if (message.length < 10) {
    return sendJson(res, 400, { ok: false, error: 'invalid_message' });
  }

  try {
    const captcha = await verifyTurnstile(turnstileToken, ip);
    if (!captcha.ok) {
      console.warn(`[contact] turnstile failed from ${ip}: ${captcha.reason}`);
      return sendJson(res, 400, { ok: false, error: 'captcha_failed' });
    }
  } catch (err) {
    console.error(`[contact] turnstile verification error: ${err.message}`);
    return sendJson(res, 502, { ok: false, error: 'captcha_unavailable' });
  }

  if (!TELEGRAM_BOT_TOKEN || TELEGRAM_CHAT_IDS.length === 0) {
    console.error('[contact] Telegram credentials or chat IDs missing');
    return sendJson(res, 500, { ok: false, error: 'server_misconfigured' });
  }

  const id = crypto.randomUUID();
  const now = new Date();
  const langLabels = { es: 'ES', ca: 'CA', en: 'EN' };

  const telegramText = [
    '📩 Nuevo contacto web (uberleap.com)',
    '',
    `Nombre: ${name}`,
    `Email: ${email}`,
    `Idioma: ${langLabels[lang]}`,
    `Fecha: ${formatMadridDate(now)} (Europe/Madrid)`,
    '',
    'Mensaje:',
    message,
  ].join('\n');

  const deliveries = await Promise.allSettled(
    TELEGRAM_CHAT_IDS.map((chatId) => sendTelegramMessage(chatId, telegramText))
  );

  const deliveryReport = deliveries.map((result, idx) => {
    const chatId = TELEGRAM_CHAT_IDS[idx];
    if (result.status === 'fulfilled') {
      return { chatId, ok: true, messageId: result.value.messageId };
    }
    console.error(`[contact] failed delivery to ${chatId}: ${result.reason?.message || result.reason}`);
    return { chatId, ok: false, error: String(result.reason?.message || result.reason) };
  });

  const anyDelivered = deliveryReport.some((d) => d.ok);

  try {
    await appendContactLog({
      id,
      createdAt: now.toISOString(),
      ip,
      lang,
      name,
      email,
      message,
      delivered: anyDelivered,
      deliveries: deliveryReport,
    });
  } catch (err) {
    console.error(`[contact] failed writing backup log: ${err.message}`);
  }

  if (!anyDelivered) {
    return sendJson(res, 502, { ok: false, error: 'delivery_failed' });
  }

  return sendJson(res, 200, { ok: true, id });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, {
      ok: true,
      service: 'uberleap-contact-api',
      recipients: TELEGRAM_CHAT_IDS.length,
      turnstileConfigured: Boolean(TURNSTILE_SECRET_KEY),
      telegramConfigured: Boolean(TELEGRAM_BOT_TOKEN),
    });
  }

  if (req.method === 'POST' && (url.pathname === '/' || url.pathname === '/contact' || url.pathname === '/api/contact')) {
    return handleContact(req, res);
  }

  return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
});

server.listen(PORT, HOST, () => {
  console.log(
    `[uberleap-contact-api] listening on http://${HOST}:${PORT} (recipients=${TELEGRAM_CHAT_IDS.length})`
  );
});
