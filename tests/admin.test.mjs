/**
 * admin.test.mjs — Single-Owner Admin Authorization, Overview Analytics,
 * DAU Integrity, Expired Timer Handling, Cascade Delete & Paginated Broadcast Tests
 *
 * Run: node --test tests/admin.test.mjs
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ROOT,
  createSqliteD1,
  makeSessionCookie,
  mockFetch
} from './helpers/d1-mock.mjs';

const apiMod = await import(pathToFileURL(path.join(ROOT, 'functions/api/[[path]].js')).href);
const { handleApiRequest, isAdminUser } = apiMod;

const cronMod = await import(pathToFileURL(path.join(ROOT, 'cron-worker/src/index.js')).href);
const { runHourlyBriefings } = cronMod;

assert.equal(typeof handleApiRequest, 'function');
assert.equal(typeof isAdminUser, 'function');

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
  lastActiveAt = null,
  settings = { dailyGoalTasks: 5, dailyGoalMinutes: 120, theme: 'light', updatedAt: createdAt }
}) {
  await env.DB.prepare(
    `INSERT INTO users (
      id, google_sub, email, name, avatar_url, timezone,
      telegram_chat_id, telegram_username, telegram_notifications_enabled,
      morning_reminder_hour, evening_reminder_hour,
      last_morning_sent_date, last_evening_sent_date, last_weekly_sent_date,
      active_timer_json, session_version, last_active_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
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
    lastActiveAt,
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

  return makeSessionCookie(env, id, 0);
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
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function addDaysToDateKey(dateStr, delta) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta, 12, 0, 0));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function tashkentNoonIso(dateKey) {
  return `${dateKey}T07:00:00.000Z`;
}

describe('Single-owner Admin authorization rule (ibrohimjonovlazizxon@gmail.com ONLY)', () => {
  test('isAdminUser grants access exclusively to ibrohimjonovlazizxon@gmail.com and ignores env.ADMIN_EMAILS', () => {
    const fakeEnvWithList = { ADMIN_EMAILS: 'alice@example.com, cofounder@gmail.com' };
    assert.equal(isAdminUser({ email: 'ibrohimjonovlazizxon@gmail.com' }), true);
    assert.equal(isAdminUser({ email: '  IbrohimjonovLazizxon@Gmail.COM ' }, fakeEnvWithList), true);
    assert.equal(isAdminUser({ email: 'alice@example.com' }, fakeEnvWithList), false);
    assert.equal(isAdminUser({ email: 'ibrohimjonovlazizxon@gmail.com.evil.tld' }), false);
    assert.equal(isAdminUser(null), false);
  });

  test('All /api/admin/* routes enforce 401 unauthenticated, 405 wrong method, and 403 non-admin', async () => {
    const env = makeEnv({ TELEGRAM_BOT_TOKEN: 'test_bot_tok', ADMIN_EMAILS: 'nonadmin@example.com' });
    const ownerCookie = await seedUser(env, { id: 'usr_owner', email: 'ibrohimjonovlazizxon@gmail.com', name: 'Owner' });
    const nonAdminCookie = await seedUser(env, { id: 'usr_regular', email: 'nonadmin@example.com', name: 'Regular' });

    assert.equal((await call(env, 'GET', '/api/admin/overview')).status, 401);
    assert.equal((await call(env, 'DELETE', '/api/admin/users/usr_regular')).status, 401);
    assert.equal((await call(env, 'POST', '/api/admin/telegram/broadcast', { body: { message: 'Hi' } })).status, 401);

    assert.equal((await call(env, 'POST', '/api/admin/overview', { headers: { Cookie: ownerCookie } })).status, 405);
    assert.equal((await call(env, 'GET', '/api/admin/users/usr_regular', { headers: { Cookie: ownerCookie } })).status, 405);
    assert.equal((await call(env, 'GET', '/api/admin/telegram/broadcast', { headers: { Cookie: ownerCookie } })).status, 405);

    assert.equal((await call(env, 'GET', '/api/admin/overview', { headers: { Cookie: nonAdminCookie } })).status, 403);
    assert.equal((await call(env, 'DELETE', '/api/admin/users/usr_owner', { headers: { Cookie: nonAdminCookie } })).status, 403);
    assert.equal((await call(env, 'POST', '/api/admin/telegram/broadcast', { headers: { Cookie: nonAdminCookie }, body: { message: 'No' } })).status, 403);
  });
});

describe('GET /api/admin/overview analytics accuracy, DAU integrity, expired timer & privacy invariant', () => {
  test('computes exact summary, dailyUsage, breakdowns, and leaks zero private prose', async () => {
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
      lastActiveAt: ownerTodayIso,
      settings: { dailyGoalTasks: 8, dailyGoalMinutes: 180, theme: 'dark', updatedAt: ownerTodayIso }
    });

    // Alice has updated_at touched today (simulating cron touch), but real last_active_at 3 days ago!
    await seedUser(env, {
      id: 'usr_alice',
      email: 'alice@example.com',
      name: 'Alice Karimova',
      timezone: 'Europe/London',
      telegramChatId: '770022',
      telegramUsername: 'alice_uk',
      telegramNotificationsEnabled: 0,
      activeTimer: {
        mode: 'pomodoro',
        status: 'running',
        durationSeconds: 1500,
        startedAtMs: Date.now() - 3600 * 1000, // Expired 35m ago -> must count as 'completed', NOT running!
        elapsedBeforePauseSeconds: 0
      },
      createdAt: aliceDay5Iso,
      updatedAt: ownerTodayIso,
      lastActiveAt: aliceDay3Iso,
      settings: null
    });

    await seedUser(env, {
      id: 'usr_bob',
      email: 'bob@example.com',
      name: 'Bob Rustamov',
      timezone: 'Asia/Tashkent',
      telegramChatId: null,
      telegramNotificationsEnabled: 1,
      createdAt: bobDay20Iso,
      updatedAt: ownerTodayIso,
      lastActiveAt: bobDay20Iso,
      settings: { dailyGoalTasks: 4, dailyGoalMinutes: 90, theme: 'light', updatedAt: bobDay20Iso }
    });

    const insertTask = env.DB.sqlite.prepare(
      `INSERT INTO tasks (
        id, user_id, title, notes, date, time_block, scheduled_time,
        estimated_minutes, actual_minutes, priority, category, status,
        subtasks_json, routine_id, completion_comment, sort_order, created_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, 'morning', '', 30, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)`
    );
    insertTask.run('t_own_1', 'usr_owner', 'PRIVATE_TITLE_SALARY_REVIEW_991', 'PRIVATE_NOTE_BOARD_DECK_992', todayDate, 45, 'high', 'work', 'done', JSON.stringify([{ id: 's1', title: 'PRIVATE_SUBTASK_993', done: true }]), 'PRIVATE_COMPLETION_COMMENT_994', ownerTodayIso, ownerTodayIso);
    insertTask.run('t_own_2', 'usr_owner', 'PRIVATE_TITLE_SERVER_AUDIT_995', 'PRIVATE_NOTE_SSH_ROTATION_996', todayDate, 30, 'medium', 'admin', 'in_progress', '[]', '', ownerTodayIso, null);
    insertTask.run('t_own_3', 'usr_owner', 'PRIVATE_TITLE_BOOK_NOTES_997', '', dayMinus2, 25, 'high', 'learning', 'done', '[]', 'PRIVATE_DONE_BOOK_998', ownerDay2Iso, ownerDay2Iso);
    insertTask.run('t_ali_1', 'usr_alice', 'ALICE_SECRET_THERAPY_APPT_881', 'ALICE_SECRET_MEDICAL_NOTES_882', dayMinus3, 20, 'low', 'health', 'done', '[]', 'ALICE_SECRET_COMMENT_883', aliceDay3Iso, aliceDay3Iso);
    insertTask.run('t_ali_2', 'usr_alice', 'ALICE_SECRET_TAX_FILING_884', '', dayMinus5, 10, 'high', 'personal', 'todo', '[]', '', aliceDay5Iso, null);
    insertTask.run('t_bob_1', 'usr_bob', 'BOB_SECRET_CLIENT_PROPOSAL_771', 'BOB_SECRET_PRICING_772', dayMinus20, 15, 'medium', 'work', 'todo', '[]', '', bobDay20Iso, null);

    const insertRoutine = env.DB.sqlite.prepare(
      `INSERT INTO routines (id, user_id, title, category, priority, time_block, estimated_minutes, schedule, active, subtasks_json, created_at)
       VALUES (?, ?, ?, 'work', 'medium', 'morning', 30, 'daily', ?, ?, ?)`
    );
    insertRoutine.run('r_own_1', 'usr_owner', 'PRIVATE_ROUTINE_MORNING_PRAYER_661', 1, '["PRIVATE_RTN_SUB_662"]', ownerTodayIso);
    insertRoutine.run('r_own_2', 'usr_owner', 'PRIVATE_ROUTINE_EVENING_JOURNAL_663', 0, '[]', ownerDay2Iso);
    insertRoutine.run('r_ali_1', 'usr_alice', 'ALICE_PRIVATE_ROUTINE_664', 1, '[]', aliceDay5Iso);

    const insertReflection = env.DB.sqlite.prepare(
      `INSERT INTO reflections (user_id, date, mood, intention, reflection, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    insertReflection.run('usr_owner', todayDate, 5, 'PRIVATE_INTENTION_TODAY_551', 'PRIVATE_REFLECTION_TODAY_552', ownerTodayIso);
    insertReflection.run('usr_owner', dayMinus2, 4, 'PRIVATE_INTENTION_D2_553', 'PRIVATE_REFLECTION_D2_554', ownerDay2Iso);
    insertReflection.run('usr_alice', dayMinus3, 4, 'ALICE_PRIVATE_INTENTION_555', 'ALICE_PRIVATE_REFLECTION_556', aliceDay3Iso);

    env.DB.sqlite.prepare('INSERT INTO telegram_link_codes (code, user_id, expires_at) VALUES (?, ?, ?)').run('ACTV2345', 'usr_alice', Date.now() + 300000);
    env.DB.sqlite.prepare('INSERT INTO telegram_link_codes (code, user_id, expires_at) VALUES (?, ?, ?)').run('EXPD2345', 'usr_bob', Date.now() - 10000);
    env.DB.sqlite.prepare('INSERT INTO telegram_chat_states (chat_id, action, draft_text, updated_at) VALUES (?, ?, ?, ?)').run('770022', 'confirm_draft', 'PRIVATE_TELEGRAM_DRAFT_TEXT_441', aliceDay3Iso);

    const res = await call(env, 'GET', '/api/admin/overview', { headers: { Cookie: ownerCookie } });
    assert.equal(res.status, 200);
    const body = res.data;

    // Users.updated_at MUST NOT inflate activeUsersToday (only Owner is active today!)
    assert.equal(body.summary.activeUsersToday, 1);
    assert.equal(body.summary.activeUsers7d, 2);
    assert.equal(body.summary.activeUsers30d, 3);
    assert.equal(body.summary.activeTimersCount, 1); // Alice's expired countdown is NOT counted as running
    assert.equal(body.summary.totalTasks, 6);
    assert.equal(body.summary.completedTasks, 3);
    assert.equal(body.summary.completionRate, 50);
    assert.equal(body.summary.totalFocusMinutes, 145);
    assert.equal(body.summary.averageMood, 4.3);

    const uAlice = body.users.find((u) => u.id === 'usr_alice');
    assert.equal(uAlice.activeToday, false);
    assert.equal(uAlice.timerStatus, 'completed');
    assert.equal(uAlice.lastActiveDate, dayMinus3);

    const uBob = body.users.find((u) => u.id === 'usr_bob');
    assert.equal(uBob.activeToday, false);
    assert.equal(uBob.active7d, false);

    // Privacy invariant check
    const serialized = JSON.stringify(body);
    for (const secret of [
      'PRIVATE_TITLE_SALARY_REVIEW_991',
      'PRIVATE_NOTE_BOARD_DECK_992',
      'PRIVATE_SUBTASK_993',
      'PRIVATE_COMPLETION_COMMENT_994',
      'ALICE_SECRET_THERAPY_APPT_881',
      'ALICE_SECRET_MEDICAL_NOTES_882',
      'BOB_SECRET_CLIENT_PROPOSAL_771',
      'PRIVATE_ROUTINE_MORNING_PRAYER_661',
      'PRIVATE_INTENTION_TODAY_551',
      'PRIVATE_REFLECTION_TODAY_552',
      'PRIVATE_TELEGRAM_DRAFT_TEXT_441',
      '770011',
      '770022'
    ]) {
      assert.equal(serialized.includes(secret), false, `Found secret in admin overview: ${secret}`);
    }

    // Days clamping
    assert.equal((await call(env, 'GET', '/api/admin/overview?days=7', { headers: { Cookie: ownerCookie } })).data.rangeDays, 7);
    assert.equal((await call(env, 'GET', '/api/admin/overview?days=0', { headers: { Cookie: ownerCookie } })).data.rangeDays, 1);
    assert.equal((await call(env, 'GET', '/api/admin/overview?days=999', { headers: { Cookie: ownerCookie } })).data.rangeDays, 90);
    assert.equal((await call(env, 'GET', '/api/admin/overview?days=bad', { headers: { Cookie: ownerCookie } })).data.rangeDays, 14);
  });

  test('running cron briefings does NOT inflate Admin DAU', async () => {
    const env = makeEnv({ TELEGRAM_BOT_TOKEN: 'bot_tok_dau' });
    const oldIso = '2026-10-01T07:00:00.000Z';
    const ownerCookie = await seedUser(env, {
      id: 'usr_owner',
      email: 'ibrohimjonovlazizxon@gmail.com',
      name: 'Owner',
      createdAt: oldIso,
      updatedAt: oldIso,
      lastActiveAt: oldIso,
      settings: { theme: 'light', updatedAt: oldIso }
    });
    await seedUser(env, {
      id: 'usr_dormant',
      email: 'dormant@example.com',
      name: 'Dormant',
      telegramChatId: '991100',
      telegramNotificationsEnabled: 1,
      createdAt: oldIso,
      updatedAt: oldIso,
      lastActiveAt: oldIso,
      settings: { theme: 'light', updatedAt: oldIso }
    });

    const restore = mockFetch(async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    try {
      await runHourlyBriefings(env, new Date('2026-11-25T03:05:00Z')); // 08:05 Asia/Tashkent -> sends morning briefing
      const ov = await call(env, 'GET', '/api/admin/overview', { headers: { Cookie: ownerCookie } });
      assert.equal(ov.data.summary.activeUsersToday, 0);
      assert.equal(ov.data.users.find((u) => u.id === 'usr_dormant').activeToday, false);
    } finally {
      restore();
    }
  });
});

describe('DELETE /api/admin/users/:userId owner protection & cascade deletion', () => {
  test('blocks owner deletion (400), 404s unknown user, and cascades target cleanly', async () => {
    const env = makeEnv();
    const ownerCookie = await seedUser(env, { id: 'usr_owner', email: 'ibrohimjonovlazizxon@gmail.com', name: 'Owner', telegramChatId: '88001' });
    await seedUser(env, { id: 'usr_target', email: 'target@example.com', name: 'Target', telegramChatId: '88002' });
    await seedUser(env, { id: 'usr_survivor', email: 'survivor@example.com', name: 'Survivor', telegramChatId: '88003' });

    const nowIso = new Date().toISOString();
    for (const [uid, chatId] of [['usr_target', '88002'], ['usr_survivor', '88003']]) {
      env.DB.sqlite.prepare(`INSERT INTO tasks (id, user_id, title, date, created_at) VALUES (?, ?, 'T', '2026-12-20', ?)`).run(`task_${uid}`, uid, nowIso);
      env.DB.sqlite.prepare(`INSERT INTO routines (id, user_id, title, created_at) VALUES (?, ?, 'R', ?)`).run(`rtn_${uid}`, uid, nowIso);
      env.DB.sqlite.prepare(`INSERT INTO reflections (user_id, date, mood, updated_at) VALUES (?, '2026-12-20', 4, ?)`).run(uid, nowIso);
      env.DB.sqlite.prepare(`INSERT INTO telegram_link_codes (code, user_id, expires_at) VALUES (?, ?, ?)`).run(`CODE_${uid.slice(-3).toUpperCase()}`, uid, Date.now() + 60000);
      env.DB.sqlite.prepare(`INSERT INTO telegram_chat_states (chat_id, action, draft_text, updated_at) VALUES (?, 'awaiting_task_title', 'd', ?)`).run(chatId, nowIso);
    }

    assert.equal((await call(env, 'DELETE', '/api/admin/users/usr_missing', { headers: { Cookie: ownerCookie } })).status, 404);
    assert.equal((await call(env, 'DELETE', '/api/admin/users/usr_owner', { headers: { Cookie: ownerCookie } })).status, 400);

    const delRes = await call(env, 'DELETE', '/api/admin/users/usr_target', { headers: { Cookie: ownerCookie } });
    assert.equal(delRes.status, 200);
    assert.deepEqual(delRes.data, { ok: true, deletedUserId: 'usr_target' });

    const countFor = (sql, arg) => env.DB.sqlite.prepare(sql).get(arg).c;
    assert.equal(countFor('SELECT COUNT(*) AS c FROM users WHERE id = ?', 'usr_target'), 0);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM tasks WHERE user_id = ?', 'usr_target'), 0);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM telegram_chat_states WHERE chat_id = ?', '88002'), 0);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM users WHERE id = ?', 'usr_survivor'), 1);
    assert.equal(countFor('SELECT COUNT(*) AS c FROM tasks WHERE user_id = ?', 'usr_survivor'), 1);
  });
});

describe('POST /api/admin/telegram/broadcast pagination, auto-mute & canonical APP_URL', () => {
  test('returns 503 when bot token missing and 400 on invalid payloads', async () => {
    const envNoBot = makeEnv({ TELEGRAM_BOT_TOKEN: null });
    const ownerNoBot = await seedUser(envNoBot, { id: 'usr_owner', email: 'ibrohimjonovlazizxon@gmail.com', name: 'Owner' });
    assert.equal((await call(envNoBot, 'POST', '/api/admin/telegram/broadcast', { headers: { Cookie: ownerNoBot }, body: { message: 'Hi' } })).status, 503);

    const env = makeEnv({ TELEGRAM_BOT_TOKEN: '12345:BOT_TOK' });
    const owner = await seedUser(env, { id: 'usr_owner', email: 'ibrohimjonovlazizxon@gmail.com', name: 'Owner' });
    assert.equal((await call(env, 'POST', '/api/admin/telegram/broadcast', { headers: { Cookie: owner }, body: { message: '   ' } })).status, 400);
    assert.equal((await call(env, 'POST', '/api/admin/telegram/broadcast', { headers: { Cookie: owner }, body: { message: 'x'.repeat(1501) } })).status, 400);
    assert.equal((await call(env, 'POST', '/api/admin/telegram/broadcast', { headers: { Cookie: owner }, body: { message: 'Valid', target: 'bad' } })).status, 400);
    assert.equal((await call(env, 'POST', '/api/admin/telegram/broadcast', { headers: { Cookie: owner }, body: { message: 'Valid', target: 'single', userId: '' } })).status, 400);
  });

  test('paginates recipients, escapes HTML, uses APP_URL instead of .pages.dev, and auto-mutes 403 blocked users', async () => {
    const env = makeEnv({
      TELEGRAM_BOT_TOKEN: '999888:TEST_BROADCAST_BOT',
      APP_URL: 'https://workflow.myclass.uz'
    });
    const ownerCookie = await seedUser(env, {
      id: 'usr_owner',
      email: 'ibrohimjonovlazizxon@gmail.com',
      name: 'Owner',
      telegramChatId: '5001',
      telegramNotificationsEnabled: 1,
      createdAt: '2026-11-01T00:00:00.000Z'
    });
    await seedUser(env, {
      id: 'usr_muted',
      email: 'muted@example.com',
      name: 'Muted Linked User',
      telegramChatId: '5002',
      telegramNotificationsEnabled: 0,
      createdAt: '2026-11-02T00:00:00.000Z'
    });

    const outbound = [];
    let failChatId = null;
    const restore = mockFetch(async (_url, opts = {}) => {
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
      // Request from a .pages.dev preview origin -> APP_URL overrides button URL!
      const rDefault = await call(env, 'POST', '/api/admin/telegram/broadcast', {
        origin: 'https://abc123.taskflow-workflow.pages.dev',
        headers: { Cookie: ownerCookie },
        body: { message: '  New <v2.5> release & faster sync!  ' }
      });
      assert.equal(rDefault.status, 200);
      assert.deepEqual(rDefault.data, {
        ok: true,
        target: 'notifications_enabled',
        totalMatching: 1,
        targeted: 1,
        sent: 1,
        failed: 0,
        disabledBlocked: 0,
        hasMore: false,
        nextOffset: null
      });
      assert.equal(outbound[0].text, '📢 <b>TaskFlow Announcement</b>\n\nNew &lt;v2.5&gt; release &amp; faster sync!');
      assert.equal(outbound[0].reply_markup.inline_keyboard[0][0].web_app.url, 'https://workflow.myclass.uz');

      // Paginated all_linked: page 1 (limit 1, offset 0)
      outbound.length = 0;
      const p1 = await call(env, 'POST', '/api/admin/telegram/broadcast', {
        headers: { Cookie: ownerCookie },
        body: { message: 'Page test', target: 'all_linked', limit: 1, offset: 0 }
      });
      assert.equal(p1.status, 200);
      assert.deepEqual(p1.data, {
        ok: true,
        target: 'all_linked',
        totalMatching: 2,
        targeted: 1,
        sent: 1,
        failed: 0,
        disabledBlocked: 0,
        hasMore: true,
        nextOffset: 1
      });
      assert.equal(outbound[0].chat_id, '5001');

      // Page 2 (limit 1, offset 1) with blocked 403 -> auto-mutes user & sets disabledBlocked=1
      outbound.length = 0;
      failChatId = '5002';
      env.DB.sqlite.prepare('UPDATE users SET telegram_notifications_enabled = 1 WHERE id = ?').run('usr_muted');
      const p2 = await call(env, 'POST', '/api/admin/telegram/broadcast', {
        headers: { Cookie: ownerCookie },
        body: { message: 'Page test', target: 'all_linked', limit: 1, offset: 1 }
      });
      assert.equal(p2.status, 200);
      assert.deepEqual(p2.data, {
        ok: true,
        target: 'all_linked',
        totalMatching: 2,
        targeted: 1,
        sent: 0,
        failed: 1,
        disabledBlocked: 1,
        hasMore: false,
        nextOffset: null
      });
      assert.equal(env.DB.sqlite.prepare('SELECT telegram_notifications_enabled FROM users WHERE id = ?').get('usr_muted').telegram_notifications_enabled, 0);
    } finally {
      restore();
    }
  });
});
