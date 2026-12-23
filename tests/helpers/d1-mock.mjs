/**
 * Shared SQLite D1 mock + auth/fetch test helpers.
 * Runs migrations 0001 -> 0005 sequentially to verify the clean upgrade chain.
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '../..');

export const MIGRATION_FILES = [
  'migrations/0001_init.sql',
  'migrations/0002_user_preferences.sql',
  'migrations/0003_telegram_chat_states.sql',
  'migrations/0004_v2_upgrades.sql',
  'migrations/0005_security_perf_hardening.sql'
];

export function createSqliteD1() {
  const sqlite = new DatabaseSync(':memory:');
  for (const rel of MIGRATION_FILES) {
    const sql = readFileSync(path.join(ROOT, rel), 'utf8');
    sqlite.exec(sql);
  }

  function wrapStatement(sql, boundArgs = []) {
    return {
      bind(...args) {
        return wrapStatement(sql, args);
      },
      _executeAll() {
        const stmt = sqlite.prepare(sql);
        const trimmed = sql.trim().toUpperCase();
        if (trimmed.startsWith('SELECT') || trimmed.startsWith('WITH') || trimmed.includes('RETURNING')) {
          const rows = stmt.all(...boundArgs);
          return { results: rows, success: true, meta: { changes: 0 } };
        }
        const info = stmt.run(...boundArgs);
        return { results: [], success: true, meta: { changes: Number(info.changes || 0) } };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...boundArgs);
        return { success: true, results: [], meta: { changes: Number(info.changes || 0) } };
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const rows = stmt.all(...boundArgs);
        return { results: rows, success: true, meta: { changes: 0 } };
      },
      async first() {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...boundArgs);
        return row ?? null;
      }
    };
  }

  return {
    sqlite,
    prepare(sql) {
      return wrapStatement(sql);
    },
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) {
          out.push(s._executeAll());
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    }
  };
}

export async function signTestToken(payload, secret) {
  const enc = new TextEncoder();
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payloadB64));
  const sigB64 = Buffer.from(new Uint8Array(sig)).toString('base64url');
  return `${payloadB64}.${sigB64}`;
}

export async function makeSessionCookie(env, userId, sessionVersion = 0) {
  const token = await signTestToken(
    { typ: 'session', uid: userId, sv: sessionVersion, exp: Date.now() + 3600 * 1000 },
    env.SESSION_SECRET
  );
  return `tf_session=${encodeURIComponent(token)}`;
}

export function parseSetCookies(headers) {
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie();
  }
  const raw = headers.get('set-cookie');
  return raw ? [raw] : [];
}

export function extractCookieValue(setCookieHeaders, cookieName) {
  for (const header of setCookieHeaders) {
    const firstPart = header.split(';')[0];
    const eq = firstPart.indexOf('=');
    if (eq > 0 && firstPart.slice(0, eq).trim() === cookieName) {
      return decodeURIComponent(firstPart.slice(eq + 1).trim());
    }
  }
  return null;
}

export function mockFetch(fn) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = fn;
  return () => {
    globalThis.fetch = origFetch;
  };
}
