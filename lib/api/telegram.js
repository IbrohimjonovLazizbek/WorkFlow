import {
  DEFAULT_TIMEZONE,
  VALID_CATEGORIES,
  VALID_PRIORITIES,
  VALID_TIME_BLOCKS,
  addDaysToDateKey,
  callTelegramApi,
  canUseDirectTaskCallback,
  clampInt,
  computeStreakFromDoneDates,
  errorResponse,
  escapeHtml,
  formatHourClock,
  formatMinutes,
  getDateKeyInTimezone,
  isValidDateKey,
  jsonResponse,
  logStructured,
  resolveReminderHour,
  resolveTelegramAppUrl,
  sanitizeBotUsername,
  sendTelegramMessage,
  textEncoder,
  utf8ByteLength
} from '../shared.js';
import { formatUser, issueSessionToken } from './auth.js';
import {
  appendSessionCookie,
  bodyErrorResponse,
  constantTimeEqualStrings,
  generatePairingCode,
  hexToBytes,
  importHmacKey,
  readJsonBody,
  readOptionalJsonBody
} from './crypto.js';
import { buildTaskInsertStmt, formatRoutine, formatTask, touchUserLastActiveStmt } from './workspace.js';

const LINK_CODE_TTL_MS = 600000; // 10 minutes
const MINIAPP_AUTH_MAX_AGE_SECONDS = 86400; // 24 hours

function truncateButtonLabel(text, maxChars = 34) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

function isPrivateChat(chat) {
  return Boolean(chat && chat.type === 'private');
}

async function editTelegramMessage(botToken, chatId, messageId, text, inlineKeyboard = null) {
  const body = {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  if (inlineKeyboard) {
    body.reply_markup = inlineKeyboard;
  }
  return callTelegramApi(botToken, 'editMessageText', body);
}

async function answerTelegramCallback(botToken, callbackQueryId, text = '', showAlert = false) {
  if (!callbackQueryId) return { ok: true };
  return callTelegramApi(botToken, 'answerCallbackQuery', {
    callback_query_id: callbackQueryId,
    text: text ? String(text).slice(0, 180) : undefined,
    show_alert: showAlert ? true : undefined
  });
}

function buildMainReplyKeyboard(isLinked, appUrl) {
  if (isLinked) {
    return {
      keyboard: [
        [{ text: "📋 Today's Tasks" }, { text: '➕ Add Task' }],
        [{ text: '✅ Quick Complete' }, { text: '🔄 Routines' }],
        [{ text: '📊 Progress & Stats' }, { text: '⏰ Reminders' }],
        [{ text: '🌐 Open TaskFlow', web_app: { url: appUrl } }]
      ],
      resize_keyboard: true,
      is_persistent: true
    };
  }
  return {
    keyboard: [
      [{ text: '🔗 Enter Pairing Code' }, { text: '🌐 Open TaskFlow', web_app: { url: appUrl } }],
      [{ text: '❓ How to Link' }]
    ],
    resize_keyboard: true,
    is_persistent: true
  };
}

function encodeTaskToggleData(task, dateKey, idx) {
  if (canUseDirectTaskCallback(task.id, 2)) {
    return `t:${task.id}`;
  }
  return `ti:${dateKey}:${idx}`;
}

function encodeTaskSimpleData(prefix, task, dateKey, idx) {
  if (canUseDirectTaskCallback(task.id, prefix.length + 1)) {
    return `${prefix}:${task.id}`;
  }
  return `${prefix}i:${dateKey}:${idx}`;
}

function encodeTaskAttrData(prefix, task, dateKey, idx, value) {
  if (canUseDirectTaskCallback(task.id, prefix.length + value.length + 2)) {
    return `${prefix}:${task.id}:${value}`;
  }
  return `${prefix}i:${dateKey}:${idx}:${value}`;
}

function buildTodaySummaryMessage(userRow, dateKey, tasks, settingsRow) {
  const goalTasks = clampInt(settingsRow?.daily_goal_tasks, 1, 50, 5);
  const goalMinutes = clampInt(settingsRow?.daily_goal_minutes, 15, 720, 120);
  const total = tasks.length;
  const doneCount = tasks.filter((t) => t.status === 'done').length;
  const actualMinutes = tasks.reduce((sum, t) => sum + (Number(t.actual_minutes) || 0), 0);
  const pct = total > 0 ? Math.round((doneCount / total) * 100) : 0;

  const lines = [
    `📋 <b>Tasks for ${escapeHtml(dateKey)}</b>`,
    `👤 ${escapeHtml(userRow.name || userRow.email || 'TaskFlow Cabinet')}`,
    `✅ Progress: <b>${doneCount}/${total}</b> (${pct}%) • Goal: <b>${doneCount}/${goalTasks}</b>`,
    `⏱️ Focus: <b>${formatMinutes(actualMinutes)}</b> / ${formatMinutes(goalMinutes)}`,
    ''
  ];

  if (tasks.length === 0) {
    lines.push('No tasks scheduled for this date yet.');
    lines.push('Tap <b>➕ Add Task</b> below or send <code>/add Task title</code>.');
  } else {
    tasks.forEach((task, idx) => {
      const icon = task.status === 'done'
        ? '✅'
        : (task.status === 'in_progress' ? '⏳' : '⬜');
      const pri = task.priority === 'high' ? ' 🔴' : '';
      const timeHint = task.scheduled_time ? ` <i>(${escapeHtml(task.scheduled_time)})</i>` : '';
      const noteHint = task.completion_comment
        ? `\n   <i>💬 ${escapeHtml(truncateButtonLabel(task.completion_comment, 80))}</i>`
        : '';
      lines.push(`${idx + 1}. ${icon} ${escapeHtml(task.title)}${timeHint}${pri}${noteHint}`);
    });
    lines.push('');
    lines.push('Tap any task box below to toggle ✅ done / ⬜ open.');
  }

  return lines.join('\n');
}

function buildTodayChecklistView(userRow, dateKey, tasks, settingsRow, appUrl, openOnly = false, justCompleted = null) {
  const indexed = tasks.map((task, idx) => ({ task, idx }));
  const visible = openOnly ? indexed.filter((item) => item.task.status !== 'done') : indexed;
  const capped = visible.slice(0, 12);

  let text;
  if (openOnly && tasks.length > 0 && visible.length === 0) {
    const actualMinutes = tasks.reduce((sum, t) => sum + (Number(t.actual_minutes) || 0), 0);
    text = [
      `🎉 <b>All ${tasks.length} task(s) done for ${escapeHtml(dateKey)}!</b>`,
      `⏱️ Focus logged: <b>${formatMinutes(actualMinutes)}</b>`,
      '',
      'Want to plan another priority or review all tasks?'
    ].join('\n');
  } else {
    text = buildTodaySummaryMessage(userRow, dateKey, tasks, settingsRow);
    if (visible.length > capped.length) {
      text += `\n<i>Showing ${capped.length} of ${visible.length} clickable tasks.</i>`;
    }
  }

  const rows = capped.map(({ task, idx }) => {
    const icon = task.status === 'done' ? '✅' : (task.status === 'in_progress' ? '⏳' : '⬜');
    const pri = task.priority === 'high' ? ' 🔴' : '';
    return [{
      text: `${icon} ${idx + 1}. ${truncateButtonLabel(task.title, 32)}${pri}`,
      callback_data: encodeTaskToggleData(task, dateKey, idx)
    }];
  });

  if (justCompleted && justCompleted.task) {
    rows.push([{
      text: `💬 Add Done Comment: ${truncateButtonLabel(justCompleted.task.title, 22)}`,
      callback_data: encodeTaskSimpleData('tc', justCompleted.task, dateKey, justCompleted.idx)
    }]);
  }

  rows.push([
    { text: '➕ Add Task', callback_data: 'act:add' },
    { text: '🔄 Routines', callback_data: 'act:routines' },
    { text: '🔁 Refresh', callback_data: openOnly ? 'act:quick' : 'act:today' }
  ]);
  rows.push([
    { text: openOnly ? '📋 All Today' : '✅ Open Only', callback_data: openOnly ? 'act:today' : 'act:quick' },
    { text: '📊 Stats', callback_data: 'act:stats' },
    { text: '⏰ Reminders', callback_data: 'act:rem' }
  ]);

  if (appUrl && appUrl.startsWith('https://')) {
    rows.push([{ text: '🌐 Open TaskFlow Workspace', web_app: { url: appUrl } }]);
  }

  return {
    text,
    inlineKeyboard: { inline_keyboard: rows }
  };
}

function buildTaskCreatedView(task, idxForFallback = 0, todayKeyForUser = null) {
  const priMap = { high: '🔴 High', medium: '🟡 Medium', low: '🟢 Low' };
  const blockMap = { morning: '🌅 Morning', afternoon: '☀️ Afternoon', evening: '🌙 Evening', anytime: '📥 Anytime' };
  const catMap = { work: '💼 Work', health: '💚 Health', learning: '📚 Learning', personal: '🏠 Personal', admin: '🗂 Admin' };
  const priLabel = priMap[task.priority] || '🟡 Medium';
  const blockLabel = blockMap[task.timeBlock] || '📥 Anytime';
  const catLabel = catMap[task.category] || '💼 Work';
  const statusIcon = task.status === 'done' ? '✅ Completed' : '⬜ Open';

  const baseToday = isValidDateKey(todayKeyForUser) ? todayKeyForUser : task.date;
  const isToday = task.date === baseToday;
  const isTomorrow = task.date === addDaysToDateKey(baseToday, 1);

  const lines = [
    `✅ <b>Saved for <code>${escapeHtml(task.date)}</code>${isTomorrow ? ' (Tomorrow)' : ''}:</b>`,
    `<b>${escapeHtml(task.title)}</b>`,
    `${statusIcon} • ${priLabel} • ${catLabel} • ${blockLabel}`
  ];
  if (task.completionComment) {
    lines.push(`<i>💬 ${escapeHtml(task.completionComment)}</i>`);
  }
  lines.push('');
  lines.push('Tap any box below to customize schedule, category, priority, or status:');

  const inlineKeyboard = {
    inline_keyboard: [
      [
        { text: isToday ? '📅 Today ✓' : '📅 Today', callback_data: encodeTaskAttrData('td', task, task.date, idxForFallback, 'today') },
        { text: isTomorrow ? '📆 Tomorrow ✓' : '📆 Tomorrow', callback_data: encodeTaskAttrData('td', task, task.date, idxForFallback, 'tomorrow') }
      ],
      [
        { text: task.category === 'work' ? '💼 Work ✓' : '💼 Work', callback_data: encodeTaskAttrData('cat', task, task.date, idxForFallback, 'work') },
        { text: task.category === 'health' ? '💚 Health ✓' : '💚 Health', callback_data: encodeTaskAttrData('cat', task, task.date, idxForFallback, 'health') },
        { text: task.category === 'learning' ? '📚 Learn ✓' : '📚 Learn', callback_data: encodeTaskAttrData('cat', task, task.date, idxForFallback, 'learning') },
        { text: task.category === 'personal' ? '🏠 Personal ✓' : '🏠 Personal', callback_data: encodeTaskAttrData('cat', task, task.date, idxForFallback, 'personal') }
      ],
      [
        { text: task.priority === 'high' ? '🔴 High ✓' : '🔴 High', callback_data: encodeTaskAttrData('tp', task, task.date, idxForFallback, 'high') },
        { text: task.priority === 'medium' ? '🟡 Med ✓' : '🟡 Med', callback_data: encodeTaskAttrData('tp', task, task.date, idxForFallback, 'medium') },
        { text: task.priority === 'low' ? '🟢 Low ✓' : '🟢 Low', callback_data: encodeTaskAttrData('tp', task, task.date, idxForFallback, 'low') }
      ],
      [
        { text: task.timeBlock === 'morning' ? '🌅 Morning ✓' : '🌅 Morning', callback_data: encodeTaskAttrData('tb', task, task.date, idxForFallback, 'morning') },
        { text: task.timeBlock === 'afternoon' ? '☀️ Afternoon ✓' : '☀️ Afternoon', callback_data: encodeTaskAttrData('tb', task, task.date, idxForFallback, 'afternoon') },
        { text: task.timeBlock === 'evening' ? '🌙 Evening ✓' : '🌙 Evening', callback_data: encodeTaskAttrData('tb', task, task.date, idxForFallback, 'evening') }
      ],
      [
        { text: task.status === 'done' ? '↩️ Reopen Task' : '✅ Mark Done', callback_data: encodeTaskToggleData(task, task.date, idxForFallback) },
        ...(task.status === 'done' ? [{ text: '💬 Done Comment', callback_data: encodeTaskSimpleData('tc', task, task.date, idxForFallback) }] : []),
        { text: "📋 Today's Tasks", callback_data: 'act:today' }
      ]
    ]
  };

  return { text: lines.join('\n'), inlineKeyboard };
}

function buildRemindersView(userRow) {
  const user = formatUser(userRow);
  const statusLine = user.telegramNotificationsEnabled ? '🔔 Enabled' : '🔕 Paused';
  const text = [
    '⏰ <b>Daily Telegram Briefings</b>',
    '',
    `• Status: <b>${statusLine}</b>`,
    `• Timezone: <code>${escapeHtml(user.timezone)}</code>`,
    `• Morning Agenda: <b>${formatHourClock(user.morningReminderHour)}</b>`,
    `• Evening Check-in: <b>${formatHourClock(user.eveningReminderHour)}</b>`,
    '',
    'Tap any box below to update right now:'
  ].join('\n');

  const inlineKeyboard = {
    inline_keyboard: [
      [
        {
          text: user.telegramNotificationsEnabled ? '🔕 Pause Daily Briefings' : '🔔 Enable Daily Briefings',
          callback_data: 'rem:toggle'
        }
      ],
      [
        { text: '☀️ -1h', callback_data: 'rem:mh:-1' },
        { text: `Morning ${formatHourClock(user.morningReminderHour)}`, callback_data: 'act:rem' },
        { text: '☀️ +1h', callback_data: 'rem:mh:1' }
      ],
      [
        { text: '🌙 -1h', callback_data: 'rem:eh:-1' },
        { text: `Evening ${formatHourClock(user.eveningReminderHour)}`, callback_data: 'act:rem' },
        { text: '🌙 +1h', callback_data: 'rem:eh:1' }
      ],
      [
        { text: '📤 Send Today Summary', callback_data: 'act:summary' },
        { text: "📋 Today's Tasks", callback_data: 'act:today' }
      ]
    ]
  };

  return { text, inlineKeyboard };
}

function buildStatsInlineKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '🔄 Refresh Stats', callback_data: 'act:stats' },
        { text: "📋 Today's Tasks", callback_data: 'act:today' }
      ],
      [
        { text: '➕ Add Task', callback_data: 'act:add' },
        { text: '⏰ Reminders', callback_data: 'act:rem' }
      ]
    ]
  };
}

async function getChatState(db, chatId) {
  try {
    return await db.prepare('SELECT chat_id, action, draft_text FROM telegram_chat_states WHERE chat_id = ?')
      .bind(chatId)
      .first();
  } catch {
    return null;
  }
}

async function setChatState(db, chatId, action, draftText = null) {
  try {
    await db.prepare(
      `INSERT INTO telegram_chat_states (chat_id, action, draft_text, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET
         action = excluded.action,
         draft_text = excluded.draft_text,
         updated_at = excluded.updated_at`
    ).bind(chatId, action, draftText, new Date().toISOString()).run();
  } catch {
    /* ignore cleanly if state table absent */
  }
}

async function clearChatState(db, chatId) {
  try {
    await db.prepare('DELETE FROM telegram_chat_states WHERE chat_id = ?').bind(chatId).run();
  } catch {
    /* ignore cleanly if state table absent */
  }
}

async function loadTodayTasksAndSettings(db, userId, dateKey) {
  const [tasksRes, settingsRes] = await db.batch([
    db.prepare(
      'SELECT * FROM tasks WHERE user_id = ? AND date = ? ORDER BY sort_order ASC, created_at ASC'
    ).bind(userId, dateKey),
    db.prepare('SELECT * FROM user_settings WHERE user_id = ?').bind(userId)
  ]);
  return {
    tasks: tasksRes?.results || [],
    settingsRow: settingsRes?.results?.[0] || null
  };
}

async function createQuickTaskForTelegramUser(db, userRow, todayKey, title) {
  const cleanTitle = String(title || '').trim().slice(0, 500);
  const statsRow = await db.prepare(
    'SELECT COALESCE(MAX(sort_order), -1) AS max_order, COUNT(*) AS cnt FROM tasks WHERE user_id = ? AND date = ?'
  ).bind(userRow.id, todayKey).first();
  const nextOrder = Number(statsRow?.max_order ?? -1) + 1;
  const indexInDay = Number(statsRow?.cnt) || 0;
  const nowIso = new Date().toISOString();

  const task = {
    id: `task_${crypto.randomUUID()}`,
    title: cleanTitle,
    notes: '',
    date: todayKey,
    timeBlock: 'anytime',
    scheduledTime: '',
    estimatedMinutes: 30,
    actualMinutes: 0,
    priority: 'medium',
    category: 'work',
    status: 'todo',
    subtasks: [],
    routineId: null,
    completionComment: '',
    order: nextOrder,
    createdAt: nowIso,
    completedAt: null
  };

  await db.batch([
    buildTaskInsertStmt(db, userRow.id, task),
    touchUserLastActiveStmt(db, userRow.id, nowIso)
  ]);
  return { task, indexInDay };
}

async function resolveTaskFromCallbackToken(db, userId, modePrefix, payload) {
  if (['t', 'tp', 'tb', 'td', 'cat', 'tc', 'ts'].includes(modePrefix)) {
    const row = await db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?')
      .bind(payload.id, userId)
      .first();
    if (!row) return null;
    // Compute true 0-based indexInDay so any fallback callback targets THIS task (never task #0)
    const dayRes = await db.prepare(
      'SELECT id FROM tasks WHERE user_id = ? AND date = ? ORDER BY sort_order ASC, created_at ASC'
    ).bind(userId, row.date).all();
    const dayIds = (dayRes?.results || []).map((r) => r.id);
    const foundIdx = dayIds.indexOf(row.id);
    return { row, indexInDay: foundIdx >= 0 ? foundIdx : 0 };
  }
  const res = await db.prepare(
    'SELECT * FROM tasks WHERE user_id = ? AND date = ? ORDER BY sort_order ASC, created_at ASC'
  ).bind(userId, payload.dateKey).all();
  const rows = res?.results || [];
  const row = rows[payload.idx] || null;
  return row ? { row, indexInDay: payload.idx } : null;
}

function isWeekdayDateKey(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const day = dt.getUTCDay();
  return day >= 1 && day <= 5;
}

async function buildRoutinesView(db, userRow, todayKey, appUrl) {
  const [routinesRes, todayTasksRes] = await db.batch([
    db.prepare('SELECT * FROM routines WHERE user_id = ? ORDER BY created_at ASC').bind(userRow.id),
    db.prepare('SELECT id, routine_id, status FROM tasks WHERE user_id = ? AND date = ?').bind(userRow.id, todayKey)
  ]);

  const routines = (routinesRes?.results || []).filter((r) => Boolean(r.active));
  const byRoutineId = new Map();
  for (const t of todayTasksRes?.results || []) {
    if (t.routine_id) byRoutineId.set(t.routine_id, t);
  }

  if (routines.length === 0) {
    return {
      text: '🔄 <b>Daily Routines</b>\n\nNo active routines yet. Create recurring routines in TaskFlow → Routines on the web!',
      inlineKeyboard: {
        inline_keyboard: [
          [{ text: "📋 Today's Tasks", callback_data: 'act:today' }],
          ...(appUrl && appUrl.startsWith('https://') ? [[{ text: '🌐 Open Routines', web_app: { url: appUrl } }]] : [])
        ]
      }
    };
  }

  const lines = [
    `🔄 <b>Daily Routines (${escapeHtml(todayKey)})</b>`,
    ''
  ];

  const rows = [];
  routines.slice(0, 12).forEach((r, idx) => {
    const linkedTask = byRoutineId.get(r.id);
    const statusIcon = linkedTask
      ? (linkedTask.status === 'done' ? '✅' : '⬜')
      : '➕';
    const schedNote = r.schedule === 'weekdays' ? ' (weekdays)' : '';
    lines.push(`${statusIcon} ${escapeHtml(r.title)}${schedNote}`);
    const cb = canUseDirectTaskCallback(r.id, 3) ? `rt:${r.id}` : `rti:${idx}`;
    rows.push([{
      text: `${statusIcon} ${truncateButtonLabel(r.title, 34)}`,
      callback_data: cb
    }]);
  });

  lines.push('');
  lines.push('Tap any routine box to add & check off for today.');

  rows.push([
    { text: '✨ Apply All Due Today', callback_data: 'act:apply_routines' },
    { text: "📋 Today's Tasks", callback_data: 'act:today' }
  ]);

  return {
    text: lines.join('\n'),
    inlineKeyboard: { inline_keyboard: rows }
  };
}

async function applyActiveRoutinesForUser(db, userId, todayKey) {
  const [routinesRes, todayTasksRes, maxRes] = await db.batch([
    db.prepare('SELECT * FROM routines WHERE user_id = ? AND active = 1 ORDER BY created_at ASC').bind(userId),
    db.prepare('SELECT routine_id FROM tasks WHERE user_id = ? AND date = ? AND routine_id IS NOT NULL').bind(userId, todayKey),
    db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM tasks WHERE user_id = ? AND date = ?').bind(userId, todayKey)
  ]);

  const existingIds = new Set((todayTasksRes?.results || []).map((r) => r.routine_id));
  let nextOrder = Number(maxRes?.results?.[0]?.max_order ?? -1) + 1;
  const stmts = [];
  const nowIso = new Date().toISOString();

  for (const rRow of routinesRes?.results || []) {
    const routine = formatRoutine(rRow);
    if (!routine.active) continue;
    if (routine.schedule === 'weekdays' && !isWeekdayDateKey(todayKey)) continue;
    if (existingIds.has(routine.id)) continue;

    stmts.push(buildTaskInsertStmt(db, userId, {
      id: `task_${crypto.randomUUID()}`,
      title: routine.title,
      notes: '',
      date: todayKey,
      timeBlock: routine.timeBlock,
      scheduledTime: '',
      estimatedMinutes: routine.estimatedMinutes,
      actualMinutes: 0,
      priority: routine.priority,
      category: routine.category,
      status: 'todo',
      subtasks: routine.subtasks.map((st) => ({ id: `sub_${crypto.randomUUID().slice(0, 8)}`, title: st, done: false })),
      routineId: routine.id,
      completionComment: '',
      order: nextOrder++,
      createdAt: nowIso,
      completedAt: null
    }));
  }

  if (stmts.length > 0) {
    stmts.push(touchUserLastActiveStmt(db, userId, nowIso));
    await db.batch(stmts);
    return stmts.length - 1;
  }
  return 0;
}

async function computeUserStatsMessage(db, userRow, todayDateKey) {
  const start7d = addDaysToDateKey(todayDateKey, -6);

  const [settingsRow, weekTasksRes, doneDatesRes] = await db.batch([
    db.prepare('SELECT daily_goal_tasks FROM user_settings WHERE user_id = ?').bind(userRow.id),
    db.prepare(
      'SELECT date, status, actual_minutes FROM tasks WHERE user_id = ? AND date >= ? AND date <= ?'
    ).bind(userRow.id, start7d, todayDateKey),
    db.prepare(
      "SELECT DISTINCT date FROM tasks WHERE user_id = ? AND status = 'done' AND date <= ? ORDER BY date DESC"
    ).bind(userRow.id, todayDateKey)
  ]);

  const settings = settingsRow?.results?.[0];
  const goalTasks = clampInt(settings?.daily_goal_tasks, 1, 50, 5);
  const rows = weekTasksRes?.results || [];

  let todayTotal = 0;
  let todayDone = 0;
  let todayFocus = 0;
  let weekTotal = 0;
  let weekDone = 0;
  let weekFocus = 0;

  for (const row of rows) {
    const mins = Number(row.actual_minutes) || 0;
    if (row.date === todayDateKey) {
      todayTotal += 1;
      todayFocus += mins;
      if (row.status === 'done') todayDone += 1;
    }
    weekTotal += 1;
    weekFocus += mins;
    if (row.status === 'done') weekDone += 1;
  }

  const doneByDate = new Set((doneDatesRes?.results || []).map((r) => r.date));
  const currentStreak = computeStreakFromDoneDates(doneByDate, todayDateKey);

  const todayPct = todayTotal > 0 ? Math.round((todayDone / todayTotal) * 100) : 0;
  const weekPct = weekTotal > 0 ? Math.round((weekDone / weekTotal) * 100) : 0;

  return [
    `📊 <b>TaskFlow Stats</b> (${escapeHtml(userRow.timezone || DEFAULT_TIMEZONE)})`,
    '',
    `📅 <b>Today (${escapeHtml(todayDateKey)}):</b>`,
    `• Completed: <b>${todayDone}/${todayTotal}</b> (${todayPct}%) • Goal: ${todayDone}/${goalTasks}`,
    `• Focus logged: <b>${formatMinutes(todayFocus)}</b>`,
    '',
    '📈 <b>Last 7 Days:</b>',
    `• Completed: <b>${weekDone}/${weekTotal}</b> (${weekPct}%)`,
    `• Total focus: <b>${formatMinutes(weekFocus)}</b>`,
    `🔥 <b>Current streak:</b> ${currentStreak} day(s)`
  ].join('\n');
}

export async function handleTelegramLinkCode(session, env) {
  const code = generatePairingCode(8);
  const expiresAt = Date.now() + LINK_CODE_TTL_MS;

  await env.DB.batch([
    env.DB.prepare('DELETE FROM telegram_link_codes WHERE user_id = ? OR expires_at < ?')
      .bind(session.userId, Date.now()),
    env.DB.prepare('INSERT INTO telegram_link_codes (code, user_id, expires_at) VALUES (?, ?, ?)')
      .bind(code, session.userId, expiresAt)
  ]);

  const botUsername = sanitizeBotUsername(env?.TELEGRAM_BOT_USERNAME);
  const deepLink = botUsername ? `https://t.me/${botUsername}?start=link_${code}` : null;

  return jsonResponse({
    code,
    botUsername,
    deepLink,
    expiresAt
  });
}

export async function handleTelegramUnlink(session, env) {
  const nowIso = new Date().toISOString();
  const stmts = [
    env.DB.prepare(
      'UPDATE users SET telegram_chat_id = NULL, telegram_username = NULL, last_active_at = ?, updated_at = ? WHERE id = ?'
    ).bind(nowIso, nowIso, session.userId),
    env.DB.prepare('DELETE FROM telegram_link_codes WHERE user_id = ?').bind(session.userId)
  ];
  if (session.userRow?.telegram_chat_id) {
    stmts.push(
      env.DB.prepare('DELETE FROM telegram_chat_states WHERE chat_id = ?').bind(session.userRow.telegram_chat_id)
    );
  }
  await env.DB.batch(stmts);
  return jsonResponse({ ok: true });
}

export async function handleTelegramSendSummary(request, session, env) {
  if (!env?.TELEGRAM_BOT_TOKEN) {
    return errorResponse(503, 'Telegram bot token is not configured', 'TELEGRAM_NOT_CONFIGURED');
  }

  const parsed = await readOptionalJsonBody(request);
  if (!parsed.ok) {
    return bodyErrorResponse(parsed);
  }

  const userRow = session.userRow;
  if (!userRow.telegram_chat_id) {
    return errorResponse(400, 'Telegram account is not linked yet', 'TELEGRAM_NOT_LINKED');
  }

  const targetDate = isValidDateKey(parsed.data.date)
    ? parsed.data.date
    : getDateKeyInTimezone(userRow.timezone || DEFAULT_TIMEZONE);

  const { tasks, settingsRow } = await loadTodayTasksAndSettings(env.DB, session.userId, targetDate);
  const appUrl = resolveTelegramAppUrl(env, new URL(request.url).origin);
  const view = buildTodayChecklistView(userRow, targetDate, tasks, settingsRow, appUrl, false);

  const sent = await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    userRow.telegram_chat_id,
    view.text,
    view.inlineKeyboard
  );
  if (!sent.ok) {
    return errorResponse(502, 'Failed to send summary to Telegram', 'TELEGRAM_API_ERROR', sent.error);
  }

  return jsonResponse({
    ok: true,
    date: targetDate,
    sentAt: new Date().toISOString()
  });
}

async function applyPairingCodeForChat(env, chatId, tgUsername, rawCode, appUrl) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      'Paste your 8-character pairing code from <b>TaskFlow → Cabinet → Telegram</b> (no command needed):',
      { inline_keyboard: [[{ text: '❌ Cancel', callback_data: 'act:cancel' }]] }
    );
    return;
  }

  const codeRow = await env.DB.prepare('SELECT * FROM telegram_link_codes WHERE code = ?')
    .bind(code)
    .first();
  if (!codeRow || Number(codeRow.expires_at) <= Date.now()) {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      '❌ That pairing code is invalid or expired. Generate a fresh code in TaskFlow → Personal Cabinet → Telegram and paste it here.',
      { inline_keyboard: [[{ text: '🔗 Try Another Code', callback_data: 'act:prompt_link' }]] }
    );
    return;
  }

  const nowIso = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      'UPDATE users SET telegram_chat_id = NULL, telegram_username = NULL, updated_at = ? WHERE telegram_chat_id = ? AND id != ?'
    ).bind(nowIso, chatId, codeRow.user_id),
    env.DB.prepare(
      'UPDATE users SET telegram_chat_id = ?, telegram_username = ?, last_active_at = ?, updated_at = ? WHERE id = ?'
    ).bind(chatId, tgUsername, nowIso, nowIso, codeRow.user_id),
    env.DB.prepare('DELETE FROM telegram_link_codes WHERE code = ?').bind(code)
  ]);
  await clearChatState(env.DB, chatId);

  const linkedUser = await env.DB.prepare('SELECT * FROM users WHERE id = ?')
    .bind(codeRow.user_id)
    .first();
  const label = escapeHtml(linkedUser?.name || linkedUser?.email || 'your TaskFlow cabinet');

  await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    `✅ Connected to <b>${label}</b>!\n\nUse the menu boxes below anytime — no commands needed:`,
    buildMainReplyKeyboard(true, appUrl)
  );
}

async function processTelegramCallbackQuery(callbackQuery, env, appUrl) {
  const chat = callbackQuery?.message?.chat;
  const chatIdRaw = chat?.id;
  const messageId = callbackQuery?.message?.message_id;
  const callbackId = callbackQuery?.id;
  const data = typeof callbackQuery?.data === 'string' ? callbackQuery.data : '';
  if (chatIdRaw === undefined || chatIdRaw === null || !data) {
    await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId);
    return;
  }

  // Enforce private chats only so group members can never view/mutate private tasks
  if (!isPrivateChat(chat)) {
    await answerTelegramCallback(
      env.TELEGRAM_BOT_TOKEN,
      callbackId,
      'TaskFlow only works in private 1-on-1 chats for privacy.',
      true
    );
    return;
  }

  const chatId = String(chatIdRaw);
  const userRow = await env.DB.prepare('SELECT * FROM users WHERE telegram_chat_id = ?')
    .bind(chatId)
    .first();

  if (data === 'act:cancel') {
    await clearChatState(env.DB, chatId);
    await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, 'Cancelled');
    if (messageId) {
      await editTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, messageId, 'Cancelled.');
    }
    return;
  }

  if (data === 'act:prompt_link') {
    await setChatState(env.DB, chatId, 'awaiting_link_code');
    await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId);
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      '🔗 Paste your 8-character pairing code from <b>TaskFlow → Personal Cabinet → Telegram</b>:',
      { inline_keyboard: [[{ text: '❌ Cancel', callback_data: 'act:cancel' }]] }
    );
    return;
  }

  if (!userRow) {
    await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, 'Link your Google cabinet first', true);
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      '🔗 Connect this chat to your TaskFlow Google cabinet first.',
      {
        inline_keyboard: [[{ text: '🔗 Enter Pairing Code', callback_data: 'act:prompt_link' }]]
      }
    );
    return;
  }

  const todayKey = getDateKeyInTimezone(userRow.timezone || DEFAULT_TIMEZONE);
  const nowIso = new Date().toISOString();

  if (data === 'act:today' || data === 'act:quick') {
    const openOnly = data === 'act:quick';
    const { tasks, settingsRow } = await loadTodayTasksAndSettings(env.DB, userRow.id, todayKey);
    const view = buildTodayChecklistView(userRow, todayKey, tasks, settingsRow, appUrl, openOnly);
    await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId);
    if (messageId) {
      await editTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, messageId, view.text, view.inlineKeyboard);
    } else {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, view.text, view.inlineKeyboard);
    }
    return;
  }

  if (data === 'act:add') {
    await setChatState(env.DB, chatId, 'awaiting_task_title');
    await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId);
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      '➕ <b>New Task for Today</b>\nJust send the task title below — no commands needed:',
      { inline_keyboard: [[{ text: '❌ Cancel', callback_data: 'act:cancel' }]] }
    );
    return;
  }

  if (data === 'act:save_draft') {
    const chatState = await getChatState(env.DB, chatId);
    const draft = chatState?.draft_text ? chatState.draft_text.trim() : '';
    await clearChatState(env.DB, chatId);
    if (!draft) {
      await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, 'Nothing to save');
      return;
    }
    const { task, indexInDay } = await createQuickTaskForTelegramUser(env.DB, userRow, todayKey, draft);
    const card = buildTaskCreatedView(task, indexInDay, todayKey);
    await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, '✅ Task added!');
    if (messageId) {
      await editTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, messageId, card.text, card.inlineKeyboard);
    } else {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, card.text, card.inlineKeyboard);
    }
    return;
  }

  if (data === 'act:stats') {
    const msg = await computeUserStatsMessage(env.DB, userRow, todayKey);
    await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId);
    if (messageId) {
      await editTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, messageId, msg, buildStatsInlineKeyboard());
    } else {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, msg, buildStatsInlineKeyboard());
    }
    return;
  }

  if (data === 'act:rem') {
    const view = buildRemindersView(userRow);
    await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId);
    if (messageId) {
      await editTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, messageId, view.text, view.inlineKeyboard);
    } else {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, view.text, view.inlineKeyboard);
    }
    return;
  }

  if (data === 'act:summary') {
    const { tasks, settingsRow } = await loadTodayTasksAndSettings(env.DB, userRow.id, todayKey);
    const view = buildTodayChecklistView(userRow, todayKey, tasks, settingsRow, appUrl, false);
    await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, 'Summary sent!');
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, view.text, view.inlineKeyboard);
    return;
  }

  if (data === 'act:routines') {
    const view = await buildRoutinesView(env.DB, userRow, todayKey, appUrl);
    await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId);
    if (messageId) {
      await editTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, messageId, view.text, view.inlineKeyboard);
    } else {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, view.text, view.inlineKeyboard);
    }
    return;
  }

  if (data === 'act:apply_routines') {
    const createdCount = await applyActiveRoutinesForUser(env.DB, userRow.id, todayKey);
    const view = await buildRoutinesView(env.DB, userRow, todayKey, appUrl);
    await answerTelegramCallback(
      env.TELEGRAM_BOT_TOKEN,
      callbackId,
      createdCount > 0 ? `✨ Applied ${createdCount} routine(s)` : 'Already up to date'
    );
    if (messageId) {
      await editTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, messageId, view.text, view.inlineKeyboard);
    }
    return;
  }

  if (data.startsWith('rt:') || data.startsWith('rti:')) {
    const routinesRes = await env.DB.prepare('SELECT * FROM routines WHERE user_id = ? AND active = 1 ORDER BY created_at ASC')
      .bind(userRow.id)
      .all();
    const routines = routinesRes?.results || [];
    const targetRoutine = data.startsWith('rt:')
      ? routines.find((r) => r.id === data.slice(3))
      : routines[Number(data.slice(4))];

    if (!targetRoutine) {
      await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, 'Routine not found', true);
      return;
    }

    const existingTask = await env.DB.prepare(
      'SELECT * FROM tasks WHERE user_id = ? AND date = ? AND routine_id = ?'
    ).bind(userRow.id, todayKey, targetRoutine.id).first();

    let toastText = '';
    if (!existingTask) {
      const rNorm = formatRoutine(targetRoutine);
      const maxRow = await env.DB.prepare(
        'SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM tasks WHERE user_id = ? AND date = ?'
      ).bind(userRow.id, todayKey).first();
      await env.DB.batch([
        buildTaskInsertStmt(env.DB, userRow.id, {
          id: `task_${crypto.randomUUID()}`,
          title: rNorm.title,
          notes: '',
          date: todayKey,
          timeBlock: rNorm.timeBlock,
          scheduledTime: '',
          estimatedMinutes: rNorm.estimatedMinutes,
          actualMinutes: 0,
          priority: rNorm.priority,
          category: rNorm.category,
          status: 'done',
          subtasks: rNorm.subtasks.map((st) => ({ id: `sub_${crypto.randomUUID().slice(0, 8)}`, title: st, done: true })),
          routineId: rNorm.id,
          completionComment: '',
          order: Number(maxRow?.max_order ?? -1) + 1,
          createdAt: nowIso,
          completedAt: nowIso
        }),
        touchUserLastActiveStmt(env.DB, userRow.id, nowIso)
      ]);
      toastText = '✅ Routine checked off!';
    } else {
      const nextStatus = existingTask.status === 'done' ? 'todo' : 'done';
      const nextCompleted = nextStatus === 'done' ? (existingTask.completed_at || nowIso) : null;
      await env.DB.batch([
        env.DB.prepare('UPDATE tasks SET status = ?, completed_at = ? WHERE id = ? AND user_id = ?')
          .bind(nextStatus, nextCompleted, existingTask.id, userRow.id),
        touchUserLastActiveStmt(env.DB, userRow.id, nowIso)
      ]);
      toastText = nextStatus === 'done' ? '✅ Routine completed!' : '↩️ Routine reopened';
    }

    const view = await buildRoutinesView(env.DB, userRow, todayKey, appUrl);
    await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, toastText);
    if (messageId) {
      await editTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, messageId, view.text, view.inlineKeyboard);
    }
    return;
  }

  if (data.startsWith('rem:')) {
    const parts = data.split(':');
    let nextEnabled = userRow.telegram_notifications_enabled === null || userRow.telegram_notifications_enabled === undefined
      ? true
      : Boolean(userRow.telegram_notifications_enabled);
    let nextMorning = resolveReminderHour(userRow.morning_reminder_hour, 8);
    let nextEvening = resolveReminderHour(userRow.evening_reminder_hour, 21);

    if (parts[1] === 'toggle') {
      nextEnabled = !nextEnabled;
    } else if (parts[1] === 'mh' || parts[1] === 'eh') {
      const delta = Number(parts[2]);
      if (delta !== -1 && delta !== 1) {
        await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, 'Invalid reminder step', true);
        return;
      }
      if (parts[1] === 'mh') {
        nextMorning = (nextMorning + delta + 24) % 24;
      } else {
        nextEvening = (nextEvening + delta + 24) % 24;
      }
    } else {
      await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, 'Invalid action', true);
      return;
    }

    await env.DB.prepare(
      `UPDATE users
       SET telegram_notifications_enabled = ?,
           morning_reminder_hour = ?,
           evening_reminder_hour = ?,
           last_active_at = ?,
           updated_at = ?
       WHERE id = ?`
    ).bind(nextEnabled ? 1 : 0, nextMorning, nextEvening, nowIso, nowIso, userRow.id).run();

    const updatedUserRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?')
      .bind(userRow.id)
      .first();
    const view = buildRemindersView(updatedUserRow || userRow);
    await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, 'Preferences updated');
    if (messageId) {
      await editTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, messageId, view.text, view.inlineKeyboard);
    }
    return;
  }

  // Task priority / time block / date / category / snooze / comment / toggle callbacks
  let taskOp = null;
  const colonParts = data.split(':');
  const p0 = colonParts[0];
  if ((p0 === 't' || p0 === 'tc') && colonParts.length === 2) {
    taskOp = { kind: p0 === 'tc' ? 'commentPrompt' : 'toggle', lookupMode: p0, id: colonParts[1] };
  } else if ((p0 === 'ti' || p0 === 'tci') && colonParts.length === 3) {
    taskOp = { kind: p0 === 'tci' ? 'commentPrompt' : 'toggle', lookupMode: p0, dateKey: colonParts[1], idx: Number(colonParts[2]) };
  } else if ((p0 === 'tp' || p0 === 'tb' || p0 === 'td' || p0 === 'cat' || p0 === 'ts') && colonParts.length === 3) {
    taskOp = { kind: p0, lookupMode: p0, id: colonParts[1], value: colonParts[2] };
  } else if ((p0 === 'tpi' || p0 === 'tbi' || p0 === 'tdi' || p0 === 'cati' || p0 === 'tsi') && colonParts.length === 4) {
    taskOp = {
      kind: p0.slice(0, -1),
      lookupMode: p0,
      dateKey: colonParts[1],
      idx: Number(colonParts[2]),
      value: colonParts[3]
    };
  }

  if (taskOp) {
    const resolved = await resolveTaskFromCallbackToken(env.DB, userRow.id, taskOp.lookupMode, taskOp);
    if (!resolved) {
      await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, 'Task not found', true);
      return;
    }

    const row = resolved.row;
    const isTaskCreationMessage = Boolean(
      callbackQuery?.message?.reply_markup?.inline_keyboard?.some((r) =>
        r.some((btn) => typeof btn.callback_data === 'string' && btn.callback_data.startsWith('tp'))
      )
    );
    const isOpenOnlyMessage = Boolean(
      callbackQuery?.message?.reply_markup?.inline_keyboard?.some((r) =>
        r.some((btn) => btn.callback_data === 'act:today' && String(btn.text || '').includes('All Today'))
      )
    );

    if (taskOp.kind === 'commentPrompt') {
      await setChatState(env.DB, chatId, 'awaiting_done_comment', row.id);
      await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId);
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        `💬 Send your completion comment for:\n<b>${escapeHtml(row.title)}</b>`,
        { inline_keyboard: [[{ text: '❌ Cancel', callback_data: 'act:cancel' }]] }
      );
      return;
    }

    if (taskOp.kind === 'ts') {
      const addMins = Math.max(15, Math.min(240, Number(taskOp.value) || 60));
      const baseDate = isValidDateKey(row.date) ? row.date : todayKey;
      let nextMins = 9 * 60 + addMins;
      const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(row.scheduled_time || ''));
      if (m) nextMins = Number(m[1]) * 60 + Number(m[2]) + addMins;
      let nextDate = baseDate;
      if (nextMins >= 24 * 60) {
        nextDate = addDaysToDateKey(baseDate, Math.floor(nextMins / (24 * 60)));
        nextMins = nextMins % (24 * 60);
      }
      const nextTime = `${String(Math.floor(nextMins / 60)).padStart(2, '0')}:${String(nextMins % 60).padStart(2, '0')}`;
      await env.DB.batch([
        env.DB.prepare(
          'UPDATE tasks SET date = ?, scheduled_time = ?, alert_sent_for = NULL WHERE id = ? AND user_id = ?'
        ).bind(nextDate, nextTime, row.id, userRow.id),
        touchUserLastActiveStmt(env.DB, userRow.id, nowIso)
      ]);
      await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, `⏰ Snoozed to ${nextTime}`);
      if (messageId) {
        await editTelegramMessage(
          env.TELEGRAM_BOT_TOKEN,
          chatId,
          messageId,
          `⏰ <b>Snoozed to ${escapeHtml(nextTime)}</b> (<code>${escapeHtml(nextDate)}</code>)\n<b>${escapeHtml(row.title)}</b>`,
          { inline_keyboard: [[{ text: '✅ Mark Done Now', callback_data: encodeTaskToggleData(row, nextDate, resolved.indexInDay) }, { text: "📋 Today's Tasks", callback_data: 'act:today' }]] }
        );
      }
      return;
    }

    if (taskOp.kind === 'toggle') {
      const nextStatus = row.status === 'done' ? 'todo' : 'done';
      const nextCompletedAt = nextStatus === 'done' ? (row.completed_at || nowIso) : null;
      await env.DB.batch([
        env.DB.prepare(
          'UPDATE tasks SET status = ?, completed_at = ? WHERE id = ? AND user_id = ?'
        ).bind(nextStatus, nextCompletedAt, row.id, userRow.id),
        touchUserLastActiveStmt(env.DB, userRow.id, nowIso)
      ]);

      await answerTelegramCallback(
        env.TELEGRAM_BOT_TOKEN,
        callbackId,
        nextStatus === 'done' ? '✅ Completed!' : '↩️ Reopened'
      );

      if (messageId) {
        const freshRow = await env.DB.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?')
          .bind(row.id, userRow.id)
          .first();
        if (isTaskCreationMessage && freshRow) {
          const card = buildTaskCreatedView(formatTask(freshRow), resolved.indexInDay, todayKey);
          await editTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, messageId, card.text, card.inlineKeyboard);
        } else {
          const targetDate = row.date || todayKey;
          const { tasks, settingsRow } = await loadTodayTasksAndSettings(env.DB, userRow.id, targetDate);
          const completedPayload = nextStatus === 'done' && freshRow
            ? { task: formatTask(freshRow), idx: resolved.indexInDay }
            : null;
          const view = buildTodayChecklistView(userRow, targetDate, tasks, settingsRow, appUrl, isOpenOnlyMessage, completedPayload);
          await editTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, messageId, view.text, view.inlineKeyboard);
        }
      }
      return;
    }

    if (taskOp.kind === 'tp' && VALID_PRIORITIES.has(taskOp.value)) {
      await env.DB.batch([
        env.DB.prepare('UPDATE tasks SET priority = ? WHERE id = ? AND user_id = ?').bind(taskOp.value, row.id, userRow.id),
        touchUserLastActiveStmt(env.DB, userRow.id, nowIso)
      ]);
      await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, `Priority: ${taskOp.value}`);
    } else if (taskOp.kind === 'tb' && VALID_TIME_BLOCKS.has(taskOp.value)) {
      await env.DB.batch([
        env.DB.prepare('UPDATE tasks SET time_block = ? WHERE id = ? AND user_id = ?').bind(taskOp.value, row.id, userRow.id),
        touchUserLastActiveStmt(env.DB, userRow.id, nowIso)
      ]);
      await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, `Time block: ${taskOp.value}`);
    } else if (taskOp.kind === 'td') {
      const nextDate = taskOp.value === 'tomorrow' ? addDaysToDateKey(todayKey, 1) : todayKey;
      await env.DB.batch([
        env.DB.prepare('UPDATE tasks SET date = ?, alert_sent_for = NULL WHERE id = ? AND user_id = ?').bind(nextDate, row.id, userRow.id),
        touchUserLastActiveStmt(env.DB, userRow.id, nowIso)
      ]);
      await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, taskOp.value === 'tomorrow' ? 'Moved to Tomorrow' : 'Scheduled for Today');
    } else if (taskOp.kind === 'cat' && VALID_CATEGORIES.has(taskOp.value)) {
      await env.DB.batch([
        env.DB.prepare('UPDATE tasks SET category = ? WHERE id = ? AND user_id = ?').bind(taskOp.value, row.id, userRow.id),
        touchUserLastActiveStmt(env.DB, userRow.id, nowIso)
      ]);
      await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId, `Category: ${taskOp.value}`);
    }

    if (messageId) {
      const freshRow = await env.DB.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?')
        .bind(row.id, userRow.id)
        .first();
      if (freshRow) {
        const card = buildTaskCreatedView(formatTask(freshRow), resolved.indexInDay, todayKey);
        await editTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, messageId, card.text, card.inlineKeyboard);
      }
    }
    return;
  }

  await answerTelegramCallback(env.TELEGRAM_BOT_TOKEN, callbackId);
}

async function processTelegramWebhookUpdate(update, env, appUrl) {
  if (update?.callback_query) {
    await processTelegramCallbackQuery(update.callback_query, env, appUrl);
    return;
  }

  // Strictly ignore edited_message so typo fixes never re-run /add or /done
  const message = update?.message;
  const chat = message?.chat;
  const chatIdRaw = chat?.id;
  const rawText = typeof message?.text === 'string' ? message.text.trim() : '';
  if (chatIdRaw === undefined || chatIdRaw === null || !rawText) {
    return;
  }

  const chatId = String(chatIdRaw);
  const isSlash = rawText.startsWith('/');
  const firstSpace = rawText.search(/\s/);
  const rawCommand = isSlash
    ? (firstSpace === -1 ? rawText : rawText.slice(0, firstSpace)).toLowerCase()
    : '';
  const cmd = rawCommand ? rawCommand.split('@')[0] : '';
  const arg = isSlash && firstSpace !== -1 ? rawText.slice(firstSpace + 1).trim() : '';

  // Reject group/supergroup/channel chats to prevent leaking private tasks
  if (!isPrivateChat(chat)) {
    if (cmd === '/start' || cmd === '/link') {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        '🔒 For your privacy, TaskFlow only works in a direct private chat with the bot — group linking is disabled.'
      );
    }
    return;
  }

  const tgUsername = typeof message?.from?.username === 'string' && message.from.username.trim()
    ? message.from.username.trim()
    : null;

  let linkCodeToApply = null;
  if (cmd === '/start' && arg.toLowerCase().startsWith('link_')) {
    linkCodeToApply = arg.slice(5).trim().toUpperCase();
  } else if (cmd === '/link') {
    linkCodeToApply = arg.trim().toUpperCase();
  }

  if (cmd === '/link' || linkCodeToApply !== null) {
    await applyPairingCodeForChat(env, chatId, tgUsername, linkCodeToApply, appUrl);
    return;
  }

  const userRow = await env.DB.prepare('SELECT * FROM users WHERE telegram_chat_id = ?')
    .bind(chatId)
    .first();

  if (cmd === '/start') {
    await clearChatState(env.DB, chatId);
    if (userRow) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        `👋 Welcome back, <b>${escapeHtml(userRow.name || userRow.email || 'there')}</b>!\n\nTap any button box below — no need to type commands:`,
        buildMainReplyKeyboard(true, appUrl)
      );
    } else {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        '👋 Welcome to <b>TaskFlow</b>!\n\nTo connect your personal Google cabinet:\n1. Open TaskFlow and sign in with Google\n2. Go to <b>Personal Cabinet → Telegram Bot → Generate Pairing Code</b>\n3. Tap <b>🔗 Enter Pairing Code</b> below and paste the 8-character code.',
        buildMainReplyKeyboard(false, appUrl)
      );
    }
    return;
  }

  if (cmd === '/help' || rawText === '❓ How to Link') {
    await clearChatState(env.DB, chatId);
    if (userRow) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        `🛠 <b>TaskFlow Controls</b>\n\nJust tap the menu boxes at the bottom:\n• <b>📋 Today's Tasks</b> — interactive task checklist\n• <b>➕ Add Task</b> — type a title with no commands\n• <b>✅ Quick Complete</b> — tap remaining tasks done\n• <b>📊 Progress &amp; Stats</b> — streak &amp; focus stats\n• <b>⏰ Reminders</b> — morning &amp; evening alerts\n\n<i>Slash shortcuts (/today, /add, /done, /stats) also work anytime.</i>`,
        buildMainReplyKeyboard(true, appUrl)
      );
    } else {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        '🔗 Open <b>TaskFlow → Personal Cabinet → Telegram Bot</b>, generate an 8-character pairing code, tap <b>🔗 Enter Pairing Code</b> below, and paste the code here.',
        buildMainReplyKeyboard(false, appUrl)
      );
    }
    return;
  }

  if (rawText === '🔗 Enter Pairing Code') {
    await setChatState(env.DB, chatId, 'awaiting_link_code');
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      '🔗 Paste your 8-character pairing code now (no <code>/link</code> needed):',
      { inline_keyboard: [[{ text: '❌ Cancel', callback_data: 'act:cancel' }]] }
    );
    return;
  }

  if (!userRow) {
    const chatState = await getChatState(env.DB, chatId);
    const cleanedCandidate = rawText.replace(/^\/link\s+/i, '').trim().toUpperCase();
    if (chatState?.action === 'awaiting_link_code' || /^[A-HJ-NP-Z2-9]{8}$/.test(cleanedCandidate)) {
      await applyPairingCodeForChat(env, chatId, tgUsername, cleanedCandidate, appUrl);
      return;
    }
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      '🔗 This chat is not linked to a TaskFlow cabinet yet.\nTap <b>🔗 Enter Pairing Code</b> below after generating your code in TaskFlow.',
      buildMainReplyKeyboard(false, appUrl)
    );
    return;
  }

  const todayKey = getDateKeyInTimezone(userRow.timezone || DEFAULT_TIMEZONE);

  if (cmd === '/today' || rawText === "📋 Today's Tasks") {
    await clearChatState(env.DB, chatId);
    const { tasks, settingsRow } = await loadTodayTasksAndSettings(env.DB, userRow.id, todayKey);
    const view = buildTodayChecklistView(userRow, todayKey, tasks, settingsRow, appUrl, false);
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, view.text, view.inlineKeyboard);
    return;
  }

  if (rawText === '✅ Quick Complete') {
    await clearChatState(env.DB, chatId);
    const { tasks, settingsRow } = await loadTodayTasksAndSettings(env.DB, userRow.id, todayKey);
    const view = buildTodayChecklistView(userRow, todayKey, tasks, settingsRow, appUrl, true);
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, view.text, view.inlineKeyboard);
    return;
  }

  if (rawText === '➕ Add Task') {
    await setChatState(env.DB, chatId, 'awaiting_task_title');
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      '➕ <b>New Task for Today</b>\nJust send the task title below — no commands needed:',
      { inline_keyboard: [[{ text: '❌ Cancel', callback_data: 'act:cancel' }]] }
    );
    return;
  }

  if (cmd === '/stats' || rawText === '📊 Progress & Stats') {
    await clearChatState(env.DB, chatId);
    const msg = await computeUserStatsMessage(env.DB, userRow, todayKey);
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, msg, buildStatsInlineKeyboard());
    return;
  }

  if (rawText === '⏰ Reminders') {
    await clearChatState(env.DB, chatId);
    const view = buildRemindersView(userRow);
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, view.text, view.inlineKeyboard);
    return;
  }

  if (cmd === '/routines' || rawText === '🔄 Routines') {
    await clearChatState(env.DB, chatId);
    const view = await buildRoutinesView(env.DB, userRow, todayKey, appUrl);
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, view.text, view.inlineKeyboard);
    return;
  }

  if (cmd === '/add') {
    await clearChatState(env.DB, chatId);
    if (!arg) {
      await setChatState(env.DB, chatId, 'awaiting_task_title');
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        '➕ <b>New Task for Today</b>\nSend your task title below:',
        { inline_keyboard: [[{ text: '❌ Cancel', callback_data: 'act:cancel' }]] }
      );
      return;
    }

    const { task, indexInDay } = await createQuickTaskForTelegramUser(env.DB, userRow, todayKey, arg);
    const card = buildTaskCreatedView(task, indexInDay, todayKey);
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, card.text, card.inlineKeyboard);
    return;
  }

  if (cmd === '/done') {
    await clearChatState(env.DB, chatId);
    const doneTokens = arg.trim().split(/\s+/);
    const cleanNum = (doneTokens[0] || '').replace(/^#/, '');
    const doneComment = arg.trim().slice((doneTokens[0] || '').length).trim().slice(0, 2000);
    const idx = parseInt(cleanNum, 10);
    if (!Number.isFinite(idx) || idx < 1 || !/^\d+$/.test(cleanNum)) {
      const { tasks, settingsRow } = await loadTodayTasksAndSettings(env.DB, userRow.id, todayKey);
      const view = buildTodayChecklistView(userRow, todayKey, tasks, settingsRow, appUrl, true);
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, view.text, view.inlineKeyboard);
      return;
    }

    const tasksRes = await env.DB.prepare(
      'SELECT * FROM tasks WHERE user_id = ? AND date = ? ORDER BY sort_order ASC, created_at ASC'
    ).bind(userRow.id, todayKey).all();
    const tasks = tasksRes?.results || [];

    if (idx > tasks.length) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        `Task #${idx} not found. Today has ${tasks.length} task(s).`,
        { inline_keyboard: [[{ text: "📋 Today's Tasks", callback_data: 'act:today' }]] }
      );
      return;
    }

    const target = tasks[idx - 1];
    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE tasks
         SET status = 'done',
             completed_at = COALESCE(completed_at, ?),
             completion_comment = CASE WHEN ? != '' THEN ? ELSE completion_comment END
         WHERE id = ? AND user_id = ?`
      ).bind(nowIso, doneComment, doneComment, target.id, userRow.id),
      touchUserLastActiveStmt(env.DB, userRow.id, nowIso)
    ]);

    const doneCount = tasks.filter((t, i) => i === idx - 1 || t.status === 'done').length;
    const commentLine = doneComment ? `\n💬 <i>${escapeHtml(doneComment)}</i>` : '';
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `🎉 Completed #${idx}: <b>${escapeHtml(target.title)}</b>${commentLine}\nToday's progress: <b>${doneCount}/${tasks.length}</b>`,
      {
        inline_keyboard: [
          [{ text: '💬 Add / Edit Comment', callback_data: encodeTaskSimpleData('tc', target, todayKey, idx - 1) }],
          [{ text: '✅ Quick Complete More', callback_data: 'act:quick' }, { text: "📋 Today's Tasks", callback_data: 'act:today' }]
        ]
      }
    );
    return;
  }

  if (isSlash) {
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      'Use the interactive boxes below anytime — no slash commands needed!',
      buildMainReplyKeyboard(true, appUrl)
    );
    return;
  }

  const chatState = await getChatState(env.DB, chatId);
  if (chatState?.action === 'awaiting_done_comment' && chatState.draft_text) {
    const taskId = chatState.draft_text;
    await clearChatState(env.DB, chatId);
    const cleanComment = rawText.slice(0, 2000);
    const nowIso = new Date().toISOString();
    const [updatedRes] = await env.DB.batch([
      env.DB.prepare('UPDATE tasks SET completion_comment = ? WHERE id = ? AND user_id = ?')
        .bind(cleanComment, taskId, userRow.id),
      touchUserLastActiveStmt(env.DB, userRow.id, nowIso)
    ]);
    if (!updatedRes?.meta?.changes) {
      await sendTelegramMessage(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        "Task not found. Tap Today's Tasks to continue.",
        buildMainReplyKeyboard(true, appUrl)
      );
      return;
    }
    const row = await env.DB.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?')
      .bind(taskId, userRow.id)
      .first();
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      `💬 <b>Comment saved</b> on <b>${escapeHtml(row?.title || 'task')}</b>:\n<i>"${escapeHtml(cleanComment)}"</i>`,
      { inline_keyboard: [[{ text: "📋 Today's Tasks", callback_data: 'act:today' }, { text: '✅ Quick Complete', callback_data: 'act:quick' }]] }
    );
    return;
  }

  if (chatState?.action === 'awaiting_task_title') {
    await clearChatState(env.DB, chatId);
    const { task, indexInDay } = await createQuickTaskForTelegramUser(env.DB, userRow, todayKey, rawText);
    const card = buildTaskCreatedView(task, indexInDay, todayKey);
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, card.text, card.inlineKeyboard);
    return;
  }

  const trimmedDraft = rawText.slice(0, 500);
  await setChatState(env.DB, chatId, 'confirm_draft', trimmedDraft);
  await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    `💡 Add this as a task for today?\n<b>${escapeHtml(truncateButtonLabel(trimmedDraft, 120))}</b>`,
    {
      inline_keyboard: [[
        { text: '✅ Yes, Add Task', callback_data: 'act:save_draft' },
        { text: '❌ Dismiss', callback_data: 'act:cancel' }
      ]]
    }
  );
}

export async function handleTelegramWebhook(request, env, ctx) {
  // Fail closed: never accept unauthenticated webhook payloads when secret is unset
  if (!env?.TELEGRAM_WEBHOOK_SECRET || !env?.TELEGRAM_BOT_TOKEN) {
    return errorResponse(503, 'Telegram webhook is not configured', 'TELEGRAM_NOT_CONFIGURED');
  }

  const providedSecret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
  const secretOk = providedSecret.length > 0
    && (await constantTimeEqualStrings(env.TELEGRAM_WEBHOOK_SECRET, providedSecret));
  if (!secretOk) {
    return errorResponse(401, 'Invalid webhook secret token', 'UNAUTHORIZED');
  }

  const parsed = await readOptionalJsonBody(request, { requireJsonContentType: false });
  if (!parsed.ok) {
    return bodyErrorResponse(parsed);
  }

  const appUrl = resolveTelegramAppUrl(env, new URL(request.url).origin);
  const work = processTelegramWebhookUpdate(parsed.data, env, appUrl).catch((err) => {
    logStructured('error', 'telegram_webhook_error', { message: err?.message || String(err) });
  });

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(work);
  } else {
    await work;
  }

  return jsonResponse({ ok: true });
}

async function verifyTelegramMiniAppInitData(initData, botToken) {
  const params = new URLSearchParams(initData);
  const hashHex = params.get('hash');
  if (!hashHex) return { ok: false, reason: 'missing_hash' };

  const hashBytes = hexToBytes(hashHex);
  if (!hashBytes || hashBytes.length !== 32) {
    return { ok: false, reason: 'invalid_hash_format' };
  }

  const authDate = Number(params.get('auth_date'));
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || authDate <= 0 || nowSec - authDate > MINIAPP_AUTH_MAX_AGE_SECONDS) {
    return { ok: false, reason: 'expired_auth_date' };
  }

  params.delete('hash');
  const entries = Array.from(params.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join('\n');

  const webAppKey = await importHmacKey(textEncoder.encode('WebAppData'), ['sign']);
  const secretKeyBytes = await crypto.subtle.sign('HMAC', webAppKey, textEncoder.encode(botToken));
  const dataVerifyKey = await importHmacKey(secretKeyBytes, ['verify']);

  const verified = await crypto.subtle.verify(
    'HMAC',
    dataVerifyKey,
    hashBytes,
    textEncoder.encode(dataCheckString)
  );
  if (!verified) {
    return { ok: false, reason: 'invalid_signature' };
  }

  const rawUser = params.get('user');
  if (!rawUser) {
    return { ok: false, reason: 'missing_user' };
  }
  try {
    const tgUser = JSON.parse(rawUser);
    if (!tgUser || tgUser.id === undefined || tgUser.id === null) {
      return { ok: false, reason: 'invalid_user' };
    }
    return { ok: true, tgUser };
  } catch {
    return { ok: false, reason: 'invalid_user_json' };
  }
}

export async function handleTelegramMiniAppAuth(request, env) {
  if (!env?.TELEGRAM_BOT_TOKEN) {
    return errorResponse(503, 'Telegram bot token is not configured', 'TELEGRAM_NOT_CONFIGURED');
  }

  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return bodyErrorResponse(parsed);
  }
  const initData = parsed.data.initData;
  if (typeof initData !== 'string' || !initData.trim()) {
    return errorResponse(400, 'initData is required', 'VALIDATION_ERROR');
  }

  const verification = await verifyTelegramMiniAppInitData(initData, env.TELEGRAM_BOT_TOKEN);
  if (!verification.ok) {
    return errorResponse(401, 'Invalid Telegram Mini App authentication data', 'INVALID_INIT_DATA');
  }

  const tgUser = verification.tgUser;
  const telegramUser = {
    id: String(tgUser.id),
    username: tgUser.username || null,
    firstName: tgUser.first_name || '',
    first_name: tgUser.first_name || '',
    lastName: tgUser.last_name || '',
    last_name: tgUser.last_name || '',
    photoUrl: tgUser.photo_url || null
  };

  const userRow = await env.DB.prepare('SELECT * FROM users WHERE telegram_chat_id = ?')
    .bind(telegramUser.id)
    .first();

  if (!userRow) {
    return jsonResponse({
      ok: true,
      linked: false,
      telegramUser
    });
  }

  if (!env?.SESSION_SECRET) {
    return errorResponse(500, 'Session secret is not configured', 'SESSION_SECRET_MISSING');
  }

  const nowIso = new Date().toISOString();
  await touchUserLastActiveStmt(env.DB, userRow.id, nowIso).run();

  const url = new URL(request.url);
  const sessionToken = await issueSessionToken(userRow, env.SESSION_SECRET);
  const headers = new Headers();
  appendSessionCookie(headers, sessionToken, url);

  return jsonResponse(
    {
      ok: true,
      linked: true,
      user: formatUser({ ...userRow, last_active_at: nowIso }),
      telegramUser
    },
    200,
    headers
  );
}
