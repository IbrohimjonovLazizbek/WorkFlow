import {
  DEFAULT_TIMEZONE,
  addDaysToDateKey,
  canUseDirectTaskCallback,
  computeStreakFromDoneDates,
  computeTimerEndsAtMs,
  escapeHtml,
  formatMinutes,
  formatPriorityBadge,
  getLocalDateAndHour,
  jsonResponse,
  logStructured,
  resolveReminderHour,
  resolveTelegramAppUrl,
  safeJsonParse,
  sendTelegramMessage
} from '../../lib/shared.js';

export { getLocalDateAndHour };

const MAX_SENDS_PER_TICK = 40;

function parseScheduledTimeMinutes(hhmm) {
  if (typeof hhmm !== 'string') return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function buildMorningMessage(user, dateKey, tasks, settings) {
  const displayName = escapeHtml(user.name || settings?.user_name || 'there');
  const goalTasks = Number(settings?.daily_goal_tasks) || 5;
  const openTasks = tasks.filter((t) => t.status !== 'done');
  const doneCount = tasks.length - openTasks.length;

  const lines = [
    `☀️ <b>Good morning, ${displayName}!</b>`,
    `📅 Agenda for <code>${escapeHtml(dateKey)}</code> (${escapeHtml(user.timezone || DEFAULT_TIMEZONE)})`,
    ''
  ];

  if (tasks.length === 0) {
    lines.push('No tasks planned for today yet.');
    lines.push('Tap <b>➕ Add Task</b> below or send <code>/add Your task title</code>.');
  } else {
    const preview = tasks.slice(0, 10);
    preview.forEach((task, idx) => {
      const icon = task.status === 'done' ? '✅' : formatPriorityBadge(task.priority);
      const timeHint = task.scheduled_time ? ` (${escapeHtml(task.scheduled_time)})` : '';
      lines.push(`${idx + 1}. ${icon} ${escapeHtml(task.title)}${timeHint}`);
    });
    if (tasks.length > preview.length) {
      lines.push(`<i>…and ${tasks.length - preview.length} more task(s)</i>`);
    }
    lines.push('');
    lines.push(`🎯 Daily goal: <b>${doneCount}/${goalTasks}</b> completed • Open: <b>${openTasks.length}</b>`);
  }

  return lines.join('\n');
}

function buildEveningMessage(user, dateKey, tasks, settings) {
  const displayName = escapeHtml(user.name || settings?.user_name || 'there');
  const goalTasks = Number(settings?.daily_goal_tasks) || 5;
  const goalMinutes = Number(settings?.daily_goal_minutes) || 120;
  const total = tasks.length;
  const doneTasks = tasks.filter((t) => t.status === 'done');
  const openTasks = tasks.filter((t) => t.status !== 'done');
  const actualMinutes = tasks.reduce((sum, t) => sum + (Number(t.actual_minutes) || 0), 0);
  const pct = total > 0 ? Math.round((doneTasks.length / total) * 100) : 0;

  const lines = [
    `🌙 <b>Evening check-in, ${displayName}</b>`,
    `📅 Summary for <code>${escapeHtml(dateKey)}</code>`,
    '',
    `✅ Completed: <b>${doneTasks.length}/${total}</b> (${pct}%)`,
    `🎯 Daily goal: <b>${doneTasks.length}/${goalTasks}</b> tasks`,
    `⏱️ Focus logged: <b>${formatMinutes(actualMinutes)}</b> / ${formatMinutes(goalMinutes)}`
  ];

  if (openTasks.length > 0) {
    lines.push('');
    lines.push(`📌 <b>Remaining (${openTasks.length}):</b>`);
    openTasks.slice(0, 5).forEach((task) => {
      lines.push(`• ${escapeHtml(task.title)}`);
    });
    if (openTasks.length > 5) {
      lines.push(`<i>…and ${openTasks.length - 5} more</i>`);
    }
  } else if (total > 0) {
    lines.push('');
    lines.push('🎉 All planned tasks for today are complete!');
  }

  lines.push('');
  lines.push('Use the buttons below to check tasks, trigger routines, or review stats.');
  return lines.join('\n');
}

function buildWeeklyScorecardMessage(user, dateKey, weekTasks, weekReflections, doneDates) {
  const displayName = escapeHtml(user.name || 'there');
  const startDate = addDaysToDateKey(dateKey, -6);
  const total = weekTasks.length;
  const done = weekTasks.filter((t) => t.status === 'done').length;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const totalFocus = weekTasks.reduce((sum, t) => sum + (Number(t.actual_minutes) || 0), 0);

  const catLabels = {
    work: '💼 Work',
    health: '💚 Health',
    learning: '📚 Learning',
    personal: '🏠 Personal',
    admin: '🗂 Admin'
  };
  const catCounts = {};
  for (const t of weekTasks) {
    const k = t.category || 'work';
    catCounts[k] = (catCounts[k] || 0) + (t.status === 'done' ? 2 : 1);
  }
  const topCatKey = Object.keys(catCounts).sort((a, b) => catCounts[b] - catCounts[a])[0];
  const topCatText = topCatKey ? (catLabels[topCatKey] || topCatKey) : '—';

  const moodValues = weekReflections
    .map((r) => Number(r.mood))
    .filter((m) => Number.isFinite(m) && m >= 1 && m <= 5);
  const avgMood = moodValues.length > 0
    ? `${(moodValues.reduce((s, v) => s + v, 0) / moodValues.length).toFixed(1)}/5`
    : 'Not logged';

  const streak = computeStreakFromDoneDates(doneDates, dateKey);

  const openLeft = weekTasks.filter((t) => t.status !== 'done').slice(0, 3);
  const lines = [
    `🏆 <b>Weekly Scorecard for ${displayName}</b>`,
    `📆 <code>${escapeHtml(startDate)}</code> → <code>${escapeHtml(dateKey)}</code>`,
    '',
    `✅ Completion: <b>${done}/${total}</b> tasks (${pct}%)`,
    `⏱️ Total Focus: <b>${formatMinutes(totalFocus)}</b>`,
    `🏅 Top Focus Area: <b>${escapeHtml(topCatText)}</b>`,
    `😊 Avg Mood: <b>${escapeHtml(avgMood)}</b>`,
    `🔥 Active Streak: <b>${streak} day(s)</b>`
  ];

  if (openLeft.length > 0) {
    lines.push('');
    lines.push('📋 <b>Roll into next week:</b>');
    openLeft.forEach((t) => {
      lines.push(`• ${escapeHtml(t.title)}`);
    });
  }

  return lines.join('\n');
}

function buildBriefingInlineKeyboard(appUrl) {
  return {
    inline_keyboard: [
      [
        { text: "📋 Today's Tasks", callback_data: 'act:today' },
        { text: '➕ Add Task', callback_data: 'act:add' }
      ],
      [
        { text: '🔄 Routines', callback_data: 'act:routines' },
        { text: '📊 Stats', callback_data: 'act:stats' },
        { text: '🌐 Open TaskFlow', web_app: { url: appUrl } }
      ]
    ]
  };
}

function buildTaskAlertInlineKeyboard(task, dateKey, idx) {
  // Check overhead for the LONGEST button payload (`ts:<id>:60` -> 6 bytes overhead, no ':')
  const canDirect = canUseDirectTaskCallback(task.id, 6);
  const doneCb = canDirect ? `t:${task.id}` : `ti:${dateKey}:${idx}`;
  const snoozeCb = canDirect ? `ts:${task.id}:60` : `tsi:${dateKey}:${idx}:60`;
  return {
    inline_keyboard: [
      [
        { text: '✅ Mark Done', callback_data: doneCb },
        { text: '⏰ Snooze +1h', callback_data: snoozeCb }
      ],
      [
        { text: "📋 Today's Tasks", callback_data: 'act:today' },
        { text: '➕ Add Task', callback_data: 'act:add' }
      ]
    ]
  };
}

function computeDeltaMinutesAcrossMidnight(taskDateKey, taskMinutes, userDateKey, userMinutes) {
  if (taskDateKey === userDateKey) {
    return taskMinutes - userMinutes;
  }
  const nextDay = addDaysToDateKey(userDateKey, 1);
  if (taskDateKey === nextDay) {
    return taskMinutes + 1440 - userMinutes;
  }
  const prevDay = addDaysToDateKey(userDateKey, -1);
  if (taskDateKey === prevDay) {
    return taskMinutes - 1440 - userMinutes;
  }
  return 9999;
}

export async function runHourlyBriefings(env, now = new Date()) {
  if (!env?.DB || !env?.TELEGRAM_BOT_TOKEN) {
    return {
      ok: false,
      skipped: true,
      reason: 'missing_bindings',
      sentMorning: 0,
      sentEvening: 0,
      sentWeekly: 0,
      sentTaskAlerts: 0,
      sentTimerAlerts: 0,
      disabledBlocked: 0,
      errors: 0
    };
  }

  const utcDate = now.toISOString().slice(0, 10);
  const windowStart = addDaysToDateKey(utcDate, -1);
  const windowEnd = addDaysToDateKey(utcDate, 2);

  // Two bulk D1 queries instead of N+1 unconditional per-user queries every 5 minutes
  const [usersRes, scheduledTasksRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT id, name, email, timezone, telegram_chat_id,
              telegram_notifications_enabled,
              morning_reminder_hour, evening_reminder_hour,
              last_morning_sent_date, last_evening_sent_date,
              last_weekly_sent_date, active_timer_json, timer_notified_for
       FROM users
       WHERE telegram_chat_id IS NOT NULL
         AND telegram_chat_id != ''
         AND COALESCE(telegram_notifications_enabled, 1) = 1`
    ),
    env.DB.prepare(
      `SELECT id, user_id, title, date, status, priority, scheduled_time, estimated_minutes, alert_sent_for
       FROM tasks
       WHERE status != 'done'
         AND scheduled_time IS NOT NULL
         AND scheduled_time != ''
         AND date >= ? AND date <= ?
       ORDER BY date ASC, sort_order ASC, created_at ASC`
    ).bind(windowStart, windowEnd)
  ]);

  const users = usersRes?.results || [];
  const scheduledTasksByUser = new Map();
  for (const t of scheduledTasksRes?.results || []) {
    let list = scheduledTasksByUser.get(t.user_id);
    if (!list) {
      list = [];
      scheduledTasksByUser.set(t.user_id, list);
    }
    list.push(t);
  }

  let sentMorning = 0;
  let sentEvening = 0;
  let sentWeekly = 0;
  let sentTaskAlerts = 0;
  let sentTimerAlerts = 0;
  let disabledBlocked = 0;
  let errors = 0;
  let sendsThisTick = 0;

  const appUrl = resolveTelegramAppUrl(env);
  const disableUserNotifications = async (userId) => {
    // Do NOT touch updated_at or last_active_at so cron never falsifies Admin DAU!
    await env.DB.prepare('UPDATE users SET telegram_notifications_enabled = 0 WHERE id = ?')
      .bind(userId)
      .run();
    disabledBlocked += 1;
  };

  for (const user of users) {
    if (sendsThisTick >= MAX_SENDS_PER_TICK) {
      break;
    }

    try {
      const { dateKey, weekday, hour, minute } = getLocalDateAndHour(now, user.timezone);
      const morningHour = resolveReminderHour(user.morning_reminder_hour, 8);
      const eveningHour = resolveReminderHour(user.evening_reminder_hour, 21);
      const nowMinutes = hour * 60 + minute;

      const shouldMorning = hour === morningHour && user.last_morning_sent_date !== dateKey;
      const shouldEvening = hour === eveningHour && user.last_evening_sent_date !== dateKey;
      const shouldWeekly = weekday === 'Sun' && hour === eveningHour && user.last_weekly_sent_date !== dateKey;

      let userDisabled = false;

      // Only query user's full day tasks & settings when a briefing is actually due
      if (shouldMorning || shouldEvening) {
        const [tasksRes, settingsRes] = await env.DB.batch([
          env.DB.prepare(
            `SELECT id, title, status, priority, scheduled_time, time_block, estimated_minutes, actual_minutes
             FROM tasks
             WHERE user_id = ? AND date = ?
             ORDER BY sort_order ASC, created_at ASC`
          ).bind(user.id, dateKey),
          env.DB.prepare(
            'SELECT daily_goal_tasks, daily_goal_minutes, user_name FROM user_settings WHERE user_id = ?'
          ).bind(user.id)
        ]);
        const dayTasks = tasksRes?.results || [];
        const settings = settingsRes?.results?.[0] || null;

        if (shouldMorning && sendsThisTick < MAX_SENDS_PER_TICK) {
          sendsThisTick += 1;
          const res = await sendTelegramMessage(
            env.TELEGRAM_BOT_TOKEN,
            user.telegram_chat_id,
            buildMorningMessage(user, dateKey, dayTasks, settings),
            buildBriefingInlineKeyboard(appUrl)
          );
          if (res.ok) {
            await env.DB.prepare('UPDATE users SET last_morning_sent_date = ? WHERE id = ?')
              .bind(dateKey, user.id).run();
            sentMorning += 1;
          } else if (res.blocked) {
            await disableUserNotifications(user.id);
            userDisabled = true;
          } else {
            errors += 1;
            logStructured('error', 'cron_morning_send_failed', { userId: user.id, status: res.status, error: res.error });
          }
        }

        if (!userDisabled && shouldEvening && sendsThisTick < MAX_SENDS_PER_TICK) {
          sendsThisTick += 1;
          const res = await sendTelegramMessage(
            env.TELEGRAM_BOT_TOKEN,
            user.telegram_chat_id,
            buildEveningMessage(user, dateKey, dayTasks, settings),
            buildBriefingInlineKeyboard(appUrl)
          );
          if (res.ok) {
            await env.DB.prepare('UPDATE users SET last_evening_sent_date = ? WHERE id = ?')
              .bind(dateKey, user.id).run();
            sentEvening += 1;
          } else if (res.blocked) {
            await disableUserNotifications(user.id);
            userDisabled = true;
          } else {
            errors += 1;
            logStructured('error', 'cron_evening_send_failed', { userId: user.id, status: res.status, error: res.error });
          }
        }
      }

      if (!userDisabled && shouldWeekly && sendsThisTick < MAX_SENDS_PER_TICK) {
        const weekStart = addDaysToDateKey(dateKey, -6);
        const [weekTasksRes, weekRefsRes, streakRes] = await env.DB.batch([
          env.DB.prepare(
            'SELECT status, category, actual_minutes, title FROM tasks WHERE user_id = ? AND date >= ? AND date <= ?'
          ).bind(user.id, weekStart, dateKey),
          env.DB.prepare(
            'SELECT mood FROM reflections WHERE user_id = ? AND date >= ? AND date <= ?'
          ).bind(user.id, weekStart, dateKey),
          env.DB.prepare(
            "SELECT DISTINCT date FROM tasks WHERE user_id = ? AND status = 'done' AND date <= ? ORDER BY date DESC"
          ).bind(user.id, dateKey)
        ]);
        const doneDates = new Set((streakRes?.results || []).map((r) => r.date));
        sendsThisTick += 1;
        const res = await sendTelegramMessage(
          env.TELEGRAM_BOT_TOKEN,
          user.telegram_chat_id,
          buildWeeklyScorecardMessage(user, dateKey, weekTasksRes?.results || [], weekRefsRes?.results || [], doneDates),
          buildBriefingInlineKeyboard(appUrl)
        );
        if (res.ok) {
          await env.DB.prepare('UPDATE users SET last_weekly_sent_date = ? WHERE id = ?')
            .bind(dateKey, user.id).run();
          sentWeekly += 1;
        } else if (res.blocked) {
          await disableUserNotifications(user.id);
          userDisabled = true;
        } else {
          errors += 1;
          logStructured('error', 'cron_weekly_send_failed', { userId: user.id, status: res.status, error: res.error });
        }
      }

      // Cross-midnight-safe scheduled_time alerts (-4m grace to +10m advance window)
      if (!userDisabled) {
        const candidates = scheduledTasksByUser.get(user.id) || [];
        for (const task of candidates) {
          if (sendsThisTick >= MAX_SENDS_PER_TICK) break;
          const schedMinutes = parseScheduledTimeMinutes(task.scheduled_time);
          if (schedMinutes === null) continue;
          const delta = computeDeltaMinutesAcrossMidnight(task.date, schedMinutes, dateKey, nowMinutes);
          if (delta < -4 || delta > 10) continue;

          const alertKey = `${task.date} ${task.scheduled_time}`;
          if (task.alert_sent_for === alertKey) continue;

          // Resolve task's true 0-based day index only if fallback callback is needed
          let fallbackIdx = 0;
          if (!canUseDirectTaskCallback(task.id, 6)) {
            const idxRes = await env.DB.prepare(
              'SELECT id FROM tasks WHERE user_id = ? AND date = ? ORDER BY sort_order ASC, created_at ASC'
            ).bind(user.id, task.date).all();
            const found = (idxRes?.results || []).findIndex((r) => r.id === task.id);
            fallbackIdx = found >= 0 ? found : 0;
          }

          const priIcon = formatPriorityBadge(task.priority);
          const whenLabel = delta > 0 ? `in ${delta} min` : (delta === 0 ? 'now' : `${Math.abs(delta)}m ago`);
          const alertMsg = [
            `⏰ <b>Scheduled Task (${escapeHtml(task.scheduled_time)} • ${whenLabel})</b>`,
            `${priIcon} <b>${escapeHtml(task.title)}</b>`,
            task.estimated_minutes ? `⏱️ Est: ${formatMinutes(task.estimated_minutes)}` : ''
          ].filter(Boolean).join('\n');

          sendsThisTick += 1;
          const res = await sendTelegramMessage(
            env.TELEGRAM_BOT_TOKEN,
            user.telegram_chat_id,
            alertMsg,
            buildTaskAlertInlineKeyboard(task, task.date, fallbackIdx)
          );
          if (res.ok) {
            await env.DB.prepare('UPDATE tasks SET alert_sent_for = ? WHERE id = ? AND user_id = ?')
              .bind(alertKey, task.id, user.id).run();
            sentTaskAlerts += 1;
          } else if (res.blocked) {
            await disableUserNotifications(user.id);
            userDisabled = true;
            break;
          } else {
            errors += 1;
            logStructured('error', 'cron_task_alert_failed', { userId: user.id, taskId: task.id, status: res.status, error: res.error });
          }
        }
      }

      // Cross-device focus timer completion ping (also marks D1 timer completed)
      if (!userDisabled && user.active_timer_json && sendsThisTick < MAX_SENDS_PER_TICK) {
        const tState = safeJsonParse(user.active_timer_json, null);
        const endsAtMs = computeTimerEndsAtMs(tState);
        if (tState && endsAtMs !== null && now.getTime() >= endsAtMs) {
          const elapsedBefore = Math.max(0, Number(tState.elapsedBeforePauseSeconds) || 0);
          const notifyKey = `${tState.startedAtMs}:${tState.durationSeconds}:${elapsedBefore}`;
          if (user.timer_notified_for !== notifyKey) {
            let taskTitle = '';
            if (tState.attachedTaskId) {
              const taskRow = await env.DB.prepare('SELECT title FROM tasks WHERE id = ? AND user_id = ?')
                .bind(tState.attachedTaskId, user.id)
                .first();
              if (taskRow?.title) taskTitle = taskRow.title;
            }
            const modeNames = { pomodoro: 'Pomodoro (25m)', deep: 'Deep Focus (50m)', break: 'Short Break (5m)' };
            const msg = [
              '🔔 <b>Focus Sprint Complete!</b>',
              `Mode: <b>${escapeHtml(modeNames[tState.mode] || tState.mode)}</b>`,
              taskTitle ? `Task: <b>${escapeHtml(taskTitle)}</b>` : 'Great focus block — time for a quick break!'
            ].join('\n');

            sendsThisTick += 1;
            const res = await sendTelegramMessage(
              env.TELEGRAM_BOT_TOKEN,
              user.telegram_chat_id,
              msg,
              buildBriefingInlineKeyboard(appUrl)
            );
            const completedTimer = JSON.stringify({
              ...tState,
              status: 'completed',
              startedAtMs: 0,
              elapsedBeforePauseSeconds: Number(tState.durationSeconds) || elapsedBefore,
              updatedAt: now.toISOString()
            });
            if (res.ok) {
              await env.DB.prepare(
                'UPDATE users SET timer_notified_for = ?, active_timer_json = ? WHERE id = ?'
              ).bind(notifyKey, completedTimer, user.id).run();
              sentTimerAlerts += 1;
            } else if (res.blocked) {
              await env.DB.batch([
                env.DB.prepare('UPDATE users SET telegram_notifications_enabled = 0, timer_notified_for = ?, active_timer_json = ? WHERE id = ?')
                  .bind(notifyKey, completedTimer, user.id)
              ]);
              disabledBlocked += 1;
            } else {
              errors += 1;
              logStructured('error', 'cron_timer_alert_failed', { userId: user.id, status: res.status, error: res.error });
            }
          }
        }
      }
    } catch (err) {
      errors += 1;
      logStructured('error', 'cron_user_error', { userId: user?.id, message: err?.message || String(err) });
    }
  }

  const summary = {
    ok: true,
    checkedUsers: users.length,
    sentMorning,
    sentEvening,
    sentWeekly,
    sentTaskAlerts,
    sentTimerAlerts,
    disabledBlocked,
    errors
  };
  logStructured('info', 'cron_run_complete', summary);
  return summary;
}

export default {
  async scheduled(controller, env, ctx) {
    const runAt = controller?.scheduledTime ? new Date(controller.scheduledTime) : new Date();
    const promise = runHourlyBriefings(env, runAt);
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(promise);
    }
    return promise;
  },

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse({ ok: true, worker: 'taskflow-telegram-cron' });
    }
    return jsonResponse({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  }
};
