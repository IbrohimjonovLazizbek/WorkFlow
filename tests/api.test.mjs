/**
 * api.test.mjs — Backend API, Security Hardening, Telegram & Cron Integration Tests
 *
 * Tests handleApiRequest() from functions/api/[[path]].js AND runHourlyBriefings()
 * from cron-worker/src/index.js using Node's built-in test runner and the shared
 * node:sqlite D1 mock running migrations 0001 -> 0005.
 *
 * Run: node --test tests/api.test.mjs
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ROOT,
  createSqliteD1,
  extractCookieValue,
  makeSessionCookie,
  mockFetch,
  parseSetCookies,
  signTestToken
} from './helpers/d1-mock.mjs';

const apiMod = await import(pathToFileURL(path.join(ROOT, 'functions/api/[[path]].js')).href);
const { handleApiRequest } = apiMod;

const cronMod = await import(pathToFileURL(path.join(ROOT, 'cron-worker/src/index.js')).href);
const { runHourlyBriefings, getLocalDateAndHour } = cronMod;
const cronWorker = cronMod.default;

assert.equal(typeof handleApiRequest, 'function');
assert.equal(typeof runHourlyBriefings, 'function');

function makeEnv(overrides = {}) {
  const db = createSqliteD1();
  return {
    DB: db,
    SESSION_SECRET: 'super-secret-key-for-taskflow-api-tests-2026',
    GOOGLE_CLIENT_ID: null,
    GOOGLE_CLIENT_SECRET: null,
    TELEGRAM_BOT_TOKEN: null,
    TELEGRAM_BOT_USERNAME: null,
    TELEGRAM_WEBHOOK_SECRET: null,
    ...overrides
  };
}

async function computeTelegramInitData(tgUserObj, botToken, authDateSec = Math.floor(Date.now() / 1000)) {
  const enc = new TextEncoder();
  const params = new URLSearchParams({
    auth_date: String(authDateSec),
    query_id: 'AAEAAAE',
    user: JSON.stringify(tgUserObj)
  });
  const entries = Array.from(params.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join('\n');

  const webAppKey = await crypto.subtle.importKey(
    'raw',
    enc.encode('WebAppData'),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const secretKey = await crypto.subtle.sign('HMAC', webAppKey, enc.encode(botToken));
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    secretKey,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', hmacKey, enc.encode(dataCheckString));
  const hashHex = Buffer.from(new Uint8Array(sig)).toString('hex');
  params.set('hash', hashHex);
  return params.toString();
}

async function seedUserWithCookie(env, { id, googleSub, email, name, timezone = 'Asia/Tashkent', sessionVersion = 0 }) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO users (id, google_sub, email, name, avatar_url, timezone, session_version, last_active_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, googleSub, email, name, 'https://example.com/a.png', timezone, sessionVersion, now, now, now).run();
  await env.DB.prepare(
    `INSERT INTO user_settings (user_id, daily_goal_tasks, daily_goal_minutes, sound_enabled, user_name, show_completed, updated_at)
     VALUES (?, 5, 120, 1, ?, 1, ?)`
  ).bind(id, name, now).run();

  return makeSessionCookie(env, id, sessionVersion);
}

async function call(env, method, reqPath, { body = null, rawBody = null, headers = {}, origin = 'https://workflow.myclass.uz', ctx = undefined } = {}) {
  const reqHeaders = new Headers(headers);
  const opts = { method, headers: reqHeaders };
  if (rawBody !== null) {
    opts.body = rawBody;
  } else if (body !== null) {
    if (!reqHeaders.has('Content-Type')) reqHeaders.set('Content-Type', 'application/json');
    opts.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const req = new Request(`${origin}${reqPath}`, opts);
  const res = await handleApiRequest(req, env, ctx);
  let data = null;
  try {
    data = await res.clone().json();
  } catch {
    data = null;
  }
  return { status: res.status, data, headers: res.headers, setCookies: parseSetCookies(res.headers) };
}

describe('Auth endpoints: status, Google PKCE, email_verified, session revocation', () => {
  test('/api/auth/status reflects config flags accurately', async () => {
    const envEmpty = makeEnv();
    const r1 = await call(envEmpty, 'GET', '/api/auth/status');
    assert.equal(r1.status, 200);
    assert.equal(r1.data.googleConfigured, false);
    assert.equal(r1.data.telegramConfigured, false);
    assert.equal(r1.data.telegramBotUsername, null);
    assert.equal(r1.data.origin, 'https://workflow.myclass.uz');

    const envSet = makeEnv({
      GOOGLE_CLIENT_ID: 'gid',
      GOOGLE_CLIENT_SECRET: 'gsec',
      TELEGRAM_BOT_TOKEN: 'bot-tok',
      TELEGRAM_BOT_USERNAME: '@taskflow_helper_bot'
    });
    const r2 = await call(envSet, 'GET', '/api/auth/status');
    assert.equal(r2.status, 200);
    assert.equal(r2.data.googleConfigured, true);
    assert.equal(r2.data.telegramConfigured, true);
    assert.equal(r2.data.telegramBotUsername, 'taskflow_helper_bot');
  });

  test('/api/auth/google unconfigured redirects with auth_error=google_not_configured', async () => {
    const env = makeEnv();
    const r = await call(env, 'GET', '/api/auth/google');
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), 'https://workflow.myclass.uz/?auth_error=google_not_configured');
  });

  test('/api/auth/google configured sets signed tf_oauth PKCE cookie and omits Secure on localhost', async () => {
    const env = makeEnv({ GOOGLE_CLIENT_ID: 'cid_123', GOOGLE_CLIENT_SECRET: 'csec_123' });

    const rHttps = await call(env, 'GET', '/api/auth/google');
    assert.equal(rHttps.status, 302);
    const loc = new URL(rHttps.headers.get('location'));
    assert.equal(loc.origin, 'https://accounts.google.com');
    assert.equal(loc.searchParams.get('client_id'), 'cid_123');
    assert.equal(loc.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(loc.searchParams.get('code_challenge'));
    assert.ok(loc.searchParams.get('state'));
    assert.equal(loc.searchParams.get('scope'), 'openid email profile');
    assert.ok(rHttps.setCookies.some((c) => c.startsWith('tf_oauth=') && c.includes('HttpOnly') && c.includes('Secure')));

    const rLocal = await call(env, 'GET', '/api/auth/google', { origin: 'http://127.0.0.1:8788' });
    assert.equal(rLocal.status, 302);
    assert.ok(rLocal.setCookies.some((c) => c.startsWith('tf_oauth=') && c.includes('HttpOnly') && !c.includes('Secure')));
  });

  test('/api/auth/google/callback enforces email_verified=true and creates clean 0-task cabinet', async () => {
    const env = makeEnv({ GOOGLE_CLIENT_ID: 'cid_123', GOOGLE_CLIENT_SECRET: 'csec_123' });

    const startRes = await call(env, 'GET', '/api/auth/google');
    const state = new URL(startRes.headers.get('location')).searchParams.get('state');
    const oauthVal = extractCookieValue(startRes.setCookies, 'tf_oauth');
    assert.ok(oauthVal);

    // Mismatched state rejects cleanly
    const badState = await call(env, 'GET', `/api/auth/google/callback?code=abc&state=wrong_state`, {
      headers: { Cookie: `tf_oauth=${encodeURIComponent(oauthVal)}` }
    });
    assert.equal(badState.status, 302);
    assert.match(badState.headers.get('location'), /auth_error=oauth_state_mismatch/);

    // Unverified Google email rejected
    const restoreUnverified = mockFetch(async (url) => {
      if (String(url) === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'tok_unv' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (String(url) === 'https://openidconnect.googleapis.com/v1/userinfo') {
        return new Response(JSON.stringify({ sub: 'sub-unv', email: 'fake@example.com', email_verified: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      throw new Error('Unexpected fetch: ' + url);
    });
    try {
      const unvRes = await call(env, 'GET', `/api/auth/google/callback?code=abc&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: `tf_oauth=${encodeURIComponent(oauthVal)}` }
      });
      assert.equal(unvRes.status, 302);
      assert.match(unvRes.headers.get('location'), /auth_error=email_not_verified/);
    } finally {
      restoreUnverified();
    }

    // Valid callback with email_verified: true
    let capturedVerifier = null;
    const restore = mockFetch(async (url, opts) => {
      if (String(url) === 'https://oauth2.googleapis.com/token') {
        capturedVerifier = new URLSearchParams(opts.body).get('code_verifier');
        return new Response(JSON.stringify({ access_token: 'goog_tok_1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (String(url) === 'https://openidconnect.googleapis.com/v1/userinfo') {
        return new Response(
          JSON.stringify({
            sub: 'google-sub-alice',
            email: 'alice@example.com',
            email_verified: true,
            name: 'Alice Vance',
            picture: 'https://example.com/alice.jpg'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error('Unexpected fetch: ' + url);
    });

    try {
      const cbRes = await call(env, 'GET', `/api/auth/google/callback?code=auth_code_1&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: `tf_oauth=${encodeURIComponent(oauthVal)}` }
      });
      assert.equal(cbRes.status, 302);
      assert.equal(cbRes.headers.get('location'), 'https://workflow.myclass.uz/');
      assert.ok(capturedVerifier && capturedVerifier.length >= 32);

      const sessionCookieVal = extractCookieValue(cbRes.setCookies, 'tf_session');
      assert.ok(sessionCookieVal);
      assert.ok(cbRes.setCookies.some((c) => c.startsWith('tf_oauth=;') || c.includes('Max-Age=0')));

      const cookieHeader = `tf_session=${encodeURIComponent(sessionCookieVal)}`;
      const meRes = await call(env, 'GET', '/api/auth/me', { headers: { Cookie: cookieHeader } });
      assert.equal(meRes.status, 200);
      assert.equal(meRes.data.authenticated, true);
      assert.equal(meRes.data.user.email, 'alice@example.com');
      assert.equal(meRes.data.user.name, 'Alice Vance');
      assert.equal(meRes.data.user.telegramLinked, false);
      assert.ok(meRes.data.user.lastActiveAt);

      const wsRes = await call(env, 'GET', '/api/workspace', { headers: { Cookie: cookieHeader } });
      assert.equal(wsRes.status, 200);
      assert.deepEqual(wsRes.data.tasks, []);
      assert.deepEqual(wsRes.data.routines, []);
      assert.deepEqual(wsRes.data.reflections, {});
    } finally {
      restore();
    }
  });

  test('/api/auth/logout bumps session_version and revokes old tf_session cookie', async () => {
    const env = makeEnv();
    const cookie = await seedUserWithCookie(env, { id: 'usr_rev', googleSub: 'g_rev', email: 'rev@x.com', name: 'Rev' });

    const before = await call(env, 'GET', '/api/auth/me', { headers: { Cookie: cookie } });
    assert.equal(before.data.authenticated, true);

    const logoutRes = await call(env, 'POST', '/api/auth/logout', { headers: { Cookie: cookie } });
    assert.equal(logoutRes.status, 200);

    const row = env.DB.sqlite.prepare('SELECT session_version FROM users WHERE id = ?').get('usr_rev');
    assert.equal(row.session_version, 1);

    const meAfter = await call(env, 'GET', '/api/auth/me', { headers: { Cookie: cookie } });
    assert.equal(meAfter.data.authenticated, false);

    const wsAfter = await call(env, 'GET', '/api/workspace', { headers: { Cookie: cookie } });
    assert.equal(wsAfter.status, 401);
  });

  test('/api/auth/me rejects tampered or expired session cookies', async () => {
    const env = makeEnv();
    const cookie = await seedUserWithCookie(env, { id: 'usr_1', googleSub: 'g1', email: 'u1@x.com', name: 'U1' });
    assert.equal((await call(env, 'GET', '/api/auth/me', { headers: { Cookie: cookie } })).data.authenticated, true);
    assert.equal((await call(env, 'GET', '/api/auth/me', { headers: { Cookie: cookie + 'tamper' } })).data.authenticated, false);

    const expiredToken = await signTestToken(
      { typ: 'session', uid: 'usr_1', sv: 0, exp: Date.now() - 5000 },
      env.SESSION_SECRET
    );
    assert.equal((await call(env, 'GET', '/api/auth/me', { headers: { Cookie: `tf_session=${encodeURIComponent(expiredToken)}` } })).data.authenticated, false);
  });
});

describe('Security guards: CSRF, Content-Type (415), body cap (413), methods', () => {
  test('blocks cross-origin, sibling subdomain, and cross-site Sec-Fetch-Site mutations with 403 CSRF_REJECTED', async () => {
    const env = makeEnv();
    const cookie = await seedUserWithCookie(env, { id: 'usr_csrf', googleSub: 'g_csrf', email: 'csrf@x.com', name: 'CSRF' });

    const rEvil = await call(env, 'POST', '/api/tasks', {
      headers: { Cookie: cookie, Origin: 'https://evil.example' },
      body: { title: 'Bad', date: '2026-11-25' }
    });
    assert.equal(rEvil.status, 403);
    assert.equal(rEvil.data.code, 'CSRF_REJECTED');

    const rSibling = await call(env, 'POST', '/api/tasks', {
      headers: { Cookie: cookie, Origin: 'https://other.myclass.uz' },
      body: { title: 'Bad', date: '2026-11-25' }
    });
    assert.equal(rSibling.status, 403);
    assert.equal(rSibling.data.code, 'CSRF_REJECTED');

    const rSecFetch = await call(env, 'POST', '/api/tasks', {
      headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' },
      body: { title: 'Bad', date: '2026-11-25' }
    });
    assert.equal(rSecFetch.status, 403);
    assert.equal(rSecFetch.data.code, 'CSRF_REJECTED');

    const rMiniCsrf = await call(env, 'POST', '/api/telegram/miniapp-auth', {
      headers: { Origin: 'https://evil.example' },
      body: { initData: 'fake' }
    });
    assert.equal(rMiniCsrf.status, 403);
    assert.equal(rMiniCsrf.data.code, 'CSRF_REJECTED');

    // Same-origin succeeds
    const rSame = await call(env, 'POST', '/api/tasks', {
      headers: { Cookie: cookie, Origin: 'https://workflow.myclass.uz', 'Sec-Fetch-Site': 'same-origin' },
      body: { id: 't_csrf_ok', title: 'Allowed', date: '2026-11-25' }
    });
    assert.equal(rSame.status, 201);
  });

  test('enforces Content-Type application/json (415) and 2MB max payload (413)', async () => {
    const env = makeEnv();
    const cookie = await seedUserWithCookie(env, { id: 'usr_ct', googleSub: 'g_ct', email: 'ct@x.com', name: 'CT' });

    const r415 = await call(env, 'POST', '/api/tasks', {
      headers: { Cookie: cookie, 'Content-Type': 'text/plain' },
      rawBody: JSON.stringify({ title: 'Plain', date: '2026-11-25' })
    });
    assert.equal(r415.status, 415);
    assert.equal(r415.data.code, 'UNSUPPORTED_MEDIA_TYPE');

    const oversized = JSON.stringify({ title: 'x'.repeat(2 * 1024 * 1024 + 100), date: '2026-11-25' });
    const r413 = await call(env, 'POST', '/api/tasks', {
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      rawBody: oversized
    });
    assert.equal(r413.status, 413);
    assert.equal(r413.data.code, 'PAYLOAD_TOO_LARGE');
  });

  test('405 on invalid methods, 401 before 404 on unauth /api/*, 404 on non-api', async () => {
    const env = makeEnv();
    assert.equal((await call(env, 'POST', '/api/auth/status')).status, 405);
    assert.equal((await call(env, 'GET', '/api/auth/logout')).status, 405);
    assert.equal((await call(env, 'GET', '/api/unknown')).status, 401);
    assert.equal((await call(env, 'GET', '/not-api')).status, 404);

    const cookieA = await seedUserWithCookie(env, { id: 'usr_M', googleSub: 'subM', email: 'm@x.com', name: 'M' });
    assert.equal((await call(env, 'GET', '/api/unknown', { headers: { Cookie: cookieA } })).status, 404);
    assert.equal((await call(env, 'GET', '/api/tasks', { headers: { Cookie: cookieA } })).status, 405);
  });
});

describe('Strict Two-User Cabinet Isolation, CRUD & Settings Validation', () => {
  test('User A and User B workspaces, tasks, routines, reflections, and batch ops are strictly isolated', async () => {
    const env = makeEnv();
    const cookieA = await seedUserWithCookie(env, { id: 'usr_A', googleSub: 'subA', email: 'a@x.com', name: 'User A' });
    const cookieB = await seedUserWithCookie(env, { id: 'usr_B', googleSub: 'subB', email: 'b@x.com', name: 'User B' });

    const tA = await call(env, 'POST', '/api/tasks', {
      headers: { Cookie: cookieA },
      body: { id: 'task_a_1', title: 'Alice Secret Task', date: '2026-11-25', priority: 'high', subtasks: ['Sub 1'] }
    });
    assert.equal(tA.status, 201);
    assert.equal(tA.data.task.subtasks.length, 1);

    const rA = await call(env, 'POST', '/api/routines', {
      headers: { Cookie: cookieA },
      body: { id: 'rtn_a_1', title: 'Alice Routine', schedule: 'weekdays', subtasks: ['Step 1'] }
    });
    assert.equal(rA.status, 201);

    const refA = await call(env, 'PUT', '/api/reflections/2026-11-25', {
      headers: { Cookie: cookieA },
      body: { mood: 5, intention: 'Alice focus', reflection: 'Alice win' }
    });
    assert.equal(refA.status, 200);
    assert.equal(refA.data.reflection.mood, 5);

    const wsB = await call(env, 'GET', '/api/workspace', { headers: { Cookie: cookieB } });
    assert.equal(wsB.data.tasks.length, 0);
    assert.equal(wsB.data.routines.length, 0);
    assert.deepEqual(wsB.data.reflections, {});

    assert.equal((await call(env, 'PATCH', '/api/tasks/task_a_1', { headers: { Cookie: cookieB }, body: { title: 'Hacked!' } })).status, 404);
    assert.equal((await call(env, 'DELETE', '/api/tasks/task_a_1', { headers: { Cookie: cookieB } })).status, 404);
    assert.equal((await call(env, 'POST', '/api/tasks', { headers: { Cookie: cookieB }, body: { id: 'task_a_1', title: 'Collision', date: '2026-11-25' } })).status, 409);
    assert.equal((await call(env, 'POST', '/api/tasks/batch', { headers: { Cookie: cookieB }, body: { action: 'upsertMany', tasks: [{ id: 'task_a_1', title: 'Steal', date: '2026-11-25' }] } })).status, 409);
    assert.equal((await call(env, 'POST', '/api/tasks/batch', { headers: { Cookie: cookieB }, body: { action: 'deleteMany', ids: ['task_a_1'] } })).data.deleted, 0);
    assert.equal((await call(env, 'POST', '/api/tasks/batch', { headers: { Cookie: cookieB }, body: { action: 'reorder', updates: [{ id: 'task_a_1', order: 99 }] } })).data.count, 0);
    assert.equal((await call(env, 'PATCH', '/api/routines/rtn_a_1', { headers: { Cookie: cookieB }, body: { active: false } })).status, 404);
    assert.equal((await call(env, 'DELETE', '/api/routines/rtn_a_1', { headers: { Cookie: cookieB } })).status, 404);

    // Import overlapping IDs remaps cleanly without touching User A
    const impB = await call(env, 'POST', '/api/workspace/import', {
      headers: { Cookie: cookieB },
      body: {
        mode: 'merge',
        routines: [{ id: 'rtn_a_1', title: 'Bob Copy Routine', schedule: 'daily' }],
        tasks: [{ id: 'task_a_1', title: 'Bob Copy Task', date: '2026-11-25', routineId: 'rtn_a_1' }],
        reflections: { '2026-11-25': { mood: 3, intention: 'Bob day' } }
      }
    });
    assert.equal(impB.status, 200);
    assert.notEqual(impB.data.workspace.tasks[0].id, 'task_a_1');
    assert.equal(impB.data.workspace.tasks[0].routineId, impB.data.workspace.routines[0].id);

    const patchA = await call(env, 'PATCH', '/api/tasks/task_a_1', {
      headers: { Cookie: cookieA },
      body: { status: 'done', actualMinutes: 25 }
    });
    assert.equal(patchA.status, 200);
    assert.ok(patchA.data.task.completedAt);
    assert.equal((await call(env, 'DELETE', '/api/tasks/task_a_1', { headers: { Cookie: cookieA } })).status, 200);
  });

  test('/api/settings updates preferences and clampInt rejects empty string ""', async () => {
    const env = makeEnv();
    const cookieA = await seedUserWithCookie(env, { id: 'usr_S', googleSub: 'subS', email: 's@x.com', name: 'Settings User' });

    assert.equal((await call(env, 'PUT', '/api/settings', { headers: { Cookie: cookieA }, body: { timezone: 'Mars/Olympus_Mons' } })).status, 400);

    const res = await call(env, 'PUT', '/api/settings', {
      headers: { Cookie: cookieA },
      body: {
        dailyGoalTasks: 7,
        dailyGoalMinutes: 180,
        theme: 'dark',
        timezone: 'Europe/London',
        telegramNotificationsEnabled: false,
        morningReminderHour: 0,
        eveningReminderHour: 22
      }
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.settings.dailyGoalTasks, 7);
    assert.equal(res.data.settings.theme, 'dark');
    assert.equal(res.data.user.morningReminderHour, 0);

    // Passing "" for numeric fields must NOT coerce to 0 or min value (preserves fallback/current value)
    const emptyStrRes = await call(env, 'PUT', '/api/settings', {
      headers: { Cookie: cookieA },
      body: { dailyGoalTasks: '', morningReminderHour: '', eveningReminderHour: '' }
    });
    assert.equal(emptyStrRes.status, 200);
    assert.equal(emptyStrRes.data.settings.dailyGoalTasks, 7);
    assert.equal(emptyStrRes.data.user.morningReminderHour, 0);
    assert.equal(emptyStrRes.data.user.eveningReminderHour, 22);
  });
});

describe('Telegram pairing, fail-closed webhook, private chat guard, callbacks, unlink & Cron Worker', () => {
  test('webhook fails closed (503) when TELEGRAM_WEBHOOK_SECRET is unset', async () => {
    const env = makeEnv({ TELEGRAM_BOT_TOKEN: 'bot_tok', TELEGRAM_WEBHOOK_SECRET: null });
    const res = await call(env, 'POST', '/api/telegram/webhook', { body: { update_id: 1 } });
    assert.equal(res.status, 503);
  });

  test('ignores group chats and edited_message updates safely', async () => {
    const env = makeEnv({ TELEGRAM_BOT_TOKEN: 'bot_tok', TELEGRAM_WEBHOOK_SECRET: 'hook_sec' });
    let fetchCalls = 0;
    const restore = mockFetch(async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    });
    try {
      const groupRes = await call(env, 'POST', '/api/telegram/webhook', {
        headers: { 'X-Telegram-Bot-Api-Secret-Token': 'hook_sec' },
        body: { message: { chat: { id: -100123, type: 'group' }, from: { id: 42 }, text: '/today' } }
      });
      assert.equal(groupRes.status, 200);

      const editRes = await call(env, 'POST', '/api/telegram/webhook', {
        headers: { 'X-Telegram-Bot-Api-Secret-Token': 'hook_sec' },
        body: { edited_message: { chat: { id: 42, type: 'private' }, from: { id: 42 }, text: '/add Fake' } }
      });
      assert.equal(editRes.status, 200);
      assert.equal(fetchCalls, 0);
    } finally {
      restore();
    }
  });

  test('Full private Telegram flow, rem: NULL handling, long-ID indexInDay fallback & unlink cleanup', async () => {
    const botToken = '123456:TEST_BOT_TOKEN';
    const env = makeEnv({
      TELEGRAM_BOT_TOKEN: botToken,
      TELEGRAM_BOT_USERNAME: 'taskflow_test_bot',
      TELEGRAM_WEBHOOK_SECRET: 'hook_secret_xyz'
    });
    const cookieA = await seedUserWithCookie(env, { id: 'usr_tg', googleSub: 'subTG', email: 'tg@x.com', name: 'Alex <Dev>' });

    const linkRes = await call(env, 'POST', '/api/telegram/link-code', { headers: { Cookie: cookieA } });
    assert.equal(linkRes.status, 200);
    assert.match(linkRes.data.code, /^[A-Z2-9]{8}$/);
    assert.equal(linkRes.data.deepLink, `https://t.me/taskflow_test_bot?start=link_${linkRes.data.code}`);

    const badHook = await call(env, 'POST', '/api/telegram/webhook', {
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 'wrong', Origin: 'https://evil.example' },
      body: { update_id: 1 }
    });
    assert.equal(badHook.status, 401); // Webhook uses secret token, not Origin

    const sentMessages = [];
    const editedMessages = [];
    const answeredCallbacks = [];
    const restore = mockFetch(async (url, opts) => {
      const urlStr = String(url);
      if (urlStr.includes('/sendMessage')) {
        sentMessages.push(JSON.parse(opts.body));
        return new Response(JSON.stringify({ ok: true, result: { message_id: sentMessages.length } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (urlStr.includes('/editMessageText')) {
        editedMessages.push(JSON.parse(opts.body));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (urlStr.includes('/answerCallbackQuery')) {
        answeredCallbacks.push(JSON.parse(opts.body));
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error('Unexpected fetch: ' + url);
    });

    try {
      const hookHeaders = { 'X-Telegram-Bot-Api-Secret-Token': 'hook_secret_xyz' };

      // /start link_<CODE>
      const linkHook = await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: {
          message: {
            chat: { id: 99887766, type: 'private' },
            from: { id: 99887766, username: 'alex_tg', first_name: 'Alex' },
            text: `/start link_${linkRes.data.code}`
          }
        }
      });
      assert.equal(linkHook.status, 200);
      assert.match(sentMessages[0].text, /Connected to <b>Alex &lt;Dev&gt;<\/b>/);

      // /add -> /today -> /done -> /stats
      await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: { message: { chat: { id: 99887766, type: 'private' }, from: { id: 99887766 }, text: '/add Ship <Phase 2> Auth' } }
      });
      await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: { message: { chat: { id: 99887766, type: 'private' }, from: { id: 99887766 }, text: '/today' } }
      });
      assert.match(sentMessages[2].text, /1\. ⬜ Ship &lt;Phase 2&gt; Auth/);
      await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: { message: { chat: { id: 99887766, type: 'private' }, from: { id: 99887766 }, text: '/done 1' } }
      });
      assert.match(sentMessages[3].text, /Completed #1: <b>Ship &lt;Phase 2&gt; Auth<\/b>/);
      await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: { message: { chat: { id: 99887766, type: 'private' }, from: { id: 99887766 }, text: '/stats' } }
      });
      assert.match(sentMessages[4].text, /Completed: <b>1\/1<\/b> \(100%\)/);

      // Mini App auth HMAC check
      const validInitData = await computeTelegramInitData({ id: 99887766, username: 'alex_tg', first_name: 'Alex' }, botToken);
      const miniRes = await call(env, 'POST', '/api/telegram/miniapp-auth', { body: { initData: validInitData } });
      assert.equal(miniRes.status, 200);
      assert.equal(miniRes.data.linked, true);
      assert.ok(extractCookieValue(miniRes.setCookies, 'tf_session'));
      assert.equal((await call(env, 'POST', '/api/telegram/miniapp-auth', {
        body: { initData: validInitData.replace(/hash=[0-9a-f]+/, 'hash=' + '0'.repeat(64)) }
      })).status, 401);

      // rem: callback when morning_reminder_hour is NULL + reject invalid delta
      env.DB.sqlite.prepare('UPDATE users SET morning_reminder_hour = NULL, evening_reminder_hour = NULL WHERE id = ?').run('usr_tg');
      await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: {
          callback_query: {
            id: 'cb_rem_null',
            from: { id: 99887766 },
            data: 'rem:mh:1',
            message: { message_id: 44, chat: { id: 99887766, type: 'private' }, reply_markup: { inline_keyboard: [] } }
          }
        }
      });
      assert.equal(env.DB.sqlite.prepare('SELECT morning_reminder_hour FROM users WHERE id = ?').get('usr_tg').morning_reminder_hour, 9);
      await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: {
          callback_query: {
            id: 'cb_rem_bad',
            from: { id: 99887766 },
            data: 'rem:mh:5',
            message: { message_id: 44, chat: { id: 99887766, type: 'private' }, reply_markup: { inline_keyboard: [] } }
          }
        }
      });
      assert.equal(env.DB.sqlite.prepare('SELECT morning_reminder_hour FROM users WHERE id = ?').get('usr_tg').morning_reminder_hour, 9);

      // Long task ID (>55 bytes) stays <= 64 UTF-8 bytes in callback_data and toggles accurately via indexInDay
      const longId = 'task_' + 'x'.repeat(62);
      const { dateKey: todayKey } = getLocalDateAndHour(new Date(), 'Asia/Tashkent');
      await call(env, 'POST', '/api/tasks', {
        headers: { Cookie: cookieA },
        body: { id: longId, title: 'Ultra Long ID Task', date: todayKey, status: 'todo' }
      });
      await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: { message: { chat: { id: 99887766, type: 'private' }, from: { id: 99887766 }, text: "📋 Today's Tasks" } }
      });
      const listMsg = sentMessages[sentMessages.length - 1];
      const longBtn = listMsg.reply_markup?.inline_keyboard?.flat().find((b) => String(b.text || '').includes('Ultra Long ID Task'));
      assert.ok(longBtn);
      assert.ok(Buffer.byteLength(longBtn.callback_data, 'utf8') <= 64, `callback_data exceeded 64B: ${longBtn.callback_data}`);
      assert.match(longBtn.callback_data, /^ti:\d{4}-\d{2}-\d{2}:\d+$/);

      await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: {
          callback_query: {
            id: 'cb_long_toggle',
            from: { id: 99887766 },
            data: longBtn.callback_data,
            message: { message_id: 90, chat: { id: 99887766, type: 'private' }, reply_markup: listMsg.reply_markup }
          }
        }
      });
      assert.equal(env.DB.sqlite.prepare('SELECT status FROM tasks WHERE id = ?').get(longId).status, 'done');

      // Unlink deletes telegram_link_codes AND telegram_chat_states
      env.DB.sqlite.prepare('INSERT INTO telegram_link_codes (code, user_id, expires_at) VALUES (?, ?, ?)').run('UNLK1234', 'usr_tg', Date.now() + 60000);
      env.DB.sqlite.prepare('INSERT INTO telegram_chat_states (chat_id, action, draft_text, updated_at) VALUES (?, ?, ?, ?)').run('99887766', 'awaiting_task_title', 'draft', new Date().toISOString());

      const unlinkRes = await call(env, 'POST', '/api/telegram/unlink', { headers: { Cookie: cookieA } });
      assert.equal(unlinkRes.status, 200);
      assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS c FROM telegram_link_codes WHERE user_id = ?').get('usr_tg').c, 0);
      assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS c FROM telegram_chat_states WHERE chat_id = ?').get('99887766').c, 0);
    } finally {
      restore();
    }
  });

  test('Cron worker: cross-midnight alert, expired timer marked completed, updated_at untouched, 403 auto-mute', async () => {
    const env = makeEnv({
      TELEGRAM_BOT_TOKEN: 'bot_token_cron',
      APP_URL: 'https://workflow.myclass.uz'
    });
    const fixedUpdatedAt = '2026-11-20T00:00:00.000Z';
    const fixedLastActive = '2026-11-20T00:00:00.000Z';

    // User 1 (Asia/Tashkent UTC+5): at 2026-11-29T18:55:00Z local time is 2026-11-29 23:55;
    // task scheduled at 2026-11-30 00:05 is across UTC date boundary!
    env.DB.sqlite.prepare(
      `INSERT INTO users (id, google_sub, email, name, timezone, telegram_chat_id, telegram_notifications_enabled, morning_reminder_hour, evening_reminder_hour, active_timer_json, last_active_at, created_at, updated_at)
       VALUES ('u_midnight', 'g_mid', 'mid@x.com', 'Mid', 'Asia/Tashkent', '111001', 1, 8, 21, ?, ?, ?, ?)`
    ).run(
      JSON.stringify({
        mode: 'pomodoro',
        status: 'running',
        durationSeconds: 1500,
        startedAtMs: Date.parse('2026-11-29T18:20:00Z'),
        elapsedBeforePauseSeconds: 0,
        attachedTaskId: 't_mid'
      }),
      fixedLastActive,
      fixedUpdatedAt,
      fixedUpdatedAt
    );
    env.DB.sqlite.prepare(
      `INSERT INTO tasks (id, user_id, title, date, scheduled_time, status, created_at)
       VALUES ('t_mid', 'u_midnight', 'Midnight Deploy', '2026-11-30', '00:05', 'todo', ?)`
    ).run(fixedUpdatedAt);

    // User 2 blocks the bot -> HTTP 403 auto-disables telegram_notifications_enabled
    env.DB.sqlite.prepare(
      `INSERT INTO users (id, google_sub, email, name, timezone, telegram_chat_id, telegram_notifications_enabled, morning_reminder_hour, evening_reminder_hour, last_active_at, created_at, updated_at)
       VALUES ('u_blocked', 'g_blk', 'blk@x.com', 'Blk', 'Asia/Tashkent', '111002', 1, 8, 21, ?, ?, ?)`
    ).run(fixedLastActive, fixedUpdatedAt, fixedUpdatedAt);
    env.DB.sqlite.prepare(
      `INSERT INTO tasks (id, user_id, title, date, scheduled_time, status, created_at)
       VALUES ('t_blk', 'u_blocked', 'Blocked Ping', '2026-11-30', '00:02', 'todo', ?)`
    ).run(fixedUpdatedAt);

    const sent = [];
    const restore = mockFetch(async (url, opts = {}) => {
      if (String(url).includes('/sendMessage')) {
        const body = JSON.parse(opts.body);
        sent.push(body);
        if (String(body.chat_id) === '111002') {
          return new Response(JSON.stringify({ ok: false, description: 'Forbidden: bot was blocked by the user' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('{}', { status: 404 });
    });

    try {
      const tick = new Date('2026-11-29T18:55:00Z'); // 23:55 Asia/Tashkent
      const stats = await runHourlyBriefings(env, tick);
      assert.equal(stats.sentTaskAlerts, 1);
      assert.equal(stats.sentTimerAlerts, 1);

      // Cron NEVER alters users.updated_at or users.last_active_at
      const u1 = env.DB.sqlite.prepare('SELECT updated_at, last_active_at, active_timer_json FROM users WHERE id = ?').get('u_midnight');
      assert.equal(u1.updated_at, fixedUpdatedAt);
      assert.equal(u1.last_active_at, fixedLastActive);
      assert.equal(JSON.parse(u1.active_timer_json).status, 'completed');

      // Blocked user auto-disabled
      const u2 = env.DB.sqlite.prepare('SELECT telegram_notifications_enabled, updated_at FROM users WHERE id = ?').get('u_blocked');
      assert.equal(u2.telegram_notifications_enabled, 0);
      assert.equal(u2.updated_at, fixedUpdatedAt);

      // /health route
      const healthRes = await cronWorker.fetch(new Request('https://cron.example.com/health'));
      assert.equal(healthRes.status, 200);
      assert.equal((await healthRes.json()).ok, true);
    } finally {
      restore();
    }
  });

  test('completionComment CRUD, PUT /api/timer, and DELETE /api/account deletes only caller cabinet', async () => {
    const env = makeEnv();
    const cookieA = await seedUserWithCookie(env, { id: 'usr_del_A', googleSub: 'sub_del_A', email: 'dela@example.com', name: 'Del A' });
    const cookieB = await seedUserWithCookie(env, { id: 'usr_keep_B', googleSub: 'sub_keep_B', email: 'keepb@example.com', name: 'Keep B' });

    await call(env, 'POST', '/api/tasks', { headers: { Cookie: cookieA }, body: { id: 'task_a_del', title: 'Task A', date: '2026-11-25' } });
    await call(env, 'PATCH', '/api/tasks/task_a_del', { headers: { Cookie: cookieA }, body: { status: 'done', completionComment: 'Wrapped up cleanly' } });
    await call(env, 'POST', '/api/tasks', { headers: { Cookie: cookieB }, body: { id: 'task_b_keep', title: 'Task B Safe', date: '2026-11-25' } });

    const timerRes = await call(env, 'PUT', '/api/timer', {
      headers: { Cookie: cookieA },
      body: {
        mode: 'deep',
        status: 'running',
        durationSeconds: 3000,
        startedAtMs: 1795580000000,
        elapsedBeforePauseSeconds: 60,
        attachedTaskId: 'task_a_del',
        updatedAt: '2026-11-25T10:00:00.000Z'
      }
    });
    assert.equal(timerRes.status, 200);
    assert.equal(timerRes.data.activeTimer.mode, 'deep');

    const delRes = await call(env, 'DELETE', '/api/account', { headers: { Cookie: cookieA } });
    assert.equal(delRes.status, 200);
    assert.match(delRes.headers.get('set-cookie') || '', /tf_session=;/);

    assert.equal((await call(env, 'GET', '/api/auth/me', { headers: { Cookie: cookieA } })).data.authenticated, false);
    assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id = ?').get('usr_del_A').c, 0);
    assert.equal((await call(env, 'GET', '/api/workspace', { headers: { Cookie: cookieB } })).data.tasks[0].id, 'task_b_keep');
  });

  test('Telegram Routines box, Done Comment flow, /done N comment, Snooze +1h, Sunday Scorecard & Timer Ping', async () => {
    const env = makeEnv({
      TELEGRAM_BOT_TOKEN: 'bot_token_test',
      TELEGRAM_WEBHOOK_SECRET: 'tg_webhook_secret_test'
    });
    const cookieU = await seedUserWithCookie(env, { id: 'usr_tg2', googleSub: 'sub_tg2', email: 'tg2@example.com', name: 'Laz', timezone: 'Asia/Tashkent' });

    env.DB.sqlite.prepare(
      'UPDATE users SET telegram_chat_id = ?, telegram_username = ?, telegram_notifications_enabled = 1 WHERE id = ?'
    ).run('55443322', 'laz_tg', 'usr_tg2');

    await call(env, 'POST', '/api/routines', {
      headers: { Cookie: cookieU },
      body: { id: 'rtn_morning_run', title: 'Morning Walk', category: 'health', priority: 'medium', timeBlock: 'morning', estimatedMinutes: 25, schedule: 'daily', active: true }
    });

    const sundayEvening = new Date('2026-11-29T16:00:00.000Z'); // Sunday 21:00 Asia/Tashkent
    const localInfo = getLocalDateAndHour(sundayEvening, 'Asia/Tashkent');
    assert.equal(localInfo.weekday, 'Sun');
    assert.equal(localInfo.dateKey, '2026-11-29');
    assert.equal(localInfo.hour, 21);

    await call(env, 'POST', '/api/tasks', {
      headers: { Cookie: cookieU },
      body: { id: 'task_sched_alert', title: 'Submit weekly deck', date: '2026-11-29', scheduledTime: '21:05', estimatedMinutes: 30, priority: 'high', category: 'work', status: 'todo' }
    });
    await call(env, 'PUT', '/api/reflections/2026-11-29', {
      headers: { Cookie: cookieU },
      body: { mood: 5, intention: 'Finish strong', reflection: 'Solid week' }
    });
    await call(env, 'PUT', '/api/timer', {
      headers: { Cookie: cookieU },
      body: {
        mode: 'pomodoro',
        status: 'running',
        durationSeconds: 1500,
        startedAtMs: sundayEvening.getTime() - 1600 * 1000,
        elapsedBeforePauseSeconds: 0,
        attachedTaskId: 'task_sched_alert',
        updatedAt: '2026-11-29T15:35:00.000Z'
      }
    });

    const sent = [];
    const restore = mockFetch(async (url, opts = {}) => {
      const u = String(url);
      const body = opts.body ? JSON.parse(opts.body) : {};
      const jsonOk = (payload) => new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (u.endsWith('/sendMessage')) { sent.push(body); return jsonOk({ ok: true, result: { message_id: 500 + sent.length } }); }
      if (u.endsWith('/editMessageText')) return jsonOk({ ok: true, result: true });
      if (u.endsWith('/answerCallbackQuery')) return jsonOk({ ok: true, result: true });
      return new Response('{}', { status: 404 });
    });

    try {
      const stats1 = await runHourlyBriefings(env, sundayEvening);
      assert.equal(stats1.sentEvening, 1);
      assert.equal(stats1.sentWeekly, 1);
      assert.equal(stats1.sentTaskAlerts, 1);
      assert.equal(stats1.sentTimerAlerts, 1);
      assert.equal(sent.some((m) => /Weekly Scorecard/.test(m.text)), true);
      assert.equal(sent.some((m) => /Focus Sprint Complete/.test(m.text) && /Submit weekly deck/.test(m.text)), true);

      const alertMsg = sent.find((m) => /Scheduled Task/.test(m.text));
      const snoozeBtn = alertMsg.reply_markup?.inline_keyboard?.[0]?.find((b) => String(b.callback_data).startsWith('ts:'));
      assert.ok(snoozeBtn);

      const stats2 = await runHourlyBriefings(env, new Date(sundayEvening.getTime() + 120 * 1000));
      assert.equal(stats2.sentEvening, 0);
      assert.equal(stats2.sentWeekly, 0);
      assert.equal(stats2.sentTaskAlerts, 0);
      assert.equal(stats2.sentTimerAlerts, 0);

      const hookHeaders = { 'x-telegram-bot-api-secret-token': 'tg_webhook_secret_test' };
      await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: { callback_query: { id: 'cb_snooze', from: { id: 55443322 }, data: snoozeBtn.callback_data, message: { message_id: 601, chat: { id: 55443322, type: 'private' }, reply_markup: alertMsg.reply_markup } } }
      });
      const snoozedRow = env.DB.sqlite.prepare('SELECT scheduled_time, alert_sent_for FROM tasks WHERE id = ?').get('task_sched_alert');
      assert.equal(snoozedRow.scheduled_time, '22:05');
      assert.equal(snoozedRow.alert_sent_for, null);

      await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: { callback_query: { id: 'cb_tc', from: { id: 55443322 }, data: 'tc:task_sched_alert', message: { message_id: 602, chat: { id: 55443322, type: 'private' }, reply_markup: alertMsg.reply_markup } } }
      });
      await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: { message: { chat: { id: 55443322, type: 'private' }, from: { id: 55443322 }, text: 'Emailed deck to leadership' } }
      });
      assert.equal(env.DB.sqlite.prepare('SELECT completion_comment FROM tasks WHERE id = ?').get('task_sched_alert').completion_comment, 'Emailed deck to leadership');

      await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: { message: { chat: { id: 55443322, type: 'private' }, from: { id: 55443322 }, text: '🔄 Routines' } }
      });
      const routinesMsg = sent[sent.length - 1];
      const rtnBtn = routinesMsg.reply_markup?.inline_keyboard?.flat().find((b) => b.callback_data === 'rt:rtn_morning_run');
      await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: { callback_query: { id: 'cb_rt', from: { id: 55443322 }, data: rtnBtn.callback_data, message: { message_id: 603, chat: { id: 55443322, type: 'private' }, reply_markup: routinesMsg.reply_markup } } }
      });
      assert.equal(env.DB.sqlite.prepare('SELECT status FROM tasks WHERE user_id = ? AND routine_id = ?').get('usr_tg2', 'rtn_morning_run').status, 'done');

      const { dateKey: todayKey } = getLocalDateAndHour(new Date(), 'Asia/Tashkent');
      await call(env, 'POST', '/api/tasks', { headers: { Cookie: cookieU }, body: { id: 'task_cli_done', title: 'CLI Done Task', date: todayKey, status: 'todo' } });
      await call(env, 'POST', '/api/telegram/webhook', {
        headers: hookHeaders,
        body: { message: { chat: { id: 55443322, type: 'private' }, from: { id: 55443322 }, text: '/done 1 Finished before lunch' } }
      });
      const todayRows = env.DB.sqlite.prepare('SELECT status, completion_comment FROM tasks WHERE user_id = ? AND date = ?').all('usr_tg2', todayKey);
      assert.equal(todayRows.some((r) => r.status === 'done' && r.completion_comment === 'Finished before lunch'), true);
    } finally {
      restore();
    }
  });
});
