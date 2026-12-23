import {
  ADMIN_CATEGORY_ORDER,
  ADMIN_PRIORITY_ORDER,
  DEFAULT_TIMEZONE,
  VALID_CATEGORIES,
  VALID_PRIORITIES,
  VALID_TIMER_MODES,
  VALID_TIMER_STATUSES,
  addDaysToDateKey,
  clampInt,
  computeTimerEndsAtMs,
  errorResponse,
  escapeHtml,
  getDateKeyInTimezone,
  isValidDateKey,
  isValidTimeZone,
  jsonResponse,
  logStructured,
  resolveTelegramAppUrl,
  safeJsonParse,
  sendTelegramMessage
} from '../shared.js';
import { formatUser, isAdminUser } from './auth.js';
import { bodyErrorResponse, readJsonBody } from './crypto.js';
import { formatSettings } from './workspace.js';

const VALID_ADMIN_BROADCAST_TARGETS = new Set(['notifications_enabled', 'all_linked', 'single']);
const MAX_BROADCAST_BATCH = 40;

function createDateKeyFormatter(timeZone) {
  const safeTz = isValidTimeZone(timeZone) ? timeZone.trim() : DEFAULT_TIMEZONE;
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  return function toDateKey(value) {
    if (!value) return null;
    if (typeof value === 'string' && isValidDateKey(value)) {
      return value;
    }
    const dt = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(dt.getTime())) return null;
    const parts = {};
    for (const part of formatter.formatToParts(dt)) {
      if (part.type !== 'literal') {
        parts[part.type] = part.value;
      }
    }
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
}

function roundAverageMood(sum, count) {
  if (!count || count <= 0) return null;
  return Math.round((sum / count) * 10) / 10;
}

function parseTimestampMs(isoStr) {
  if (typeof isoStr !== 'string' || !isoStr) return 0;
  const ms = Date.parse(isoStr);
  return Number.isFinite(ms) ? ms : 0;
}

function clampIsoToNow(isoStr, nowMs, generatedAt) {
  if (typeof isoStr !== 'string' || !isoStr) return null;
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return null;
  return ms > nowMs ? generatedAt : isoStr;
}

function resolveEffectiveTimerState(rawTimerJson, nowMs) {
  const parsedTimer = safeJsonParse(rawTimerJson, null);
  if (!parsedTimer || typeof parsedTimer !== 'object') {
    return { timerStatus: 'idle', timerMode: null, isRunning: false };
  }
  let timerStatus = VALID_TIMER_STATUSES.has(parsedTimer.status) ? parsedTimer.status : 'idle';
  const timerMode = VALID_TIMER_MODES.has(parsedTimer.mode) ? parsedTimer.mode : 'pomodoro';

  // Mark expired countdown timers as completed so stale D1 state never inflates activeTimersCount
  const endsAtMs = computeTimerEndsAtMs(parsedTimer);
  if (timerStatus === 'running' && endsAtMs !== null && endsAtMs <= nowMs) {
    timerStatus = 'completed';
  }
  return {
    timerStatus,
    timerMode,
    isRunning: timerStatus === 'running'
  };
}

/**
 * Privacy-safe, SQL-aggregated platform overview for the single owner admin.
 * Never selects private prose columns (tasks.title, notes, completion_comment,
 * routines.title, reflections.intention/reflection, telegram_chat_states.draft_text)
 * and never counts users.updated_at (which cron jobs touch) as user activity.
 */
export async function handleAdminOverview(request, session, env) {
  const url = new URL(request.url);
  const rawDays = url.searchParams.get('days');
  const rangeDays = rawDays === null || rawDays.trim() === ''
    ? 14
    : clampInt(rawDays, 1, 90, 14);

  const now = new Date();
  const nowMs = now.getTime();
  const generatedAt = now.toISOString();
  const timezone = isValidTimeZone(session.userRow?.timezone)
    ? session.userRow.timezone.trim()
    : DEFAULT_TIMEZONE;
  const toAdminDateKey = createDateKeyFormatter(timezone);
  const todayDate = getDateKeyInTimezone(timezone, now);
  const startRange = addDaysToDateKey(todayDate, -(rangeDays - 1));
  const start7d = addDaysToDateKey(todayDate, -6);
  const start14d = addDaysToDateKey(todayDate, -13);
  const start30d = addDaysToDateKey(todayDate, -29);
  const earliestWindowDate = startRange < start30d ? startRange : start30d;
  // Widen SQL date range slightly by ±1 day to cover all user timezones cleanly
  const queryStartDate = addDaysToDateKey(earliestWindowDate, -1);
  const queryEndDate = addDaysToDateKey(todayDate, 1);

  const [
    usersRes,
    settingsRes,
    taskSummaryRes,
    taskByUserRes,
    taskDailyRes,
    categoryRes,
    priorityRes,
    routineByUserRes,
    reflectionSummaryRes,
    reflectionByUserRes,
    reflectionDailyRes,
    activeActivityRes,
    activeLinkCodesRes,
    chatStatesRes
  ] = await env.DB.batch([
    env.DB.prepare(
      `SELECT id, email, name, avatar_url, timezone,
              telegram_chat_id, telegram_username, telegram_notifications_enabled,
              morning_reminder_hour, evening_reminder_hour,
              last_morning_sent_date, last_evening_sent_date, last_weekly_sent_date,
              active_timer_json, last_active_at, created_at, updated_at
       FROM users`
    ),
    env.DB.prepare(
      `SELECT user_id, daily_goal_tasks, daily_goal_minutes, theme, updated_at
       FROM user_settings`
    ),
    env.DB.prepare(
      `SELECT
         COUNT(*) AS total_tasks,
         SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS completed_tasks,
         SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress_tasks,
         SUM(CASE WHEN status NOT IN ('done', 'in_progress') THEN 1 ELSE 0 END) AS todo_tasks,
         SUM(CASE WHEN date = ? THEN 1 ELSE 0 END) AS tasks_today,
         SUM(CASE WHEN date = ? AND status = 'done' THEN 1 ELSE 0 END) AS completed_today,
         SUM(COALESCE(MAX(0, actual_minutes), 0)) AS total_focus,
         SUM(CASE WHEN date = ? THEN COALESCE(MAX(0, actual_minutes), 0) ELSE 0 END) AS focus_today,
         SUM(CASE WHEN date >= ? AND date <= ? THEN COALESCE(MAX(0, actual_minutes), 0) ELSE 0 END) AS focus_7d
       FROM tasks`
    ).bind(todayDate, todayDate, todayDate, start7d, todayDate),
    env.DB.prepare(
      `SELECT
         user_id,
         COUNT(*) AS total_tasks,
         SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS completed_tasks,
         SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress_tasks,
         SUM(CASE WHEN status NOT IN ('done', 'in_progress') THEN 1 ELSE 0 END) AS todo_tasks,
         SUM(COALESCE(MAX(0, actual_minutes), 0)) AS total_focus,
         SUM(CASE WHEN date >= ? AND date <= ? THEN 1 ELSE 0 END) AS last7d_tasks,
         SUM(CASE WHEN date >= ? AND date <= ? AND status = 'done' THEN 1 ELSE 0 END) AS last7d_completed,
         SUM(CASE WHEN date >= ? AND date <= ? THEN COALESCE(MAX(0, actual_minutes), 0) ELSE 0 END) AS last7d_focus,
         MAX(CASE WHEN created_at <= ? THEN created_at ELSE NULL END) AS max_created_at,
         MAX(CASE WHEN completed_at IS NOT NULL AND completed_at <= ? THEN completed_at ELSE NULL END) AS max_completed_at
       FROM tasks
       GROUP BY user_id`
    ).bind(start7d, todayDate, start7d, todayDate, start7d, todayDate, generatedAt, generatedAt),
    env.DB.prepare(
      `SELECT
         date,
         COUNT(*) AS total_tasks,
         SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS completed_tasks,
         SUM(COALESCE(MAX(0, actual_minutes), 0)) AS focus_minutes
       FROM tasks
       WHERE date >= ? AND date <= ?
       GROUP BY date`
    ).bind(startRange, todayDate),
    env.DB.prepare(
      `SELECT
         category,
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS completed,
         SUM(COALESCE(MAX(0, actual_minutes), 0)) AS focus_minutes
       FROM tasks
       GROUP BY category`
    ),
    env.DB.prepare(
      `SELECT
         priority,
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS completed
       FROM tasks
       GROUP BY priority`
    ),
    env.DB.prepare(
      `SELECT
         user_id,
         COUNT(*) AS total_routines,
         SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) AS active_routines
       FROM routines
       GROUP BY user_id`
    ),
    env.DB.prepare(
      `SELECT
         COUNT(*) AS total_reflections,
         SUM(CASE WHEN mood >= 1 AND mood <= 5 THEN mood ELSE 0 END) AS mood_sum,
         SUM(CASE WHEN mood >= 1 AND mood <= 5 THEN 1 ELSE 0 END) AS mood_count
       FROM reflections`
    ),
    env.DB.prepare(
      `SELECT
         user_id,
         COUNT(*) AS reflections_count,
         SUM(CASE WHEN mood >= 1 AND mood <= 5 THEN mood ELSE 0 END) AS mood_sum,
         SUM(CASE WHEN mood >= 1 AND mood <= 5 THEN 1 ELSE 0 END) AS mood_count,
         MAX(CASE WHEN updated_at <= ? THEN updated_at ELSE NULL END) AS max_updated_at
       FROM reflections
       GROUP BY user_id`
    ).bind(generatedAt),
    env.DB.prepare(
      `SELECT
         date,
         COUNT(*) AS reflections_count,
         SUM(CASE WHEN mood >= 1 AND mood <= 5 THEN mood ELSE 0 END) AS mood_sum,
         SUM(CASE WHEN mood >= 1 AND mood <= 5 THEN 1 ELSE 0 END) AS mood_count
       FROM reflections
       WHERE date >= ? AND date <= ?
       GROUP BY date`
    ).bind(startRange, todayDate),
    // Distinct (user_id, date) activity rows within the bounded window only (NO prose columns)
    env.DB.prepare(
      `SELECT user_id, date,
              COUNT(*) AS day_tasks,
              SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS day_done,
              SUM(COALESCE(MAX(0, actual_minutes), 0)) AS day_focus
       FROM tasks
       WHERE date >= ? AND date <= ?
       GROUP BY user_id, date
       UNION ALL
       SELECT user_id, date, 0 AS day_tasks, 0 AS day_done, 0 AS day_focus
       FROM reflections
       WHERE date >= ? AND date <= ?
       GROUP BY user_id, date`
    ).bind(queryStartDate, queryEndDate, queryStartDate, queryEndDate),
    env.DB.prepare('SELECT COUNT(*) AS count FROM telegram_link_codes WHERE expires_at > ?').bind(nowMs),
    env.DB.prepare('SELECT COUNT(*) AS count FROM telegram_chat_states')
  ]);

  const usersRows = usersRes?.results || [];
  const settingsRows = settingsRes?.results || [];
  const taskSum = taskSummaryRes?.results?.[0] || {};
  const refSum = reflectionSummaryRes?.results?.[0] || {};
  const activeTelegramLinkCodes = Number(activeLinkCodesRes?.results?.[0]?.count) || 0;
  const telegramChatStates = Number(chatStatesRes?.results?.[0]?.count) || 0;

  const settingsByUser = new Map();
  for (const row of settingsRows) {
    if (row?.user_id) settingsByUser.set(row.user_id, row);
  }
  const taskByUser = new Map();
  for (const row of taskByUserRes?.results || []) {
    if (row?.user_id) taskByUser.set(row.user_id, row);
  }
  const routineByUser = new Map();
  let totalRoutines = 0;
  let activeRoutines = 0;
  for (const row of routineByUserRes?.results || []) {
    if (row?.user_id) routineByUser.set(row.user_id, row);
    totalRoutines += Number(row.total_routines) || 0;
    activeRoutines += Number(row.active_routines) || 0;
  }
  const reflectionByUser = new Map();
  for (const row of reflectionByUserRes?.results || []) {
    if (row?.user_id) reflectionByUser.set(row.user_id, row);
  }

  // Build dailyUsage buckets
  const dailyBuckets = new Map();
  const dailyDates = [];
  for (let offset = -(rangeDays - 1); offset <= 0; offset += 1) {
    const d = addDaysToDateKey(todayDate, offset);
    dailyDates.push(d);
    dailyBuckets.set(d, {
      date: d,
      activeUsers: 0,
      newUsers: 0,
      tasksTotal: 0,
      tasksCompleted: 0,
      focusMinutes: 0,
      reflectionsCount: 0,
      moodSum: 0,
      moodCount: 0
    });
  }

  for (const row of taskDailyRes?.results || []) {
    const b = dailyBuckets.get(row.date);
    if (!b) continue;
    b.tasksTotal = Number(row.total_tasks) || 0;
    b.tasksCompleted = Number(row.completed_tasks) || 0;
    b.focusMinutes = Number(row.focus_minutes) || 0;
  }
  for (const row of reflectionDailyRes?.results || []) {
    const b = dailyBuckets.get(row.date);
    if (!b) continue;
    b.reflectionsCount = Number(row.reflections_count) || 0;
    b.moodSum = Number(row.mood_sum) || 0;
    b.moodCount = Number(row.mood_count) || 0;
  }

  // Per-user day-level task stats & active date sets from bounded query
  const activeDatesByUser = new Map();
  const dayStatsByUserDate = new Map();
  for (const row of activeActivityRes?.results || []) {
    if (!row?.user_id || !isValidDateKey(row.date)) continue;
    let dSet = activeDatesByUser.get(row.user_id);
    if (!dSet) {
      dSet = new Set();
      activeDatesByUser.set(row.user_id, dSet);
    }
    dSet.add(row.date);
    if ((Number(row.day_tasks) || 0) > 0) {
      dayStatsByUserDate.set(`${row.user_id}|${row.date}`, {
        tasks: Number(row.day_tasks) || 0,
        done: Number(row.day_done) || 0,
        focus: Number(row.day_focus) || 0
      });
    }
  }

  // Category & priority breakdowns
  const categoryStats = new Map(
    ADMIN_CATEGORY_ORDER.map((cat) => [cat, { category: cat, total: 0, completed: 0, focusMinutes: 0 }])
  );
  for (const row of categoryRes?.results || []) {
    const key = VALID_CATEGORIES.has(row.category) ? row.category : 'work';
    const entry = categoryStats.get(key);
    entry.total += Number(row.total) || 0;
    entry.completed += Number(row.completed) || 0;
    entry.focusMinutes += Number(row.focus_minutes) || 0;
  }

  const priorityStats = new Map(
    ADMIN_PRIORITY_ORDER.map((pri) => [pri, { priority: pri, total: 0, completed: 0 }])
  );
  for (const row of priorityRes?.results || []) {
    const key = VALID_PRIORITIES.has(row.priority) ? row.priority : 'medium';
    const entry = priorityStats.get(key);
    entry.total += Number(row.total) || 0;
    entry.completed += Number(row.completed) || 0;
  }

  const themes = { light: 0, dark: 0 };
  const tzCounts = new Map();
  let newUsersToday = 0;
  let newUsers7d = 0;
  let newUsers30d = 0;
  let activeUsersToday = 0;
  let activeUsers7d = 0;
  let activeUsers30d = 0;
  let telegramLinkedUsers = 0;
  let telegramNotificationsEnabledUsers = 0;
  let activeTimersCount = 0;
  const users = [];

  for (const uRow of usersRows) {
    const u = formatUser(uRow);
    const sRow = settingsByUser.get(uRow.id) || null;
    const settings = formatSettings(sRow);
    const userTz = isValidTimeZone(uRow.timezone) ? uRow.timezone.trim() : DEFAULT_TIMEZONE;
    const userToday = getDateKeyInTimezone(userTz, now);
    const theme = settings.theme === 'dark' ? 'dark' : 'light';
    themes[theme] += 1;
    tzCounts.set(userTz, (tzCounts.get(userTz) || 0) + 1);

    if (u.telegramLinked) {
      telegramLinkedUsers += 1;
      if (u.telegramNotificationsEnabled) {
        telegramNotificationsEnabledUsers += 1;
      }
    }

    const timerInfo = resolveEffectiveTimerState(uRow.active_timer_json, nowMs);
    if (timerInfo.isRunning) {
      activeTimersCount += 1;
    }

    const tAgg = taskByUser.get(uRow.id) || {};
    const rAgg = routineByUser.get(uRow.id) || {};
    const refAgg = reflectionByUser.get(uRow.id) || {};

    // Real user activity ONLY (never users.updated_at, which cron updates!)
    const activeDates = activeDatesByUser.get(uRow.id) || new Set();
    const createdDate = toAdminDateKey(uRow.created_at);
    if (createdDate) {
      activeDates.add(createdDate);
      if (createdDate === todayDate) newUsersToday += 1;
      if (createdDate >= start7d && createdDate <= todayDate) newUsers7d += 1;
      if (createdDate >= start30d && createdDate <= todayDate) newUsers30d += 1;
      const createBucket = dailyBuckets.get(createdDate);
      if (createBucket) createBucket.newUsers += 1;
    }

    const realLastActiveDate = toAdminDateKey(uRow.last_active_at);
    if (realLastActiveDate && realLastActiveDate <= todayDate) {
      activeDates.add(realLastActiveDate);
    }

    const candidateTs = [
      clampIsoToNow(uRow.created_at, nowMs, generatedAt),
      clampIsoToNow(uRow.last_active_at, nowMs, generatedAt),
      clampIsoToNow(tAgg.max_created_at, nowMs, generatedAt),
      clampIsoToNow(tAgg.max_completed_at, nowMs, generatedAt),
      clampIsoToNow(refAgg.max_updated_at, nowMs, generatedAt),
      clampIsoToNow(sRow?.updated_at, nowMs, generatedAt)
    ].filter(Boolean);

    let lastActiveAt = null;
    let maxMs = -Infinity;
    for (const ts of candidateTs) {
      const ms = parseTimestampMs(ts);
      if (ms > maxMs) {
        maxMs = ms;
        lastActiveAt = ts;
      }
    }

    let isActiveToday = false;
    let isActive7d = false;
    let isActive30d = false;
    let activeDays14d = 0;
    let latestNonFutureActiveDate = null;

    for (const d of activeDates) {
      if (d === todayDate || d === userToday) isActiveToday = true;
      if (d >= start7d && d <= todayDate) isActive7d = true;
      if (d >= start14d && d <= todayDate) activeDays14d += 1;
      if (d >= start30d && d <= todayDate) isActive30d = true;
      if (d <= todayDate && (!latestNonFutureActiveDate || d > latestNonFutureActiveDate)) {
        latestNonFutureActiveDate = d;
      }
      const bucket = dailyBuckets.get(d);
      if (bucket) bucket.activeUsers += 1;
    }

    if (isActiveToday) activeUsersToday += 1;
    if (isActive7d) activeUsers7d += 1;
    if (isActive30d) activeUsers30d += 1;

    const tsDate = toAdminDateKey(lastActiveAt);
    let lastActiveDate = tsDate && tsDate <= todayDate ? tsDate : null;
    if (latestNonFutureActiveDate && (!lastActiveDate || latestNonFutureActiveDate > lastActiveDate)) {
      lastActiveDate = latestNonFutureActiveDate;
    }

    const totalTasksUser = Number(tAgg.total_tasks) || 0;
    const completedTasksUser = Number(tAgg.completed_tasks) || 0;
    const userTodayStats = dayStatsByUserDate.get(`${uRow.id}|${userToday}`) || { tasks: 0, done: 0, focus: 0 };

    users.push({
      id: u.id,
      name: u.name,
      email: u.email,
      avatarUrl: u.avatarUrl,
      isAdmin: u.isAdmin,
      timezone: userTz,
      theme,
      dailyGoalTasks: settings.dailyGoalTasks,
      dailyGoalMinutes: settings.dailyGoalMinutes,
      createdAt: uRow.created_at || null,
      updatedAt: uRow.updated_at || null,
      lastActiveAt,
      lastActiveDate,
      activeToday: isActiveToday,
      active7d: isActive7d,
      telegramLinked: u.telegramLinked,
      telegramUsername: u.telegramUsername,
      telegramNotificationsEnabled: u.telegramNotificationsEnabled,
      morningReminderHour: u.morningReminderHour,
      eveningReminderHour: u.eveningReminderHour,
      lastMorningSentDate: uRow.last_morning_sent_date || null,
      lastEveningSentDate: uRow.last_evening_sent_date || null,
      lastWeeklySentDate: uRow.last_weekly_sent_date || null,
      timerStatus: timerInfo.timerStatus,
      timerMode: timerInfo.timerMode,
      stats: {
        totalTasks: totalTasksUser,
        completedTasks: completedTasksUser,
        inProgressTasks: Number(tAgg.in_progress_tasks) || 0,
        todoTasks: Number(tAgg.todo_tasks) || 0,
        completionRate: totalTasksUser > 0 ? Math.round((completedTasksUser / totalTasksUser) * 100) : 0,
        todayTasks: userTodayStats.tasks,
        todayCompleted: userTodayStats.done,
        last7dTasks: Number(tAgg.last7d_tasks) || 0,
        last7dCompleted: Number(tAgg.last7d_completed) || 0,
        activeDays14d,
        totalFocusMinutes: Number(tAgg.total_focus) || 0,
        todayFocusMinutes: userTodayStats.focus,
        last7dFocusMinutes: Number(tAgg.last7d_focus) || 0,
        routinesCount: Number(rAgg.total_routines) || 0,
        activeRoutinesCount: Number(rAgg.active_routines) || 0,
        reflectionsCount: Number(refAgg.reflections_count) || 0,
        averageMood: roundAverageMood(Number(refAgg.mood_sum) || 0, Number(refAgg.mood_count) || 0)
      }
    });
  }

  users.sort((a, b) => {
    const activeDiff = parseTimestampMs(b.lastActiveAt) - parseTimestampMs(a.lastActiveAt);
    if (activeDiff !== 0) return activeDiff;
    const createdDiff = parseTimestampMs(b.createdAt) - parseTimestampMs(a.createdAt);
    if (createdDiff !== 0) return createdDiff;
    return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
  });

  const dailyUsage = dailyDates.map((d) => {
    const b = dailyBuckets.get(d);
    const rate = b.tasksTotal > 0 ? Math.round((b.tasksCompleted / b.tasksTotal) * 100) : 0;
    return {
      date: b.date,
      activeUsers: b.activeUsers,
      newUsers: b.newUsers,
      tasksTotal: b.tasksTotal,
      tasksCompleted: b.tasksCompleted,
      completionRate: rate,
      focusMinutes: b.focusMinutes,
      reflectionsCount: b.reflectionsCount,
      averageMood: roundAverageMood(b.moodSum, b.moodCount)
    };
  });

  const timezones = Array.from(tzCounts.entries())
    .map(([tz, count]) => ({ timezone: tz, users: count }))
    .sort((a, b) => (b.users - a.users) || (a.timezone < b.timezone ? -1 : (a.timezone > b.timezone ? 1 : 0)));

  const totalTasks = Number(taskSum.total_tasks) || 0;
  const completedTasks = Number(taskSum.completed_tasks) || 0;
  const completionRate = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

  return jsonResponse({
    ok: true,
    generatedAt,
    timezone,
    todayDate,
    rangeDays,
    summary: {
      totalUsers: usersRows.length,
      activeUsersToday,
      activeUsers7d,
      activeUsers30d,
      newUsersToday,
      newUsers7d,
      newUsers30d,
      telegramLinkedUsers,
      telegramNotificationsEnabledUsers,
      activeTimersCount,
      totalTasks,
      completedTasks,
      inProgressTasks: Number(taskSum.in_progress_tasks) || 0,
      todoTasks: Number(taskSum.todo_tasks) || 0,
      completionRate,
      tasksToday: Number(taskSum.tasks_today) || 0,
      completedToday: Number(taskSum.completed_today) || 0,
      totalFocusMinutes: Number(taskSum.total_focus) || 0,
      focusMinutesToday: Number(taskSum.focus_today) || 0,
      focusMinutes7d: Number(taskSum.focus_7d) || 0,
      totalRoutines,
      activeRoutines,
      totalReflections: Number(refSum.total_reflections) || 0,
      averageMood: roundAverageMood(Number(refSum.mood_sum) || 0, Number(refSum.mood_count) || 0)
    },
    dailyUsage,
    breakdowns: {
      categories: ADMIN_CATEGORY_ORDER.map((cat) => categoryStats.get(cat)),
      priorities: ADMIN_PRIORITY_ORDER.map((pri) => priorityStats.get(pri)),
      themes,
      timezones,
      systemTables: {
        users: usersRows.length,
        userSettings: settingsRows.length,
        tasks: totalTasks,
        routines: totalRoutines,
        reflections: Number(refSum.total_reflections) || 0,
        activeTelegramLinkCodes,
        telegramChatStates
      }
    },
    users
  });
}

export async function handleAdminDeleteUser(targetUserId, session, env) {
  if (!targetUserId || typeof targetUserId !== 'string') {
    return errorResponse(404, 'User not found', 'NOT_FOUND');
  }

  const targetRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?')
    .bind(targetUserId)
    .first();
  if (!targetRow) {
    return errorResponse(404, 'User not found', 'NOT_FOUND');
  }

  if (targetRow.id === session.userId || isAdminUser(targetRow)) {
    return errorResponse(400, 'Cannot delete the owner admin account', 'CANNOT_DELETE_ADMIN');
  }

  const stmts = [
    env.DB.prepare('DELETE FROM tasks WHERE user_id = ?').bind(targetRow.id),
    env.DB.prepare('DELETE FROM routines WHERE user_id = ?').bind(targetRow.id),
    env.DB.prepare('DELETE FROM reflections WHERE user_id = ?').bind(targetRow.id),
    env.DB.prepare('DELETE FROM user_settings WHERE user_id = ?').bind(targetRow.id),
    env.DB.prepare('DELETE FROM telegram_link_codes WHERE user_id = ?').bind(targetRow.id)
  ];
  if (targetRow.telegram_chat_id) {
    stmts.push(
      env.DB.prepare('DELETE FROM telegram_chat_states WHERE chat_id = ?').bind(targetRow.telegram_chat_id)
    );
  }
  stmts.push(env.DB.prepare('DELETE FROM users WHERE id = ?').bind(targetRow.id));

  await env.DB.batch(stmts);
  logStructured('info', 'admin_user_deleted', { deletedUserId: targetRow.id });
  return jsonResponse({ ok: true, deletedUserId: targetRow.id });
}

export async function handleAdminTelegramBroadcast(request, env) {
  if (!env?.TELEGRAM_BOT_TOKEN) {
    return errorResponse(503, 'Telegram bot token is not configured', 'TELEGRAM_NOT_CONFIGURED');
  }

  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return bodyErrorResponse(parsed);
  }

  const body = parsed.data;
  if (typeof body.message !== 'string') {
    return errorResponse(400, 'Announcement message must be a non-empty string', 'VALIDATION_ERROR');
  }
  const trimmedMessage = body.message.trim();
  if (trimmedMessage.length < 1 || trimmedMessage.length > 1500) {
    return errorResponse(400, 'Announcement message must be between 1 and 1500 characters', 'VALIDATION_ERROR');
  }

  const target = body.target === undefined || body.target === null || body.target === ''
    ? 'notifications_enabled'
    : body.target;
  if (typeof target !== 'string' || !VALID_ADMIN_BROADCAST_TARGETS.has(target)) {
    return errorResponse(
      400,
      'target must be "notifications_enabled", "all_linked", or "single"',
      'VALIDATION_ERROR'
    );
  }

  let singleUserId = null;
  if (target === 'single') {
    if (typeof body.userId !== 'string' || !body.userId.trim()) {
      return errorResponse(400, 'userId is required when target is "single"', 'VALIDATION_ERROR');
    }
    singleUserId = body.userId.trim();
  }

  // Paginate recipients to stay safely under Cloudflare Workers 50-subrequest limit
  const offset = clampInt(body.offset, 0, 1000000, 0);
  const limit = clampInt(body.limit, 1, MAX_BROADCAST_BATCH, MAX_BROADCAST_BATCH);

  let countStmt;
  let recipientsStmt;
  if (target === 'single') {
    countStmt = env.DB.prepare(
      `SELECT COUNT(*) AS count FROM users
       WHERE telegram_chat_id IS NOT NULL AND telegram_chat_id != '' AND id = ?`
    ).bind(singleUserId);
    recipientsStmt = env.DB.prepare(
      `SELECT id, telegram_chat_id FROM users
       WHERE telegram_chat_id IS NOT NULL AND telegram_chat_id != '' AND id = ?
       LIMIT 1`
    ).bind(singleUserId);
  } else if (target === 'all_linked') {
    countStmt = env.DB.prepare(
      `SELECT COUNT(*) AS count FROM users
       WHERE telegram_chat_id IS NOT NULL AND telegram_chat_id != ''`
    );
    recipientsStmt = env.DB.prepare(
      `SELECT id, telegram_chat_id FROM users
       WHERE telegram_chat_id IS NOT NULL AND telegram_chat_id != ''
       ORDER BY created_at ASC, id ASC
       LIMIT ? OFFSET ?`
    ).bind(limit, offset);
  } else {
    countStmt = env.DB.prepare(
      `SELECT COUNT(*) AS count FROM users
       WHERE telegram_chat_id IS NOT NULL AND telegram_chat_id != ''
         AND COALESCE(telegram_notifications_enabled, 1) = 1`
    );
    recipientsStmt = env.DB.prepare(
      `SELECT id, telegram_chat_id FROM users
       WHERE telegram_chat_id IS NOT NULL AND telegram_chat_id != ''
         AND COALESCE(telegram_notifications_enabled, 1) = 1
       ORDER BY created_at ASC, id ASC
       LIMIT ? OFFSET ?`
    ).bind(limit, offset);
  }

  const [countRes, recipientsRes] = await env.DB.batch([countStmt, recipientsStmt]);
  const totalMatching = Number(countRes?.results?.[0]?.count) || 0;
  const recipients = recipientsRes?.results || [];

  const appUrl = resolveTelegramAppUrl(env, new URL(request.url).origin);
  const htmlText = `📢 <b>TaskFlow Announcement</b>\n\n${escapeHtml(trimmedMessage)}`;
  const replyMarkup = {
    inline_keyboard: [[{ text: '🌐 Open TaskFlow', web_app: { url: appUrl } }]]
  };

  let sent = 0;
  let failed = 0;
  let disabledBlocked = 0;
  const blockedUserIds = [];

  for (const recipient of recipients) {
    let res = await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      recipient.telegram_chat_id,
      htmlText,
      replyMarkup
    );
    // Single short retry on Telegram rate limit (429)
    if (!res.ok && res.status === 429 && res.retryAfterSec > 0 && res.retryAfterSec <= 3) {
      await new Promise((resolve) => setTimeout(resolve, res.retryAfterSec * 1000));
      res = await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        recipient.telegram_chat_id,
        htmlText,
        replyMarkup
      );
    }
    if (res.ok) {
      sent += 1;
    } else {
      failed += 1;
      if (res.blocked) {
        blockedUserIds.push(recipient.id);
      }
    }
  }

  if (blockedUserIds.length > 0) {
    await env.DB.batch(
      blockedUserIds.map((uid) =>
        env.DB.prepare('UPDATE users SET telegram_notifications_enabled = 0 WHERE id = ?').bind(uid)
      )
    );
    disabledBlocked = blockedUserIds.length;
  }

  const nextOffset = offset + recipients.length;
  const hasMore = target !== 'single' && nextOffset < totalMatching;

  logStructured('info', 'admin_telegram_broadcast', {
    target,
    totalMatching,
    targeted: recipients.length,
    sent,
    failed,
    disabledBlocked,
    hasMore
  });

  return jsonResponse({
    ok: true,
    target,
    totalMatching,
    targeted: recipients.length,
    sent,
    failed,
    disabledBlocked,
    hasMore,
    nextOffset: hasMore ? nextOffset : null
  });
}
