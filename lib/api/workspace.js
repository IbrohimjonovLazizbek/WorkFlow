import {
  D1_IN_CHUNK_SIZE,
  TIMER_DEFAULT_DURATIONS,
  VALID_CATEGORIES,
  VALID_PRIORITIES,
  VALID_STATUSES,
  VALID_TIME_BLOCKS,
  VALID_TIMER_MODES,
  VALID_TIMER_STATUSES,
  chunkArray,
  clampInt,
  errorResponse,
  getDateKeyInTimezone,
  isValidDateKey,
  isValidTimeZone,
  jsonResponse,
  normalizeTime,
  safeJsonParse
} from '../shared.js';
import { formatUser } from './auth.js';
import { bodyErrorResponse, readJsonBody } from './crypto.js';

export const MAX_SUBTASKS_PER_TASK = 500;
export const MAX_IMPORT_TASKS = 2000;
export const MAX_IMPORT_ROUTINES = 200;
export const MAX_BATCH_OPS = 500;

function sanitizeRecordId(rawId, prefix) {
  if (typeof rawId !== 'string' || !rawId.trim()) {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  // Never allow ':' inside IDs (breaks Telegram callback_data delimiter parsing)
  return rawId.trim().replace(/:/g, '_').slice(0, 128);
}

function clampIsoNotFuture(rawIso, nowMs, nowIso) {
  if (typeof rawIso !== 'string' || !rawIso) return nowIso;
  const parsed = Date.parse(rawIso);
  if (!Number.isFinite(parsed)) return nowIso;
  // Reject far-future timestamps that would spoof admin lastActiveAt ordering
  if (parsed > nowMs + 60000) return nowIso;
  return rawIso;
}

export function touchUserLastActiveStmt(db, userId, nowIso) {
  return db.prepare('UPDATE users SET last_active_at = ?, updated_at = ? WHERE id = ?')
    .bind(nowIso, nowIso, userId);
}

export function formatSettings(row) {
  if (!row) {
    return {
      dailyGoalTasks: 5,
      dailyGoalMinutes: 120,
      soundEnabled: true,
      userName: 'Daily Workspace',
      showCompleted: true,
      theme: 'light'
    };
  }
  return {
    dailyGoalTasks: clampInt(row.daily_goal_tasks, 1, 50, 5),
    dailyGoalMinutes: clampInt(row.daily_goal_minutes, 15, 720, 120),
    soundEnabled: Boolean(row.sound_enabled),
    userName: typeof row.user_name === 'string' && row.user_name.trim() ? row.user_name : 'Daily Workspace',
    showCompleted: Boolean(row.show_completed),
    theme: row.theme === 'dark' ? 'dark' : 'light'
  };
}

export function mergeNormalizedSettings(existingRow, patch) {
  const current = formatSettings(existingRow);
  const s = patch && typeof patch === 'object' ? patch : {};
  return {
    dailyGoalTasks: s.dailyGoalTasks !== undefined
      ? clampInt(s.dailyGoalTasks, 1, 50, current.dailyGoalTasks)
      : current.dailyGoalTasks,
    dailyGoalMinutes: s.dailyGoalMinutes !== undefined
      ? clampInt(s.dailyGoalMinutes, 15, 720, current.dailyGoalMinutes)
      : current.dailyGoalMinutes,
    soundEnabled: s.soundEnabled !== undefined ? Boolean(s.soundEnabled) : current.soundEnabled,
    userName: typeof s.userName === 'string' && s.userName.trim()
      ? s.userName.trim().slice(0, 60)
      : current.userName,
    showCompleted: s.showCompleted !== undefined ? Boolean(s.showCompleted) : current.showCompleted,
    theme: s.theme === 'dark' || s.theme === 'light' ? s.theme : current.theme
  };
}

function buildSettingsUpsertStmt(db, userId, settings, updatedAtIso) {
  return db.prepare(
    `INSERT INTO user_settings (
      user_id, daily_goal_tasks, daily_goal_minutes, sound_enabled, user_name, show_completed, theme, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      daily_goal_tasks = excluded.daily_goal_tasks,
      daily_goal_minutes = excluded.daily_goal_minutes,
      sound_enabled = excluded.sound_enabled,
      user_name = excluded.user_name,
      show_completed = excluded.show_completed,
      theme = excluded.theme,
      updated_at = excluded.updated_at`
  ).bind(
    userId,
    settings.dailyGoalTasks,
    settings.dailyGoalMinutes,
    settings.soundEnabled ? 1 : 0,
    settings.userName,
    settings.showCompleted ? 1 : 0,
    settings.theme === 'dark' ? 'dark' : 'light',
    updatedAtIso
  );
}

export function formatTask(row) {
  const rawSubs = safeJsonParse(row.subtasks_json, []);
  const subtasks = Array.isArray(rawSubs)
    ? rawSubs
        .filter((s) => s && typeof s.title === 'string' && s.title.trim())
        .map((s) => ({
          id: typeof s.id === 'string' && s.id ? s.id : `sub_${crypto.randomUUID().slice(0, 8)}`,
          title: s.title.trim(),
          done: Boolean(s.done)
        }))
    : [];

  return {
    id: row.id,
    title: row.title,
    notes: row.notes || '',
    date: row.date,
    timeBlock: VALID_TIME_BLOCKS.has(row.time_block) ? row.time_block : 'anytime',
    scheduledTime: row.scheduled_time || '',
    estimatedMinutes: Number.isFinite(Number(row.estimated_minutes)) ? Number(row.estimated_minutes) : 30,
    actualMinutes: Number.isFinite(Number(row.actual_minutes)) ? Number(row.actual_minutes) : 0,
    priority: VALID_PRIORITIES.has(row.priority) ? row.priority : 'medium',
    category: VALID_CATEGORIES.has(row.category) ? row.category : 'work',
    status: VALID_STATUSES.has(row.status) ? row.status : 'todo',
    subtasks,
    routineId: row.routine_id || null,
    completionComment: typeof row.completion_comment === 'string' ? row.completion_comment : '',
    order: Number.isFinite(Number(row.sort_order)) ? Number(row.sort_order) : 0,
    createdAt: row.created_at,
    completedAt: row.completed_at || null
  };
}

export function formatRoutine(row) {
  const rawSubs = safeJsonParse(row.subtasks_json, []);
  const subtasks = Array.isArray(rawSubs)
    ? rawSubs
        .map((s) => {
          if (typeof s === 'string') return s.trim();
          if (s && typeof s.title === 'string') return s.title.trim();
          return '';
        })
        .filter(Boolean)
    : [];

  return {
    id: row.id,
    title: row.title,
    category: VALID_CATEGORIES.has(row.category) ? row.category : 'work',
    priority: VALID_PRIORITIES.has(row.priority) ? row.priority : 'medium',
    timeBlock: VALID_TIME_BLOCKS.has(row.time_block) ? row.time_block : 'morning',
    estimatedMinutes: Number.isFinite(Number(row.estimated_minutes)) ? Number(row.estimated_minutes) : 30,
    schedule: row.schedule === 'weekdays' ? 'weekdays' : 'daily',
    active: Boolean(row.active),
    subtasks
  };
}

export function formatReflection(row) {
  return {
    mood: row.mood === null || row.mood === undefined ? null : clampInt(row.mood, 1, 5, null),
    intention: typeof row.intention === 'string' ? row.intention : '',
    reflection: typeof row.reflection === 'string' ? row.reflection : '',
    updatedAt: row.updated_at
  };
}

function normalizeSubtasksInput(rawSubtasks) {
  if (!Array.isArray(rawSubtasks)) return [];
  const result = [];
  const cap = Math.min(rawSubtasks.length, MAX_SUBTASKS_PER_TASK);
  for (let i = 0; i < cap; i += 1) {
    const item = rawSubtasks[i];
    if (typeof item === 'string') {
      const title = item.trim();
      if (title) {
        result.push({
          id: `sub_${crypto.randomUUID().slice(0, 8)}`,
          title: title.slice(0, 300),
          done: false
        });
      }
    } else if (item && typeof item === 'object') {
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      if (title) {
        result.push({
          id: typeof item.id === 'string' && item.id.trim()
            ? item.id.trim().slice(0, 100)
            : `sub_${crypto.randomUUID().slice(0, 8)}`,
          title: title.slice(0, 300),
          done: Boolean(item.done)
        });
      }
    }
  }
  return result;
}

function normalizeRoutineSubtasksInput(rawSubtasks) {
  if (!Array.isArray(rawSubtasks)) return [];
  return rawSubtasks
    .slice(0, MAX_SUBTASKS_PER_TASK)
    .map((item) => {
      if (typeof item === 'string') return item.trim().slice(0, 300);
      if (item && typeof item.title === 'string') return item.title.trim().slice(0, 300);
      return '';
    })
    .filter(Boolean);
}

export function normalizeTaskInput(raw, existingTask = null, defaultDate = null) {
  const source = existingTask ? { ...existingTask, ...raw } : raw;
  const title = typeof source.title === 'string' ? source.title.trim() : '';
  if (!title) {
    return { ok: false, error: 'Task title is required' };
  }

  let date = existingTask ? existingTask.date : defaultDate;
  if (raw.date !== undefined) {
    if (!isValidDateKey(raw.date)) {
      return { ok: false, error: 'Task date must be a valid YYYY-MM-DD calendar date' };
    }
    date = raw.date;
  } else if (!isValidDateKey(date)) {
    return { ok: false, error: 'Task date must be a valid YYYY-MM-DD calendar date' };
  }

  const status = VALID_STATUSES.has(source.status) ? source.status : 'todo';
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  let completedAt = null;
  if (status === 'done') {
    if (existingTask && existingTask.status === 'done' && existingTask.completedAt) {
      completedAt = typeof raw.completedAt === 'string' && raw.completedAt
        ? clampIsoNotFuture(raw.completedAt, nowMs, nowIso)
        : existingTask.completedAt;
    } else {
      completedAt = typeof source.completedAt === 'string' && source.completedAt
        ? clampIsoNotFuture(source.completedAt, nowMs, nowIso)
        : nowIso;
    }
  }

  const createdAt = existingTask?.createdAt
    || clampIsoNotFuture(source.createdAt, nowMs, nowIso);

  const rawId = existingTask?.id || sanitizeRecordId(raw.id, 'task');

  const order = raw.order !== undefined
    ? (Number.isFinite(Number(raw.order)) ? Math.round(Number(raw.order)) : 0)
    : (existingTask ? existingTask.order : 0);

  return {
    ok: true,
    task: {
      id: rawId,
      title: title.slice(0, 500),
      notes: typeof source.notes === 'string' ? source.notes.slice(0, 10000) : '',
      date,
      timeBlock: VALID_TIME_BLOCKS.has(source.timeBlock) ? source.timeBlock : 'anytime',
      scheduledTime: normalizeTime(source.scheduledTime),
      estimatedMinutes: clampInt(source.estimatedMinutes, 0, 1440, 30),
      actualMinutes: clampInt(source.actualMinutes, 0, 1440, 0),
      priority: VALID_PRIORITIES.has(source.priority) ? source.priority : 'medium',
      category: VALID_CATEGORIES.has(source.category) ? source.category : 'work',
      status,
      subtasks: normalizeSubtasksInput(source.subtasks),
      routineId: typeof source.routineId === 'string' && source.routineId.trim()
        ? source.routineId.trim().slice(0, 128)
        : null,
      completionComment: typeof source.completionComment === 'string'
        ? source.completionComment.slice(0, 2000)
        : '',
      order,
      createdAt,
      completedAt
    }
  };
}

export function normalizeRoutineInput(raw, existingRoutine = null) {
  const source = existingRoutine ? { ...existingRoutine, ...raw } : raw;
  const title = typeof source.title === 'string' ? source.title.trim() : '';
  if (!title) {
    return { ok: false, error: 'Routine title is required' };
  }

  const rawId = existingRoutine?.id || sanitizeRecordId(raw.id, 'rtn');

  return {
    ok: true,
    routine: {
      id: rawId,
      title: title.slice(0, 300),
      category: VALID_CATEGORIES.has(source.category) ? source.category : 'work',
      priority: VALID_PRIORITIES.has(source.priority) ? source.priority : 'medium',
      timeBlock: VALID_TIME_BLOCKS.has(source.timeBlock) ? source.timeBlock : 'morning',
      estimatedMinutes: clampInt(source.estimatedMinutes, 5, 480, 30),
      schedule: source.schedule === 'weekdays' ? 'weekdays' : 'daily',
      active: source.active !== undefined ? Boolean(source.active) : true,
      subtasks: normalizeRoutineSubtasksInput(source.subtasks)
    }
  };
}

export async function loadWorkspaceForUser(db, userId) {
  const [userRes, settingsRes, tasksRes, routinesRes, reflectionsRes] = await db.batch([
    db.prepare('SELECT * FROM users WHERE id = ?').bind(userId),
    db.prepare('SELECT * FROM user_settings WHERE user_id = ?').bind(userId),
    db.prepare(
      'SELECT * FROM tasks WHERE user_id = ? ORDER BY date ASC, sort_order ASC, created_at ASC'
    ).bind(userId),
    db.prepare('SELECT * FROM routines WHERE user_id = ? ORDER BY created_at ASC').bind(userId),
    db.prepare('SELECT * FROM reflections WHERE user_id = ? ORDER BY date ASC').bind(userId)
  ]);

  const userRow = userRes?.results?.[0];
  if (!userRow) return null;

  const settingsRow = settingsRes?.results?.[0] || null;
  const tasks = (tasksRes?.results || []).map(formatTask);
  const routines = (routinesRes?.results || []).map(formatRoutine);
  const reflections = {};
  for (const row of reflectionsRes?.results || []) {
    reflections[row.date] = formatReflection(row);
  }

  return {
    user: formatUser(userRow),
    settings: formatSettings(settingsRow),
    activeTimer: safeJsonParse(userRow.active_timer_json, null),
    tasks,
    routines,
    reflections
  };
}

async function fetchExistingOwners(db, table, ids) {
  const ownerMap = new Map();
  if (!ids.length) return ownerMap;

  const uniqueIds = Array.from(new Set(ids));
  const chunks = chunkArray(uniqueIds, D1_IN_CHUNK_SIZE);
  const stmts = chunks.map((chunk) => {
    const placeholders = chunk.map(() => '?').join(', ');
    return db.prepare(`SELECT id, user_id FROM ${table} WHERE id IN (${placeholders})`).bind(...chunk);
  });

  const results = await db.batch(stmts);
  for (const res of results || []) {
    for (const row of res?.results || []) {
      ownerMap.set(row.id, row.user_id);
    }
  }
  return ownerMap;
}

export function buildTaskInsertStmt(db, userId, task) {
  return db.prepare(
    `INSERT INTO tasks (
      id, user_id, title, notes, date, time_block, scheduled_time,
      estimated_minutes, actual_minutes, priority, category, status,
      subtasks_json, routine_id, completion_comment, sort_order, created_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    task.id,
    userId,
    task.title,
    task.notes,
    task.date,
    task.timeBlock,
    task.scheduledTime,
    task.estimatedMinutes,
    task.actualMinutes,
    task.priority,
    task.category,
    task.status,
    JSON.stringify(task.subtasks),
    task.routineId,
    task.completionComment || '',
    task.order,
    task.createdAt,
    task.completedAt
  );
}

export function buildTaskUpsertSameUserStmt(db, userId, task) {
  return db.prepare(
    `INSERT INTO tasks (
      id, user_id, title, notes, date, time_block, scheduled_time,
      estimated_minutes, actual_minutes, priority, category, status,
      subtasks_json, routine_id, completion_comment, sort_order, created_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      notes = excluded.notes,
      date = excluded.date,
      time_block = excluded.time_block,
      scheduled_time = excluded.scheduled_time,
      estimated_minutes = excluded.estimated_minutes,
      actual_minutes = excluded.actual_minutes,
      priority = excluded.priority,
      category = excluded.category,
      status = excluded.status,
      subtasks_json = excluded.subtasks_json,
      routine_id = excluded.routine_id,
      completion_comment = excluded.completion_comment,
      sort_order = excluded.sort_order,
      completed_at = excluded.completed_at
    WHERE tasks.user_id = ?`
  ).bind(
    task.id,
    userId,
    task.title,
    task.notes,
    task.date,
    task.timeBlock,
    task.scheduledTime,
    task.estimatedMinutes,
    task.actualMinutes,
    task.priority,
    task.category,
    task.status,
    JSON.stringify(task.subtasks),
    task.routineId,
    task.completionComment || '',
    task.order,
    task.createdAt,
    task.completedAt,
    userId
  );
}

function buildRoutineUpsertSameUserStmt(db, userId, routine, createdAtIso) {
  return db.prepare(
    `INSERT INTO routines (
      id, user_id, title, category, priority, time_block,
      estimated_minutes, schedule, active, subtasks_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      category = excluded.category,
      priority = excluded.priority,
      time_block = excluded.time_block,
      estimated_minutes = excluded.estimated_minutes,
      schedule = excluded.schedule,
      active = excluded.active,
      subtasks_json = excluded.subtasks_json
    WHERE routines.user_id = ?`
  ).bind(
    routine.id,
    userId,
    routine.title,
    routine.category,
    routine.priority,
    routine.timeBlock,
    routine.estimatedMinutes,
    routine.schedule,
    routine.active ? 1 : 0,
    JSON.stringify(routine.subtasks),
    createdAtIso,
    userId
  );
}

export async function handleGetWorkspace(session, env) {
  const workspace = await loadWorkspaceForUser(env.DB, session.userId);
  if (!workspace) {
    return errorResponse(404, 'User workspace not found', 'NOT_FOUND');
  }
  return jsonResponse(workspace);
}

export async function handleImportWorkspace(request, session, env) {
  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return bodyErrorResponse(parsed);
  }

  const body = parsed.data;
  const mode = body.mode === undefined ? 'merge' : body.mode;
  if (mode !== 'merge' && mode !== 'replace') {
    return errorResponse(400, 'mode must be either "merge" or "replace"', 'VALIDATION_ERROR');
  }

  const rawTasks = body.tasks === undefined ? [] : body.tasks;
  const rawRoutines = body.routines === undefined ? [] : body.routines;
  const rawReflections = body.reflections === undefined ? {} : body.reflections;

  if (!Array.isArray(rawTasks) || !Array.isArray(rawRoutines)) {
    return errorResponse(400, 'tasks and routines must be arrays', 'VALIDATION_ERROR');
  }
  if (rawTasks.length > MAX_IMPORT_TASKS) {
    return errorResponse(400, `Import supports at most ${MAX_IMPORT_TASKS} tasks`, 'VALIDATION_ERROR');
  }
  if (rawRoutines.length > MAX_IMPORT_ROUTINES) {
    return errorResponse(400, `Import supports at most ${MAX_IMPORT_ROUTINES} routines`, 'VALIDATION_ERROR');
  }
  if (!rawReflections || typeof rawReflections !== 'object' || Array.isArray(rawReflections)) {
    return errorResponse(400, 'reflections must be an object keyed by YYYY-MM-DD', 'VALIDATION_ERROR');
  }

  const fallbackDate = getDateKeyInTimezone(session.user.timezone);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const normalizedRoutines = [];
  for (let i = 0; i < rawRoutines.length; i += 1) {
    const res = normalizeRoutineInput(rawRoutines[i]);
    if (!res.ok) {
      return errorResponse(400, `Invalid routine at index ${i}: ${res.error}`, 'VALIDATION_ERROR');
    }
    normalizedRoutines.push(res.routine);
  }

  const normalizedTasks = [];
  for (let i = 0; i < rawTasks.length; i += 1) {
    const res = normalizeTaskInput(rawTasks[i], null, fallbackDate);
    if (!res.ok) {
      return errorResponse(400, `Invalid task at index ${i}: ${res.error}`, 'VALIDATION_ERROR');
    }
    normalizedTasks.push(res.task);
  }

  const normalizedReflections = [];
  const reflectionEntries = Object.entries(rawReflections);
  if (reflectionEntries.length > 2000) {
    return errorResponse(400, 'Import supports at most 2000 reflection entries', 'VALIDATION_ERROR');
  }
  for (const [dateKey, entry] of reflectionEntries) {
    if (!isValidDateKey(dateKey) || !entry || typeof entry !== 'object') {
      return errorResponse(400, `Invalid reflection entry for date "${dateKey}"`, 'VALIDATION_ERROR');
    }
    normalizedReflections.push({
      date: dateKey,
      mood: entry.mood === null || entry.mood === undefined ? null : clampInt(entry.mood, 1, 5, null),
      intention: typeof entry.intention === 'string' ? entry.intention.slice(0, 4000) : '',
      reflection: typeof entry.reflection === 'string' ? entry.reflection.slice(0, 4000) : '',
      updatedAt: clampIsoNotFuture(entry.updatedAt, nowMs, nowIso)
    });
  }

  // Prevent IDOR/UNIQUE collisions when multiple users import identical local/guest IDs
  const routineOwners = await fetchExistingOwners(
    env.DB,
    'routines',
    normalizedRoutines.map((r) => r.id)
  );
  const routineIdRemap = new Map();
  for (const routine of normalizedRoutines) {
    const existingOwner = routineOwners.get(routine.id);
    if (existingOwner && existingOwner !== session.userId) {
      const remappedId = `rtn_${crypto.randomUUID()}`;
      routineIdRemap.set(routine.id, remappedId);
      routine.id = remappedId;
    }
  }

  const taskOwners = await fetchExistingOwners(
    env.DB,
    'tasks',
    normalizedTasks.map((t) => t.id)
  );
  for (const task of normalizedTasks) {
    if (task.routineId && routineIdRemap.has(task.routineId)) {
      task.routineId = routineIdRemap.get(task.routineId);
    }
    const existingOwner = taskOwners.get(task.id);
    if (existingOwner && existingOwner !== session.userId) {
      task.id = `task_${crypto.randomUUID()}`;
    }
  }

  const stmts = [];
  if (mode === 'replace') {
    stmts.push(
      env.DB.prepare('DELETE FROM tasks WHERE user_id = ?').bind(session.userId),
      env.DB.prepare('DELETE FROM routines WHERE user_id = ?').bind(session.userId),
      env.DB.prepare('DELETE FROM reflections WHERE user_id = ?').bind(session.userId)
    );
  }

  for (const routine of normalizedRoutines) {
    stmts.push(buildRoutineUpsertSameUserStmt(env.DB, session.userId, routine, nowIso));
  }
  for (const task of normalizedTasks) {
    stmts.push(buildTaskUpsertSameUserStmt(env.DB, session.userId, task));
  }
  for (const ref of normalizedReflections) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO reflections (user_id, date, mood, intention, reflection, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, date) DO UPDATE SET
           mood = excluded.mood,
           intention = excluded.intention,
           reflection = excluded.reflection,
           updated_at = excluded.updated_at`
      ).bind(session.userId, ref.date, ref.mood, ref.intention, ref.reflection, ref.updatedAt)
    );
  }

  if (body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings)) {
    const existingSettingsRow = await env.DB.prepare(
      'SELECT * FROM user_settings WHERE user_id = ?'
    ).bind(session.userId).first();
    const nextSettings = mergeNormalizedSettings(existingSettingsRow, body.settings);
    stmts.push(buildSettingsUpsertStmt(env.DB, session.userId, nextSettings, nowIso));
  }

  stmts.push(touchUserLastActiveStmt(env.DB, session.userId, nowIso));
  await env.DB.batch(stmts);

  const workspace = await loadWorkspaceForUser(env.DB, session.userId);
  return jsonResponse({
    ok: true,
    mode,
    imported: {
      tasks: normalizedTasks.length,
      routines: normalizedRoutines.length,
      reflections: normalizedReflections.length
    },
    workspace
  });
}

export async function handlePutSettings(request, session, env) {
  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return bodyErrorResponse(parsed);
  }
  const body = parsed.data;

  if (body.timezone !== undefined && !isValidTimeZone(body.timezone)) {
    return errorResponse(400, 'Invalid IANA timezone identifier', 'VALIDATION_ERROR');
  }

  const [userRow, existingSettingsRow] = await Promise.all([
    env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(session.userId).first(),
    env.DB.prepare('SELECT * FROM user_settings WHERE user_id = ?').bind(session.userId).first()
  ]);
  if (!userRow) {
    return errorResponse(404, 'User not found', 'NOT_FOUND');
  }

  const nextSettings = mergeNormalizedSettings(existingSettingsRow, body);
  const curUser = formatUser(userRow);
  const nowIso = new Date().toISOString();

  const nextTimezone = body.timezone !== undefined ? body.timezone.trim() : curUser.timezone;
  const nextTgEnabled = body.telegramNotificationsEnabled !== undefined
    ? Boolean(body.telegramNotificationsEnabled)
    : curUser.telegramNotificationsEnabled;
  const nextMorningHour = body.morningReminderHour !== undefined
    ? clampInt(body.morningReminderHour, 0, 23, curUser.morningReminderHour)
    : curUser.morningReminderHour;
  const nextEveningHour = body.eveningReminderHour !== undefined
    ? clampInt(body.eveningReminderHour, 0, 23, curUser.eveningReminderHour)
    : curUser.eveningReminderHour;

  await env.DB.batch([
    buildSettingsUpsertStmt(env.DB, session.userId, nextSettings, nowIso),
    env.DB.prepare(
      `UPDATE users
       SET timezone = ?,
           telegram_notifications_enabled = ?,
           morning_reminder_hour = ?,
           evening_reminder_hour = ?,
           last_active_at = ?,
           updated_at = ?
       WHERE id = ?`
    ).bind(
      nextTimezone,
      nextTgEnabled ? 1 : 0,
      nextMorningHour,
      nextEveningHour,
      nowIso,
      nowIso,
      session.userId
    )
  ]);

  const updatedUserRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?')
    .bind(session.userId)
    .first();

  return jsonResponse({
    ok: true,
    settings: nextSettings,
    user: formatUser(updatedUserRow)
  });
}

export async function handleCreateTask(request, session, env) {
  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return bodyErrorResponse(parsed);
  }

  const body = parsed.data;
  const defaultDate = getDateKeyInTimezone(session.user.timezone);
  const candidateId = typeof body.id === 'string' && body.id.trim()
    ? sanitizeRecordId(body.id, 'task')
    : null;

  const existingRow = candidateId
    ? await env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(candidateId).first()
    : null;
  if (existingRow && existingRow.user_id !== session.userId) {
    return errorResponse(409, 'Task ID conflicts with an existing record', 'CONFLICT');
  }

  const existingTask = existingRow ? formatTask(existingRow) : null;
  const normalized = normalizeTaskInput(body, existingTask, defaultDate);
  if (!normalized.ok) {
    return errorResponse(400, normalized.error, 'VALIDATION_ERROR');
  }
  const task = normalized.task;

  if (body.order === undefined && !existingTask) {
    const maxRow = await env.DB.prepare(
      'SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM tasks WHERE user_id = ? AND date = ?'
    ).bind(session.userId, task.date).first();
    task.order = Number(maxRow?.max_order ?? -1) + 1;
  }

  const nowIso = new Date().toISOString();
  if (existingTask) {
    const [res] = await env.DB.batch([
      buildTaskUpsertSameUserStmt(env.DB, session.userId, task),
      touchUserLastActiveStmt(env.DB, session.userId, nowIso)
    ]);
    if (!res?.meta?.changes) {
      return errorResponse(409, 'Task ID conflicts with an existing record', 'CONFLICT');
    }
    return jsonResponse({ ok: true, task }, 200);
  }

  try {
    await env.DB.batch([
      buildTaskInsertStmt(env.DB, session.userId, task),
      touchUserLastActiveStmt(env.DB, session.userId, nowIso)
    ]);
  } catch (err) {
    if (String(err?.message || '').toLowerCase().includes('unique')) {
      return errorResponse(409, 'Task ID conflicts with an existing record', 'CONFLICT');
    }
    throw err;
  }
  return jsonResponse({ ok: true, task }, 201);
}

export async function handlePatchTask(taskId, request, session, env) {
  const existingRow = await env.DB.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?')
    .bind(taskId, session.userId)
    .first();
  if (!existingRow) {
    return errorResponse(404, 'Task not found', 'NOT_FOUND');
  }

  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return bodyErrorResponse(parsed);
  }

  const existingTask = formatTask(existingRow);
  const normalized = normalizeTaskInput(parsed.data, existingTask, existingTask.date);
  if (!normalized.ok) {
    return errorResponse(400, normalized.error, 'VALIDATION_ERROR');
  }
  const task = normalized.task;
  const alertCleared = task.scheduledTime !== existingTask.scheduledTime || task.date !== existingTask.date;
  const nowIso = new Date().toISOString();

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE tasks
       SET title = ?,
           notes = ?,
           date = ?,
           time_block = ?,
           scheduled_time = ?,
           estimated_minutes = ?,
           actual_minutes = ?,
           priority = ?,
           category = ?,
           status = ?,
           subtasks_json = ?,
           routine_id = ?,
           completion_comment = ?,
           alert_sent_for = CASE WHEN ? = 1 THEN NULL ELSE alert_sent_for END,
           sort_order = ?,
           completed_at = ?
       WHERE id = ? AND user_id = ?`
    ).bind(
      task.title,
      task.notes,
      task.date,
      task.timeBlock,
      task.scheduledTime,
      task.estimatedMinutes,
      task.actualMinutes,
      task.priority,
      task.category,
      task.status,
      JSON.stringify(task.subtasks),
      task.routineId,
      task.completionComment || '',
      alertCleared ? 1 : 0,
      task.order,
      task.completedAt,
      taskId,
      session.userId
    ),
    touchUserLastActiveStmt(env.DB, session.userId, nowIso)
  ]);

  return jsonResponse({ ok: true, task });
}

export async function handleDeleteTask(taskId, session, env) {
  const nowIso = new Date().toISOString();
  const [result] = await env.DB.batch([
    env.DB.prepare('DELETE FROM tasks WHERE id = ? AND user_id = ?').bind(taskId, session.userId),
    touchUserLastActiveStmt(env.DB, session.userId, nowIso)
  ]);
  if (!result?.meta?.changes) {
    return errorResponse(404, 'Task not found', 'NOT_FOUND');
  }
  return jsonResponse({ ok: true, id: taskId });
}

export async function handleBatchTasks(request, session, env) {
  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return bodyErrorResponse(parsed);
  }

  const body = parsed.data;
  const action = body.action;
  const nowIso = new Date().toISOString();

  if (action === 'upsertMany') {
    if (!Array.isArray(body.tasks)) {
      return errorResponse(400, 'tasks must be an array', 'VALIDATION_ERROR');
    }
    if (body.tasks.length > MAX_BATCH_OPS) {
      return errorResponse(400, `Batch supports at most ${MAX_BATCH_OPS} tasks`, 'VALIDATION_ERROR');
    }
    if (body.tasks.length === 0) {
      return jsonResponse({ ok: true, tasks: [] });
    }

    const defaultDate = getDateKeyInTimezone(session.user.timezone);
    const normalizedTasks = [];
    for (let i = 0; i < body.tasks.length; i += 1) {
      const res = normalizeTaskInput(body.tasks[i], null, defaultDate);
      if (!res.ok) {
        return errorResponse(400, `Invalid task at index ${i}: ${res.error}`, 'VALIDATION_ERROR');
      }
      normalizedTasks.push(res.task);
    }

    const owners = await fetchExistingOwners(env.DB, 'tasks', normalizedTasks.map((t) => t.id));
    for (const task of normalizedTasks) {
      const owner = owners.get(task.id);
      if (owner && owner !== session.userId) {
        return errorResponse(409, `Task ID "${task.id}" belongs to another account`, 'CONFLICT');
      }
    }

    const stmts = normalizedTasks.map((task) => buildTaskUpsertSameUserStmt(env.DB, session.userId, task));
    stmts.push(touchUserLastActiveStmt(env.DB, session.userId, nowIso));
    const results = await env.DB.batch(stmts);
    for (let i = 0; i < normalizedTasks.length; i += 1) {
      if (!results?.[i]?.meta?.changes) {
        return errorResponse(409, `Task ID "${normalizedTasks[i].id}" conflicts with another account`, 'CONFLICT');
      }
    }
    return jsonResponse({ ok: true, tasks: normalizedTasks });
  }

  if (action === 'deleteMany') {
    if (!Array.isArray(body.ids)) {
      return errorResponse(400, 'ids must be an array', 'VALIDATION_ERROR');
    }
    if (body.ids.length > MAX_BATCH_OPS) {
      return errorResponse(400, `Batch supports at most ${MAX_BATCH_OPS} IDs`, 'VALIDATION_ERROR');
    }
    const ids = body.ids.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim());
    if (ids.length === 0) {
      return jsonResponse({ ok: true, deleted: 0 });
    }

    const stmts = ids.map((id) => env.DB.prepare('DELETE FROM tasks WHERE id = ? AND user_id = ?').bind(id, session.userId));
    stmts.push(touchUserLastActiveStmt(env.DB, session.userId, nowIso));
    const results = await env.DB.batch(stmts);
    const deleted = results.slice(0, ids.length).reduce((sum, r) => sum + (Number(r?.meta?.changes) || 0), 0);
    return jsonResponse({ ok: true, deleted });
  }

  if (action === 'reorder') {
    if (!Array.isArray(body.updates)) {
      return errorResponse(400, 'updates must be an array', 'VALIDATION_ERROR');
    }
    if (body.updates.length > MAX_BATCH_OPS) {
      return errorResponse(400, `Batch supports at most ${MAX_BATCH_OPS} updates`, 'VALIDATION_ERROR');
    }
    if (body.updates.length === 0) {
      return jsonResponse({ ok: true, count: 0 });
    }

    const stmts = [];
    for (let i = 0; i < body.updates.length; i += 1) {
      const u = body.updates[i];
      if (!u || typeof u !== 'object' || typeof u.id !== 'string' || !u.id.trim()) {
        return errorResponse(400, `Invalid reorder entry at index ${i}`, 'VALIDATION_ERROR');
      }
      if (!Number.isFinite(Number(u.order))) {
        return errorResponse(400, `Invalid order at index ${i}`, 'VALIDATION_ERROR');
      }
      if (u.date !== undefined && !isValidDateKey(u.date)) {
        return errorResponse(400, `Invalid date at index ${i}`, 'VALIDATION_ERROR');
      }
      const nextBlock = u.timeBlock !== undefined && VALID_TIME_BLOCKS.has(u.timeBlock)
        ? u.timeBlock
        : null;
      const nextDate = u.date !== undefined ? u.date : null;

      stmts.push(
        env.DB.prepare(
          `UPDATE tasks
           SET sort_order = ?,
               time_block = COALESCE(?, time_block),
               date = COALESCE(?, date)
           WHERE id = ? AND user_id = ?`
        ).bind(Math.round(Number(u.order)), nextBlock, nextDate, u.id.trim(), session.userId)
      );
    }

    const updateCount = stmts.length;
    stmts.push(touchUserLastActiveStmt(env.DB, session.userId, nowIso));
    const results = await env.DB.batch(stmts);
    const count = results.slice(0, updateCount).reduce((sum, r) => sum + (Number(r?.meta?.changes) || 0), 0);
    return jsonResponse({ ok: true, count });
  }

  return errorResponse(400, 'action must be "upsertMany", "deleteMany", or "reorder"', 'VALIDATION_ERROR');
}

export async function handleCreateRoutine(request, session, env) {
  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return bodyErrorResponse(parsed);
  }

  const candidateId = typeof parsed.data.id === 'string' && parsed.data.id.trim()
    ? sanitizeRecordId(parsed.data.id, 'rtn')
    : null;
  const existingRow = candidateId
    ? await env.DB.prepare('SELECT * FROM routines WHERE id = ?').bind(candidateId).first()
    : null;
  if (existingRow && existingRow.user_id !== session.userId) {
    return errorResponse(409, 'Routine ID conflicts with an existing record', 'CONFLICT');
  }

  const existingRoutine = existingRow ? formatRoutine(existingRow) : null;
  const normalized = normalizeRoutineInput(parsed.data, existingRoutine);
  if (!normalized.ok) {
    return errorResponse(400, normalized.error, 'VALIDATION_ERROR');
  }
  const routine = normalized.routine;

  const nowIso = new Date().toISOString();
  const [res] = await env.DB.batch([
    buildRoutineUpsertSameUserStmt(env.DB, session.userId, routine, nowIso),
    touchUserLastActiveStmt(env.DB, session.userId, nowIso)
  ]);
  if (!res?.meta?.changes) {
    return errorResponse(409, 'Routine ID conflicts with an existing record', 'CONFLICT');
  }
  return jsonResponse({ ok: true, routine }, existingRoutine ? 200 : 201);
}

export async function handlePatchRoutine(routineId, request, session, env) {
  const existingRow = await env.DB.prepare('SELECT * FROM routines WHERE id = ? AND user_id = ?')
    .bind(routineId, session.userId)
    .first();
  if (!existingRow) {
    return errorResponse(404, 'Routine not found', 'NOT_FOUND');
  }

  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return bodyErrorResponse(parsed);
  }

  const existingRoutine = formatRoutine(existingRow);
  const normalized = normalizeRoutineInput(parsed.data, existingRoutine);
  if (!normalized.ok) {
    return errorResponse(400, normalized.error, 'VALIDATION_ERROR');
  }
  const routine = normalized.routine;
  const nowIso = new Date().toISOString();

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE routines
       SET title = ?,
           category = ?,
           priority = ?,
           time_block = ?,
           estimated_minutes = ?,
           schedule = ?,
           active = ?,
           subtasks_json = ?
       WHERE id = ? AND user_id = ?`
    ).bind(
      routine.title,
      routine.category,
      routine.priority,
      routine.timeBlock,
      routine.estimatedMinutes,
      routine.schedule,
      routine.active ? 1 : 0,
      JSON.stringify(routine.subtasks),
      routineId,
      session.userId
    ),
    touchUserLastActiveStmt(env.DB, session.userId, nowIso)
  ]);

  return jsonResponse({ ok: true, routine });
}

export async function handleDeleteRoutine(routineId, session, env) {
  const nowIso = new Date().toISOString();
  const [result] = await env.DB.batch([
    env.DB.prepare('DELETE FROM routines WHERE id = ? AND user_id = ?').bind(routineId, session.userId),
    touchUserLastActiveStmt(env.DB, session.userId, nowIso)
  ]);
  if (!result?.meta?.changes) {
    return errorResponse(404, 'Routine not found', 'NOT_FOUND');
  }
  return jsonResponse({ ok: true, id: routineId });
}

export async function handlePutReflection(dateKey, request, session, env) {
  if (!isValidDateKey(dateKey)) {
    return errorResponse(400, 'Reflection date must be a valid YYYY-MM-DD calendar date', 'VALIDATION_ERROR');
  }

  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return bodyErrorResponse(parsed);
  }

  const existing = await env.DB.prepare(
    'SELECT * FROM reflections WHERE user_id = ? AND date = ?'
  ).bind(session.userId, dateKey).first();

  const body = parsed.data;
  const mood = body.mood !== undefined
    ? (body.mood === null ? null : clampInt(body.mood, 1, 5, null))
    : (existing?.mood ?? null);
  const intention = body.intention !== undefined
    ? (typeof body.intention === 'string' ? body.intention.slice(0, 4000) : '')
    : (existing?.intention ?? '');
  const reflectionText = body.reflection !== undefined
    ? (typeof body.reflection === 'string' ? body.reflection.slice(0, 4000) : '')
    : (existing?.reflection ?? '');
  const updatedAt = new Date().toISOString();

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO reflections (user_id, date, mood, intention, reflection, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, date) DO UPDATE SET
         mood = excluded.mood,
         intention = excluded.intention,
         reflection = excluded.reflection,
         updated_at = excluded.updated_at`
    ).bind(session.userId, dateKey, mood, intention, reflectionText, updatedAt),
    touchUserLastActiveStmt(env.DB, session.userId, updatedAt)
  ]);

  return jsonResponse({
    ok: true,
    date: dateKey,
    reflection: {
      mood,
      intention,
      reflection: reflectionText,
      updatedAt
    }
  });
}

function normalizeTimerPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const mode = VALID_TIMER_MODES.has(raw.mode) ? raw.mode : 'pomodoro';
  const status = VALID_TIMER_STATUSES.has(raw.status) ? raw.status : 'idle';
  const defaultDuration = TIMER_DEFAULT_DURATIONS[mode] ?? 1500;
  return {
    mode,
    status,
    durationSeconds: clampInt(raw.durationSeconds, 0, 14400, defaultDuration),
    startedAtMs: Number.isFinite(Number(raw.startedAtMs)) ? Math.max(0, Math.round(Number(raw.startedAtMs))) : 0,
    elapsedBeforePauseSeconds: clampInt(raw.elapsedBeforePauseSeconds, 0, 86400, 0),
    attachedTaskId: typeof raw.attachedTaskId === 'string' && raw.attachedTaskId.trim()
      ? raw.attachedTaskId.trim().slice(0, 128)
      : null,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : new Date().toISOString()
  };
}

export async function handlePutTimer(request, session, env) {
  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return bodyErrorResponse(parsed);
  }
  const normalized = normalizeTimerPayload(parsed.data);
  if (!normalized) {
    return errorResponse(400, 'Invalid timer payload', 'VALIDATION_ERROR');
  }

  // Reject stale out-of-order timer writes from lagged multi-device outboxes
  const existingTimer = safeJsonParse(session.userRow?.active_timer_json, null);
  const existingMs = existingTimer?.updatedAt ? Date.parse(existingTimer.updatedAt) : 0;
  const incomingMs = Date.parse(normalized.updatedAt);
  if (Number.isFinite(existingMs) && existingMs > 0 && Number.isFinite(incomingMs) && incomingMs < existingMs) {
    return jsonResponse({ ok: true, ignoredStale: true, activeTimer: existingTimer });
  }

  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `UPDATE users
     SET active_timer_json = ?,
         timer_notified_for = CASE WHEN ? != 'running' THEN NULL ELSE timer_notified_for END,
         last_active_at = ?,
         updated_at = ?
     WHERE id = ?`
  ).bind(JSON.stringify(normalized), normalized.status, nowIso, nowIso, session.userId).run();

  return jsonResponse({ ok: true, activeTimer: normalized });
}
