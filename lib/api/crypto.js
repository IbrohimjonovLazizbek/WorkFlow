import { errorResponse, textEncoder, textDecoder, utf8ByteLength } from '../shared.js';

export const SESSION_TTL_SECONDS = 2592000; // 30 days
export const OAUTH_TTL_SECONDS = 600; // 10 minutes
export const DEFAULT_MAX_JSON_BYTES = 2 * 1024 * 1024; // 2 MB
const LINK_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function hasJsonContentType(request) {
  const raw = request.headers.get('Content-Type') || '';
  const mime = raw.split(';')[0].trim().toLowerCase();
  return mime === 'application/json';
}

export async function readJsonBody(request, { maxBytes = DEFAULT_MAX_JSON_BYTES, requireJsonContentType = true } = {}) {
  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { ok: false, status: 413, code: 'PAYLOAD_TOO_LARGE', error: 'Request body exceeds maximum allowed size' };
  }

  let raw;
  try {
    raw = await request.text();
  } catch {
    return { ok: false, status: 400, code: 'VALIDATION_ERROR', error: 'Unable to read request body' };
  }
  if (!raw || !raw.trim()) {
    return { ok: false, status: 400, code: 'VALIDATION_ERROR', error: 'Request body must be valid JSON' };
  }
  if (requireJsonContentType && !hasJsonContentType(request)) {
    return {
      ok: false,
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      error: 'Content-Type must be application/json'
    };
  }
  if (utf8ByteLength(raw) > maxBytes) {
    return { ok: false, status: 413, code: 'PAYLOAD_TOO_LARGE', error: 'Request body exceeds maximum allowed size' };
  }

  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, status: 400, code: 'VALIDATION_ERROR', error: 'JSON body must be an object' };
    }
    return { ok: true, data };
  } catch {
    return { ok: false, status: 400, code: 'VALIDATION_ERROR', error: 'Malformed JSON body' };
  }
}

export async function readOptionalJsonBody(request, { maxBytes = DEFAULT_MAX_JSON_BYTES, requireJsonContentType = true } = {}) {
  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { ok: false, status: 413, code: 'PAYLOAD_TOO_LARGE', error: 'Request body exceeds maximum allowed size' };
  }

  let raw = '';
  try {
    raw = await request.text();
  } catch {
    return { ok: false, status: 400, code: 'INVALID_JSON', error: 'Unable to read request body' };
  }
  if (!raw || !raw.trim()) {
    return { ok: true, data: {} };
  }
  if (requireJsonContentType && !hasJsonContentType(request)) {
    return {
      ok: false,
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      error: 'Content-Type must be application/json'
    };
  }
  if (utf8ByteLength(raw) > maxBytes) {
    return { ok: false, status: 413, code: 'PAYLOAD_TOO_LARGE', error: 'Request body exceeds maximum allowed size' };
  }

  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, status: 400, code: 'INVALID_JSON', error: 'JSON body must be an object' };
    }
    return { ok: true, data };
  } catch {
    return { ok: false, status: 400, code: 'INVALID_JSON', error: 'Malformed JSON body' };
  }
}

export function bodyErrorResponse(parsed) {
  return errorResponse(parsed.status || 400, parsed.error, parsed.code || 'VALIDATION_ERROR');
}

/**
 * Strict same-origin CSRF check for mutating browser requests.
 * Blocks cross-origin AND sibling subdomain (*.myclass.uz) requests even
 * when SameSite=Lax attaches cookies automatically.
 */
export function validateCsrfOrigin(request) {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return { ok: true };
  }

  const expectedOrigin = new URL(request.url).origin;
  const secFetchSite = request.headers.get('Sec-Fetch-Site');
  if (secFetchSite) {
    const normalized = secFetchSite.trim().toLowerCase();
    if (normalized !== 'same-origin' && normalized !== 'none') {
      return { ok: false, reason: 'Cross-site request blocked by Sec-Fetch-Site policy' };
    }
  }

  const origin = request.headers.get('Origin');
  if (origin) {
    if (origin.trim() === 'null' || origin.trim() !== expectedOrigin) {
      return { ok: false, reason: 'Cross-origin request blocked by Origin policy' };
    }
    return { ok: true };
  }

  const referer = request.headers.get('Referer');
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (refOrigin !== expectedOrigin) {
        return { ok: false, reason: 'Cross-origin request blocked by Referer policy' };
      }
    } catch {
      return { ok: false, reason: 'Malformed Referer header' };
    }
  }

  return { ok: true };
}

export function toBase64Url(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < view.length; i += step) {
    binary += String.fromCharCode(...view.subarray(i, i + step));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9\-_]+$/.test(str)) {
    return null;
  }
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export async function importHmacKey(keyBytes, usages) {
  return crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages
  );
}

export async function constantTimeEqualStrings(expected, provided) {
  if (typeof expected !== 'string' || typeof provided !== 'string') {
    return false;
  }
  const key = await crypto.subtle.generateKey(
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
  const expectedMac = await crypto.subtle.sign('HMAC', key, textEncoder.encode(expected));
  return crypto.subtle.verify('HMAC', key, expectedMac, textEncoder.encode(provided));
}

export async function signTokenPayload(payload, secret) {
  const payloadB64 = toBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(textEncoder.encode(secret), ['sign']);
  const sigBuffer = await crypto.subtle.sign('HMAC', key, textEncoder.encode(payloadB64));
  const sigB64 = toBase64Url(new Uint8Array(sigBuffer));
  return `${payloadB64}.${sigB64}`;
}

export async function verifyTokenPayload(token, secret, expectedType) {
  if (typeof token !== 'string' || typeof secret !== 'string' || !secret) {
    return null;
  }
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || token.indexOf('.', dotIdx + 1) !== -1) {
    return null;
  }
  const payloadB64 = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);
  const sigBytes = fromBase64Url(sigB64);
  const payloadBytes = fromBase64Url(payloadB64);
  if (!sigBytes || !payloadBytes) {
    return null;
  }

  const key = await importHmacKey(textEncoder.encode(secret), ['verify']);
  const valid = await crypto.subtle.verify('HMAC', key, sigBytes, textEncoder.encode(payloadB64));
  if (!valid) {
    return null;
  }

  try {
    const payload = JSON.parse(textDecoder.decode(payloadBytes));
    if (!payload || typeof payload !== 'object') return null;
    if (payload.typ !== expectedType) return null;
    if (typeof payload.exp !== 'number' || payload.exp <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function generateRandomBase64Url(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function computePkceChallenge(codeVerifier) {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(codeVerifier));
  return toBase64Url(new Uint8Array(digest));
}

export function generatePairingCode(length = 8) {
  const alphabetLen = LINK_CODE_ALPHABET.length;
  const maxValidByte = Math.floor(256 / alphabetLen) * alphabetLen;
  let code = '';
  const buf = new Uint8Array(16);
  while (code.length < length) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && code.length < length; i += 1) {
      if (buf[i] < maxValidByte) {
        code += LINK_CODE_ALPHABET[buf[i] % alphabetLen];
      }
    }
  }
  return code;
}

export function parseCookies(request) {
  const header = request.headers.get('Cookie');
  const map = new Map();
  if (!header) return map;

  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    const rawVal = trimmed.slice(eqIdx + 1).trim();
    try {
      map.set(name, decodeURIComponent(rawVal));
    } catch {
      map.set(name, rawVal);
    }
  }
  return map;
}

function shouldUseSecureCookie(url) {
  const isLocalHttp =
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  return !isLocalHttp;
}

function buildCookieHeader(name, value, { path = '/', maxAge = null, secure = true, httpOnly = true, sameSite = 'Lax' } = {}) {
  const segments = [`${name}=${encodeURIComponent(value)}`];
  if (path) segments.push(`Path=${path}`);
  if (typeof maxAge === 'number') segments.push(`Max-Age=${maxAge}`);
  if (httpOnly) segments.push('HttpOnly');
  if (sameSite) segments.push(`SameSite=${sameSite}`);
  if (secure) segments.push('Secure');
  return segments.join('; ');
}

export function appendSessionCookie(headers, token, url) {
  headers.append(
    'Set-Cookie',
    buildCookieHeader('tf_session', token, {
      path: '/',
      maxAge: SESSION_TTL_SECONDS,
      secure: shouldUseSecureCookie(url),
      httpOnly: true,
      sameSite: 'Lax'
    })
  );
}

export function clearSessionCookie(headers, url) {
  headers.append(
    'Set-Cookie',
    buildCookieHeader('tf_session', '', {
      path: '/',
      maxAge: 0,
      secure: shouldUseSecureCookie(url),
      httpOnly: true,
      sameSite: 'Lax'
    })
  );
}

export function appendOAuthCookie(headers, token, url) {
  headers.append(
    'Set-Cookie',
    buildCookieHeader('tf_oauth', token, {
      path: '/api/auth/google',
      maxAge: OAUTH_TTL_SECONDS,
      secure: shouldUseSecureCookie(url),
      httpOnly: true,
      sameSite: 'Lax'
    })
  );
}

export function clearOAuthCookie(headers, url) {
  headers.append(
    'Set-Cookie',
    buildCookieHeader('tf_oauth', '', {
      path: '/api/auth/google',
      maxAge: 0,
      secure: shouldUseSecureCookie(url),
      httpOnly: true,
      sameSite: 'Lax'
    })
  );
}
