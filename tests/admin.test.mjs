/**
 * admin.test.mjs — Single-Owner Admin Authorization, Overview Analytics,
 * User Cascade Deletion & Telegram Broadcast Integration Tests
 *
 * Run: node --test tests/admin.test.mjs
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const apiSrc = readFileSync(path.join(ROOT, 'functions/api/[[path]].js'), 'utf8');
const apiMod = await import(`data:text/javascript;base64,${Buffer.from(apiSrc, 'utf8').toString('base64')}`);
const { handleApiRequest, isAdminUser } = apiMod;

assert.equal(typeof handleApiRequest, 'function');
assert.equal(typeof isAdminUser, 'function');

const SCHEMA = readFileSync(path.join(ROOT, 'migrations/0001_init.sql'), 'utf8');

function createSqliteD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(SCHEMA);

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

function makeEnv(overrides = {}) {
  const db = createSqliteD1();
  return {
    DB: db,
    SESSION_SECRET: 'admin-test-session-secret-key-2026',
    GOOGLE_CLIENT_ID: null,
    GOOGLE_CLIENT_SECRET: null,
    TELEGRAM_BOT_TOKEN: null,
    TELEGRAM_BOT_USERNAME: null,
    TELEGRAM_WEBHOOK_SECRET: null,
    ...overrides
  };
}

async function signTestToken(payload, secret) {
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

async function makeSessionCookie(env, userId) {
  const token = await signTestToken(
    { typ: 'session', uid: userId, exp: Date.now() + 3600 * 1000 },
    env.SESSION_SECRET
  );
  return `tf_session=${encodeURIComponent(token)}`;
}

async function seedUser(env, {
  id,
  googleSub = `sub_${id}`,
  email,
  name,
  avatarUrl = 'https://example.com/avatar.png',
  timezone = 'Asia/Tashkent',
  telegramChatId = null,
  telegramUsername = null,
  telegramNotificationsEnabled = 1,
  morningReminderHour = 8,
  eveningReminderHour = 21,
  lastMorningSentDate = null,
  lastEveningSentDate = null,
  lastWeeklySentDate = null,
  activeTimer = null,
  createdAt = new Date().toISOString(),
  updatedAt = createdAt,
  settings = { dailyGoalTasks: 5, dailyGoalMinutes: 120, theme: 'light', updatedAt: createdAt }
}) {
  await env.DB.prepare(
    `INSERT INTO users (
      id, google_sub, email, name, avatar_url, timezone,
      telegram_chat_id, telegram_username, telegram_notifications_enabled,
      morning_reminder_hour, evening_reminder_hour,
      last_morning_sent_date, last_evening_sent_date, last_weekly_sent_date,
      active_timer_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id,
    googleSub,
    email,
    name,
    avatarUrl,
    timezone,
    telegramChatId,
    telegramUsername,
    telegramNotificationsEnabled,
    morningReminderHour,
    eveningReminderHour,
    lastMorningSentDate,
    lastEveningSentDate,
    lastWeeklySentDate,
    activeTimer ? JSON.stringify(activeTimer) : null,
    createdAt,
    updatedAt
  ).run();

  if (settings !== null) {
    await env.DB.prepare(
      `INSERT INTO user_settings (
        user_id, daily_goal_tasks, daily_goal_minutes, sound_enabled, user_name, show_completed, theme, updated_at
      ) VALUES (?, ?, ?, 1, ?, 1, ?, ?)`
    ).bind(
      id,
      settings.dailyGoalTasks ?? 5,
      settings.dailyGoalMinutes ?? 120,
      name || 'Workspace',
      settings.theme ?? 'light',
      settings.updatedAt ?? updatedAt
    ).run();
  }

  return makeSessionCookie(env, id);
}

async function call(env, method, reqPath, { body = null, headers = {}, origin = 'https://workflow.myclass.uz' } = {}) {
  const reqHeaders = new Headers(headers);
  const opts = { method, headers: reqHeaders };
  if (body !== null) {
    if (!reqHeaders.has('Content-Type')) reqHeaders.set('Content-Type', 'application/json');
    opts.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const req = new Request(`${origin}${reqPath}`, opts);
  const res = await handleApiRequest(req, env);
  let data = null;
  try {
    data = await res.clone().json();
  } catch {
    data = null;
  }
  return { status: res.status, data, headers: res.headers };
}

function getDateKeyInTimezone(timeZone, date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function addDaysToDateKey(dateStr, delta) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta, 12, 0, 0));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function tashkentNoonIso(dateKey) {
  // 12:00 local Asia/Tashkent (+05:00) === 07:00:00.000Z on the exact same YYYY-MM-DD
  return `${dateKey}T07:00:00.000Z`;
}

function mockFetch(fn) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = fn;
  return () => {
    globalThis.fetch = origFetch;
  };
}

describe('Single-owner Admin authorization rule (ibrohimjonovlazizxon@gmail.com ONLY)', () => {
  test('isAdminUser grants access exclusively to ibrohimjonovlazizxon@gmail.com and ignores env.ADMIN_EMAILS', () => {
    const fakeEnvWithList = { ADMIN_EMAILS: 'alice@example.com, cofounder@gmail.com' };

    assert.equal(isAdminUser({ email: 'ibrohimjonovlazizxon@gmail.com' }), true);
    assert.equal(isAdminUser({ email: '  IbrohimjonovLazizxon@Gmail.COM ' }, fakeEnvWithList), true);

    assert.equal(isAdminUser({ email: 'alice@example.com' }, fakeEnvWithList), false);
    assert.equal(isAdminUser({ email: 'cofounder@gmail.com' }, fakeEnvWithList), false);
    assert.equal(isAdminUser({ email: 'ibrohimjonovlazizxon@gmail.com.evil.tld' }), false);
    assert.equal(isAdminUser({ email: '' }), false);
    assert.equal(isAdminUser({ email: null }), false);
    assert.equal(isAdminUser(null), false);
    assert.equal(isAdminUser(undefined), false);
  });

  test('formatUser exposes accurate isAdmin boolean across /api/auth/me, /api/workspace, and /api/settings', async () => {
    const env = makeEnv({ ADMIN_EMAILS: 'other@gmail.com' });

    const ownerCookie = await seedUser(env, {
      id: 'usr_owner',
      email: 'IbrohimjonovLazizxon@gmail.com',
      name: 'Lazizxon'
    });
    const otherCookie = await seedUser(env, {
      id: 'usr_other',
      email: 'other@gmail.com',
      name: 'Other User'
    });

    // Owner checks
    const meOwner = await call(env, 'GET', '/api/auth/me', { headers: { Cookie: ownerCookie } });
    assert.equal(meOwner.status, 200);
    assert.equal(meOwner.data.user.isAdmin, true);

    const wsOwner = await call(env, 'GET', '/api/workspace', { headers: { Cookie: ownerCookie } });
    assert.equal(wsOwner.status, 200);
    assert.equal(wsOwner.data.user.isAdmin, true);

    const setOwner = await call(env, 'PUT', '/api/settings', {
      headers: { Cookie: ownerCookie },
      body: { dailyGoalTasks: 6 }
    });
    assert.equal(setOwner.status, 200);
    assert.equal(setOwner.data.user.isAdmin, true);

    // Non-owner checks (even when listed in env.ADMIN_EMAILS)
    const meOther = await call(env, 'GET', '/api/auth/me', { headers: { Cookie: otherCookie } });
    assert.equal(meOther.status, 200);
    assert.equal(meOther.data.user.isAdmin, false);

    const wsOther = await call(env, 'GET', '/api/workspace', { headers: { Cookie: otherCookie } });
    assert.equal(wsOther.status, 200);
    assert.equal(wsOther.data.user.isAdmin, false);

    const setOther = await call(env, 'PUT', '/api/settings', {
      headers: { Cookie: otherCookie },
      body: { dailyGoalTasks: 4 }
    });
    assert.equal(setOther.status, 200);
    assert.equal(setOther.data.user.isAdmin, false);
  });

  test('All /api/admin/* routes enforce 401 unauthenticated, 405 wrong method, and 403 non-admin', async () => {
    const env = makeEnv({
      TELEGRAM_BOT_TOKEN: 'test_bot_tok',
      ADMIN_EMAILS: 'nonadmin@example.com'
    });
    const ownerCookie = await seedUser(env, {
      id: 'usr_owner',
      email: 'ibrohimjonovlazizxon@gmail.com',
      name: 'Owner'
    });
    const nonAdminCookie = await seedUser(env, {
      id: 'usr_regular',
      email: 'nonadmin@example.com',
      name: 'Regular'
    });

    // 401 Unauthenticated
    const unauthOverview = await call(env, 'GET', '/api/admin/overview');
    assert.equal(unauthOverview.status, 401);
    assert.equal(unauthOverview.data.code, 'UNAUTHORIZED');

    const unauthDel = await call(env, 'DELETE', '/api/admin/users/usr_regular');
    assert.equal(unauthDel.status, 401);
    assert.equal(unauthDel.data.code, 'UNAUTHORIZED');

    const unauthBroadcast = await call(env, 'POST', '/api/admin/telegram/broadcast', {
      body: { message: 'Hi' }
    });
    assert.equal(unauthBroadcast.status, 401);
    assert.equal(unauthBroadcast.data.code, 'UNAUTHORIZED');

    // 405 Invalid HTTP methods
    assert.equal((await call(env, 'POST', '/api/admin/overview', { headers: { Cookie: ownerCookie } })).status, 405);
    assert.equal((await call(env, 'DELETE', '/api/admin/overview', { headers: { Cookie: ownerCookie } })).status, 405);
    assert.equal((await call(env, 'GET', '/api/admin/users/usr_regular', { headers: { Cookie: ownerCookie } })).status, 405);
    assert.equal((await call(env, 'POST', '/api/admin/users/usr_regular', { headers: { Cookie: ownerCookie } })).status, 405);
    assert.equal((await call(env, 'GET', '/api/admin/telegram/broadcast', { headers: { Cookie: ownerCookie } })).status, 405);
    assert.equal((await call(env, 'DELETE', '/api/admin/telegram/broadcast', { headers: { Cookie: ownerCookie } })).status, 405);

    // 403 Non-admin authenticated user
    const forbidOverview = await call(env, 'GET', '/api/admin/overview', { headers: { Cookie: nonAdminCookie } });
    assert.equal(forbidOverview.status, 403);
    assert.deepEqual(forbidOverview.data, { error: 'Admin access required', code: 'FORBIDDEN' });

    const forbidDel = await call(env, 'DELETE', '/api/admin/users/usr_owner', { headers: { Cookie: nonAdminCookie } });
    assert.equal(forbidDel.status, 403);
    assert.deepEqual(forbidDel.data, { error: 'Admin access required', code: 'FORBIDDEN' });

    const forbidBroadcast = await call(env, 'POST', '/api/admin/telegram/broadcast', {
      headers: { Cookie: nonAdminCookie },
      body: { message: 'Unauthorized blast' }
    });
    assert.equal(forbidBroadcast.status, 403);
    assert.deepEqual(forbidBroadcast.data, { error: 'Admin access required', code: 'FORBIDDEN' });
  });
});

describe('GET /api/admin/overview analytics accuracy, range clamping & strict privacy invariant', () => {
  test('computes exact summary, dailyUsage, breakdowns, and sorted users while leaking zero private prose', async () => {
    const env = makeEnv();
    const tz = 'Asia/Tashkent';
    const todayDate = getDateKeyInTimezone(tz);
    const dayMinus2 = addDaysToDateKey(todayDate, -2);
    const dayMinus3 = addDaysToDateKey(todayDate, -3);
    const dayMinus5 = addDaysToDateKey(todayDate, -5);
    const dayMinus20 = addDaysToDateKey(todayDate, -20);

    const ownerTodayIso = `${todayDate}T08:30:00.000Z`;
    const ownerDay2Iso = tashkentNoonIso(dayMinus2);
    const aliceDay3Iso = `${dayMinus3}T09:15:00.000Z`;
    const aliceDay5Iso = tashkentNoonIso(dayMinus5);
    const bobDay20Iso = tashkentNoonIso(dayMinus20);

    // 1. Seed Owner Admin (dark theme, running timer, Telegram linked & notifications enabled, joined today)
    const ownerCookie = await seedUser(env, {
      id: 'usr_owner',
      email: 'ibrohimjonovlazizxon@gmail.com',
      name: 'Lazizxon Owner',
      timezone: 'Asia/Tashkent',
      telegramChatId: '770011',
      telegramUsername: 'lazizxon_tg',
      telegramNotificationsEnabled: 1,
      morningReminderHour: 7,
      eveningReminderHour: 22,
      lastMorningSentDate: todayDate,
      lastEveningSentDate: dayMinus2,
      lastWeeklySentDate: dayMinus5,
      activeTimer: {
        mode: 'deep',
        status: 'running',
        durationSeconds: 3000,
        startedAtMs: Date.now() - 60000,
        elapsedBeforePauseSeconds: 0
      },
      createdAt: ownerTodayIso,
      updatedAt: ownerTodayIso,
      settings: {
        dailyGoalTasks: 8,
        dailyGoalMinutes: 180,
        theme: 'dark',
        updatedAt: ownerTodayIso
      }
    });

    // 2. Seed Alice (no user_settings row -> defaults to light/5/120, Telegram linked but notifications OFF, paused timer)
    await seedUser(env, {
      id: 'usr_alice',
      email: 'alice@example.com',
      name: 'Alice Karimova',
      timezone: 'Europe/London',
      telegramChatId: '770022',
      telegramUsername: 'alice_uk',
      telegramNotificationsEnabled: 0,
      morningReminderHour: 9,
      eveningReminderHour: 20,
      activeTimer: {
        mode: 'pomodoro',
        status: 'paused',
        durationSeconds: 1500,
        startedAtMs: 0,
        elapsedBeforePauseSeconds: 300
      },
      createdAt: aliceDay5Iso,
      updatedAt: aliceDay3Iso,
      settings: null
    });

    // 3. Seed Bob (unlinked Telegram with default notifications=1, light theme, active 20 days ago)
    await seedUser(env, {
      id: 'usr_bob',
      email: 'bob@example.com',
      name: 'Bob Rustamov',
      timezone: 'Asia/Tashkent',
      telegramChatId: null,
      telegramUsername: null,
      telegramNotificationsEnabled: 1,
      createdAt: bobDay20Iso,
      updatedAt: bobDay20Iso,
      settings: {
        dailyGoalTasks: 4,
        dailyGoalMinutes: 90,
        theme: 'light',
        updatedAt: bobDay20Iso
      }
    });

    // Seed tasks with distinctive private strings that MUST NEVER appear in admin JSON
    const insertTask = env.DB.sqlite.prepare(
      `INSERT INTO tasks (
        id, user_id, title, notes, date, time_block, scheduled_time,
        estimated_minutes, actual_minutes, priority, category, status,
        subtasks_json, routine_id, completion_comment, sort_order, created_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, 'morning', '', 30, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)`
    );

    // Owner tasks: 2 today (1 done 45m work/high, 1 in_progress 30m admin/medium), 1 on dayMinus2 (done 25m learning/high)
    insertTask.run(
      't_own_1',
      'usr_owner',
      'PRIVATE_TITLE_SALARY_REVIEW_991',
      'PRIVATE_NOTE_BOARD_DECK_992',
      todayDate,
      45,
      'high',
      'work',
      'done',
      JSON.stringify([{ id: 's1', title: 'PRIVATE_SUBTASK_993', done: true }]),
      'PRIVATE_COMPLETION_COMMENT_994',
      ownerTodayIso,
      ownerTodayIso
    );
    insertTask.run(
      't_own_2',
      'usr_owner',
      'PRIVATE_TITLE_SERVER_AUDIT_995',
      'PRIVATE_NOTE_SSH_ROTATION_996',
      todayDate,
      30,
      'medium',
      'admin',
      'in_progress',
      '[]',
      '',
      ownerTodayIso,
      null
    );
    insertTask.run(
      't_own_3',
      'usr_owner',
      'PRIVATE_TITLE_BOOK_NOTES_997',
      '',
      dayMinus2,
      25,
      'high',
      'learning',
      'done',
      '[]',
      'PRIVATE_DONE_BOOK_998',
      ownerDay2Iso,
      ownerDay2Iso
    );

    // Alice tasks: 1 on dayMinus3 (done 20m health/low), 1 on dayMinus5 (todo 10m personal/high)
    insertTask.run(
      't_ali_1',
      'usr_alice',
      'ALICE_SECRET_THERAPY_APPT_881',
      'ALICE_SECRET_MEDICAL_NOTES_882',
      dayMinus3,
      20,
      'low',
      'health',
      'done',
      '[]',
      'ALICE_SECRET_COMMENT_883',
      aliceDay3Iso,
      aliceDay3Iso
    );
    insertTask.run(
      't_ali_2',
      'usr_alice',
      'ALICE_SECRET_TAX_FILING_884',
      '',
      dayMinus5,
      10,
      'high',
      'personal',
      'todo',
      '[]',
      '',
      aliceDay5Iso,
      null
    );

    // Bob task: 1 on dayMinus20 (todo 15m work/medium)
    insertTask.run(
      't_bob_1',
      'usr_bob',
      'BOB_SECRET_CLIENT_PROPOSAL_771',
      'BOB_SECRET_PRICING_772',
      dayMinus20,
      15,
      'medium',
      'work',
      'todo',
      '[]',
      '',
      bobDay20Iso,
      null
    );

    // Seed routines (2 for Owner: 1 active, 1 inactive; 1 active for Alice)
    const insertRoutine = env.DB.sqlite.prepare(
      `INSERT INTO routines (
        id, user_id, title, category, priority, time_block, estimated_minutes, schedule, active, subtasks_json, created_at
      ) VALUES (?, ?, ?, 'work', 'medium', 'morning', 30, 'daily', ?, ?, ?)`
    );
    insertRoutine.run('r_own_1', 'usr_owner', 'PRIVATE_ROUTINE_MORNING_PRAYER_661', 1, '["PRIVATE_RTN_SUB_662"]', ownerTodayIso);
    insertRoutine.run('r_own_2', 'usr_owner', 'PRIVATE_ROUTINE_EVENING_JOURNAL_663', 0, '[]', ownerDay2Iso);
    insertRoutine.run('r_ali_1', 'usr_alice', 'ALICE_PRIVATE_ROUTINE_664', 1, '[]', aliceDay5Iso);

    // Seed reflections (Owner: today mood 5 + dayMinus2 mood 4; Alice: dayMinus3 mood 4) -> global avg = (5+4+4)/3 = 4.3
    const insertReflection = env.DB.sqlite.prepare(
      `INSERT INTO reflections (user_id, date, mood, intention, reflection, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    insertReflection.run('usr_owner', todayDate, 5, 'PRIVATE_INTENTION_TODAY_551', 'PRIVATE_REFLECTION_TODAY_552', ownerTodayIso);
    insertReflection.run('usr_owner', dayMinus2, 4, 'PRIVATE_INTENTION_D2_553', 'PRIVATE_REFLECTION_D2_554', ownerDay2Iso);
    insertReflection.run('usr_alice', dayMinus3, 4, 'ALICE_PRIVATE_INTENTION_555', 'ALICE_PRIVATE_REFLECTION_556', aliceDay3Iso);

    // Seed telegram_link_codes (1 active, 1 expired) & telegram_chat_states (1 row with private draft_text)
    env.DB.sqlite.prepare('INSERT INTO telegram_link_codes (code, user_id, expires_at) VALUES (?, ?, ?)')
      .run('ACTV2345', 'usr_alice', Date.now() + 300000);
    env.DB.sqlite.prepare('INSERT INTO telegram_link_codes (code, user_id, expires_at) VALUES (?, ?, ?)')
      .run('EXPD2345', 'usr_bob', Date.now() - 10000);
    env.DB.sqlite.prepare('INSERT INTO telegram_chat_states (chat_id, action, draft_text, updated_at) VALUES (?, ?, ?, ?)')
      .run('770022', 'confirm_draft', 'PRIVATE_TELEGRAM_DRAFT_TEXT_441', aliceDay3Iso);

    // Request default overview (rangeDays = 14)
    const res = await call(env, 'GET', '/api/admin/overview', {
      headers: { Cookie: ownerCookie }
    });
    assert.equal(res.status, 200);
    const body = res.data;

    assert.equal(body.ok, true);
    assert.equal(typeof body.generatedAt, 'string');
    assert.ok(!Number.isNaN(Date.parse(body.generatedAt)));
    assert.equal(body.timezone, 'Asia/Tashkent');
    assert.equal(body.todayDate, todayDate);
    assert.equal(body.rangeDays, 14);

    // Verify all 24 summary KPIs
    assert.deepEqual(body.summary, {
      totalUsers: 3,
      activeUsersToday: 1, // Owner
      activeUsers7d: 2, // Owner + Alice
      activeUsers30d: 3, // Owner + Alice + Bob
      newUsersToday: 1, // Owner
      newUsers7d: 2, // Owner + Alice
      newUsers30d: 3, // Owner + Alice + Bob
      telegramLinkedUsers: 2, // Owner + Alice
      telegramNotificationsEnabledUsers: 1, // Only Owner (Alice has 0, Bob is unlinked)
      activeTimersCount: 1, // Only Owner is 'running' (Alice is 'paused')
      totalTasks: 6,
      completedTasks: 3,
      inProgressTasks: 1,
      todoTasks: 2,
      completionRate: 50, // 3/6 = 50%
      tasksToday: 2,
      completedToday: 1,
      totalFocusMinutes: 145, // 45 + 30 + 25 + 20 + 10 + 15
      focusMinutesToday: 75, // 45 + 30
      focusMinutes7d: 130, // 45 + 30 + 25 + 20 + 10 (excludes Bob's 15m from 20d ago)
      totalRoutines: 3,
      activeRoutines: 2,
      totalReflections: 3,
      averageMood: 4.3 // (5 + 4 + 4) / 3 = 4.333 -> 4.3
    });

    // Verify dailyUsage array (14 chronological entries ending on todayDate)
    assert.equal(body.dailyUsage.length, 14);
    assert.equal(body.dailyUsage[0].date, addDaysToDateKey(todayDate, -13));
    assert.equal(body.dailyUsage[13].date, todayDate);

    const todayBucket = body.dailyUsage.find((d) => d.date === todayDate);
    assert.deepEqual(todayBucket, {
      date: todayDate,
      activeUsers: 1,
      newUsers: 1,
      tasksTotal: 2,
      tasksCompleted: 1,
      completionRate: 50,
      focusMinutes: 75,
      reflectionsCount: 1,
      averageMood: 5
    });

    const day3Bucket = body.dailyUsage.find((d) => d.date === dayMinus3);
    assert.deepEqual(day3Bucket, {
      date: dayMinus3,
      activeUsers: 1,
      newUsers: 0,
      tasksTotal: 1,
      tasksCompleted: 1,
      completionRate: 100,
      focusMinutes: 20,
      reflectionsCount: 1,
      averageMood: 4
    });

    // Verify breakdowns
    assert.deepEqual(body.breakdowns.categories, [
      { category: 'work', total: 2, completed: 1, focusMinutes: 60 },
      { category: 'health', total: 1, completed: 1, focusMinutes: 20 },
      { category: 'learning', total: 1, completed: 1, focusMinutes: 25 },
      { category: 'personal', total: 1, completed: 0, focusMinutes: 10 },
      { category: 'admin', total: 1, completed: 0, focusMinutes: 30 }
    ]);

    assert.deepEqual(body.breakdowns.priorities, [
      { priority: 'high', total: 3, completed: 2 },
      { priority: 'medium', total: 2, completed: 0 },
      { priority: 'low', total: 1, completed: 1 }
    ]);

    assert.deepEqual(body.breakdowns.themes, { light: 2, dark: 1 });
    assert.deepEqual(body.breakdowns.timezones, [
      { timezone: 'Asia/Tashkent', users: 2 },
      { timezone: 'Europe/London', users: 1 }
    ]);
    assert.deepEqual(body.breakdowns.systemTables, {
      users: 3,
      userSettings: 2,
      tasks: 6,
      routines: 3,
      reflections: 3,
      activeTelegramLinkCodes: 1,
      telegramChatStates: 1
    });

    // Verify per-user directory sorting (lastActiveAt desc -> Owner, Alice, Bob) & full field contract
    assert.deepEqual(body.users.map((u) => u.id), ['usr_owner', 'usr_alice', 'usr_bob']);

    const uOwner = body.users[0];
    assert.deepEqual(uOwner, {
      id: 'usr_owner',
      name: 'Lazizxon Owner',
      email: 'ibrohimjonovlazizxon@gmail.com',
      avatarUrl: 'https://example.com/avatar.png',
      isAdmin: true,
      timezone: 'Asia/Tashkent',
      theme: 'dark',
      dailyGoalTasks: 8,
      dailyGoalMinutes: 180,
      createdAt: ownerTodayIso,
      updatedAt: ownerTodayIso,
      lastActiveAt: ownerTodayIso,
      lastActiveDate: todayDate,
      activeToday: true,
      active7d: true,
      telegramLinked: true,
      telegramUsername: 'lazizxon_tg',
      telegramNotificationsEnabled: true,
      morningReminderHour: 7,
      eveningReminderHour: 22,
      lastMorningSentDate: todayDate,
      lastEveningSentDate: dayMinus2,
      lastWeeklySentDate: dayMinus5,
      timerStatus: 'running',
      timerMode: 'deep',
      stats: {
        totalTasks: 3,
        completedTasks: 2,
        inProgressTasks: 1,
        todoTasks: 0,
        completionRate: 67, // Math.round(2/3 * 100)
        todayTasks: 2,
        todayCompleted: 1,
        last7dTasks: 3,
        last7dCompleted: 2,
        activeDays14d: 2, // todayDate + dayMinus2
        totalFocusMinutes: 100,
        todayFocusMinutes: 75,
        last7dFocusMinutes: 100,
        routinesCount: 2,
        activeRoutinesCount: 1,
        reflectionsCount: 2,
        averageMood: 4.5
      }
    });

    const uAlice = body.users[1];
    assert.equal(uAlice.isAdmin, false);
    assert.equal(uAlice.theme, 'light'); // fallback when no user_settings row
    assert.equal(uAlice.dailyGoalTasks, 5);
    assert.equal(uAlice.dailyGoalMinutes, 120);
    assert.equal(uAlice.activeToday, false);
    assert.equal(uAlice.active7d, true);
    assert.equal(uAlice.lastActiveAt, aliceDay3Iso);
    assert.equal(uAlice.lastActiveDate, dayMinus3);
    assert.equal(uAlice.telegramLinked, true);
    assert.equal(uAlice.telegramUsername, 'alice_uk');
    assert.equal(uAlice.telegramNotificationsEnabled, false);
    assert.equal(uAlice.timerStatus, 'paused');
    assert.equal(uAlice.timerMode, 'pomodoro');
    assert.equal(uAlice.stats.activeDays14d, 2); // dayMinus3 + dayMinus5

    const uBob = body.users[2];
    assert.equal(uBob.isAdmin, false);
    assert.equal(uBob.activeToday, false);
    assert.equal(uBob.active7d, false);
    assert.equal(uBob.telegramLinked, false);
    assert.equal(uBob.timerStatus, 'idle');
    assert.equal(uBob.timerMode, null);
    assert.equal(uBob.stats.activeDays14d, 0);
    assert.equal(uBob.stats.averageMood, null);

    // STRICT PRIVACY INVARIANT ASSERTIONS
    const serialized = JSON.stringify(body);
    const forbiddenStrings = [
      'PRIVATE_TITLE_SALARY_REVIEW_991',
      'PRIVATE_NOTE_BOARD_DECK_992',
      'PRIVATE_SUBTASK_993',
      'PRIVATE_COMPLETION_COMMENT_994',
      'PRIVATE_TITLE_SERVER_AUDIT_995',
      'PRIVATE_NOTE_SSH_ROTATION_996',
      'PRIVATE_TITLE_BOOK_NOTES_997',
      'PRIVATE_DONE_BOOK_998',
      'ALICE_SECRET_THERAPY_APPT_881',
      'ALICE_SECRET_MEDICAL_NOTES_882',
      'ALICE_SECRET_COMMENT_883',
      'ALICE_SECRET_TAX_FILING_884',
      'BOB_SECRET_CLIENT_PROPOSAL_771',
      'BOB_SECRET_PRICING_772',
      'PRIVATE_ROUTINE_MORNING_PRAYER_661',
      'PRIVATE_RTN_SUB_662',
      'PRIVATE_ROUTINE_EVENING_JOURNAL_663',
      'ALICE_PRIVATE_ROUTINE_664',
      'PRIVATE_INTENTION_TODAY_551',
      'PRIVATE_REFLECTION_TODAY_552',
      'PRIVATE_INTENTION_D2_553',
      'PRIVATE_REFLECTION_D2_554',
      'ALICE_PRIVATE_INTENTION_555',
      'ALICE_PRIVATE_REFLECTION_556',
      'PRIVATE_TELEGRAM_DRAFT_TEXT_441',
      '770011',
      '770022'
    ];
    for (const secret of forbiddenStrings) {
      assert.equal(
        serialized.includes(secret),
        false,
        `Privacy invariant violated — found "${secret}" in /api/admin/overview payload`
      );
    }

    // Verify ?days query clamping (7, 30, 0 -> 1, 999 -> 90, invalid -> 14)
    const r7 = await call(env, 'GET', '/api/admin/overview?days=7', { headers: { Cookie: ownerCookie } });
    assert.equal(r7.data.rangeDays, 7);
    assert.equal(r7.data.dailyUsage.length, 7);

    const r30 = await call(env, 'GET', '/api/admin/overview?days=30', { headers: { Cookie: ownerCookie } });
    assert.equal(r30.data.rangeDays, 30);
    assert.equal(r30.data.dailyUsage.length, 30);

    const rMin = await call(env, 'GET', '/api/admin/overview?days=0', { headers: { Cookie: ownerCookie } });
    assert.equal(rMin.data.rangeDays, 1);
    assert.equal(rMin.data.dailyUsage.length, 1);

    const rMax = await call(env, 'GET', '/api/admin/overview?days=999', { headers: { Cookie: ownerCookie } });
    assert.equal(rMax.data.rangeDays, 90);
    assert.equal(rMax.data.dailyUsage.length, 90);

    const rFallback = await call(env, 'GET', '/api/admin/overview?days=notanumber', { headers: { Cookie: ownerCookie } });
    assert.equal(rFallback.data.rangeDays, 14);
  });
});

describe('DELETE /api/admin/users/:userId owner protection & cascade deletion', () => {
  test('blocks deleting owner admin account (400 CANNOT_DELETE_ADMIN), 404s on unknown user, and cascade-deletes target user cleanly', async () => {
    const env = makeEnv();
    const ownerCookie = await seedUser(env, {
      id: 'usr_owner',
      email: 'ibrohimjonovlazizxon@gmail.com',
      name: 'Owner',
      telegramChatId: '88001'
    });
    await seedUser(env, {
      id: 'usr_target',
      email: 'target@example.com',
      name: 'Target Test Account',
      telegramChatId: '88002'
    });
    await seedUser(env, {
      id: 'usr_survivor',
      email: 'survivor@example.com',
      name: 'Survivor Account',
      telegramChatId: '88003'
    });

    const nowIso = new Date().toISOString();
    // Populate child tables for both usr_target and usr_survivor
    for (const [uid, chatId] of [['usr_target', '88002'], ['usr_survivor', '88003']]) {
      env.DB.sqlite.prepare(
        `INSERT INTO tasks (id, user_id, title, date, created_at) VALUES (?, ?, 'T', '2026-12-20', ?)`
      ).run(`task_${uid}`, uid, nowIso);
      env.DB.sqlite.prepare(
        `INSERT INTO routines (id, user_id, title, created_at) VALUES (?, ?, 'R', ?)`
      ).run(`rtn_${uid}`, uid, nowIso);
      env.DB.sqlite.prepare(
        `INSERT INTO reflections (user_id, date, mood, updated_at) VALUES (?, '2026-12-20', 4, ?)`
      ).run(uid, nowIso);
      env.DB.sqlite.prepare(
        `INSERT INTO telegram_link_codes (code, user_id, expires_at) VALUES (?, ?, ?)`
      ).run(`CODE_${uid.slice(-3).toUpperCase()}`, uid, Date.now() + 60000);
      env.DB.sqlite.prepare(
        `INSERT INTO telegram_chat_states (chat_id, action, draft_text, updated_at) VALUES (?, 'awaiting_task_title', 'd', ?)`
      ).run(chatId, nowIso);
    }

    // 1. Unknown user -> 404
    const missingRes = await call(env, 'DELETE', '/api/admin/users/usr_does_not_exist', {
      headers: { Cookie: ownerCookie }
    });
    assert.equal(missingRes.status, 404);
    assert.deepEqual(missingRes.data, { error: 'User not found', code: 'NOT_FOUND' });

    // 2. Owner admin cannot delete own account -> 400 CANNOT_DELETE_ADMIN
    const selfDelRes = await call(env, 'DELETE', '/api/admin/users/usr_owner', {
      headers: { Cookie: ownerCookie }
    });
    assert.equal(selfDelRes.status, 400);
    assert.deepEqual(selfDelRes.data, {
      error: 'Cannot delete the owner admin account',
      code: 'CANNOT_DELETE_ADMIN'
    });

    // 3. Cascade delete usr_target -> 200
    const delRes = await call(env, 'DELETE', '/api/admin/users/usr_target', {
      headers: { Cookie: ownerCookie }
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(delRes.data, { ok: true, deletedUserId: 'usr_target' });

    // Verify all 7 tables wiped for usr_target / chat 88002
    const countFor = (sql, arg) => env.DB.sqlite.prepare(sql).get(arg).c;
    assert.equal(countFor('SELECT COUNT(*) AS c FROM users WHERE id = ?', 'usr_target'), 0);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM user_settings WHERE user_id = ?', 'usr_target'), 0);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM tasks WHERE user_id = ?', 'usr_target'), 0);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM routines WHERE user_id = ?', 'usr_target'), 0);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM reflections WHERE user_id = ?', 'usr_target'), 0);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM telegram_link_codes WHERE user_id = ?', 'usr_target'), 0);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM telegram_chat_states WHERE chat_id = ?', '88002'), 0);

    // Verify usr_survivor and usr_owner remain 100% intact
    assert.equal(countFor('SELECT COUNT(*) AS c FROM users WHERE id = ?', 'usr_owner'), 1);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM users WHERE id = ?', 'usr_survivor'), 1);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM user_settings WHERE user_id = ?', 'usr_survivor'), 1);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM tasks WHERE user_id = ?', 'usr_survivor'), 1);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM routines WHERE user_id = ?', 'usr_survivor'), 1);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM reflections WHERE user_id = ?', 'usr_survivor'), 1);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM telegram_link_codes WHERE user_id = ?', 'usr_survivor'), 1);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM telegram_chat_states WHERE chat_id = ?', '88003'), 1);
  });
});

describe('POST /api/admin/telegram/broadcast audience targeting, HTML escaping & fault tolerance', () => {
  test('returns 503 when TELEGRAM_BOT_TOKEN is missing and 400 on invalid payloads', async () => {
    const envNoBot = makeEnv({ TELEGRAM_BOT_TOKEN: null });
    const ownerCookieNoBot = await seedUser(envNoBot, {
      id: 'usr_owner',
      email: 'ibrohimjonovlazizxon@gmail.com',
      name: 'Owner'
    });

    const noTokenRes = await call(envNoBot, 'POST', '/api/admin/telegram/broadcast', {
      headers: { Cookie: ownerCookieNoBot },
      body: { message: 'Hello users' }
    });
    assert.equal(noTokenRes.status, 503);
    assert.deepEqual(noTokenRes.data, {
      error: 'Telegram bot token is not configured',
      code: 'TELEGRAM_NOT_CONFIGURED'
    });

    const env = makeEnv({ TELEGRAM_BOT_TOKEN: '12345:BOT_TOK' });
    const ownerCookie = await seedUser(env, {
      id: 'usr_owner',
      email: 'ibrohimjonovlazizxon@gmail.com',
      name: 'Owner'
    });

    // Empty / whitespace message -> 400
    assert.equal(
      (await call(env, 'POST', '/api/admin/telegram/broadcast', {
        headers: { Cookie: ownerCookie },
        body: { message: '   ' }
      })).status,
      400
    );

    // > 1500 chars message -> 400
    assert.equal(
      (await call(env, 'POST', '/api/admin/telegram/broadcast', {
        headers: { Cookie: ownerCookie },
        body: { message: 'x'.repeat(1501) }
      })).status,
      400
    );

    // Invalid target -> 400
    assert.equal(
      (await call(env, 'POST', '/api/admin/telegram/broadcast', {
        headers: { Cookie: ownerCookie },
        body: { message: 'Valid', target: 'everyone_on_earth' }
      })).status,
      400
    );

    // target === 'single' without userId -> 400
    assert.equal(
      (await call(env, 'POST', '/api/admin/telegram/broadcast', {
        headers: { Cookie: ownerCookie },
        body: { message: 'Valid', target: 'single', userId: '   ' }
      })).status,
      400
    );
  });

  test('delivers announcements across notifications_enabled, all_linked, and single targets with partial-failure resilience', async () => {
    const env = makeEnv({ TELEGRAM_BOT_TOKEN: '999888:TEST_BROADCAST_BOT' });
    const ownerCookie = await seedUser(env, {
      id: 'usr_owner',
      email: 'ibrohimjonovlazizxon@gmail.com',
      name: 'Owner',
      telegramChatId: '5001',
      telegramNotificationsEnabled: 1
    });
    await seedUser(env, {
      id: 'usr_muted',
      email: 'muted@example.com',
      name: 'Muted Linked User',
      telegramChatId: '5002',
      telegramNotificationsEnabled: 0
    });
    await seedUser(env, {
      id: 'usr_unlinked',
      email: 'unlinked@example.com',
      name: 'Unlinked User',
      telegramChatId: null,
      telegramNotificationsEnabled: 1
    });

    const outbound = [];
    let failChatId = null;

    const restore = mockFetch(async (url, opts = {}) => {
      assert.match(String(url), /https:\/\/api\.telegram\.org\/bot999888:TEST_BROADCAST_BOT\/sendMessage/);
      const payload = JSON.parse(opts.body);
      outbound.push(payload);
      if (failChatId && String(payload.chat_id) === String(failChatId)) {
        return new Response(JSON.stringify({ ok: false, description: 'Forbidden: bot was blocked by the user' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: outbound.length } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    try {
      // 1. Default target ('notifications_enabled') via HTTP localhost -> falls back to https://workflow.myclass.uz web_app URL & escapes HTML
      const rDefault = await call(env, 'POST', '/api/admin/telegram/broadcast', {
        origin: 'http://127.0.0.1:8788',
        headers: { Cookie: ownerCookie },
        body: { message: '  New <v2.5> release & faster sync!  ' }
      });
      assert.equal(rDefault.status, 200);
      assert.deepEqual(rDefault.data, {
        ok: true,
        target: 'notifications_enabled',
        targeted: 1,
        sent: 1,
        failed: 0
      });
      assert.equal(outbound.length, 1);
      assert.equal(outbound[0].chat_id, '5001');
      assert.equal(outbound[0].parse_mode, 'HTML');
      assert.equal(
        outbound[0].text,
        '📢 <b>TaskFlow Announcement</b>\n\nNew &lt;v2.5&gt; release &amp; faster sync!'
      );
      assert.deepEqual(outbound[0].reply_markup, {
        inline_keyboard: [[{ text: '🌐 Open TaskFlow', web_app: { url: 'https://workflow.myclass.uz' } }]]
      });

      // 2. target: 'single' on muted linked user with custom HTTPS origin
      outbound.length = 0;
      const rSingle = await call(env, 'POST', '/api/admin/telegram/broadcast', {
        origin: 'https://staging.myclass.uz',
        headers: { Cookie: ownerCookie },
        body: { message: 'Direct ping', target: 'single', userId: 'usr_muted' }
      });
      assert.equal(rSingle.status, 200);
      assert.deepEqual(rSingle.data, {
        ok: true,
        target: 'single',
        targeted: 1,
        sent: 1,
        failed: 0
      });
      assert.equal(outbound.length, 1);
      assert.equal(outbound[0].chat_id, '5002');
      assert.equal(outbound[0].reply_markup.inline_keyboard[0][0].web_app.url, 'https://staging.myclass.uz');

      // 3. target: 'all_linked' with partial failure (chat 5002 blocked the bot) -> still delivers to 5001!
      outbound.length = 0;
      failChatId = '5002';
      const rAllLinked = await call(env, 'POST', '/api/admin/telegram/broadcast', {
        headers: { Cookie: ownerCookie },
        body: { message: 'Maintenance window tonight', target: 'all_linked' }
      });
      assert.equal(rAllLinked.status, 200);
      assert.deepEqual(rAllLinked.data, {
        ok: true,
        target: 'all_linked',
        targeted: 2,
        sent: 1,
        failed: 1
      });
      assert.equal(outbound.length, 2);
    } finally {
      restore();
    }
  });
});
