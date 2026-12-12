const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const BASE_URL = 'https://www.zhoueesleyfoundation.com/programs/bangkok/projectkla/schedule/';
const ORGANIZER_URL = `${BASE_URL}organizer/`;
const COOKIE_NAME = 'kla_org';
const SESSION_TTL_SECONDS = 14 * 24 * 60 * 60;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT = 10;
const attempts = new Map();

function digest(value) {
  return crypto.createHash('sha256').update(value).digest();
}

function sign(expiresAt, secret) {
  const payload = String(expiresAt);
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${signature}`;
}

function validSession(token, secret) {
  if (!token) return false;
  const separator = token.indexOf('.');
  if (separator < 1) return false;
  const expiresAt = Number(token.slice(0, separator));
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) return false;
  const expected = sign(expiresAt, secret);
  return crypto.timingSafeEqual(digest(token), digest(expected));
}

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map((part) => {
    const separator = part.indexOf('=');
    if (separator < 0) return ['', ''];
    return [part.slice(0, separator).trim(), decodeURIComponent(part.slice(separator + 1).trim())];
  }).filter(([name]) => name));
}

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
}

function rateLimited(ip) {
  const now = Date.now();
  const recent = (attempts.get(ip) || []).filter((timestamp) => now - timestamp < RATE_WINDOW_MS);
  attempts.set(ip, recent);
  return recent.length >= RATE_LIMIT;
}

function recordAttempt(ip) {
  attempts.set(ip, [...(attempts.get(ip) || []), Date.now()]);
}

function json(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(JSON.stringify(body));
}

function allowFoundationOrigin(req, res) {
  const origin = String(req.headers.origin || '');
  if (origin === 'https://www.zhoueesleyfoundation.com' || origin === 'https://projectkla.vercel.app') {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function organizerHtml(pageKey) {
  const payload = fs.readFileSync(path.join(process.cwd(), 'api', 'private', 'organizer.enc'));
  const iv = payload.subarray(0, 12);
  const tag = payload.subarray(12, 28);
  const encrypted = payload.subarray(28);
  const key = Buffer.from(pageKey, 'base64');
  if (key.length !== 32) throw new Error('ORGANIZER_PAGE_KEY must decode to 32 bytes.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

module.exports = function handler(req, res) {
  allowFoundationOrigin(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  const action = String(req.query.action || 'page');
  const codes = String(process.env.ORGANIZER_CODES || '').split(',').map((code) => code.trim()).filter(Boolean);
  const secret = process.env.SESSION_SECRET || '';
  const pageKey = process.env.ORGANIZER_PAGE_KEY || '';

  if (!codes.length || secret.length < 32 || !pageKey) {
    return json(res, 503, { ok: false, error: 'Organizer access is not configured.' });
  }

  if (action === 'login') {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return json(res, 405, { ok: false });
    }
    const ip = clientIp(req);
    if (rateLimited(ip)) return json(res, 429, { ok: false });
    recordAttempt(ip);
    const typed = String(req.body?.code || '').trim();
    const typedDigest = digest(typed);
    let accepted = false;
    for (const code of codes) accepted = crypto.timingSafeEqual(typedDigest, digest(code)) || accepted;
    if (!accepted) return json(res, 401, { ok: false });

    const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=${sign(expiresAt, secret)}; Path=/programs/bangkok/projectkla/schedule/organizer/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`);
    let organizerPage;
    try {
      organizerPage = organizerHtml(pageKey).toString('utf8').replace(
        /window\.KLA = \{[^;]+\};/,
        `window.KLA = {"mode":"organizer","logoutUrl":"${BASE_URL}","publicUrl":"${BASE_URL}"};`
      );
      const facilitatorBriefingUrl = 'https://teams.microsoft.com/meet/432812420883462?p=9jDbGxVI77bmO1dZwH';
      organizerPage = organizerPage.replaceAll(
        "For the AIS staff helping at both workshops', key: true }",
        `For the AIS staff helping at both workshops', key: true, url: '${facilitatorBriefingUrl}', urlLabel: 'Join on Teams \\u2197' }`
      );
    } catch (error) {
      return json(res, 503, { ok: false, error: 'Organizer access is not configured.' });
    }
    res.status(200);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return res.send(organizerPage);
  }

  if (action === 'logout') {
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/programs/bangkok/projectkla/schedule/organizer/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
    res.status(302).setHeader('Location', BASE_URL);
    return res.end();
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return json(res, 405, { ok: false });
  }
  if (!validSession(cookies(req)[COOKIE_NAME], secret)) {
    res.status(302).setHeader('Location', `${BASE_URL}?signin=1`);
    return res.end();
  }

  let organizerPage;
  try {
    organizerPage = organizerHtml(pageKey);
  } catch (error) {
    return json(res, 503, { ok: false, error: 'Organizer access is not configured.' });
  }
  res.status(200);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (req.method === 'HEAD') return res.end();
  return res.send(organizerPage);
};
