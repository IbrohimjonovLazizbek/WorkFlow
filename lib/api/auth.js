import {
  DEFAULT_TIMEZONE,
  OWNER_ADMIN_EMAIL,
  fetchWithTimeout,
  jsonResponse,
  redirectResponse,
  resolveReminderHour,
  sanitizeBotUsername
} from '../shared.js';
import {
  OAUTH_TTL_SECONDS,
  SESSION_TTL_SECONDS,
  appendOAuthCookie,
  appendSessionCookie,
  clearOAuthCookie,
  clearSessionCookie,
  computePkceChallenge,
  constantTimeEqualStrings,
  generateRandomBase64Url,
  parseCookies,
  signTokenPayload,
  verifyTokenPayload
} from './crypto.js';

export function isAdminUser(userRow) {
  const rawEmail = userRow?.email;
  if (typeof rawEmail !== 'string') return false;
  return rawEmail.trim().toLowerCase() === OWNER_ADMIN_EMAIL;
}

export function formatUser(row) {
  return {
    id: row.id,
    email: row.email || null,
    name: row.name || row.email || 'TaskFlow User',
    avatarUrl: row.avatar_url || null,
    isAdmin: isAdminUser(row),
    timezone: row.timezone || DEFAULT_TIMEZONE,
    telegramChatId: row.telegram_chat_id || null,
    telegramLinked: Boolean(row.telegram_chat_id),
    telegramUsername: row.telegram_username || null,
    telegramNotificationsEnabled:
      row.telegram_notifications_enabled === null || row.telegram_notifications_enabled === undefined
        ? true
        : Boolean(row.telegram_notifications_enabled),
    morningReminderHour: resolveReminderHour(row.morning_reminder_hour, 8),
    eveningReminderHour: resolveReminderHour(row.evening_reminder_hour, 21),
    lastActiveAt: row.last_active_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export async function issueSessionToken(userRow, secret) {
  const sessionVersion = Number(userRow?.session_version) || 0;
  return signTokenPayload(
    {
      typ: 'session',
      uid: userRow.id,
      sv: sessionVersion,
      exp: Date.now() + SESSION_TTL_SECONDS * 1000
    },
    secret
  );
}

export async function authenticateRequest(request, env) {
  if (!env?.DB || !env?.SESSION_SECRET) {
    return null;
  }
  const cookies = parseCookies(request);
  const sessionToken = cookies.get('tf_session');
  if (!sessionToken) return null;

  const payload = await verifyTokenPayload(sessionToken, env.SESSION_SECRET, 'session');
  if (!payload || typeof payload.uid !== 'string' || !payload.uid) {
    return null;
  }

  const userRow = await env.DB.prepare('SELECT * FROM users WHERE id = ?')
    .bind(payload.uid)
    .first();
  if (!userRow) return null;

  // Server-side revocation check via session_version
  const expectedVersion = Number(userRow.session_version) || 0;
  const tokenVersion = Number(payload.sv) || 0;
  if (tokenVersion !== expectedVersion) {
    return null;
  }

  return {
    userId: userRow.id,
    userRow,
    user: formatUser(userRow)
  };
}

export function handleAuthStatus(request, env) {
  const url = new URL(request.url);
  return jsonResponse({
    googleConfigured: Boolean(env?.GOOGLE_CLIENT_ID && env?.GOOGLE_CLIENT_SECRET),
    telegramConfigured: Boolean(env?.TELEGRAM_BOT_TOKEN),
    telegramBotUsername: sanitizeBotUsername(env?.TELEGRAM_BOT_USERNAME),
    sessionConfigured: Boolean(env?.SESSION_SECRET),
    origin: url.origin
  });
}

export async function handleGoogleAuthStart(request, env) {
  const url = new URL(request.url);
  if (!env?.GOOGLE_CLIENT_ID || !env?.GOOGLE_CLIENT_SECRET) {
    return redirectResponse(`${url.origin}/?auth_error=google_not_configured`);
  }
  if (!env?.SESSION_SECRET) {
    return redirectResponse(`${url.origin}/?auth_error=session_secret_missing`);
  }

  const codeVerifier = generateRandomBase64Url(32);
  const codeChallenge = await computePkceChallenge(codeVerifier);
  const state = generateRandomBase64Url(16);

  const oauthCookieToken = await signTokenPayload(
    {
      typ: 'oauth',
      state,
      code_verifier: codeVerifier,
      exp: Date.now() + OAUTH_TTL_SECONDS * 1000
    },
    env.SESSION_SECRET
  );

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', `${url.origin}/api/auth/google/callback`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', 'openid email profile');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('prompt', 'select_account');

  const headers = new Headers();
  appendOAuthCookie(headers, oauthCookieToken, url);
  return redirectResponse(authUrl.toString(), headers);
}

export async function handleGoogleAuthCallback(request, env) {
  const url = new URL(request.url);
  const clearHeaders = new Headers();
  clearOAuthCookie(clearHeaders, url);

  if (!env?.DB) {
    return redirectResponse(`${url.origin}/?auth_error=database_not_configured`, clearHeaders);
  }
  if (!env?.GOOGLE_CLIENT_ID || !env?.GOOGLE_CLIENT_SECRET) {
    return redirectResponse(`${url.origin}/?auth_error=google_not_configured`, clearHeaders);
  }
  if (!env?.SESSION_SECRET) {
    return redirectResponse(`${url.origin}/?auth_error=session_secret_missing`, clearHeaders);
  }

  const oauthError = url.searchParams.get('error');
  if (oauthError) {
    return redirectResponse(`${url.origin}/?auth_error=oauth_cancelled`, clearHeaders);
  }

  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state) {
    return redirectResponse(`${url.origin}/?auth_error=oauth_exchange_failed`, clearHeaders);
  }

  const cookies = parseCookies(request);
  const oauthCookie = cookies.get('tf_oauth');
  const oauthPayload = await verifyTokenPayload(oauthCookie, env.SESSION_SECRET, 'oauth');
  if (!oauthPayload || typeof oauthPayload.state !== 'string' || typeof oauthPayload.code_verifier !== 'string') {
    return redirectResponse(`${url.origin}/?auth_error=oauth_expired`, clearHeaders);
  }

  const stateMatches = await constantTimeEqualStrings(oauthPayload.state, state);
  if (!stateMatches) {
    return redirectResponse(`${url.origin}/?auth_error=oauth_state_mismatch`, clearHeaders);
  }

  const tokenParams = new URLSearchParams({
    code,
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    redirect_uri: `${url.origin}/api/auth/google/callback`,
    grant_type: 'authorization_code',
    code_verifier: oauthPayload.code_verifier
  });

  let tokenData;
  try {
    const tokenRes = await fetchWithTimeout('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenParams.toString()
    });
    if (!tokenRes.ok) {
      return redirectResponse(`${url.origin}/?auth_error=oauth_exchange_failed`, clearHeaders);
    }
    tokenData = await tokenRes.json();
  } catch {
    return redirectResponse(`${url.origin}/?auth_error=oauth_exchange_failed`, clearHeaders);
  }

  if (!tokenData?.access_token) {
    return redirectResponse(`${url.origin}/?auth_error=oauth_exchange_failed`, clearHeaders);
  }

  let profile;
  try {
    const userInfoRes = await fetchWithTimeout('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    if (!userInfoRes.ok) {
      return redirectResponse(`${url.origin}/?auth_error=oauth_exchange_failed`, clearHeaders);
    }
    profile = await userInfoRes.json();
  } catch {
    return redirectResponse(`${url.origin}/?auth_error=oauth_exchange_failed`, clearHeaders);
  }

  if (!profile?.sub) {
    return redirectResponse(`${url.origin}/?auth_error=oauth_exchange_failed`, clearHeaders);
  }

  // Enforce verified Google email for identity & single-owner admin assurance
  if (profile.email_verified !== true) {
    return redirectResponse(`${url.origin}/?auth_error=email_not_verified`, clearHeaders);
  }

  const googleSub = String(profile.sub);
  const email = typeof profile.email === 'string' ? profile.email.trim() : null;
  if (!email) {
    return redirectResponse(`${url.origin}/?auth_error=email_not_verified`, clearHeaders);
  }
  const name = typeof profile.name === 'string' && profile.name.trim()
    ? profile.name.trim()
    : (email || 'TaskFlow User');
  const avatarUrl = typeof profile.picture === 'string' ? profile.picture.trim() : null;
  const nowIso = new Date().toISOString();

  const existingUser = await env.DB.prepare('SELECT id, session_version FROM users WHERE google_sub = ?')
    .bind(googleSub)
    .first();

  let userId;
  let sessionVersion = 0;
  if (existingUser) {
    userId = existingUser.id;
    sessionVersion = Number(existingUser.session_version) || 0;
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE users
         SET email = COALESCE(?, email),
             name = COALESCE(?, name),
             avatar_url = COALESCE(?, avatar_url),
             last_active_at = ?,
             updated_at = ?
         WHERE id = ?`
      ).bind(email, name, avatarUrl, nowIso, nowIso, userId),
      env.DB.prepare(
        `INSERT OR IGNORE INTO user_settings (
          user_id, daily_goal_tasks, daily_goal_minutes, sound_enabled, user_name, show_completed, theme, updated_at
        ) VALUES (?, 5, 120, 1, ?, 1, 'light', ?)`
      ).bind(userId, name.slice(0, 60) || 'Daily Workspace', nowIso)
    ]);
  } else {
    userId = `usr_${crypto.randomUUID()}`;
    sessionVersion = 0;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (
          id, google_sub, email, name, avatar_url, session_version, last_active_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`
      ).bind(userId, googleSub, email, name, avatarUrl, nowIso, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO user_settings (
          user_id, daily_goal_tasks, daily_goal_minutes, sound_enabled, user_name, show_completed, theme, updated_at
        ) VALUES (?, 5, 120, 1, ?, 1, 'light', ?)`
      ).bind(userId, name.slice(0, 60) || 'Daily Workspace', nowIso)
    ]);
  }

  const sessionToken = await issueSessionToken({ id: userId, session_version: sessionVersion }, env.SESSION_SECRET);

  const responseHeaders = new Headers();
  clearOAuthCookie(responseHeaders, url);
  appendSessionCookie(responseHeaders, sessionToken, url);
  return redirectResponse(`${url.origin}/`, responseHeaders);
}

export async function handleAuthMe(request, env) {
  const session = await authenticateRequest(request, env);
  if (!session) {
    return jsonResponse({ authenticated: false, user: null });
  }
  return jsonResponse({ authenticated: true, user: session.user });
}

export async function handleAuthLogout(request, env) {
  const url = new URL(request.url);
  // Server-side revocation: bump session_version so copied cookies become invalid immediately
  if (env?.DB && env?.SESSION_SECRET) {
    try {
      const session = await authenticateRequest(request, env);
      if (session) {
        await env.DB.prepare(
          'UPDATE users SET session_version = COALESCE(session_version, 0) + 1 WHERE id = ?'
        ).bind(session.userId).run();
      }
    } catch {
      /* still clear client cookie cleanly */
    }
  }
  const headers = new Headers();
  clearSessionCookie(headers, url);
  return jsonResponse({ ok: true }, 200, headers);
}

export async function handleDeleteAccount(request, session, env) {
  const url = new URL(request.url);
  const stmts = [
    env.DB.prepare('DELETE FROM tasks WHERE user_id = ?').bind(session.userId),
    env.DB.prepare('DELETE FROM routines WHERE user_id = ?').bind(session.userId),
    env.DB.prepare('DELETE FROM reflections WHERE user_id = ?').bind(session.userId),
    env.DB.prepare('DELETE FROM user_settings WHERE user_id = ?').bind(session.userId),
    env.DB.prepare('DELETE FROM telegram_link_codes WHERE user_id = ?').bind(session.userId)
  ];
  if (session.userRow?.telegram_chat_id) {
    stmts.push(
      env.DB.prepare('DELETE FROM telegram_chat_states WHERE chat_id = ?').bind(session.userRow.telegram_chat_id)
    );
  }
  stmts.push(env.DB.prepare('DELETE FROM users WHERE id = ?').bind(session.userId));

  await env.DB.batch(stmts);

  const headers = new Headers();
  clearSessionCookie(headers, url);
  return jsonResponse({ ok: true }, 200, headers);
}
