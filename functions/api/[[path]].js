import { errorResponse, logStructured } from '../../lib/shared.js';
import {
  authenticateRequest,
  handleAuthLogout,
  handleAuthMe,
  handleAuthStatus,
  handleDeleteAccount,
  handleGoogleAuthCallback,
  handleGoogleAuthStart,
  isAdminUser
} from '../../lib/api/auth.js';
import { validateCsrfOrigin } from '../../lib/api/crypto.js';
import {
  handleBatchTasks,
  handleCreateRoutine,
  handleCreateTask,
  handleDeleteRoutine,
  handleDeleteTask,
  handleGetWorkspace,
  handleImportWorkspace,
  handlePatchRoutine,
  handlePatchTask,
  handlePutReflection,
  handlePutSettings,
  handlePutTimer
} from '../../lib/api/workspace.js';
import {
  handleTelegramLinkCode,
  handleTelegramMiniAppAuth,
  handleTelegramSendSummary,
  handleTelegramUnlink,
  handleTelegramWebhook
} from '../../lib/api/telegram.js';
import {
  handleAdminDeleteUser,
  handleAdminOverview,
  handleAdminTelegramBroadcast
} from '../../lib/api/admin.js';

export { isAdminUser };

export async function handleApiRequest(request, env, ctx) {
  try {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const rawPath = url.pathname.replace(/\/+$/, '') || '/';
    const segments = rawPath.split('/').filter(Boolean).map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });

    if (segments[0] !== 'api') {
      return errorResponse(404, 'API route not found', 'NOT_FOUND');
    }

    const isWebhook = segments.length === 3 && segments[1] === 'telegram' && segments[2] === 'webhook';

    // Strict same-origin CSRF check for all mutating browser routes (Telegram webhook uses secret token header)
    if (!isWebhook) {
      const csrf = validateCsrfOrigin(request);
      if (!csrf.ok) {
        return errorResponse(403, csrf.reason || 'Cross-origin request rejected', 'CSRF_REJECTED');
      }
    }

    // Public auth & status endpoints
    if (segments.length === 3 && segments[1] === 'auth' && segments[2] === 'status') {
      if (method !== 'GET') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleAuthStatus(request, env);
    }

    if (segments.length === 3 && segments[1] === 'auth' && segments[2] === 'google') {
      if (method !== 'GET') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleGoogleAuthStart(request, env);
    }

    if (segments.length === 4 && segments[1] === 'auth' && segments[2] === 'google' && segments[3] === 'callback') {
      if (method !== 'GET') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleGoogleAuthCallback(request, env);
    }

    if (segments.length === 3 && segments[1] === 'auth' && segments[2] === 'logout') {
      if (method !== 'POST') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleAuthLogout(request, env);
    }

    // All remaining routes require D1 binding
    if (!env?.DB) {
      return errorResponse(500, 'D1 database binding (DB) is not configured', 'DB_NOT_CONFIGURED');
    }

    if (segments.length === 3 && segments[1] === 'auth' && segments[2] === 'me') {
      if (method !== 'GET') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleAuthMe(request, env);
    }

    // Public Telegram webhook & Mini App endpoints (signature/secret verified)
    if (isWebhook) {
      if (method !== 'POST') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleTelegramWebhook(request, env, ctx);
    }

    if (segments.length === 3 && segments[1] === 'telegram' && segments[2] === 'miniapp-auth') {
      if (method !== 'POST') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleTelegramMiniAppAuth(request, env);
    }

    // Authenticated user cabinet endpoints
    const session = await authenticateRequest(request, env);
    if (!session) {
      return errorResponse(401, 'Authentication required', 'UNAUTHORIZED');
    }

    // Single-owner Admin endpoints
    if (segments.length === 3 && segments[1] === 'admin' && segments[2] === 'overview') {
      if (method !== 'GET') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      if (!isAdminUser(session.userRow)) {
        return errorResponse(403, 'Admin access required', 'FORBIDDEN');
      }
      return handleAdminOverview(request, session, env);
    }

    if (segments.length === 4 && segments[1] === 'admin' && segments[2] === 'users') {
      if (method !== 'DELETE') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      if (!isAdminUser(session.userRow)) {
        return errorResponse(403, 'Admin access required', 'FORBIDDEN');
      }
      return handleAdminDeleteUser(segments[3], session, env);
    }

    if (segments.length === 4 && segments[1] === 'admin' && segments[2] === 'telegram' && segments[3] === 'broadcast') {
      if (method !== 'POST') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      if (!isAdminUser(session.userRow)) {
        return errorResponse(403, 'Admin access required', 'FORBIDDEN');
      }
      return handleAdminTelegramBroadcast(request, env);
    }

    // User workspace CRUD
    if (segments.length === 2 && segments[1] === 'workspace') {
      if (method !== 'GET') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleGetWorkspace(session, env);
    }

    if (segments.length === 3 && segments[1] === 'workspace' && segments[2] === 'import') {
      if (method !== 'POST') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleImportWorkspace(request, session, env);
    }

    if (segments.length === 2 && segments[1] === 'settings') {
      if (method !== 'PUT') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handlePutSettings(request, session, env);
    }

    if (segments.length === 2 && segments[1] === 'timer') {
      if (method !== 'PUT') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handlePutTimer(request, session, env);
    }

    if (segments.length === 2 && segments[1] === 'account') {
      if (method !== 'DELETE') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleDeleteAccount(request, session, env);
    }

    if (segments.length === 3 && segments[1] === 'tasks' && segments[2] === 'batch') {
      if (method !== 'POST') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleBatchTasks(request, session, env);
    }

    if (segments.length === 2 && segments[1] === 'tasks') {
      if (method !== 'POST') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleCreateTask(request, session, env);
    }

    if (segments.length === 3 && segments[1] === 'tasks') {
      const taskId = segments[2];
      if (method === 'PATCH') return handlePatchTask(taskId, request, session, env);
      if (method === 'DELETE') return handleDeleteTask(taskId, session, env);
      return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
    }

    if (segments.length === 2 && segments[1] === 'routines') {
      if (method !== 'POST') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleCreateRoutine(request, session, env);
    }

    if (segments.length === 3 && segments[1] === 'routines') {
      const routineId = segments[2];
      if (method === 'PATCH') return handlePatchRoutine(routineId, request, session, env);
      if (method === 'DELETE') return handleDeleteRoutine(routineId, session, env);
      return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
    }

    if (segments.length === 3 && segments[1] === 'reflections') {
      if (method !== 'PUT') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handlePutReflection(segments[2], request, session, env);
    }

    if (segments.length === 3 && segments[1] === 'telegram' && segments[2] === 'link-code') {
      if (method !== 'POST') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleTelegramLinkCode(session, env);
    }

    if (segments.length === 3 && segments[1] === 'telegram' && segments[2] === 'unlink') {
      if (method !== 'POST') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleTelegramUnlink(session, env);
    }

    if (segments.length === 3 && segments[1] === 'telegram' && segments[2] === 'send-summary') {
      if (method !== 'POST') return errorResponse(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
      return handleTelegramSendSummary(request, session, env);
    }

    return errorResponse(404, 'API route not found', 'NOT_FOUND');
  } catch (err) {
    logStructured('error', 'api_unhandled_error', { message: err?.message || String(err) });
    return errorResponse(500, 'Internal server error', 'INTERNAL_ERROR');
  }
}

export function createHandler() {
  return (request, env, ctx) => handleApiRequest(request, env, ctx);
}

export async function onRequest(context) {
  const ctx = typeof context?.waitUntil === 'function'
    ? { waitUntil: (promise) => context.waitUntil(promise) }
    : undefined;
  return handleApiRequest(context.request, context.env, ctx);
}
