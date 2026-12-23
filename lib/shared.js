export const DEFAULT_TIMEZONE = 'Asia/Tashkent';
export const DEFAULT_PUBLIC_APP_URL = 'https://workflow.myclass.uz';
export const OWNER_ADMIN_EMAIL = 'ibrohimjonovlazizxon@gmail.com';

export const ADMIN_CATEGORY_ORDER = ['work', 'health', 'learning', 'personal', 'admin'];
export const ADMIN_PRIORITY_ORDER = ['high', 'medium', 'low'];

export const VALID_TIME_BLOCKS = new Set(['morning', 'afternoon', 'evening', 'anytime']);
export const VALID_PRIORITIES = new Set(['high', 'medium', 'low']);
export const VALID_CATEGORIES = new Set(['work', 'health', 'learning', 'personal', 'admin']);
export const VALID_STATUSES = new Set(['todo', 'in_progress', 'done']);
export const VALID_TIMER_MODES = new Set(['pomodoro', 'deep', 'break', 'stopwatch']);
export const VALID_TIMER_STATUSES = new Set(['idle', 'running', 'paused', 'completed']);

export const TIMER_DEFAULT_DURATIONS = {
  pomodoro: 1500,
  deep: 3000,
  break: 300,
  stopwatch: 0
};

export const D1_IN_CHUNK_SIZE = 50;
export const DEFAULT_FETCH_TIMEOUT_MS = 10000;

export const textEncoder = new TextEncoder();
export const textDecoder = new TextDecoder();

export function jsonResponse(data, status = 200, extraHeaders = null) {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  if (extraHeaders) {
    for (const [key, value] of extraHeaders.entries()) {
      headers.append(key, value);
    }
  }
  return new Response(JSON.stringify(data), { status, headers });
}

export function errorResponse(status, error, code = 'ERROR', details = undefined) {
  const body = { error, code };
  if (details !== undefined) {
    body.details = details;
  }
  return jsonResponse(body, status);
}

export function redirectResponse(location, extraHeaders = null) {
  const headers = new Headers({
    Location: location,
    'Cache-Control': 'no-store'
  });
  if (extraHeaders) {
    for (const [key, value] of extraHeaders.entries()) {
      headers.append(key, value);
    }
  }
  return new Response(null, { status: 302, headers });
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function sanitizeBotUsername(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/^@+/, '').trim();
  return cleaned || null;
}

export function isValidDateKey(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return false;
  }
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function addDaysToDateKey(dateStr, delta) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta, 12, 0, 0));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

export function resolveValidTimezone(timeZone) {
  return isValidTimeZone(timeZone) ? timeZone.trim() : DEFAULT_TIMEZONE;
}

export function getDateKeyInTimezone(timeZone, date = new Date()) {
  const safeTz = resolveValidTimezone(timeZone);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      parts[part.type] = part.value;
    }
  }
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function getLocalDateAndHour(date, timeZone) {
  const safeTz = resolveValidTimezone(timeZone);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  });

  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      parts[part.type] = part.value;
    }
  }

  return {
    timeZone: safeTz,
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday || '',
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute) % 60
  };
}

export function clampInt(value, min, max, fallback) {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return fallback;
  }
  if (typeof value === 'string' && value.trim() === '') {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

export function resolveReminderHour(raw, fallback) {
  return clampInt(raw, 0, 23, fallback);
}

export function normalizeTime(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(trimmed) ? trimmed : '';
}

export function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function formatMinutes(mins) {
  const total = Math.max(0, Math.round(Number(mins) || 0));
  if (total === 0) return '0m';
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

export function formatHourClock(hour) {
  const h = ((Number(hour) || 0) % 24 + 24) % 24;
  return `${String(h).padStart(2, '0')}:00`;
}

export function formatPriorityBadge(priority) {
  if (priority === 'high') return '🔴';
  if (priority === 'low') return '🟢';
  return '🟡';
}

export function chunkArray(items, chunkSize = D1_IN_CHUNK_SIZE) {
  const chunks = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

export function utf8ByteLength(str) {
  return textEncoder.encode(String(str || '')).length;
}

/**
 * Checks whether a task ID is safe for direct Telegram callback_data encoding
 * (no ':' delimiter and total byte length including prefix+suffix <= 64 bytes).
 */
export function canUseDirectTaskCallback(taskId, maxOverheadBytes) {
  if (typeof taskId !== 'string' || !taskId.length) return false;
  if (taskId.indexOf(':') !== -1) return false;
  return utf8ByteLength(taskId) + maxOverheadBytes <= 64;
}

/**
 * Prefer canonical APP_URL so Telegram WebApp buttons never leak ephemeral
 * *.pages.dev preview origins.
 */
export function resolveTelegramAppUrl(env = null, fallbackOrigin = null) {
  const envUrl = typeof env?.APP_URL === 'string' ? env.APP_URL.trim().replace(/\/+$/, '') : '';
  if (envUrl && envUrl.startsWith('https://')) {
    return envUrl;
  }
  if (typeof fallbackOrigin === 'string' && fallbackOrigin.startsWith('https://')) {
    try {
      const host = new URL(fallbackOrigin).hostname;
      if (!host.endsWith('.pages.dev')) {
        return fallbackOrigin.replace(/\/+$/, '');
      }
    } catch {
      /* ignore malformed fallback */
    }
  }
  return DEFAULT_PUBLIC_APP_URL;
}

export async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
  const opts = { ...options };
  if (!opts.signal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    opts.signal = AbortSignal.timeout(timeoutMs);
  }
  return fetch(url, opts);
}

export function computeTimerEndsAtMs(timerObj) {
  if (!timerObj || typeof timerObj !== 'object') return null;
  if (timerObj.status !== 'running' || timerObj.mode === 'stopwatch') return null;
  const startedAtMs = Number(timerObj.startedAtMs);
  const durationSeconds = Number(timerObj.durationSeconds);
  if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) return null;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;
  const elapsedBefore = Math.max(0, Number(timerObj.elapsedBeforePauseSeconds) || 0);
  return startedAtMs + Math.max(0, durationSeconds - elapsedBefore) * 1000;
}

export function isTelegramBlockedResponse(status, detail) {
  if (status === 403) return true;
  if (status === 400 && /chat not found|user is deactivated|bot was blocked|bot can't initiate/i.test(String(detail || ''))) {
    return true;
  }
  return false;
}

export async function callTelegramApi(botToken, method, body, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
  if (!botToken) {
    return { ok: false, status: 0, blocked: false, retryAfterSec: 0, error: 'TELEGRAM_BOT_TOKEN is not configured' };
  }
  try {
    const response = await fetchWithTimeout(
      `https://api.telegram.org/bot${botToken}/${method}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      },
      timeoutMs
    );
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      if (method === 'editMessageText' && detail.includes('message is not modified')) {
        return { ok: true, status: response.status, blocked: false, retryAfterSec: 0, unchanged: true };
      }
      let retryAfterSec = 0;
      if (response.status === 429) {
        try {
          const parsed = JSON.parse(detail);
          retryAfterSec = Math.max(0, Number(parsed?.parameters?.retry_after) || 1);
        } catch {
          retryAfterSec = 1;
        }
      }
      return {
        ok: false,
        status: response.status,
        blocked: isTelegramBlockedResponse(response.status, detail),
        retryAfterSec,
        error: detail || `Telegram HTTP ${response.status}`
      };
    }
    const payload = await response.json().catch(() => ({ ok: true }));
    if (payload && payload.ok === false) {
      const desc = payload.description || '';
      return {
        ok: false,
        status: payload.error_code || response.status,
        blocked: isTelegramBlockedResponse(payload.error_code || 0, desc),
        retryAfterSec: Math.max(0, Number(payload?.parameters?.retry_after) || 0),
        error: desc || 'Telegram API error',
        payload
      };
    }
    return { ok: true, status: response.status, blocked: false, retryAfterSec: 0, payload };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      blocked: false,
      retryAfterSec: 0,
      error: err?.message || 'Telegram network error'
    };
  }
}

export async function sendTelegramMessage(botToken, chatId, text, replyMarkup = null, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
  const body = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  if (replyMarkup) {
    body.reply_markup = replyMarkup;
  }
  return callTelegramApi(botToken, 'sendMessage', body, timeoutMs);
}

export function logStructured(level, event, fields = {}) {
  const entry = JSON.stringify({
    level,
    event,
    ts: new Date().toISOString(),
    ...fields
  });
  if (level === 'error') console.error(entry);
  else if (level === 'warn') console.warn(entry);
  else console.log(entry);
}

export function computeStreakFromDoneDates(doneDatesSet, todayDateKey) {
  if (!doneDatesSet || doneDatesSet.size === 0) return 0;
  let streak = 0;
  let cursor = doneDatesSet.has(todayDateKey) ? todayDateKey : addDaysToDateKey(todayDateKey, -1);
  while (doneDatesSet.has(cursor)) {
    streak += 1;
    cursor = addDaysToDateKey(cursor, -1);
  }
  return streak;
}
