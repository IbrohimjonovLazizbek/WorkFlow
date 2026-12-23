(function (global) {
  'use strict';

  var TaskFlow = (global.TaskFlow = global.TaskFlow || {});

  var OWNER_ADMIN_EMAIL = 'ibrohimjonovlazizxon@gmail.com';
  var BROADCAST_MAX_LEN = 1500;
  var DONUT_RADIUS = 50;
  var DONUT_CIRCUMFERENCE = 2 * Math.PI * DONUT_RADIUS;
  var STALE_REFRESH_MS = 30000;

  var CHART_METRICS = {
    activeUsers: {
      key: 'activeUsers',
      label: 'Active Users',
      shortLabel: 'Active Users',
      color: 'var(--accent)',
      gradId: 'tf-admin-grad-active',
      unit: 'users'
    },
    tasksCompleted: {
      key: 'tasksCompleted',
      label: 'Tasks Completed',
      shortLabel: 'Tasks Done',
      color: 'var(--success)',
      gradId: 'tf-admin-grad-tasks',
      unit: 'tasks'
    },
    focusMinutes: {
      key: 'focusMinutes',
      label: 'Focus Minutes',
      shortLabel: 'Focus Time',
      color: 'var(--info)',
      gradId: 'tf-admin-grad-focus',
      unit: 'mins'
    },
    newUsers: {
      key: 'newUsers',
      label: 'New Signups',
      shortLabel: 'New Signups',
      color: 'var(--cat-admin)',
      gradId: 'tf-admin-grad-signups',
      unit: 'users'
    }
  };

  var CHART_METRIC_ORDER = ['activeUsers', 'tasksCompleted', 'focusMinutes', 'newUsers'];

  var VALID_BROADCAST_TARGETS = ['notifications_enabled', 'all_linked', 'single'];

  var USER_FILTERS = [
    { key: 'all', label: 'All' },
    { key: 'active_today', label: 'Active Today' },
    { key: 'active_7d', label: 'Active 7d' },
    { key: 'telegram', label: 'Telegram Linked' },
    { key: 'timer', label: 'Running Timer' }
  ];

  var USER_SORTS = [
    { key: 'last_active', label: 'Last Active' },
    { key: 'newest', label: 'Newest Joined' },
    { key: 'most_tasks', label: 'Most Tasks Completed' },
    { key: 'most_focus', label: 'Most Focus Time' }
  ];

  var CATEGORY_META = {
    work: { label: 'Work', color: 'var(--cat-work)' },
    health: { label: 'Health', color: 'var(--cat-health)' },
    learning: { label: 'Learning', color: 'var(--cat-learning)' },
    personal: { label: 'Personal', color: 'var(--cat-personal)' },
    admin: { label: 'Admin', color: 'var(--cat-admin)' }
  };

  var CATEGORY_ORDER = ['work', 'health', 'learning', 'personal', 'admin'];

  var PRIORITY_META = {
    high: { label: 'High', color: 'var(--danger)' },
    medium: { label: 'Medium', color: 'var(--warning)' },
    low: { label: 'Low', color: 'var(--info)' }
  };

  var PRIORITY_ORDER = ['high', 'medium', 'low'];

  var SYSTEM_TABLE_LABELS = [
    { key: 'users', label: 'users' },
    { key: 'userSettings', label: 'user_settings' },
    { key: 'tasks', label: 'tasks' },
    { key: 'routines', label: 'routines' },
    { key: 'reflections', label: 'reflections' },
    { key: 'activeTelegramLinkCodes', label: 'active_link_codes' },
    { key: 'telegramChatStates', label: 'telegram_chat_states' }
  ];

  function createDefaultDeleteFlow() {
    return {
      userId: null,
      acknowledged: false,
      busy: false,
      error: null
    };
  }

  function createDefaultBroadcastState() {
    return {
      target: 'notifications_enabled',
      userId: '',
      message: '',
      confirming: false,
      busy: false,
      error: null,
      lastResult: null
    };
  }

  var uiState = {
    initialized: false,
    boundDoc: false,
    boundViewEl: null,
    rangeDays: 14,
    chartMetric: 'activeUsers',
    userSearch: '',
    userFilter: 'all',
    userSort: 'last_active',
    expandedUsers: {},
    deleteFlow: createDefaultDeleteFlow(),
    broadcast: createDefaultBroadcastState(),
    snapshot: null,
    loading: false,
    error: null,
    lastFetchedAt: 0,
    loadedForUserId: null,
    inFlightPromise: null,
    inFlightDays: null,
    requestSeq: 0,
    tooltipEl: null,
    activeTooltipTarget: null
  };

  function $(id) {
    return global.document && typeof global.document.getElementById === 'function'
      ? global.document.getElementById(id)
      : null;
  }

  function qs(selector, root) {
    var base = root || global.document;
    return base && typeof base.querySelector === 'function' ? base.querySelector(selector) : null;
  }

  function getStore() {
    return TaskFlow.Store || null;
  }

  function getUtils() {
    return TaskFlow.Utils || null;
  }

  function getApp() {
    return TaskFlow.App || null;
  }

  function esc(val) {
    var utils = getUtils();
    if (utils && typeof utils.escapeHtml === 'function') {
      return utils.escapeHtml(val == null ? '' : String(val));
    }
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeNum(val, fallback) {
    var n = Number(val);
    return Number.isFinite(n) ? n : (fallback !== undefined ? fallback : 0);
  }

  function clamp(val, min, max) {
    var utils = getUtils();
    if (utils && typeof utils.clamp === 'function') {
      return utils.clamp(val, min, max);
    }
    var n = Number(val);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  function fmtMins(mins) {
    var utils = getUtils();
    var clean = Math.max(0, Math.round(safeNum(mins, 0)));
    if (utils && typeof utils.formatMinutes === 'function') {
      return utils.formatMinutes(clean);
    }
    if (clean === 0) return '0m';
    var h = Math.floor(clean / 60);
    var rem = clean % 60;
    if (h === 0) return rem + 'm';
    if (rem === 0) return h + 'h';
    return h + 'h ' + rem + 'm';
  }

  function toast(message, opts) {
    var app = getApp();
    if (app && typeof app.showToast === 'function') {
      app.showToast(message, opts || {});
    }
  }

  function closestByAttr(target, attrName) {
    if (!target || typeof target !== 'object') return null;
    if (typeof target.closest === 'function') {
      return target.closest('[' + attrName + ']');
    }
    var cur = target;
    while (cur && cur !== global.document) {
      if (typeof cur.getAttribute === 'function' && cur.getAttribute(attrName) !== null) {
        return cur;
      }
      cur = cur.parentNode || null;
    }
    return null;
  }

  function isOwnerAdminEmail(email) {
    return String(email || '').trim().toLowerCase() === OWNER_ADMIN_EMAIL;
  }

  function isCurrentUserAdmin() {
    var store = getStore();
    if (store && typeof store.isAdmin === 'function') {
      return store.isAdmin();
    }
    var auth = store && typeof store.getAuthState === 'function' ? store.getAuthState() : null;
    return Boolean(auth && auth.authenticated && auth.user && auth.user.isAdmin === true && isOwnerAdminEmail(auth.user.email));
  }

  function getBotHandleLabel() {
    var store = getStore();
    var auth = store && typeof store.getAuthState === 'function' ? store.getAuthState() : null;
    var name = auth && auth.authStatus && auth.authStatus.telegramBotUsername
      ? String(auth.authStatus.telegramBotUsername).replace(/^@+/, '').trim()
      : 'myown_workflowbot';
    return '@' + (name || 'myown_workflowbot');
  }

  function isTargetOwnerAdmin(userObj) {
    if (!userObj) return false;
    return Boolean(userObj.isAdmin === true || isOwnerAdminEmail(userObj.email));
  }

  function getCurrentAdminUser() {
    if (!isCurrentUserAdmin()) return null;
    var store = getStore();
    var auth = store && typeof store.getAuthState === 'function' ? store.getAuthState() : null;
    return auth && auth.user ? auth.user : null;
  }

  function getCurrentAdminUserId() {
    var u = getCurrentAdminUser();
    return u && u.id ? String(u.id) : null;
  }

  function resetSnapshotState() {
    uiState.requestSeq += 1;
    uiState.snapshot = null;
    uiState.loading = false;
    uiState.error = null;
    uiState.lastFetchedAt = 0;
    uiState.loadedForUserId = null;
    uiState.inFlightPromise = null;
    uiState.inFlightDays = null;
    uiState.expandedUsers = {};
    uiState.deleteFlow = createDefaultDeleteFlow();
    uiState.broadcast = createDefaultBroadcastState();
    hideTooltip();
  }

  function findSnapshotUserById(userId) {
    var snap = uiState.snapshot;
    var users = snap && Array.isArray(snap.users) ? snap.users : [];
    for (var i = 0; i < users.length; i += 1) {
      if (String(users[i].id) === String(userId)) {
        return users[i];
      }
    }
    return null;
  }

  function getInitials(name, email) {
    var src = String(name || email || 'U').trim();
    if (!src) return 'U';
    var parts = src.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return (parts[0].charAt(0) + parts[1].charAt(0)).toUpperCase();
    }
    return src.slice(0, 2).toUpperCase();
  }

  function renderUserAvatarHtml(user) {
    if (!user) return '<span class="cabinet-avatar">U</span>';
    var initials = esc(getInitials(user.name, user.email));
    if (user.avatarUrl && /^https:\/\//i.test(String(user.avatarUrl))) {
      return (
        '<span class="cabinet-avatar has-img">' +
          '<img src="' + esc(user.avatarUrl) + '" alt="" referrerpolicy="no-referrer">' +
        '</span>'
      );
    }
    return '<span class="cabinet-avatar">' + initials + '</span>';
  }

  function shieldSvgHtml() {
    return (
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>' +
        '<path d="M9 12l2 2 4-4"></path>' +
      '</svg>'
    );
  }

  function refreshSvgHtml() {
    return (
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<polyline points="23 4 23 10 17 10"></polyline>' +
        '<polyline points="1 20 1 14 7 14"></polyline>' +
        '<path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>' +
      '</svg>'
    );
  }

  function telegramPlaneSvgHtml() {
    return (
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<line x1="22" y1="2" x2="11" y2="13"></line>' +
        '<polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>' +
      '</svg>'
    );
  }

  function getMoodEmoji(avgMood) {
    if (avgMood === null || avgMood === undefined || !Number.isFinite(Number(avgMood))) return '';
    var rounded = clamp(Math.round(Number(avgMood)), 1, 5);
    var emojis = { 1: '😫', 2: '😕', 3: '🙂', 4: '⚡', 5: '🔥' };
    return emojis[rounded] || '🙂';
  }

  function formatHourLabel(hourVal) {
    var h = clamp(Math.round(safeNum(hourVal, 8)), 0, 23);
    return (h < 10 ? '0' + h : String(h)) + ':00';
  }

  function formatShortAxisDate(dateStr) {
    var utils = getUtils();
    if (utils && typeof utils.parseDateKey === 'function') {
      var dt = utils.parseDateKey(dateStr);
      if (dt && utils.SHORT_MONTHS) {
        return utils.SHORT_MONTHS[dt.getMonth()] + ' ' + dt.getDate();
      }
    }
    return String(dateStr || '').slice(5);
  }

  function formatShortWeekday(dateStr) {
    var utils = getUtils();
    if (utils && typeof utils.parseDateKey === 'function') {
      var dt = utils.parseDateKey(dateStr);
      if (dt && utils.SHORT_DAYS) {
        return utils.SHORT_DAYS[dt.getDay()];
      }
    }
    return String(dateStr || '').slice(5);
  }

  function formatTimestamp(isoStr) {
    if (!isoStr) return '—';
    var str = String(isoStr);
    var d = new Date(str);
    if (isNaN(d.getTime())) return str;
    try {
      return d.toLocaleString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch (e) {
      return str.replace('T', ' ').slice(0, 16);
    }
  }

  function formatSyncClock(isoStr) {
    if (!isoStr) return 'Not synced yet';
    var d = new Date(String(isoStr));
    if (isNaN(d.getTime())) return String(isoStr);
    try {
      return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch (e) {
      return String(isoStr).slice(11, 19);
    }
  }

  function formatMetricValue(metricKey, val) {
    var n = Math.max(0, safeNum(val, 0));
    if (metricKey === 'focusMinutes') {
      return fmtMins(n);
    }
    return String(Math.round(n));
  }

  function niceAxisMax(rawMax, minFloor) {
    var floorVal = Math.max(1, safeNum(minFloor, 4));
    var ceiling = Math.max(floorVal, Math.ceil(safeNum(rawMax, 0)));
    if (ceiling <= 4) return 4;
    if (ceiling <= 8) return 8;
    if (ceiling <= 12) return 12;
    var step = Math.ceil(ceiling / 4);
    if (step > 5) step = Math.ceil(step / 5) * 5;
    return Math.max(4, step * 4);
  }

  function niceMinutesMax(rawMax) {
    var ceiling = Math.max(60, Math.ceil(safeNum(rawMax, 0)));
    var step = Math.ceil(ceiling / 4 / 30) * 30;
    return Math.max(60, step * 4);
  }

  function buildSmoothLinePath(points, baselineY) {
    if (!points || points.length === 0) return '';
    if (points.length === 1) {
      return 'M ' + points[0].x.toFixed(1) + ' ' + points[0].y.toFixed(1);
    }
    var d = 'M ' + points[0].x.toFixed(1) + ' ' + points[0].y.toFixed(1);
    for (var i = 0; i < points.length - 1; i += 1) {
      var p0 = points[i === 0 ? i : i - 1];
      var p1 = points[i];
      var p2 = points[i + 1];
      var p3 = points[i + 2 < points.length ? i + 2 : i + 1];

      var cp1x = p1.x + (p2.x - p0.x) / 6;
      var cp1y = clamp(p1.y + (p2.y - p0.y) / 6, 14, baselineY);
      var cp2x = p2.x - (p3.x - p1.x) / 6;
      var cp2y = clamp(p2.y - (p3.y - p1.y) / 6, 14, baselineY);

      d +=
        ' C ' +
        cp1x.toFixed(1) + ' ' + cp1y.toFixed(1) + ', ' +
        cp2x.toFixed(1) + ' ' + cp2y.toFixed(1) + ', ' +
        p2.x.toFixed(1) + ' ' + p2.y.toFixed(1);
    }
    return d;
  }

  /* =========================================================================
   * Floating Tooltip Management for Admin SVG Charts
   * ========================================================================= */
  function ensureTooltipEl() {
    if (!global.document || !global.document.body || typeof global.document.createElement !== 'function') {
      return null;
    }
    if (uiState.tooltipEl && (!global.document.body.contains || global.document.body.contains(uiState.tooltipEl))) {
      return uiState.tooltipEl;
    }
    var existing = $('admin-chart-tooltip');
    if (existing) {
      uiState.tooltipEl = existing;
      return existing;
    }
    var el = global.document.createElement('div');
    el.id = 'admin-chart-tooltip';
    el.className = 'chart-tooltip';
    el.setAttribute('role', 'tooltip');
    el.hidden = true;
    global.document.body.appendChild(el);
    uiState.tooltipEl = el;
    return el;
  }

  function positionTooltip(targetEl, pointerEvent) {
    var tip = ensureTooltipEl();
    if (!tip || !targetEl || typeof targetEl.getBoundingClientRect !== 'function') return;

    var rect = targetEl.getBoundingClientRect();
    var x = rect.left + rect.width / 2;
    var y = rect.top;

    if (pointerEvent && typeof pointerEvent.clientX === 'number' && pointerEvent.clientX > 0) {
      x = pointerEvent.clientX;
      if (rect.height > 110 && typeof pointerEvent.clientY === 'number') {
        y = Math.min(rect.top + rect.height * 0.35, pointerEvent.clientY);
      }
    }

    var vw = safeNum(global.innerWidth, 1024);
    var halfW = Math.min(170, Math.max(88, (safeNum(tip.offsetWidth, 190)) / 2 + 12));
    var clampedX = clamp(x, halfW, Math.max(halfW, vw - halfW));

    tip.style.left = clampedX + 'px';
    if (y < 68) {
      tip.style.top = (rect.bottom + 10) + 'px';
      tip.style.transform = 'translate(-50%, 0)';
    } else {
      tip.style.top = (y - 10) + 'px';
      tip.style.transform = 'translate(-50%, -100%)';
    }
  }

  function showTooltip(targetEl, pointerEvent) {
    var tip = ensureTooltipEl();
    if (!tip || !targetEl || typeof targetEl.getAttribute !== 'function') return;
    var title = targetEl.getAttribute('data-tooltip-title') || '';
    var detail = targetEl.getAttribute('data-tooltip') || '';
    if (!title && !detail) return;

    tip.textContent = '';
    if (title) {
      var strong = global.document.createElement('div');
      strong.style.fontWeight = '700';
      strong.style.marginBottom = detail ? '2px' : '0';
      strong.textContent = title;
      tip.appendChild(strong);
    }
    if (detail) {
      var line = global.document.createElement('div');
      line.style.opacity = '0.92';
      line.textContent = detail;
      tip.appendChild(line);
    }

    tip.hidden = false;
    uiState.activeTooltipTarget = targetEl;
    positionTooltip(targetEl, pointerEvent);
  }

  function hideTooltip() {
    uiState.activeTooltipTarget = null;
    if (uiState.tooltipEl) {
      uiState.tooltipEl.hidden = true;
    }
  }

  /* =========================================================================
   * Network Fetching & Refresh Lifecycle
   * ========================================================================= */
  function apiJsonRequest(url, opts) {
    if (typeof global.fetch !== 'function') {
      return Promise.reject(new Error('Network fetch is unavailable in this environment'));
    }
    var options = opts || {};
    var headers = { Accept: 'application/json' };
    if (options.headers) {
      var hKeys = Object.keys(options.headers);
      for (var i = 0; i < hKeys.length; i += 1) {
        headers[hKeys[i]] = options.headers[hKeys[i]];
      }
    }
    var reqInit = {
      method: options.method || 'GET',
      credentials: 'same-origin',
      headers: headers
    };
    if (options.body !== undefined) {
      reqInit.body = options.body;
    }

    return global.fetch(url, reqInit).then(function (res) {
      var ct = res && res.headers && typeof res.headers.get === 'function'
        ? (res.headers.get('content-type') || '')
        : '';
      if (ct && ct.indexOf('application/json') === -1) {
        var nonJsonErr = new Error('Admin API returned non-JSON response (' + res.status + ')');
        nonJsonErr.status = res.status;
        throw nonJsonErr;
      }
      return res.json().then(function (data) {
        if (!res.ok) {
          var apiErr = new Error((data && data.error) || ('Admin API request failed (' + res.status + ')'));
          apiErr.status = res.status;
          apiErr.data = data;
          throw apiErr;
        }
        return data;
      });
    });
  }

  function fetchAdminOverview(days) {
    var url = '/api/admin/overview?days=' + encodeURIComponent(String(days));
    return apiJsonRequest(url, { method: 'GET' });
  }

  function updateNavBadge() {
    var badge = $('nav-badge-admin');
    var navItem = $('nav-item-admin');
    var isAdmin = isCurrentUserAdmin();
    if (navItem && !isAdmin) {
      navItem.hidden = true;
    }
    if (!badge) return;
    if (!isAdmin) {
      badge.textContent = 'Admin';
      return;
    }
    if (uiState.snapshot && uiState.snapshot.summary && uiState.snapshot.summary.totalUsers !== undefined) {
      badge.textContent = String(safeNum(uiState.snapshot.summary.totalUsers, 0));
    } else {
      badge.textContent = 'Admin';
    }
  }

  function updateMountedCabinetUnits() {
    var isAdmin = isCurrentUserAdmin();
    var quickEl = $('admin-account-quick-card');
    if (quickEl) {
      if (!isAdmin) {
        quickEl.innerHTML = '';
        quickEl.hidden = true;
      } else {
        quickEl.hidden = false;
        quickEl.innerHTML = renderAccountQuickCardInnerHtml();
      }
    }

    var unitEl = $('admin-cabinet-unit');
    if (unitEl) {
      if (!isAdmin) {
        unitEl.innerHTML = '';
        unitEl.hidden = true;
      } else {
        unitEl.hidden = false;
        unitEl.innerHTML = renderCabinetUnitInnerHtml();
      }
    }
  }

  function refresh(opts) {
    var options = opts && typeof opts === 'object' ? opts : {};
    if (options.days === 7 || options.days === 14 || options.days === 30) {
      uiState.rangeDays = Number(options.days);
    }

    if (!isCurrentUserAdmin()) {
      resetSnapshotState();
      render();
      updateMountedCabinetUnits();
      return Promise.resolve(null);
    }

    var targetDays = uiState.rangeDays;
    if (uiState.inFlightPromise && !options.force && uiState.inFlightDays === targetDays) {
      return uiState.inFlightPromise;
    }

    var seq = ++uiState.requestSeq;
    var expectedUserId = getCurrentAdminUserId();
    uiState.loading = true;
    uiState.error = null;
    uiState.inFlightDays = targetDays;

    render();
    updateMountedCabinetUnits();

    var reqPromise = fetchAdminOverview(targetDays)
      .then(function (data) {
        if (seq !== uiState.requestSeq) {
          return uiState.snapshot;
        }
        if (!isCurrentUserAdmin()) {
          resetSnapshotState();
          render();
          updateMountedCabinetUnits();
          return null;
        }
        uiState.snapshot = data || null;
        uiState.loading = false;
        uiState.error = null;
        uiState.lastFetchedAt = Date.now();
        uiState.loadedForUserId = expectedUserId || getCurrentAdminUserId();
        if (data && (data.rangeDays === 7 || data.rangeDays === 14 || data.rangeDays === 30)) {
          uiState.rangeDays = data.rangeDays;
        }

        updateNavBadge();
        render();
        updateMountedCabinetUnits();

        if (!options.silent && options.announceSuccess) {
          toast('Admin overview updated', { type: 'success' });
        }
        return data;
      })
      .catch(function (err) {
        if (seq !== uiState.requestSeq) {
          return null;
        }
        uiState.loading = false;
        uiState.error = (err && err.message) ? String(err.message) : 'Could not load admin telemetry';
        render();
        updateMountedCabinetUnits();
        if (!options.silent) {
          toast(uiState.error, { type: 'error' });
        }
        return null;
      })
      .then(function (result) {
        if (uiState.inFlightPromise === reqPromise) {
          uiState.inFlightPromise = null;
          uiState.inFlightDays = null;
        }
        return result;
      });

    uiState.inFlightPromise = reqPromise;
    return reqPromise;
  }

  function ensureLoaded() {
    if (!isCurrentUserAdmin()) return Promise.resolve(null);
    if (!uiState.snapshot && !uiState.loading && !uiState.inFlightPromise) {
      return refresh({ silent: true });
    }
    return uiState.inFlightPromise || Promise.resolve(uiState.snapshot);
  }

  function onViewActivated() {
    bindViewEventsIfNeeded();
    render();
    if (!isCurrentUserAdmin()) return Promise.resolve(null);
    if (!uiState.snapshot) {
      return ensureLoaded();
    }
    if (!uiState.loading && (Date.now() - uiState.lastFetchedAt > STALE_REFRESH_MS)) {
      return refresh({ silent: true });
    }
    return Promise.resolve(uiState.snapshot);
  }

  /* =========================================================================
   * (A1) Compact "Admin Control Unit" Card on Account & Sync Cabinet Tab
   * ========================================================================= */
  function renderAccountQuickCardInnerHtml() {
    var user = getCurrentAdminUser();
    var ownerEmail = (user && user.email) ? user.email : OWNER_ADMIN_EMAIL;
    var snap = uiState.snapshot;
    var sum = snap && snap.summary ? snap.summary : null;

    var statsHtml = '';
    if (sum) {
      var totalUsers = safeNum(sum.totalUsers, 0);
      var new7d = safeNum(sum.newUsers7d, 0);
      var dau = safeNum(sum.activeUsersToday, 0);
      var wau = safeNum(sum.activeUsers7d, 0);
      var tasksToday = safeNum(sum.tasksToday, 0);
      var doneToday = safeNum(sum.completedToday, 0);
      var focusToday = safeNum(sum.focusMinutesToday, 0);
      var liveTimers = safeNum(sum.activeTimersCount, 0);

      statsHtml =
        '<div class="admin-quick-grid">' +
          '<div class="admin-quick-stat">' +
            '<span class="admin-quick-stat-label">Users</span>' +
            '<span class="admin-quick-stat-value">' + totalUsers + '</span>' +
            '<span class="admin-quick-stat-sub">+' + new7d + ' in 7d</span>' +
          '</div>' +
          '<div class="admin-quick-stat">' +
            '<span class="admin-quick-stat-label">Active Today</span>' +
            '<span class="admin-quick-stat-value">' + dau + '</span>' +
            '<span class="admin-quick-stat-sub">' + wau + ' active 7d</span>' +
          '</div>' +
          '<div class="admin-quick-stat">' +
            '<span class="admin-quick-stat-label">Tasks Today</span>' +
            '<span class="admin-quick-stat-value">' + doneToday + '/' + tasksToday + '</span>' +
            '<span class="admin-quick-stat-sub">' + safeNum(sum.completionRate, 0) + '% all-time</span>' +
          '</div>' +
          '<div class="admin-quick-stat">' +
            '<span class="admin-quick-stat-label">Focus Today</span>' +
            '<span class="admin-quick-stat-value">' + esc(fmtMins(focusToday)) + '</span>' +
            '<span class="admin-quick-stat-sub">' + esc(liveTimers > 0 ? (liveTimers + ' live timer' + (liveTimers === 1 ? '' : 's')) : (fmtMins(sum.totalFocusMinutes) + ' total')) + '</span>' +
          '</div>' +
        '</div>';
    } else if (uiState.error && !uiState.loading) {
      statsHtml =
        '<div class="admin-status-banner is-error" style="padding:var(--space-2-5) var(--space-3);">' +
          '<span style="font-size:var(--text-xs);">' + esc(uiState.error) + '</span>' +
          '<button type="button" class="btn btn-secondary btn-xs" data-admin-action="refresh">Retry</button>' +
        '</div>';
    } else {
      statsHtml =
        '<div class="admin-loading-inline">' +
          '<span class="admin-spinner" aria-hidden="true"></span>' +
          '<span>Loading live user counts &amp; daily usage telemetry...</span>' +
        '</div>' +
        '<div class="admin-quick-grid">' +
          '<div class="admin-quick-stat"><span class="admin-quick-stat-label">Users</span><span class="admin-quick-stat-value">&mdash;</span><span class="admin-quick-stat-sub">Syncing...</span></div>' +
          '<div class="admin-quick-stat"><span class="admin-quick-stat-label">Active Today</span><span class="admin-quick-stat-value">&mdash;</span><span class="admin-quick-stat-sub">Syncing...</span></div>' +
          '<div class="admin-quick-stat"><span class="admin-quick-stat-label">Tasks Today</span><span class="admin-quick-stat-value">&mdash;</span><span class="admin-quick-stat-sub">Syncing...</span></div>' +
          '<div class="admin-quick-stat"><span class="admin-quick-stat-label">Focus Today</span><span class="admin-quick-stat-value">&mdash;</span><span class="admin-quick-stat-sub">Syncing...</span></div>' +
        '</div>';
    }

    return (
      '<div class="admin-quick-header">' +
        '<div class="admin-quick-title-group">' +
          '<span class="admin-quick-icon" aria-hidden="true">' + shieldSvgHtml() + '</span>' +
          '<div>' +
            '<div class="admin-quick-title">Admin Control Unit</div>' +
            '<div class="admin-quick-subtitle">Owner telemetry for ' + esc(ownerEmail) + '</div>' +
          '</div>' +
        '</div>' +
        '<span class="admin-owner-pill">' + shieldSvgHtml() + '<span>Owner Admin</span></span>' +
      '</div>' +
      statsHtml +
      '<div class="admin-quick-actions">' +
        (snap
          ? '<span class="admin-quick-subtitle">Synced ' + esc(formatSyncClock(snap.generatedAt)) + '</span>'
          : '<span class="admin-quick-subtitle">Cloudflare D1 Live Overview</span>') +
        '<div class="admin-quick-actions-right">' +
          '<button type="button" class="btn btn-secondary btn-sm" data-cabinet-tab="admin">Admin Summary Tab</button>' +
          '<button type="button" class="btn btn-primary btn-sm" data-admin-action="open-dashboard">Open Full Admin Panel</button>' +
        '</div>' +
      '</div>'
    );
  }

  function renderAccountQuickCardHtml() {
    if (!isCurrentUserAdmin()) return '';
    return (
      '<section id="admin-account-quick-card" class="admin-quick-card" aria-label="Admin Control Unit">' +
        renderAccountQuickCardInnerHtml() +
      '</section>'
    );
  }

  /* =========================================================================
   * (A2) Dedicated "Admin Panel" Tab Body Inside #cabinet-modal
   * ========================================================================= */
  function renderCabinetSparkbarHtml(dailyUsage, todayDate) {
    var list = Array.isArray(dailyUsage) ? dailyUsage.slice(-7) : [];
    if (list.length === 0) return '';

    var maxActive = 0;
    var totalDone7d = 0;
    var totalFocus7d = 0;
    for (var i = 0; i < list.length; i += 1) {
      var au = Math.max(0, safeNum(list[i].activeUsers, 0));
      if (au > maxActive) maxActive = au;
      totalDone7d += Math.max(0, safeNum(list[i].tasksCompleted, 0));
      totalFocus7d += Math.max(0, safeNum(list[i].focusMinutes, 0));
    }
    var denom = Math.max(1, maxActive);

    var colsHtml = list.map(function (d) {
      var activeCount = Math.max(0, safeNum(d.activeUsers, 0));
      var doneCount = Math.max(0, safeNum(d.tasksCompleted, 0));
      var heightPct = activeCount > 0 ? clamp(Math.round((activeCount / denom) * 100), 14, 100) : 0;
      var isToday = Boolean(todayDate && d.date === todayDate);
      var dayLbl = isToday ? 'Today' : formatShortWeekday(d.date);
      var titleTip = d.date + ': ' + activeCount + ' active, ' + doneCount + '/' + safeNum(d.tasksTotal, 0) + ' tasks done, ' + fmtMins(d.focusMinutes) + ' focus';

      return (
        '<div class="admin-spark-col' + (isToday ? ' is-today' : '') + '" title="' + esc(titleTip) + '">' +
          '<span class="admin-spark-count">' + activeCount + '</span>' +
          '<div class="admin-spark-track">' +
            '<div class="admin-spark-fill" style="height:' + heightPct + '%;"></div>' +
          '</div>' +
          '<span class="admin-spark-day">' + esc(dayLbl) + '</span>' +
        '</div>'
      );
    }).join('');

    return (
      '<div class="admin-cab-spark-card">' +
        '<div class="admin-cab-section-head">' +
          '<span class="admin-cab-section-title">7-Day Daily Active Users</span>' +
          '<span class="admin-cab-section-sub">' + totalDone7d + ' tasks done &bull; ' + esc(fmtMins(totalFocus7d)) + ' focus</span>' +
        '</div>' +
        '<div class="admin-spark-bars">' + colsHtml + '</div>' +
      '</div>'
    );
  }

  function renderCabinetRecentUsersHtml(users) {
    var list = Array.isArray(users) ? users.slice(0, 5) : [];
    if (list.length === 0) {
      return (
        '<div class="admin-cab-users-card">' +
          '<div class="admin-cab-section-head">' +
            '<span class="admin-cab-section-title">Recently Active Users</span>' +
            '<span class="admin-cab-section-sub">0 users</span>' +
          '</div>' +
          '<div style="font-size:var(--text-xs);color:var(--text-muted);">No registered users in D1 yet.</div>' +
        '</div>'
      );
    }

    var rowsHtml = list.map(function (u) {
      var st = (u && u.stats) || {};
      var todayDone = safeNum(st.todayCompleted, 0);
      var todayTotal = safeNum(st.todayTasks, 0);
      var todayFocus = safeNum(st.todayFocusMinutes, 0);

      var tgPill = u.telegramLinked
        ? '<span class="admin-pill is-tg-linked">' + esc(u.telegramUsername ? '@' + u.telegramUsername : 'TG Linked') + '</span>'
        : '<span class="admin-pill">No TG</span>';

      var actPill = u.activeToday
        ? '<span class="admin-pill is-active-today">Active today</span>'
        : '<span class="admin-pill">' + esc(u.lastActiveDate || 'Inactive') + '</span>';

      var timerPill = u.timerStatus === 'running'
        ? '<span class="admin-pill is-live-timer"><span class="admin-live-dot" aria-hidden="true"></span>Live</span>'
        : '';

      return (
        '<div class="admin-cab-user-row">' +
          '<div class="admin-cab-user-main">' +
            renderUserAvatarHtml(u) +
            '<div class="admin-cab-user-info">' +
              '<div class="admin-cab-user-name">' +
                '<span>' + esc(u.name || 'User') + '</span>' +
                (isTargetOwnerAdmin(u) ? '<span class="admin-role-badge">Admin</span>' : '') +
              '</div>' +
              '<div class="admin-cab-user-email">' + esc(u.email || u.id) + '</div>' +
            '</div>' +
          '</div>' +
          '<div class="admin-cab-user-stats">' +
            timerPill +
            '<span class="admin-pill">' + todayDone + '/' + todayTotal + ' today &bull; ' + esc(fmtMins(todayFocus)) + '</span>' +
            actPill +
            tgPill +
          '</div>' +
        '</div>'
      );
    }).join('');

    return (
      '<div class="admin-cab-users-card">' +
        '<div class="admin-cab-section-head">' +
          '<span class="admin-cab-section-title">Top 5 Recently Active Users</span>' +
          '<span class="admin-cab-section-sub">Showing ' + list.length + ' of ' + users.length + '</span>' +
        '</div>' +
        '<div class="admin-cab-user-list">' + rowsHtml + '</div>' +
      '</div>'
    );
  }

  function renderCabinetUnitInnerHtml() {
    var user = getCurrentAdminUser();
    var ownerEmail = (user && user.email) ? user.email : OWNER_ADMIN_EMAIL;
    var snap = uiState.snapshot;
    var sum = snap && snap.summary ? snap.summary : null;

    var topbarHtml =
      '<div class="admin-cab-topbar">' +
        '<div class="admin-cab-topbar-left">' +
          '<div class="admin-cab-topbar-title">' +
            '<span>Platform Admin Summary</span>' +
            '<span class="admin-owner-pill">' + shieldSvgHtml() + '<span>' + esc(ownerEmail) + '</span></span>' +
          '</div>' +
          '<div class="admin-cab-topbar-meta">' +
            (snap
              ? 'Today ' + esc(snap.todayDate || '') + ' (' + esc(snap.timezone || 'UTC') + ') &bull; Synced ' + esc(formatSyncClock(snap.generatedAt))
              : (uiState.loading ? 'Fetching live Cloudflare D1 overview...' : 'Ready to sync live telemetry')) +
          '</div>' +
        '</div>' +
        '<button type="button" class="btn btn-secondary btn-xs" data-admin-action="refresh"' + (uiState.loading ? ' disabled' : '') + '>' +
          refreshSvgHtml() +
          '<span>' + (uiState.loading ? 'Syncing...' : 'Refresh') + '</span>' +
        '</button>' +
      '</div>';

    if (!sum) {
      var pendingBody = uiState.error && !uiState.loading
        ? '<div class="admin-status-banner is-error">' +
            '<span>' + esc(uiState.error) + '</span>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-admin-action="refresh">Retry</button>' +
          '</div>'
        : '<div class="admin-status-banner">' +
            '<span class="admin-loading-inline"><span class="admin-spinner" aria-hidden="true"></span><span>Loading live user counts, daily usage &amp; Telegram activity...</span></span>' +
          '</div>';

      return (
        topbarHtml +
        pendingBody +
        '<button type="button" class="btn btn-primary admin-open-full-btn" data-admin-action="open-dashboard">Open Full Admin Dashboard</button>'
      );
    }

    var tilesHtml =
      '<div class="admin-cab-metrics-grid">' +
        '<div class="admin-cab-tile">' +
          '<span class="admin-cab-tile-label">Total Users</span>' +
          '<span class="admin-cab-tile-value">' + safeNum(sum.totalUsers, 0) + '</span>' +
          '<span class="admin-cab-tile-sub">+' + safeNum(sum.newUsersToday, 0) + ' today &bull; +' + safeNum(sum.newUsers7d, 0) + ' 7d</span>' +
        '</div>' +
        '<div class="admin-cab-tile">' +
          '<span class="admin-cab-tile-label">DAU / WAU</span>' +
          '<span class="admin-cab-tile-value">' + safeNum(sum.activeUsersToday, 0) + ' / ' + safeNum(sum.activeUsers7d, 0) + '</span>' +
          '<span class="admin-cab-tile-sub">MAU ' + safeNum(sum.activeUsers30d, 0) + ' (30d)</span>' +
        '</div>' +
        '<div class="admin-cab-tile">' +
          '<span class="admin-cab-tile-label">Tasks Done Today</span>' +
          '<span class="admin-cab-tile-value">' + safeNum(sum.completedToday, 0) + ' / ' + safeNum(sum.tasksToday, 0) + '</span>' +
          '<span class="admin-cab-tile-sub">' + safeNum(sum.completedTasks, 0) + '/' + safeNum(sum.totalTasks, 0) + ' total (' + safeNum(sum.completionRate, 0) + '%)</span>' +
        '</div>' +
        '<div class="admin-cab-tile">' +
          '<span class="admin-cab-tile-label">Focus Logged</span>' +
          '<span class="admin-cab-tile-value">' + esc(fmtMins(sum.focusMinutesToday)) + '</span>' +
          '<span class="admin-cab-tile-sub">' + esc(fmtMins(sum.focusMinutes7d)) + ' 7d &bull; ' + esc(fmtMins(sum.totalFocusMinutes)) + ' all</span>' +
        '</div>' +
        '<div class="admin-cab-tile">' +
          '<span class="admin-cab-tile-label">Telegram Linked</span>' +
          '<span class="admin-cab-tile-value">' + safeNum(sum.telegramLinkedUsers, 0) + ' / ' + safeNum(sum.totalUsers, 0) + '</span>' +
          '<span class="admin-cab-tile-sub">' + safeNum(sum.telegramNotificationsEnabledUsers, 0) + ' briefings active</span>' +
        '</div>' +
        '<div class="admin-cab-tile">' +
          '<span class="admin-cab-tile-label">Live Timers</span>' +
          '<span class="admin-cab-tile-value">' + safeNum(sum.activeTimersCount, 0) + '</span>' +
          '<span class="admin-cab-tile-sub">' + safeNum(sum.activeRoutines, 0) + ' active routines</span>' +
        '</div>' +
      '</div>';

    return (
      topbarHtml +
      tilesHtml +
      renderCabinetSparkbarHtml(snap.dailyUsage, snap.todayDate) +
      renderCabinetRecentUsersHtml(snap.users || []) +
      '<div class="admin-cab-cta-row">' +
        '<button type="button" class="btn btn-primary admin-open-full-btn" data-admin-action="open-dashboard">Open Full Admin Dashboard</button>' +
      '</div>'
    );
  }

  function renderCabinetUnitHtml() {
    if (!isCurrentUserAdmin()) return '';
    return (
      '<section id="admin-cabinet-unit" class="admin-cabinet-unit" aria-label="Admin Panel Summary">' +
        renderCabinetUnitInnerHtml() +
      '</section>'
    );
  }

  /* =========================================================================
   * (B) Full #view-admin Dashboard Sections
   * ========================================================================= */
  function renderAdminToolbar(snap) {
    var user = getCurrentAdminUser();
    var ownerEmail = (user && user.email) ? user.email : OWNER_ADMIN_EMAIL;
    var days = uiState.rangeDays;
    var hasSnap = Boolean(snap && snap.summary);

    var rangeTabsHtml = [7, 14, 30].map(function (d) {
      var isActive = days === d;
      return (
        '<button type="button" class="segmented-tab' + (isActive ? ' active' : '') + '" ' +
          'data-admin-action="set-range" data-range="' + d + '" aria-pressed="' + (isActive ? 'true' : 'false') + '">' +
          d + ' Days' +
        '</button>'
      );
    }).join('');

    var syncMetaHtml = '';
    if (uiState.loading) {
      syncMetaHtml =
        '<span class="admin-loading-inline">' +
          '<span class="admin-spinner" aria-hidden="true"></span>' +
          '<span>Syncing D1 telemetry...</span>' +
        '</span>';
    } else if (snap) {
      syncMetaHtml =
        '<span>Timezone: <strong>' + esc(snap.timezone || 'Asia/Tashkent') + '</strong></span>' +
        '<span>&bull;</span>' +
        '<span>Today: <strong>' + esc(snap.todayDate || '') + '</strong></span>' +
        '<span>&bull;</span>' +
        '<span>Last synced: <strong>' + esc(formatSyncClock(snap.generatedAt)) + '</strong></span>';
    } else {
      syncMetaHtml = '<span>Cloudflare D1 Platform Telemetry &amp; User Directory</span>';
    }

    return (
      '<header class="admin-toolbar">' +
        '<div class="admin-toolbar-left">' +
          '<div class="admin-toolbar-title-row">' +
            '<h2 class="admin-toolbar-title">Platform Admin Console</h2>' +
            '<span class="admin-owner-pill">' + shieldSvgHtml() + '<span>' + esc(ownerEmail) + '</span></span>' +
          '</div>' +
          '<div class="admin-toolbar-meta">' + syncMetaHtml + '</div>' +
        '</div>' +
        '<div class="admin-toolbar-actions">' +
          '<div class="segmented-tabs" role="group" aria-label="Admin usage timeframe">' +
            rangeTabsHtml +
          '</div>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-admin-action="refresh"' + (uiState.loading ? ' disabled' : '') + '>' +
            refreshSvgHtml() +
            '<span>' + (uiState.loading ? 'Refreshing...' : 'Refresh') + '</span>' +
          '</button>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-admin-action="export-csv"' + (!hasSnap ? ' disabled' : '') + '>Export Users CSV</button>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-admin-action="export-json"' + (!hasSnap ? ' disabled' : '') + '>Export JSON</button>' +
        '</div>' +
      '</header>'
    );
  }

  function renderAdminKpiGrid(sum) {
    var totalUsers = safeNum(sum.totalUsers, 0);
    var dau = safeNum(sum.activeUsersToday, 0);
    var wau = safeNum(sum.activeUsers7d, 0);
    var mau = safeNum(sum.activeUsers30d, 0);
    var newToday = safeNum(sum.newUsersToday, 0);
    var new7d = safeNum(sum.newUsers7d, 0);
    var new30d = safeNum(sum.newUsers30d, 0);

    var totalTasks = safeNum(sum.totalTasks, 0);
    var completedTasks = safeNum(sum.completedTasks, 0);
    var inProgressTasks = safeNum(sum.inProgressTasks, 0);
    var todoTasks = safeNum(sum.todoTasks, 0);
    var completionRate = clamp(Math.round(safeNum(sum.completionRate, 0)), 0, 100);
    var tasksToday = safeNum(sum.tasksToday, 0);
    var completedToday = safeNum(sum.completedToday, 0);

    var totalFocus = safeNum(sum.totalFocusMinutes, 0);
    var focusToday = safeNum(sum.focusMinutesToday, 0);
    var focus7d = safeNum(sum.focusMinutes7d, 0);
    var liveTimers = safeNum(sum.activeTimersCount, 0);

    var tgLinked = safeNum(sum.telegramLinkedUsers, 0);
    var tgNotifyOn = safeNum(sum.telegramNotificationsEnabledUsers, 0);
    var tgPct = totalUsers > 0 ? Math.round((tgLinked / totalUsers) * 100) : 0;

    var totalRoutines = safeNum(sum.totalRoutines, 0);
    var activeRoutines = safeNum(sum.activeRoutines, 0);
    var totalReflections = safeNum(sum.totalReflections, 0);
    var hasMood = sum.averageMood !== null && sum.averageMood !== undefined && Number.isFinite(Number(sum.averageMood));
    var moodBadge = hasMood
      ? getMoodEmoji(sum.averageMood) + ' ' + Number(sum.averageMood).toFixed(1) + ' / 5 mood'
      : 'No mood ratings';

    var dauPct = totalUsers > 0 ? Math.round((dau / totalUsers) * 100) : 0;

    return (
      '<section class="admin-kpi-grid" aria-label="Platform key performance metrics">' +
        '<article class="kpi-card">' +
          '<div class="kpi-header">' +
            '<span class="kpi-label">Total Users</span>' +
            '<span class="kpi-delta' + (newToday > 0 ? ' is-positive' : '') + '">+' + newToday + ' today</span>' +
          '</div>' +
          '<div class="kpi-value">' + totalUsers + '</div>' +
          '<div class="kpi-footer">' +
            '<span>+' + new7d + ' new in 7d &bull; +' + new30d + ' in 30d</span>' +
          '</div>' +
        '</article>' +

        '<article class="kpi-card">' +
          '<div class="kpi-header">' +
            '<span class="kpi-label">Active Users</span>' +
            '<span class="kpi-delta' + (dau > 0 ? ' is-positive' : '') + '">' + dauPct + '% today</span>' +
          '</div>' +
          '<div class="kpi-value">' + dau + ' <span class="admin-kpi-subvalue">DAU today</span></div>' +
          '<div class="kpi-footer">' +
            '<span>DAU ' + dau + ' &bull; WAU ' + wau + ' (7d) &bull; MAU ' + mau + ' (30d)</span>' +
          '</div>' +
        '</article>' +

        '<article class="kpi-card">' +
          '<div class="kpi-header">' +
            '<span class="kpi-label">Tasks Completed</span>' +
            '<span class="category-badge" data-category="work">' + completionRate + '%</span>' +
          '</div>' +
          '<div class="kpi-value">' + completedTasks + ' <span class="admin-kpi-subvalue">/ ' + totalTasks + '</span></div>' +
          '<div class="kpi-footer">' +
            '<span>Today: ' + completedToday + '/' + tasksToday + ' &bull; ' + inProgressTasks + ' active &bull; ' + todoTasks + ' todo</span>' +
          '</div>' +
        '</article>' +

        '<article class="kpi-card">' +
          '<div class="kpi-header">' +
            '<span class="kpi-label">Focus Time</span>' +
            '<span class="kpi-delta' + (liveTimers > 0 ? ' is-positive' : '') + '">' +
              (liveTimers > 0 ? (liveTimers + ' live timer' + (liveTimers === 1 ? '' : 's')) : '0 live timers') +
            '</span>' +
          '</div>' +
          '<div class="kpi-value">' + esc(fmtMins(totalFocus)) + '</div>' +
          '<div class="kpi-footer">' +
            '<span>Today: ' + esc(fmtMins(focusToday)) + ' &bull; 7d: ' + esc(fmtMins(focus7d)) + '</span>' +
          '</div>' +
        '</article>' +

        '<article class="kpi-card">' +
          '<div class="kpi-header">' +
            '<span class="kpi-label">Telegram Bot</span>' +
            '<span class="category-badge" data-category="learning">' + tgPct + '% paired</span>' +
          '</div>' +
          '<div class="kpi-value">' + tgLinked + ' <span class="admin-kpi-subvalue">/ ' + totalUsers + '</span></div>' +
          '<div class="kpi-footer">' +
            '<span>' + tgNotifyOn + ' daily briefings enabled</span>' +
          '</div>' +
        '</article>' +

        '<article class="kpi-card">' +
          '<div class="kpi-header">' +
            '<span class="kpi-label">Routines &amp; Check-ins</span>' +
            '<span class="kpi-delta">' + esc(moodBadge) + '</span>' +
          '</div>' +
          '<div class="kpi-value">' + activeRoutines + ' <span class="admin-kpi-subvalue">/ ' + totalRoutines + ' routines</span></div>' +
          '<div class="kpi-footer">' +
            '<span>' + totalReflections + ' daily reflections logged</span>' +
          '</div>' +
        '</article>' +
      '</section>'
    );
  }

  function renderDailyUsageSection(snap) {
    var summary = (snap && snap.summary) || {};
    var rawDaily = Array.isArray(snap.dailyUsage) ? snap.dailyUsage : [];
    var todayDate = snap.todayDate || (getUtils() ? getUtils().todayKey() : '');
    var daily = rawDaily.length > 0
      ? rawDaily
      : [{
          date: todayDate || '2026-01-01',
          activeUsers: 0,
          newUsers: 0,
          tasksTotal: 0,
          tasksCompleted: 0,
          completionRate: 0,
          focusMinutes: 0,
          reflectionsCount: 0,
          averageMood: null
        }];

    var metricMeta = CHART_METRICS[uiState.chartMetric] || CHART_METRICS.activeUsers;
    var metricKey = metricMeta.key;
    var daysCount = Math.max(1, daily.length);

    var metricTabsHtml = CHART_METRIC_ORDER.map(function (mKey) {
      var m = CHART_METRICS[mKey];
      var active = mKey === metricKey;
      return (
        '<button type="button" class="segmented-tab' + (active ? ' active' : '') + '" ' +
          'data-admin-action="set-metric" data-metric="' + mKey + '" aria-pressed="' + (active ? 'true' : 'false') + '">' +
          esc(m.label) +
        '</button>'
      );
    }).join('');

    var width = 780;
    var height = 266;
    var padLeft = 46;
    var padRight = 22;
    var padTop = 22;
    var padBottom = 34;
    var plotW = width - padLeft - padRight;
    var plotH = height - padTop - padBottom;
    var baselineY = padTop + plotH;

    var maxRaw = 0;
    var sumMetric = 0;
    var peakVal = 0;
    var peakDate = daily[0].date;

    for (var i = 0; i < daily.length; i += 1) {
      var dItem = daily[i] || {};
      var v = Math.max(0, safeNum(dItem[metricKey], 0));
      sumMetric += v;
      if (v >= peakVal) {
        peakVal = v;
        peakDate = dItem.date;
      }
      if (v > maxRaw) maxRaw = v;
      if (metricKey === 'tasksCompleted') {
        var plannedV = Math.max(0, safeNum(dItem.tasksTotal, 0));
        if (plannedV > maxRaw) maxRaw = plannedV;
      }
    }

    var axisMax = metricKey === 'focusMinutes' ? niceMinutesMax(maxRaw) : niceAxisMax(maxRaw, 4);
    var avgPerDay = sumMetric / daysCount;
    var avgDisplay = metricKey === 'focusMinutes'
      ? fmtMins(Math.round(avgPerDay))
      : (Math.round(avgPerDay * 10) / 10).toFixed(1);

    var gridHtml = '';
    var tickCount = 4;
    for (var t = 0; t <= tickCount; t += 1) {
      var ratio = t / tickCount;
      var y = Number((baselineY - ratio * plotH).toFixed(1));
      var tickVal = Math.round(axisMax * ratio);
      var tickText = metricKey === 'focusMinutes' ? fmtMins(tickVal) : String(tickVal);
      gridHtml +=
        '<line class="chart-gridline" x1="' + padLeft + '" y1="' + y + '" x2="' + (width - padRight) + '" y2="' + y + '"></line>' +
        '<text x="' + (padLeft - 8) + '" y="' + (y + 3.5) + '" text-anchor="end" font-size="10.5">' + esc(tickText) + '</text>';
    }

    var slotW = plotW / daysCount;
    var barWidth = Math.max(5, Math.min(30, slotW * 0.56));
    var rx = barWidth >= 14 ? 4 : 2.5;
    var labelStep = daysCount <= 7 ? 1 : (daysCount <= 14 ? 2 : 5);

    var barsHtml = '';
    var xLabelsHtml = '';
    var calloutsHtml = '';
    var linePoints = [];

    for (var idx = 0; idx < daily.length; idx += 1) {
      var d = daily[idx] || {};
      var val = Math.max(0, safeNum(d[metricKey], 0));
      var cx = padLeft + slotW * idx + slotW / 2;
      var bx = Number((cx - barWidth / 2).toFixed(1));

      var barH = val > 0 ? clamp((val / axisMax) * plotH, 3, plotH) : 0;
      var barY = Number((baselineY - barH).toFixed(1));
      var isToday = Boolean(todayDate && d.date === todayDate);

      var plannedBarHtml = '';
      if (metricKey === 'tasksCompleted') {
        var totalTasksDay = Math.max(0, safeNum(d.tasksTotal, 0));
        var plannedH = totalTasksDay > 0 ? clamp((totalTasksDay / axisMax) * plotH, 3, plotH) : 0;
        var plannedY = Number((baselineY - plannedH).toFixed(1));
        if (plannedH > 0) {
          plannedBarHtml =
            '<rect class="chart-bar-planned" x="' + bx + '" y="' + plannedY + '" width="' + barWidth.toFixed(1) + '" height="' + plannedH.toFixed(1) + '" rx="' + rx + '"></rect>';
        }
      }

      var moodSuffix = (d.averageMood !== null && d.averageMood !== undefined && Number.isFinite(Number(d.averageMood)))
        ? ' • Mood ' + Number(d.averageMood).toFixed(1)
        : '';
      var tipTitle = (isToday ? 'Today • ' : '') + String(d.date || '');
      var tipDetail =
        safeNum(d.activeUsers, 0) + ' active (+' + safeNum(d.newUsers, 0) + ' new) • ' +
        safeNum(d.tasksCompleted, 0) + '/' + safeNum(d.tasksTotal, 0) + ' tasks (' + safeNum(d.completionRate, 0) + '%) • ' +
        fmtMins(d.focusMinutes) + ' focus' + moodSuffix;

      barsHtml +=
        '<g class="admin-chart-col" tabindex="0" role="img" style="cursor:pointer;" ' +
          'data-tooltip-title="' + esc(tipTitle) + '" ' +
          'data-tooltip="' + esc(tipDetail) + '" ' +
          'aria-label="' + esc(tipTitle + ': ' + tipDetail) + '">' +
          '<rect x="' + Number((padLeft + slotW * idx).toFixed(1)) + '" y="' + padTop + '" width="' + slotW.toFixed(1) + '" height="' + plotH + '" fill="transparent"></rect>' +
          (isToday
            ? '<rect x="' + Number((cx - slotW * 0.44).toFixed(1)) + '" y="' + padTop + '" width="' + Number((slotW * 0.88).toFixed(1)) + '" height="' + plotH + '" rx="6" fill="var(--accent-soft)" opacity="0.55"></rect>'
            : '') +
          plannedBarHtml +
          (barH > 0
            ? '<rect x="' + bx + '" y="' + barY + '" width="' + barWidth.toFixed(1) + '" height="' + barH.toFixed(1) + '" rx="' + rx + '" fill="' + metricMeta.color + '" opacity="0.86"></rect>'
            : '<rect x="' + bx + '" y="' + Number((baselineY - 1.5).toFixed(1)) + '" width="' + barWidth.toFixed(1) + '" height="1.5" rx="1" fill="var(--chart-planned)" opacity="0.5"></rect>') +
        '</g>';

      var ptY = Number((baselineY - clamp((val / axisMax) * plotH, 0, plotH)).toFixed(1));
      linePoints.push({ x: cx, y: ptY, val: val });

      var topBarY = barY;
      if (metricKey === 'tasksCompleted') {
        var totalDayForCallout = Math.max(0, safeNum(d.tasksTotal, 0));
        var plannedHForCallout = totalDayForCallout > 0 ? clamp((totalDayForCallout / axisMax) * plotH, 3, plotH) : 0;
        var plannedYForCallout = Number((baselineY - plannedHForCallout).toFixed(1));
        topBarY = Math.min(barY, plannedYForCallout);
      }
      if (val > 0 && (daysCount <= 14 || (val === peakVal && d.date === peakDate))) {
        var calloutY = Math.max(12, Number((topBarY - 5).toFixed(1)));
        calloutsHtml +=
          '<text x="' + cx.toFixed(1) + '" y="' + calloutY + '" text-anchor="middle" font-size="9.5" style="fill:var(--text-secondary);font-weight:600;pointer-events:none;">' +
            esc(formatMetricValue(metricKey, val)) +
          '</text>';
      }

      var showLabel = (idx % labelStep === 0) || idx === daysCount - 1;
      if (daysCount === 14 && idx === daysCount - 2) showLabel = false;
      if (showLabel) {
        var axisLabel = isToday ? 'Today' : formatShortAxisDate(d.date);
        xLabelsHtml +=
          '<text x="' + cx.toFixed(1) + '" y="' + (height - 10) + '" text-anchor="middle" font-size="10.5"' +
            (isToday ? ' style="fill:var(--text-primary);font-weight:700;"' : '') + '>' +
            esc(axisLabel) +
          '</text>';
      }
    }

    var linePath = maxRaw > 0 ? buildSmoothLinePath(linePoints, baselineY) : '';
    var areaPath = '';
    if (linePath && linePoints.length > 1) {
      areaPath =
        linePath +
        ' L ' + linePoints[linePoints.length - 1].x.toFixed(1) + ' ' + baselineY.toFixed(1) +
        ' L ' + linePoints[0].x.toFixed(1) + ' ' + baselineY.toFixed(1) + ' Z';
    }

    var recentRows = daily.slice().reverse();
    var tableRowsHtml = recentRows.map(function (d) {
      var isToday = Boolean(todayDate && d.date === todayDate);
      var pct = clamp(Math.round(safeNum(d.completionRate, 0)), 0, 100);
      var hasMood = d.averageMood !== null && d.averageMood !== undefined && Number.isFinite(Number(d.averageMood));
      var moodCell = safeNum(d.reflectionsCount, 0) > 0
        ? safeNum(d.reflectionsCount, 0) + ' check-in' + (safeNum(d.reflectionsCount, 0) === 1 ? '' : 's') +
          (hasMood ? ' (' + getMoodEmoji(d.averageMood) + ' ' + Number(d.averageMood).toFixed(1) + ')' : '')
        : '—';

      return (
        '<tr' + (isToday ? ' class="is-today"' : '') + '>' +
          '<td>' +
            '<div class="admin-table-date-cell">' +
              '<span>' + esc(d.date) + '</span>' +
              (isToday ? '<span class="admin-role-badge">Today</span>' : '<span style="font-size:var(--text-2xs);color:var(--text-muted);font-weight:500;">' + esc(formatShortWeekday(d.date)) + '</span>') +
            '</div>' +
          '</td>' +
          '<td><strong style="color:var(--text-primary);">' + safeNum(d.activeUsers, 0) + '</strong></td>' +
          '<td>' + (safeNum(d.newUsers, 0) > 0 ? '<span class="kpi-delta is-positive">+' + safeNum(d.newUsers, 0) + '</span>' : '0') + '</td>' +
          '<td>' +
            '<div class="admin-inline-progress">' +
              '<span style="color:var(--text-primary);font-weight:600;">' + safeNum(d.tasksCompleted, 0) + '/' + safeNum(d.tasksTotal, 0) + '</span>' +
              '<span class="admin-mini-bar"><span class="admin-mini-bar-fill" style="width:' + pct + '%;"></span></span>' +
              '<span style="color:var(--text-muted);">' + pct + '%</span>' +
            '</div>' +
          '</td>' +
          '<td>' + esc(fmtMins(d.focusMinutes)) + '</td>' +
          '<td>' + esc(moodCell) + '</td>' +
        '</tr>'
      );
    }).join('');

    return (
      '<section class="chart-card is-wide" aria-label="Daily platform usage">' +
        '<header class="chart-card-header">' +
          '<div>' +
            '<h3 class="chart-card-title">Daily Usage Telemetry (' + daysCount + ' Days)</h3>' +
            '<p class="chart-card-subtitle">Hover or focus any day bar to inspect full multi-metric breakdown</p>' +
          '</div>' +
          '<div class="segmented-tabs" role="group" aria-label="Daily usage chart metric">' +
            metricTabsHtml +
          '</div>' +
        '</header>' +

        '<div class="admin-chart-summary-strip">' +
          '<div class="admin-chart-summary-item">' +
            '<span class="admin-chart-summary-label">' +
              esc(metricKey === 'activeUsers'
                ? ('Active User-Days (' + daysCount + 'd)')
                : (metricMeta.label + ' (' + daysCount + 'd Window)')) +
            '</span>' +
            '<span class="admin-chart-summary-val">' +
              esc(formatMetricValue(metricKey, sumMetric)) +
              (metricKey === 'activeUsers' && summary && summary.activeUsers30d !== undefined && daysCount <= 30
                ? ' <span style="font-size:var(--text-xs);font-weight:500;color:var(--text-muted);">(' + safeNum(daysCount <= 7 ? summary.activeUsers7d : summary.activeUsers30d, 0) + ' unique)</span>'
                : '') +
            '</span>' +
          '</div>' +
          '<div class="admin-chart-summary-item">' +
            '<span class="admin-chart-summary-label">Daily Average</span>' +
            '<span class="admin-chart-summary-val">' + esc(avgDisplay) + ' / day</span>' +
          '</div>' +
          '<div class="admin-chart-summary-item">' +
            '<span class="admin-chart-summary-label">Peak Day</span>' +
            '<span class="admin-chart-summary-val">' + esc(formatMetricValue(metricKey, peakVal)) + ' <span style="font-size:var(--text-xs);font-weight:500;color:var(--text-muted);">(' + esc(peakVal > 0 ? peakDate : '—') + ')</span></span>' +
          '</div>' +
        '</div>' +

        '<svg class="svg-chart" viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="' + esc(metricMeta.label + ' over ' + daysCount + ' days') + '">' +
          '<defs>' +
            '<linearGradient id="' + metricMeta.gradId + '" x1="0" y1="0" x2="0" y2="1">' +
              '<stop offset="0%" stop-color="' + metricMeta.color + '" stop-opacity="0.20"></stop>' +
              '<stop offset="100%" stop-color="' + metricMeta.color + '" stop-opacity="0.01"></stop>' +
            '</linearGradient>' +
          '</defs>' +
          gridHtml +
          (areaPath ? '<path d="' + areaPath + '" fill="url(#' + metricMeta.gradId + ')" style="pointer-events:none;"></path>' : '') +
          barsHtml +
          (linePath ? '<path d="' + linePath + '" fill="none" stroke="' + metricMeta.color + '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;opacity:0.75;"></path>' : '') +
          calloutsHtml +
          xLabelsHtml +
        '</svg>' +

        '<div class="admin-table-wrap">' +
          '<table class="admin-usage-table" aria-label="Daily usage breakdown table">' +
            '<thead>' +
              '<tr>' +
                '<th>Date</th>' +
                '<th>Active Users</th>' +
                '<th>New Signups</th>' +
                '<th>Tasks Done / Planned</th>' +
                '<th>Focus Time</th>' +
                '<th>Check-ins &amp; Mood</th>' +
              '</tr>' +
            '</thead>' +
            '<tbody>' + tableRowsHtml + '</tbody>' +
          '</table>' +
        '</div>' +
      '</section>'
    );
  }

  function renderBreakdownsRow(breakdowns, summary) {
    var bd = breakdowns || {};
    var rawCats = Array.isArray(bd.categories) ? bd.categories : [];
    var catByKey = {};
    rawCats.forEach(function (c) {
      if (c && c.category) catByKey[c.category] = c;
    });

    var totalCatTasks = 0;
    var totalCatDone = 0;
    var normCats = CATEGORY_ORDER.map(function (key) {
      var item = catByKey[key] || {};
      var tot = Math.max(0, safeNum(item.total, 0));
      var comp = Math.max(0, safeNum(item.completed, 0));
      var foc = Math.max(0, safeNum(item.focusMinutes, 0));
      totalCatTasks += tot;
      totalCatDone += comp;
      return {
        category: key,
        label: CATEGORY_META[key].label,
        color: CATEGORY_META[key].color,
        total: tot,
        completed: comp,
        pct: tot > 0 ? clamp(Math.round((comp / tot) * 100), 0, 100) : 0,
        focusMinutes: foc
      };
    });

    var overallCatPct = totalCatTasks > 0 ? clamp(Math.round((totalCatDone / totalCatTasks) * 100), 0, 100) : 0;
    var donutSegmentsHtml = '';
    if (totalCatTasks > 0) {
      var activeCats = normCats.filter(function (c) { return c.total > 0; });
      var gapLen = activeCats.length > 1 ? 2.4 : 0;
      var offsetAcc = 0;
      activeCats.forEach(function (c) {
        var frac = c.total / totalCatTasks;
        var rawLen = frac * DONUT_CIRCUMFERENCE;
        var segLen = Math.max(1.5, rawLen - gapLen);
        var sharePct = Math.round(frac * 100);
        var tipTitle = c.label + ' (' + sharePct + '% of tasks)';
        var tipDetail = c.completed + '/' + c.total + ' completed (' + c.pct + '%) • ' + fmtMins(c.focusMinutes) + ' focus';

        donutSegmentsHtml +=
          '<circle cx="70" cy="70" r="' + DONUT_RADIUS + '" fill="none" stroke="' + c.color + '" stroke-width="16" ' +
            'stroke-dasharray="' + segLen.toFixed(2) + ' ' + DONUT_CIRCUMFERENCE.toFixed(2) + '" ' +
            'stroke-dashoffset="' + (-offsetAcc).toFixed(2) + '" ' +
            'style="cursor:pointer;" tabindex="0" role="img" ' +
            'data-tooltip-title="' + esc(tipTitle) + '" data-tooltip="' + esc(tipDetail) + '" ' +
            'aria-label="' + esc(tipTitle + ': ' + tipDetail) + '"></circle>';
        offsetAcc += rawLen;
      });
    }

    var catRowsHtml = normCats.map(function (c) {
      return (
        '<div class="breakdown-row">' +
          '<div class="breakdown-row-head">' +
            '<span class="breakdown-label">' +
              '<span class="category-dot" data-category="' + esc(c.category) + '"></span>' +
              '<span>' + esc(c.label) + '</span>' +
            '</span>' +
            '<span class="breakdown-count">' + c.completed + '/' + c.total + ' (' + c.pct + '%) &bull; ' + esc(fmtMins(c.focusMinutes)) + '</span>' +
          '</div>' +
          '<div class="breakdown-bar">' +
            '<div class="breakdown-bar-fill" style="width:' + c.pct + '%;background-color:' + c.color + ';"></div>' +
          '</div>' +
        '</div>'
      );
    }).join('');

    var rawPris = Array.isArray(bd.priorities) ? bd.priorities : [];
    var priByKey = {};
    rawPris.forEach(function (p) {
      if (p && p.priority) priByKey[p.priority] = p;
    });

    var priRowsHtml = PRIORITY_ORDER.map(function (pKey) {
      var pItem = priByKey[pKey] || {};
      var tot = Math.max(0, safeNum(pItem.total, 0));
      var comp = Math.max(0, safeNum(pItem.completed, 0));
      var pct = tot > 0 ? clamp(Math.round((comp / tot) * 100), 0, 100) : 0;
      var meta = PRIORITY_META[pKey];
      return (
        '<div class="breakdown-row">' +
          '<div class="breakdown-row-head">' +
            '<span class="breakdown-label"><span class="priority-badge" data-priority="' + esc(pKey) + '">' + esc(meta.label) + '</span></span>' +
            '<span class="breakdown-count">' + comp + '/' + tot + ' (' + pct + '%)</span>' +
          '</div>' +
          '<div class="breakdown-bar">' +
            '<div class="breakdown-bar-fill" style="width:' + pct + '%;background-color:' + meta.color + ';"></div>' +
          '</div>' +
        '</div>'
      );
    }).join('');

    var themes = bd.themes || {};
    var lightCount = Math.max(0, safeNum(themes.light, 0));
    var darkCount = Math.max(0, safeNum(themes.dark, 0));
    var themeTotal = lightCount + darkCount;
    var lightPct = themeTotal > 0 ? Math.round((lightCount / themeTotal) * 100) : 0;
    var darkPct = themeTotal > 0 ? Math.max(0, 100 - lightPct) : 0;

    var tzList = Array.isArray(bd.timezones) ? bd.timezones.slice(0, 6) : [];
    var totalUsersRef = Math.max(1, safeNum(summary && summary.totalUsers, 1));
    var tzHtml = tzList.length > 0
      ? '<div class="admin-tz-list">' + tzList.map(function (tz) {
          var uCount = Math.max(0, safeNum(tz.users, 0));
          var uPct = Math.round((uCount / totalUsersRef) * 100);
          return (
            '<div class="admin-tz-row">' +
              '<span class="admin-tz-name">' + esc(tz.timezone || 'UTC') + '</span>' +
              '<span class="admin-tz-count">' + uCount + ' user' + (uCount === 1 ? '' : 's') + ' (' + uPct + '%)</span>' +
            '</div>'
          );
        }).join('') + '</div>'
      : '<div style="font-size:var(--text-xs);color:var(--text-muted);">No timezone records yet.</div>';

    var sysTables = bd.systemTables || {};
    var d1PillsHtml = SYSTEM_TABLE_LABELS.map(function (tbl) {
      var val = Math.max(0, safeNum(sysTables[tbl.key], 0));
      return (
        '<span class="admin-d1-pill">' +
          '<span class="admin-d1-pill-name">' + esc(tbl.label) + '</span>' +
          '<span class="admin-d1-pill-val">' + val + '</span>' +
        '</span>'
      );
    }).join('');

    return (
      '<section class="admin-breakdowns-grid" aria-label="Platform breakdowns and system tables">' +
        '<article class="admin-breakdown-card span-5">' +
          '<header class="chart-card-header">' +
            '<div>' +
              '<h3 class="chart-card-title">Category Breakdown</h3>' +
              '<p class="chart-card-subtitle">All-time tasks, completion % &amp; focus time</p>' +
            '</div>' +
            '<span class="breakdown-pct" style="font-size:var(--text-xs);">' + totalCatDone + '/' + totalCatTasks + ' done</span>' +
          '</header>' +
          '<div class="breakdown-layout">' +
            '<div style="position:relative;width:140px;height:140px;flex-shrink:0;">' +
              '<svg class="svg-chart" width="140" height="140" viewBox="0 0 140 140" role="img" aria-label="Category task share">' +
                '<g transform="rotate(-90 70 70)">' +
                  '<circle cx="70" cy="70" r="' + DONUT_RADIUS + '" fill="none" stroke="var(--chart-track)" stroke-width="16"></circle>' +
                  donutSegmentsHtml +
                '</g>' +
              '</svg>' +
              '<div class="ring-center">' +
                '<span style="font-size:var(--text-lg);font-weight:700;color:var(--text-primary);line-height:1.1;font-variant-numeric:tabular-nums;">' + overallCatPct + '%</span>' +
                '<span style="font-size:var(--text-2xs);color:var(--text-muted);font-variant-numeric:tabular-nums;">' + totalCatDone + '/' + totalCatTasks + '</span>' +
              '</div>' +
            '</div>' +
            '<div class="breakdown-list">' + catRowsHtml + '</div>' +
          '</div>' +
        '</article>' +

        '<article class="admin-breakdown-card span-4">' +
          '<header class="chart-card-header">' +
            '<div>' +
              '<h3 class="chart-card-title">Priority &amp; Theme Adoption</h3>' +
              '<p class="chart-card-subtitle">Task priorities &amp; workspace color themes</p>' +
            '</div>' +
          '</header>' +
          '<div class="breakdown-list">' + priRowsHtml + '</div>' +
          '<div class="admin-theme-split">' +
            '<div class="breakdown-row-head">' +
              '<span class="breakdown-label">Theme Preference</span>' +
              '<span class="breakdown-count">' + (themeTotal > 0 ? (lightPct + '% Light / ' + darkPct + '% Dark') : 'No users') + '</span>' +
            '</div>' +
            '<div class="admin-theme-bar" role="img" aria-label="Theme distribution: ' + lightCount + ' Light, ' + darkCount + ' Dark">' +
              '<div class="admin-theme-seg-light" style="width:' + lightPct + '%;"></div>' +
              '<div class="admin-theme-seg-dark" style="width:' + darkPct + '%;"></div>' +
            '</div>' +
            '<div class="admin-theme-legend">' +
              '<span>&#9728;&#65039; Light: <strong>' + lightCount + '</strong></span>' +
              '<span>&#127769; Dark: <strong>' + darkCount + '</strong></span>' +
            '</div>' +
          '</div>' +
        '</article>' +

        '<article class="admin-breakdown-card span-3">' +
          '<header class="chart-card-header">' +
            '<div>' +
              '<h3 class="chart-card-title">Timezones &amp; D1 Health</h3>' +
              '<p class="chart-card-subtitle">User locales &amp; Cloudflare D1 table counts</p>' +
            '</div>' +
          '</header>' +
          tzHtml +
          '<div style="border-top:1px solid var(--border-subtle);padding-top:var(--space-3);display:flex;flex-direction:column;gap:var(--space-2);">' +
            '<span style="font-size:var(--text-2xs);font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:var(--text-muted);">D1 System Tables</span>' +
            '<div class="admin-d1-pills">' + d1PillsHtml + '</div>' +
          '</div>' +
        '</article>' +
      '</section>'
    );
  }

  /* =========================================================================
   * Telegram Announcement Broadcast Unit (#view-admin)
   * ========================================================================= */
  function getTelegramLinkedUsers(snap) {
    var users = snap && Array.isArray(snap.users) ? snap.users : [];
    return users.filter(function (u) { return Boolean(u && u.telegramLinked); });
  }

  function resolveBroadcastRecipientInfo(snap) {
    var sum = (snap && snap.summary) || {};
    var linkedUsers = getTelegramLinkedUsers(snap);
    var target = VALID_BROADCAST_TARGETS.indexOf(uiState.broadcast.target) !== -1
      ? uiState.broadcast.target
      : 'notifications_enabled';

    if (target === 'single') {
      var chosen = null;
      for (var i = 0; i < linkedUsers.length; i += 1) {
        if (String(linkedUsers[i].id) === String(uiState.broadcast.userId)) {
          chosen = linkedUsers[i];
          break;
        }
      }
      if (!chosen && linkedUsers.length > 0) {
        chosen = linkedUsers[0];
        uiState.broadcast.userId = String(chosen.id);
      }
      return {
        target: target,
        count: chosen ? 1 : 0,
        singleUser: chosen,
        linkedUsers: linkedUsers
      };
    }

    if (target === 'all_linked') {
      return {
        target: target,
        count: safeNum(sum.telegramLinkedUsers, linkedUsers.length),
        singleUser: null,
        linkedUsers: linkedUsers
      };
    }

    var notifyUsersCount = linkedUsers.filter(function (u) {
      return Boolean(u.telegramNotificationsEnabled);
    }).length;
    return {
      target: 'notifications_enabled',
      count: sum.telegramNotificationsEnabledUsers !== undefined
        ? safeNum(sum.telegramNotificationsEnabledUsers, 0)
        : notifyUsersCount,
      singleUser: null,
      linkedUsers: linkedUsers
    };
  }

  function syncBroadcastInputsFromDom() {
    var viewEl = $('view-admin');
    if (!viewEl) return;
    var targetEl = qs('[data-admin-broadcast-target]', viewEl);
    if (targetEl && VALID_BROADCAST_TARGETS.indexOf(targetEl.value) !== -1) {
      uiState.broadcast.target = targetEl.value;
    }
    var userEl = qs('[data-admin-broadcast-user]', viewEl);
    if (userEl && typeof userEl.value === 'string') {
      uiState.broadcast.userId = userEl.value;
    }
    var msgEl = qs('[data-admin-broadcast-message]', viewEl);
    if (msgEl && typeof msgEl.value === 'string') {
      uiState.broadcast.message = msgEl.value.slice(0, BROADCAST_MAX_LEN);
    }
  }

  function renderTelegramBroadcastInnerHtml(snap) {
    var sum = (snap && snap.summary) || {};
    var bState = uiState.broadcast;
    var info = resolveBroadcastRecipientInfo(snap);
    var linkedUsers = info.linkedUsers;
    var notifyCount = safeNum(sum.telegramNotificationsEnabledUsers, 0);
    var allLinkedCount = safeNum(sum.telegramLinkedUsers, linkedUsers.length);
    var msgLen = String(bState.message || '').length;

    var singleSelectHtml = '';
    if (info.target === 'single') {
      var userOptsHtml = linkedUsers.length > 0
        ? linkedUsers.map(function (u) {
            var label = (u.name || 'User') +
              (u.telegramUsername ? ' (@' + u.telegramUsername + ')' : '') +
              (u.email ? ' — ' + u.email : '');
            var sel = String(u.id) === String(bState.userId) ? ' selected' : '';
            return '<option value="' + esc(u.id) + '"' + sel + '>' + esc(label) + '</option>';
          }).join('')
        : '<option value="">No Telegram-linked users available</option>';

      singleSelectHtml =
        '<div class="form-group">' +
          '<label class="form-label" for="admin-broadcast-user">Recipient User</label>' +
          '<select id="admin-broadcast-user" class="form-select" data-admin-broadcast-user' +
            (linkedUsers.length === 0 || bState.busy ? ' disabled' : '') + '>' +
            userOptsHtml +
          '</select>' +
        '</div>';
    }

    var resultHtml = '';
    if (bState.lastResult) {
      var r = bState.lastResult;
      var hasFail = safeNum(r.failed, 0) > 0;
      var totalMatch = safeNum(r.totalMatching, r.targeted);
      resultHtml =
        '<div class="admin-broadcast-result' + (hasFail ? ' has-failures' : '') + '" role="status">' +
          '<span>Delivery Summary: Sent ' + safeNum(r.sent, 0) + ' / Targeted ' + safeNum(r.targeted, 0) +
            (totalMatch > safeNum(r.targeted, 0) ? ' (Total matching: ' + totalMatch + ')' : '') +
            (hasFail ? ' &bull; Failed ' + safeNum(r.failed, 0) : '') +
            (safeNum(r.disabledBlocked, 0) > 0 ? ' &bull; Auto-muted ' + safeNum(r.disabledBlocked, 0) + ' blocked' : '') +
          '</span>' +
          '<span>' + esc(formatSyncClock(r.sentAt)) + '</span>' +
        '</div>';
    }

    var errorHtml = bState.error
      ? '<div class="admin-inline-error" role="alert">' + esc(bState.error) + '</div>'
      : '';

    var confirmBannerHtml = '';
    if (bState.confirming) {
      var trimmedPreview = String(bState.message || '').trim();
      var recipientDesc = info.target === 'single' && info.singleUser
        ? '1 Telegram user (' + (info.singleUser.name || info.singleUser.email) +
          (info.singleUser.telegramUsername ? ' @' + info.singleUser.telegramUsername : '') + ')'
        : info.count + ' Telegram user(s)';

      confirmBannerHtml =
        '<div class="admin-broadcast-preview-box" role="region" aria-label="Confirm Telegram announcement">' +
          '<div class="admin-broadcast-preview-title">Send announcement to ' + esc(recipientDesc) + '?</div>' +
          '<div class="admin-tg-bubble-preview">' +
            '<strong>&#128226; TaskFlow Announcement</strong>\n\n' +
            esc(trimmedPreview) +
          '</div>' +
          '<div class="admin-broadcast-confirm-actions">' +
            '<button type="button" class="btn btn-primary btn-sm" data-admin-action="confirm-broadcast"' + (bState.busy ? ' disabled' : '') + '>' +
              (bState.busy ? 'Sending Announcement...' : 'Confirm &amp; Send Now') +
            '</button>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-admin-action="cancel-broadcast"' + (bState.busy ? ' disabled' : '') + '>' +
              'Edit / Cancel' +
            '</button>' +
          '</div>' +
        '</div>';
    }

    return (
      '<header class="chart-card-header">' +
        '<div>' +
          '<h3 class="chart-card-title" style="display:flex;align-items:center;gap:8px;">' +
            '<span style="color:var(--info-text);display:inline-flex;">' + telegramPlaneSvgHtml() + '</span>' +
            '<span>Telegram Announcements</span>' +
          '</h3>' +
          '<p class="chart-card-subtitle">Broadcast an optional announcement via ' + esc(getBotHandleLabel()) + ' with double confirmation</p>' +
        '</div>' +
        '<span class="admin-pill is-tg-linked">' + allLinkedCount + ' linked &bull; ' + notifyCount + ' notifications on</span>' +
      '</header>' +

      resultHtml +
      errorHtml +

      '<div class="admin-broadcast-controls-grid' + (info.target === 'single' ? '' : ' is-single-col') + '">' +
        '<div class="form-group">' +
          '<label class="form-label" for="admin-broadcast-target">Target Audience</label>' +
          '<select id="admin-broadcast-target" class="form-select" data-admin-broadcast-target' + (bState.busy ? ' disabled' : '') + '>' +
            '<option value="notifications_enabled"' + (info.target === 'notifications_enabled' ? ' selected' : '') + '>Linked Users with Notifications On (' + notifyCount + ')</option>' +
            '<option value="all_linked"' + (info.target === 'all_linked' ? ' selected' : '') + '>All Telegram-Linked Users (' + allLinkedCount + ')</option>' +
            '<option value="single"' + (info.target === 'single' ? ' selected' : '') + '>Single Linked User (' + linkedUsers.length + ' available)</option>' +
          '</select>' +
        '</div>' +
        singleSelectHtml +
      '</div>' +

      '<div class="form-group">' +
        '<label class="form-label" for="admin-broadcast-message">Announcement Message</label>' +
        '<textarea id="admin-broadcast-message" class="form-textarea admin-broadcast-textarea" ' +
          'data-admin-broadcast-message maxlength="' + BROADCAST_MAX_LEN + '" rows="3" ' +
          'placeholder="Write an announcement for Telegram-linked users..."' +
          (bState.busy ? ' disabled' : '') + '>' + esc(bState.message) + '</textarea>' +
      '</div>' +

      '<div class="admin-broadcast-footer-row">' +
        '<span id="admin-broadcast-char-count" class="admin-char-counter">' + msgLen + ' / ' + BROADCAST_MAX_LEN + '</span>' +
        (!bState.confirming
          ? '<button type="button" class="btn btn-primary btn-sm" data-admin-action="prepare-broadcast"' +
              (bState.busy || info.count <= 0 ? ' disabled' : '') + '>' +
              telegramPlaneSvgHtml() +
              '<span>Review Announcement (' + info.count + ')</span>' +
            '</button>'
          : '') +
      '</div>' +

      confirmBannerHtml
    );
  }

  function renderTelegramBroadcastSection(snap) {
    return (
      '<section id="admin-broadcast-section" class="admin-broadcast-card" aria-label="Telegram Announcements">' +
        renderTelegramBroadcastInnerHtml(snap) +
      '</section>'
    );
  }

  function updateBroadcastSectionInPlace() {
    var snap = uiState.snapshot;
    var sec = $('admin-broadcast-section');
    if (!snap || !sec) return false;
    sec.innerHTML = renderTelegramBroadcastInnerHtml(snap);
    return true;
  }

  function prepareTelegramBroadcast() {
    if (!isCurrentUserAdmin() || !uiState.snapshot || uiState.broadcast.busy) return;
    syncBroadcastInputsFromDom();

    var trimmed = String(uiState.broadcast.message || '').trim();
    var info = resolveBroadcastRecipientInfo(uiState.snapshot);

    if (!trimmed) {
      uiState.broadcast.confirming = false;
      uiState.broadcast.error = 'Please enter an announcement message (1–1500 characters).';
      if (!updateBroadcastSectionInPlace()) render();
      toast(uiState.broadcast.error, { type: 'error' });
      return;
    }

    if (trimmed.length > BROADCAST_MAX_LEN) {
      uiState.broadcast.confirming = false;
      uiState.broadcast.error = 'Announcement message cannot exceed ' + BROADCAST_MAX_LEN + ' characters.';
      if (!updateBroadcastSectionInPlace()) render();
      toast(uiState.broadcast.error, { type: 'error' });
      return;
    }

    if (info.target === 'single' && !info.singleUser) {
      uiState.broadcast.confirming = false;
      uiState.broadcast.error = 'Please select a Telegram-linked user to receive this message.';
      if (!updateBroadcastSectionInPlace()) render();
      toast(uiState.broadcast.error, { type: 'error' });
      return;
    }

    if (info.count <= 0) {
      uiState.broadcast.confirming = false;
      uiState.broadcast.error = 'No Telegram-linked recipients match the selected audience.';
      if (!updateBroadcastSectionInPlace()) render();
      toast(uiState.broadcast.error, { type: 'error' });
      return;
    }

    uiState.broadcast.error = null;
    uiState.broadcast.lastResult = null;
    uiState.broadcast.confirming = true;
    if (!updateBroadcastSectionInPlace()) render();
  }

  function executeTelegramBroadcast() {
    if (!isCurrentUserAdmin() || !uiState.snapshot || uiState.broadcast.busy || !uiState.broadcast.confirming) {
      return Promise.resolve(null);
    }
    syncBroadcastInputsFromDom();

    var trimmed = String(uiState.broadcast.message || '').trim();
    var info = resolveBroadcastRecipientInfo(uiState.snapshot);
    if (!trimmed || info.count <= 0 || (info.target === 'single' && !info.singleUser)) {
      uiState.broadcast.confirming = false;
      uiState.broadcast.error = 'Announcement requires a valid message and at least 1 recipient.';
      if (!updateBroadcastSectionInPlace()) render();
      return Promise.resolve(null);
    }

    var payload = {
      message: trimmed,
      target: info.target
    };
    if (info.target === 'single' && info.singleUser) {
      payload.userId = String(info.singleUser.id);
    }

    var seqAtSend = uiState.requestSeq;
    uiState.broadcast.busy = true;
    uiState.broadcast.error = null;
    if (!updateBroadcastSectionInPlace()) render();

    var sendAllBatches = function (offset, acc) {
      var batchPayload = Object.assign({}, payload, info.target === 'single' ? {} : { offset: offset, limit: 40 });
      return apiJsonRequest('/api/admin/telegram/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(batchPayload)
      }).then(function (res) {
        acc.target = (res && res.target) || acc.target;
        acc.totalMatching = safeNum(res && res.totalMatching, acc.totalMatching || info.count);
        acc.targeted += safeNum(res && res.targeted, 0);
        acc.sent += safeNum(res && res.sent, 0);
        acc.failed += safeNum(res && res.failed, 0);
        acc.disabledBlocked += safeNum(res && res.disabledBlocked, 0);
        if (res && res.hasMore && res.nextOffset !== null && isCurrentUserAdmin() && seqAtSend === uiState.requestSeq) {
          return sendAllBatches(res.nextOffset, acc);
        }
        return acc;
      });
    };

    return sendAllBatches(0, { target: info.target, totalMatching: 0, targeted: 0, sent: 0, failed: 0, disabledBlocked: 0 })
      .then(function (acc) {
        if (!isCurrentUserAdmin() || seqAtSend !== uiState.requestSeq) return null;
        uiState.broadcast.busy = false;
        uiState.broadcast.confirming = false;
        uiState.broadcast.error = null;
        uiState.broadcast.message = '';
        uiState.broadcast.lastResult = {
          target: acc.target,
          totalMatching: acc.totalMatching,
          targeted: acc.targeted,
          sent: acc.sent,
          failed: acc.failed,
          disabledBlocked: acc.disabledBlocked,
          sentAt: new Date().toISOString()
        };
        if (!updateBroadcastSectionInPlace()) render();
        toast(
          'Telegram announcement sent: ' + acc.sent + ' / ' + acc.targeted + ' delivered' +
            (acc.failed > 0 ? ' (' + acc.failed + ' failed)' : ''),
          { type: acc.failed > 0 ? 'info' : 'success' }
        );
        return acc;
      })
      .catch(function (err) {
        if (!isCurrentUserAdmin() || seqAtSend !== uiState.requestSeq) return null;
        uiState.broadcast.busy = false;
        uiState.broadcast.error = (err && err.message) ? String(err.message) : 'Could not send Telegram announcement';
        if (!updateBroadcastSectionInPlace()) render();
        toast(uiState.broadcast.error, { type: 'error' });
        return null;
      });
  }

  /* =========================================================================
   * User Directory, Double-Confirmed Delete & Per-User Extra Details
   * ========================================================================= */
  function matchesUserFilter(u, filterKey) {
    if (filterKey === 'active_today') return Boolean(u.activeToday);
    if (filterKey === 'active_7d') return Boolean(u.active7d);
    if (filterKey === 'telegram') return Boolean(u.telegramLinked);
    if (filterKey === 'timer') return u.timerStatus === 'running';
    return true;
  }

  function matchesUserSearch(u, rawQuery) {
    var q = String(rawQuery || '').trim().toLowerCase();
    if (!q) return true;
    var qNoAt = q.charAt(0) === '@' ? q.slice(1) : q;
    var name = String(u.name || '').toLowerCase();
    var email = String(u.email || '').toLowerCase();
    var tg = String(u.telegramUsername || '').toLowerCase();
    var tz = String(u.timezone || '').toLowerCase();
    var uidStr = String(u.id || '').toLowerCase();
    return (
      name.indexOf(q) !== -1 ||
      email.indexOf(q) !== -1 ||
      (qNoAt && tg.indexOf(qNoAt) !== -1) ||
      tz.indexOf(q) !== -1 ||
      uidStr.indexOf(q) !== -1
    );
  }

  function compareIsoDesc(aIso, bIso) {
    var aStr = String(aIso || '');
    var bStr = String(bIso || '');
    if (aStr === bStr) return 0;
    return bStr > aStr ? 1 : -1;
  }

  function getFilteredSortedUsers(allUsers) {
    var list = Array.isArray(allUsers) ? allUsers : [];
    var filtered = list.filter(function (u) {
      return matchesUserFilter(u, uiState.userFilter) && matchesUserSearch(u, uiState.userSearch);
    });

    var sortKey = uiState.userSort;
    filtered.sort(function (a, b) {
      var stA = (a && a.stats) || {};
      var stB = (b && b.stats) || {};
      if (sortKey === 'newest') {
        return compareIsoDesc(a.createdAt, b.createdAt) || compareIsoDesc(a.lastActiveAt, b.lastActiveAt);
      }
      if (sortKey === 'most_tasks') {
        var diffDone = safeNum(stB.completedTasks, 0) - safeNum(stA.completedTasks, 0);
        if (diffDone !== 0) return diffDone;
        var diffTot = safeNum(stB.totalTasks, 0) - safeNum(stA.totalTasks, 0);
        if (diffTot !== 0) return diffTot;
        return compareIsoDesc(a.lastActiveAt, b.lastActiveAt);
      }
      if (sortKey === 'most_focus') {
        var diffFoc = safeNum(stB.totalFocusMinutes, 0) - safeNum(stA.totalFocusMinutes, 0);
        if (diffFoc !== 0) return diffFoc;
        return compareIsoDesc(a.lastActiveAt, b.lastActiveAt);
      }
      return compareIsoDesc(a.lastActiveAt, b.lastActiveAt) || compareIsoDesc(a.createdAt, b.createdAt);
    });

    return filtered;
  }

  function renderUserFilterChipsHtml(allUsers) {
    var list = Array.isArray(allUsers) ? allUsers : [];
    return USER_FILTERS.map(function (f) {
      var count = list.filter(function (u) { return matchesUserFilter(u, f.key); }).length;
      var active = uiState.userFilter === f.key;
      return (
        '<button type="button" class="filter-chip' + (active ? ' active' : '') + '" ' +
          'data-admin-action="set-user-filter" data-filter="' + esc(f.key) + '" aria-pressed="' + (active ? 'true' : 'false') + '">' +
          '<span>' + esc(f.label) + '</span>' +
          '<span class="tab-count">' + count + '</span>' +
        '</button>'
      );
    }).join('');
  }

  function renderUserCardHtml(u) {
    var st = (u && u.stats) || {};
    var userId = String(u.id || '');
    var isOwner = isTargetOwnerAdmin(u);
    var isExpanded = Boolean(uiState.expandedUsers[userId]);
    var delFlow = uiState.deleteFlow;
    var isDeletingThisUser = !isOwner && delFlow.userId === userId;

    var totalTasks = safeNum(st.totalTasks, 0);
    var completedTasks = safeNum(st.completedTasks, 0);
    var inProgressTasks = safeNum(st.inProgressTasks, 0);
    var todoTasks = safeNum(st.todoTasks, 0);
    var completionRate = clamp(Math.round(safeNum(st.completionRate, 0)), 0, 100);

    var todayTasks = safeNum(st.todayTasks, 0);
    var todayCompleted = safeNum(st.todayCompleted, 0);
    var todayFocus = safeNum(st.todayFocusMinutes, 0);

    var last7dTasks = safeNum(st.last7dTasks, 0);
    var last7dCompleted = safeNum(st.last7dCompleted, 0);
    var last7dFocus = safeNum(st.last7dFocusMinutes, 0);

    var totalFocus = safeNum(st.totalFocusMinutes, 0);
    var activeDays14d = safeNum(st.activeDays14d, 0);
    var routinesCount = safeNum(st.routinesCount, 0);
    var activeRoutinesCount = safeNum(st.activeRoutinesCount, 0);
    var reflectionsCount = safeNum(st.reflectionsCount, 0);
    var hasMood = st.averageMood !== null && st.averageMood !== undefined && Number.isFinite(Number(st.averageMood));
    var moodDisplay = hasMood
      ? getMoodEmoji(st.averageMood) + ' ' + Number(st.averageMood).toFixed(1) + ' / 5'
      : 'No ratings';

    var activityPillHtml = '';
    if (u.activeToday) {
      activityPillHtml = '<span class="admin-pill is-active-today">Active today</span>';
    } else if (u.active7d) {
      activityPillHtml = '<span class="admin-pill is-active-7d">Active ' + esc(u.lastActiveDate || '7d') + '</span>';
    } else {
      activityPillHtml = '<span class="admin-pill">Last: ' + esc(u.lastActiveDate || '—') + '</span>';
    }

    var tgPillHtml = u.telegramLinked
      ? '<span class="admin-pill is-tg-linked">' +
          esc(u.telegramUsername ? '@' + u.telegramUsername : 'Telegram linked') +
          (u.telegramNotificationsEnabled ? ' &bull; On' : ' &bull; Muted') +
        '</span>'
      : '<span class="admin-pill">Not linked</span>';

    var timerPillHtml = u.timerStatus === 'running'
      ? '<span class="admin-pill is-live-timer">' +
          '<span class="admin-live-dot" aria-hidden="true"></span>' +
          '<span>Running' + (u.timerMode ? ' (' + esc(u.timerMode) + ')' : '') + '</span>' +
        '</span>'
      : '';

    var deleteStep1BtnHtml = (!isOwner && !isDeletingThisUser)
      ? '<button type="button" class="btn btn-danger btn-xs" data-admin-action="ask-delete-user" data-user-id="' + esc(userId) + '"' +
          (delFlow.busy ? ' disabled' : '') + '>Delete Account</button>'
      : '';

    var deleteConfirmHtml = '';
    if (isDeletingThisUser) {
      var canConfirmDelete = Boolean(delFlow.acknowledged && !delFlow.busy);
      deleteConfirmHtml =
        '<div class="admin-user-delete-confirm" role="region" aria-label="Confirm permanent user deletion">' +
          '<div class="admin-delete-confirm-head">' +
            '<strong>Delete account for ' + esc(u.name || 'User') + ' (' + esc(u.email || userId) + ')?</strong>' +
            '<span>This permanently deletes all tasks, routines, reflections, settings, timer state, and Telegram pairing for this user from Cloudflare D1.</span>' +
          '</div>' +
          (delFlow.error ? '<div class="admin-inline-error" role="alert">' + esc(delFlow.error) + '</div>' : '') +
          '<label class="admin-delete-ack-label">' +
            '<input type="checkbox" class="admin-delete-ack-checkbox" data-admin-delete-ack="' + esc(userId) + '"' +
              (delFlow.acknowledged ? ' checked' : '') +
              (delFlow.busy ? ' disabled' : '') + '>' +
            '<span>Permanently erase this user\'s cloud cabinet &amp; Telegram link</span>' +
          '</label>' +
          '<div class="admin-delete-confirm-actions">' +
            '<button type="button" class="btn btn-danger btn-xs" data-admin-action="confirm-delete-user" data-user-id="' + esc(userId) + '"' +
              (canConfirmDelete ? '' : ' disabled') + '>' +
              (delFlow.busy ? 'Deleting Account...' : 'Confirm Permanent Delete') +
            '</button>' +
            '<button type="button" class="btn btn-secondary btn-xs" data-admin-action="cancel-delete-user" data-user-id="' + esc(userId) + '"' +
              (delFlow.busy ? ' disabled' : '') + '>Cancel</button>' +
          '</div>' +
        '</div>';
    }

    var detailsHtml = '';
    if (isExpanded) {
      detailsHtml =
        '<div class="admin-user-details">' +
          '<div class="admin-details-grid">' +
            '<div class="admin-detail-group">' +
              '<div class="admin-detail-group-title">Account &amp; Workspace Preferences</div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">User ID</span><span class="admin-detail-val"><code class="code-pill">' + esc(userId) + '</code></span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Joined</span><span class="admin-detail-val">' + esc(formatTimestamp(u.createdAt)) + '</span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Last Active</span><span class="admin-detail-val">' + esc(formatTimestamp(u.lastActiveAt)) + '</span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Timezone</span><span class="admin-detail-val">' + esc(u.timezone || 'Asia/Tashkent') + '</span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Theme</span><span class="admin-detail-val">' + esc(u.theme === 'dark' ? 'Dark' : 'Light') + '</span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Daily Goals</span><span class="admin-detail-val">' + safeNum(u.dailyGoalTasks, 5) + ' tasks &bull; ' + esc(fmtMins(u.dailyGoalMinutes || 120)) + '</span></div>' +
            '</div>' +

            '<div class="admin-detail-group">' +
              '<div class="admin-detail-group-title">Daily, 7-Day &amp; All-Time Usage</div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Today</span><span class="admin-detail-val">' + todayCompleted + '/' + todayTasks + ' tasks &bull; ' + esc(fmtMins(todayFocus)) + ' focus</span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Last 7 Days</span><span class="admin-detail-val">' + last7dCompleted + '/' + last7dTasks + ' tasks &bull; ' + esc(fmtMins(last7dFocus)) + ' focus</span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">All-Time Tasks</span><span class="admin-detail-val">' + completedTasks + '/' + totalTasks + ' (' + completionRate + '%) &bull; ' + inProgressTasks + ' active &bull; ' + todoTasks + ' todo</span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">All-Time Focus</span><span class="admin-detail-val">' + esc(fmtMins(totalFocus)) + '</span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Active Days (14d)</span><span class="admin-detail-val">' + activeDays14d + ' / 14 days</span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Routines &amp; Check-ins</span><span class="admin-detail-val">' + activeRoutinesCount + '/' + routinesCount + ' routines &bull; ' + reflectionsCount + ' check-ins (' + esc(moodDisplay) + ')</span></div>' +
            '</div>' +

            '<div class="admin-detail-group">' +
              '<div class="admin-detail-group-title">Telegram Bot &amp; Live Timer</div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Telegram Account</span><span class="admin-detail-val">' + esc(u.telegramLinked ? (u.telegramUsername ? '@' + u.telegramUsername : 'Linked') : 'Not linked') + '</span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Daily Briefings</span><span class="admin-detail-val">' + (u.telegramNotificationsEnabled ? 'Enabled' : 'Disabled') + ' (' + esc(formatHourLabel(u.morningReminderHour)) + ' / ' + esc(formatHourLabel(u.eveningReminderHour)) + ')</span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Last Morning Sent</span><span class="admin-detail-val">' + esc(u.lastMorningSentDate || 'Never') + '</span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Last Evening Sent</span><span class="admin-detail-val">' + esc(u.lastEveningSentDate || 'Never') + '</span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Last Weekly Sent</span><span class="admin-detail-val">' + esc(u.lastWeeklySentDate || 'Never') + '</span></div>' +
              '<div class="admin-detail-row"><span class="admin-detail-key">Focus Timer State</span><span class="admin-detail-val">' + esc((u.timerStatus || 'idle') + (u.timerMode ? ' (' + u.timerMode + ')' : '')) + '</span></div>' +
            '</div>' +
          '</div>' +
        '</div>';
    }

    return (
      '<article class="admin-user-card' + (isExpanded || isDeletingThisUser ? ' is-expanded' : '') + '" data-admin-user-card="' + esc(userId) + '">' +
        '<div class="admin-user-summary">' +
          '<div class="admin-user-identity">' +
            renderUserAvatarHtml(u) +
            '<div class="admin-user-name-wrap">' +
              '<div class="admin-user-name-row">' +
                '<span class="admin-user-name">' + esc(u.name || 'TaskFlow User') + '</span>' +
                (isOwner ? '<span class="admin-role-badge">Admin</span>' : '') +
              '</div>' +
              '<span class="admin-user-email">' + esc(u.email || userId) + '</span>' +
            '</div>' +
          '</div>' +

          '<div class="admin-user-badges">' +
            activityPillHtml +
            tgPillHtml +
            timerPillHtml +
          '</div>' +

          '<div class="admin-user-usage">' +
            '<div class="admin-user-usage-top">' +
              '<span>Today: ' + todayCompleted + '/' + todayTasks + ' &bull; ' + esc(fmtMins(todayFocus)) + '</span>' +
              '<span>' + completionRate + '%</span>' +
            '</div>' +
            '<div class="admin-user-progress-track" role="progressbar" aria-label="All-time task completion" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + completionRate + '">' +
              '<div class="admin-user-progress-fill" style="width:' + completionRate + '%;"></div>' +
            '</div>' +
            '<div class="admin-user-usage-sub">' +
              '<span>All-time: ' + completedTasks + '/' + totalTasks + ' tasks</span>' +
              '<span>' + esc(fmtMins(totalFocus)) + ' focus</span>' +
            '</div>' +
          '</div>' +

          '<div class="admin-user-actions">' +
            '<button type="button" class="btn btn-secondary btn-xs" data-admin-action="toggle-user-detail" data-user-id="' + esc(userId) + '" aria-expanded="' + (isExpanded ? 'true' : 'false') + '">' +
              (isExpanded ? 'Hide Details' : 'Extra Details') +
            '</button>' +
            deleteStep1BtnHtml +
          '</div>' +
        '</div>' +
        deleteConfirmHtml +
        detailsHtml +
      '</article>'
    );
  }

  function renderUserDirectoryResultsHtml(allUsers, filteredUsers) {
    if (filteredUsers.length === 0) {
      var hasFilters = Boolean(uiState.userSearch.trim()) || uiState.userFilter !== 'all';
      return (
        '<div class="empty-state" style="padding:var(--space-8) var(--space-4);">' +
          '<h4 class="empty-state-title">' + (hasFilters ? 'No users match the current filter' : 'No registered users found') + '</h4>' +
          '<p class="empty-state-desc">' +
            (hasFilters
              ? 'Try clearing your search query or switching the filter pill back to All.'
              : 'Users who sign in with Google OAuth will appear here automatically.') +
          '</p>' +
          (hasFilters
            ? '<div class="empty-state-actions">' +
                '<button type="button" class="btn btn-secondary btn-sm" data-admin-action="clear-user-filters">Reset User Filters</button>' +
              '</div>'
            : '') +
        '</div>'
      );
    }

    return (
      '<div class="admin-user-list">' +
        filteredUsers.map(renderUserCardHtml).join('') +
      '</div>'
    );
  }

  function updateUserDirectoryInPlace() {
    var snap = uiState.snapshot;
    if (!snap) return false;
    var resultsEl = $('admin-user-directory-results');
    var chipsEl = $('admin-user-filter-chips');
    var countEl = $('admin-user-count-label');
    if (!resultsEl || !chipsEl) return false;

    var allUsers = Array.isArray(snap.users) ? snap.users : [];
    var filtered = getFilteredSortedUsers(allUsers);
    chipsEl.innerHTML = renderUserFilterChipsHtml(allUsers);
    resultsEl.innerHTML = renderUserDirectoryResultsHtml(allUsers, filtered);
    if (countEl) {
      countEl.textContent = 'Showing ' + filtered.length + ' of ' + allUsers.length + ' registered user' + (allUsers.length === 1 ? '' : 's');
    }
    return true;
  }

  function renderUserDirectorySection(snap) {
    var allUsers = Array.isArray(snap.users) ? snap.users : [];
    var filtered = getFilteredSortedUsers(allUsers);

    var sortOptionsHtml = USER_SORTS.map(function (s) {
      return (
        '<option value="' + esc(s.key) + '"' + (uiState.userSort === s.key ? ' selected' : '') + '>' +
          esc(s.label) +
        '</option>'
      );
    }).join('');

    return (
      '<section class="admin-users-card" aria-label="Registered users directory">' +
        '<header class="chart-card-header">' +
          '<div>' +
            '<h3 class="chart-card-title">Registered Users Directory</h3>' +
            '<p id="admin-user-count-label" class="chart-card-subtitle">' +
              'Showing ' + filtered.length + ' of ' + allUsers.length + ' registered user' + (allUsers.length === 1 ? '' : 's') +
            '</p>' +
          '</div>' +
        '</header>' +

        '<div class="admin-users-controls">' +
          '<div class="admin-users-search-row">' +
            '<div class="admin-search-box">' +
              '<svg class="admin-search-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
                '<circle cx="11" cy="11" r="8"></circle>' +
                '<line x1="21" y1="21" x2="16.65" y2="16.65"></line>' +
              '</svg>' +
              '<input id="admin-user-search" class="form-input admin-search-input" type="search" ' +
                'data-admin-search="users" value="' + esc(uiState.userSearch) + '" ' +
                'placeholder="Search by name, email, @telegramUsername, or timezone..." ' +
                'aria-label="Search registered users" autocomplete="off">' +
            '</div>' +
            '<div class="admin-sort-wrap">' +
              '<label class="admin-sort-label" for="admin-user-sort">Sort by</label>' +
              '<select id="admin-user-sort" class="form-select" data-admin-sort="users" style="height:36px;">' +
                sortOptionsHtml +
              '</select>' +
            '</div>' +
          '</div>' +

          '<div id="admin-user-filter-chips" class="filter-chips" role="group" aria-label="Filter users">' +
            renderUserFilterChipsHtml(allUsers) +
          '</div>' +
        '</div>' +

        '<div id="admin-user-directory-results">' +
          renderUserDirectoryResultsHtml(allUsers, filtered) +
        '</div>' +
      '</section>'
    );
  }

  function askDeleteUser(userId) {
    if (!isCurrentUserAdmin() || !userId || uiState.deleteFlow.busy) return;
    var target = findSnapshotUserById(userId);
    if (target && isTargetOwnerAdmin(target)) {
      toast('Cannot delete the owner admin account', { type: 'error' });
      return;
    }
    uiState.deleteFlow = {
      userId: String(userId),
      acknowledged: false,
      busy: false,
      error: null
    };
    if (!updateUserDirectoryInPlace()) render();
  }

  function cancelDeleteUser() {
    if (uiState.deleteFlow.busy) return;
    uiState.deleteFlow = createDefaultDeleteFlow();
    if (!updateUserDirectoryInPlace()) render();
  }

  function executeConfirmDeleteUser(userId) {
    if (!isCurrentUserAdmin() || !userId || uiState.deleteFlow.busy) {
      return Promise.resolve(null);
    }
    var targetId = String(userId);
    var targetUser = findSnapshotUserById(targetId);
    if (targetUser && isTargetOwnerAdmin(targetUser)) {
      toast('Cannot delete the owner admin account', { type: 'error' });
      return Promise.resolve(null);
    }

    var viewEl = $('view-admin');
    var ackCheckbox = null;
    if (viewEl && typeof viewEl.querySelectorAll === 'function') {
      var allAckBoxes = viewEl.querySelectorAll('[data-admin-delete-ack]');
      for (var ai = 0; ai < allAckBoxes.length; ai += 1) {
        if (allAckBoxes[ai].getAttribute('data-admin-delete-ack') === targetId) {
          ackCheckbox = allAckBoxes[ai];
          break;
        }
      }
    }
    if (ackCheckbox && ackCheckbox.checked) {
      uiState.deleteFlow.acknowledged = true;
    }

    if (uiState.deleteFlow.userId !== targetId || !uiState.deleteFlow.acknowledged) {
      uiState.deleteFlow.error = 'Please check the confirmation box to permanently delete this account.';
      if (!updateUserDirectoryInPlace()) render();
      toast(uiState.deleteFlow.error, { type: 'error' });
      return Promise.resolve(null);
    }

    var seqAtDelete = uiState.requestSeq;
    uiState.deleteFlow.busy = true;
    uiState.deleteFlow.error = null;
    if (!updateUserDirectoryInPlace()) render();

    var label = targetUser ? (targetUser.email || targetUser.name || targetId) : targetId;

    return apiJsonRequest('/api/admin/users/' + encodeURIComponent(targetId), {
      method: 'DELETE'
    })
      .then(function () {
        if (!isCurrentUserAdmin() || seqAtDelete !== uiState.requestSeq) return null;
        delete uiState.expandedUsers[targetId];
        if (String(uiState.broadcast.userId) === targetId) {
          uiState.broadcast.userId = '';
          uiState.broadcast.confirming = false;
        }
        uiState.deleteFlow = createDefaultDeleteFlow();
        toast('Permanently deleted user account (' + label + ')', { type: 'success' });
        return refresh({ force: true, silent: true }).then(function (snap) {
          if (!snap) {
            toast('User deleted, but failed to refresh overview — click Refresh to update.', { type: 'error' });
          }
          return snap;
        });
      })
      .catch(function (err) {
        if (!isCurrentUserAdmin() || seqAtDelete !== uiState.requestSeq) return null;
        uiState.deleteFlow.busy = false;
        uiState.deleteFlow.error = (err && err.message) ? String(err.message) : 'Failed to delete user account';
        if (!updateUserDirectoryInPlace()) render();
        toast(uiState.deleteFlow.error, { type: 'error' });
        return null;
      });
  }

  /* =========================================================================
   * Exports (CSV & JSON)
   * ========================================================================= */
  function csvCell(val) {
    var utils = getUtils();
    if (utils && typeof utils.sanitizeCsvCell === 'function') {
      return utils.sanitizeCsvCell(val);
    }
    if (val === null || val === undefined) return '';
    var s = String(val);
    if (/^[=+\-@\t\r]/.test(s)) {
      s = "'" + s;
    }
    if (/[",\r\n]/.test(s)) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  }

  function triggerDownload(filename, content, mimeType) {
    var app = getApp();
    if (app && typeof app.downloadFile === 'function') {
      app.downloadFile(filename, content, mimeType);
      return true;
    }
    if (global.Blob && global.URL && typeof global.URL.createObjectURL === 'function' && global.document && global.document.body) {
      var blob = new global.Blob([content], { type: mimeType || 'text/plain;charset=utf-8' });
      var url = global.URL.createObjectURL(blob);
      var a = global.document.createElement('a');
      a.href = url;
      a.download = filename;
      global.document.body.appendChild(a);
      a.click();
      global.document.body.removeChild(a);
      global.setTimeout(function () {
        global.URL.revokeObjectURL(url);
      }, 500);
      return true;
    }
    return false;
  }

  function exportUsersCsv() {
    if (!isCurrentUserAdmin() || !uiState.snapshot) return;
    var snap = uiState.snapshot;
    var users = Array.isArray(snap.users) ? snap.users : [];
    var headers = [
      'id', 'name', 'email', 'isAdmin', 'timezone', 'theme',
      'activeToday', 'active7d', 'lastActiveDate', 'lastActiveAt', 'createdAt',
      'telegramLinked', 'telegramUsername', 'telegramNotificationsEnabled',
      'morningReminderHour', 'eveningReminderHour',
      'lastMorningSentDate', 'lastEveningSentDate', 'lastWeeklySentDate',
      'timerStatus', 'timerMode', 'dailyGoalTasks', 'dailyGoalMinutes',
      'totalTasks', 'completedTasks', 'inProgressTasks', 'todoTasks', 'completionRate',
      'todayTasks', 'todayCompleted', 'last7dTasks', 'last7dCompleted', 'activeDays14d',
      'totalFocusMinutes', 'todayFocusMinutes', 'last7dFocusMinutes',
      'routinesCount', 'activeRoutinesCount', 'reflectionsCount', 'averageMood'
    ];

    var lines = [headers.join(',')];
    users.forEach(function (u) {
      var st = (u && u.stats) || {};
      var row = [
        u.id, u.name, u.email, isTargetOwnerAdmin(u), u.timezone, u.theme,
        Boolean(u.activeToday), Boolean(u.active7d), u.lastActiveDate || '', u.lastActiveAt || '', u.createdAt || '',
        Boolean(u.telegramLinked), u.telegramUsername || '', Boolean(u.telegramNotificationsEnabled),
        safeNum(u.morningReminderHour, 8), safeNum(u.eveningReminderHour, 21),
        u.lastMorningSentDate || '', u.lastEveningSentDate || '', u.lastWeeklySentDate || '',
        u.timerStatus || 'idle', u.timerMode || '', safeNum(u.dailyGoalTasks, 5), safeNum(u.dailyGoalMinutes, 120),
        safeNum(st.totalTasks, 0), safeNum(st.completedTasks, 0), safeNum(st.inProgressTasks, 0), safeNum(st.todoTasks, 0), safeNum(st.completionRate, 0),
        safeNum(st.todayTasks, 0), safeNum(st.todayCompleted, 0), safeNum(st.last7dTasks, 0), safeNum(st.last7dCompleted, 0), safeNum(st.activeDays14d, 0),
        safeNum(st.totalFocusMinutes, 0), safeNum(st.todayFocusMinutes, 0), safeNum(st.last7dFocusMinutes, 0),
        safeNum(st.routinesCount, 0), safeNum(st.activeRoutinesCount, 0), safeNum(st.reflectionsCount, 0),
        st.averageMood !== null && st.averageMood !== undefined ? st.averageMood : ''
      ];
      lines.push(row.map(csvCell).join(','));
    });

    var dateStamp = snap.todayDate || (getUtils() ? getUtils().todayKey() : 'export');
    if (triggerDownload('taskflow-admin-users-' + dateStamp + '.csv', '\uFEFF' + lines.join('\r\n'), 'text/csv;charset=utf-8')) {
      toast('Exported ' + users.length + ' users to CSV', { type: 'success' });
    }
  }

  function exportOverviewJson() {
    if (!isCurrentUserAdmin() || !uiState.snapshot) return;
    var snap = uiState.snapshot;
    var dateStamp = snap.todayDate || (getUtils() ? getUtils().todayKey() : 'export');
    var content = JSON.stringify(snap, null, 2);
    if (triggerDownload('taskflow-admin-overview-' + dateStamp + '.json', content, 'application/json;charset=utf-8')) {
      toast('Exported admin overview JSON', { type: 'success' });
    }
  }

  /* =========================================================================
   * Main View Render (#view-admin)
   * ========================================================================= */
  function render() {
    updateNavBadge();
    var container = $('view-admin');
    if (!container) return;

    if (!isCurrentUserAdmin()) {
      hideTooltip();
      container.innerHTML = '';
      container.hidden = true;
      return;
    }

    var store = getStore();
    var activeView = store && typeof store.getState === 'function' ? (store.getState().activeView || 'today') : 'today';
    if (activeView !== 'admin') {
      container.hidden = true;
      return;
    }
    container.hidden = false;

    bindViewEventsIfNeeded();
    hideTooltip();

    var activeEl = global.document ? global.document.activeElement : null;
    var focusedId = activeEl && (activeEl.id === 'admin-user-search' || activeEl.id === 'admin-broadcast-message')
      ? activeEl.id
      : null;
    var selStart = focusedId && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;
    var selEnd = focusedId && typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null;

    var snap = uiState.snapshot;
    var bodyHtml = renderAdminToolbar(snap);

    if (uiState.error && !snap) {
      bodyHtml +=
        '<div class="admin-status-banner is-error">' +
          '<div>' +
            '<strong>Could not load Admin Overview</strong>' +
            '<div style="font-size:var(--text-xs);margin-top:2px;">' + esc(uiState.error) + '</div>' +
          '</div>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-admin-action="refresh">Retry</button>' +
        '</div>';
    } else if (!snap) {
      bodyHtml +=
        '<div class="admin-status-banner">' +
          '<span class="admin-loading-inline">' +
            '<span class="admin-spinner" aria-hidden="true"></span>' +
            '<span>Loading Cloudflare D1 platform overview, daily usage charts &amp; user directory...</span>' +
          '</span>' +
        '</div>';
    } else {
      if (uiState.error) {
        bodyHtml +=
          '<div class="admin-status-banner is-error">' +
            '<span>Refresh warning: ' + esc(uiState.error) + ' (showing last synced snapshot)</span>' +
            '<button type="button" class="btn btn-secondary btn-xs" data-admin-action="refresh">Retry</button>' +
          '</div>';
      }
      bodyHtml +=
        renderAdminKpiGrid(snap.summary || {}) +
        renderDailyUsageSection(snap) +
        renderBreakdownsRow(snap.breakdowns || {}, snap.summary || {}) +
        renderTelegramBroadcastSection(snap) +
        renderUserDirectorySection(snap);
    }

    container.innerHTML = bodyHtml;

    if (focusedId) {
      var restoredEl = $(focusedId);
      if (restoredEl && typeof restoredEl.focus === 'function') {
        restoredEl.focus();
        if (selStart !== null && typeof restoredEl.setSelectionRange === 'function') {
          try {
            restoredEl.setSelectionRange(selStart, selEnd);
          } catch (e) {
            /* ignore selection restore quirks */
          }
        }
      }
    }
  }

  /* =========================================================================
   * Action Dispatch & Event Delegation
   * ========================================================================= */
  function openFullDashboardFromCabinet() {
    if (!isCurrentUserAdmin()) return;
    if (TaskFlow.AuthUI) {
      if (typeof TaskFlow.AuthUI.closeModal === 'function') {
        TaskFlow.AuthUI.closeModal();
      } else if (typeof TaskFlow.AuthUI.closeCabinetModal === 'function') {
        TaskFlow.AuthUI.closeCabinetModal();
      }
    }
    var app = getApp();
    if (app && typeof app.closeModals === 'function') {
      app.closeModals();
    }
    var cabModal = $('cabinet-modal');
    if (cabModal) {
      cabModal.hidden = true;
    }

    var store = getStore();
    if (store && typeof store.setActiveView === 'function') {
      store.setActiveView('admin');
    }
    onViewActivated();
  }

  function handleAdminAction(actionEl) {
    if (!actionEl || !isCurrentUserAdmin()) return;
    var action = actionEl.getAttribute('data-admin-action');
    if (!action) return;

    if (action === 'open-dashboard') {
      openFullDashboardFromCabinet();
    } else if (action === 'refresh') {
      refresh({ force: true, silent: false, announceSuccess: true });
    } else if (action === 'set-range') {
      var nextDays = Number(actionEl.getAttribute('data-range'));
      if ((nextDays === 7 || nextDays === 14 || nextDays === 30) && (nextDays !== uiState.rangeDays || !uiState.snapshot)) {
        uiState.rangeDays = nextDays;
        refresh({ days: nextDays, force: true, silent: false });
      }
    } else if (action === 'set-metric') {
      var nextMetric = actionEl.getAttribute('data-metric');
      if (nextMetric && CHART_METRICS[nextMetric] && nextMetric !== uiState.chartMetric) {
        uiState.chartMetric = nextMetric;
        render();
      }
    } else if (action === 'set-user-filter') {
      var nextFilter = actionEl.getAttribute('data-filter') || 'all';
      uiState.userFilter = nextFilter;
      if (!updateUserDirectoryInPlace()) {
        render();
      }
    } else if (action === 'clear-user-filters') {
      uiState.userSearch = '';
      uiState.userFilter = 'all';
      uiState.userSort = 'last_active';
      render();
    } else if (action === 'toggle-user-detail') {
      var userId = actionEl.getAttribute('data-user-id');
      if (userId) {
        uiState.expandedUsers[userId] = !uiState.expandedUsers[userId];
        if (!updateUserDirectoryInPlace()) {
          render();
        }
      }
    } else if (action === 'ask-delete-user') {
      askDeleteUser(actionEl.getAttribute('data-user-id'));
    } else if (action === 'cancel-delete-user') {
      cancelDeleteUser();
    } else if (action === 'confirm-delete-user') {
      executeConfirmDeleteUser(actionEl.getAttribute('data-user-id'));
    } else if (action === 'prepare-broadcast') {
      prepareTelegramBroadcast();
    } else if (action === 'cancel-broadcast') {
      if (!uiState.broadcast.busy) {
        uiState.broadcast.confirming = false;
        uiState.broadcast.error = null;
        if (!updateBroadcastSectionInPlace()) render();
      }
    } else if (action === 'confirm-broadcast') {
      executeTelegramBroadcast();
    } else if (action === 'export-csv') {
      exportUsersCsv();
    } else if (action === 'export-json') {
      exportOverviewJson();
    }
  }

  function handleDelegatedInput(targetEl) {
    if (!targetEl || !isCurrentUserAdmin()) return false;

    var searchEl = closestByAttr(targetEl, 'data-admin-search');
    if (searchEl) {
      uiState.userSearch = String(searchEl.value || '');
      if (!updateUserDirectoryInPlace()) {
        render();
      }
      return true;
    }

    var msgEl = closestByAttr(targetEl, 'data-admin-broadcast-message');
    if (msgEl) {
      var nextMsg = String(msgEl.value || '').slice(0, BROADCAST_MAX_LEN);
      uiState.broadcast.message = nextMsg;
      var counterEl = $('admin-broadcast-char-count');
      if (counterEl) {
        counterEl.textContent = nextMsg.length + ' / ' + BROADCAST_MAX_LEN;
      }
      if (uiState.broadcast.confirming || uiState.broadcast.error) {
        uiState.broadcast.confirming = false;
        uiState.broadcast.error = null;
        var selStart = typeof msgEl.selectionStart === 'number' ? msgEl.selectionStart : null;
        var selEnd = typeof msgEl.selectionEnd === 'number' ? msgEl.selectionEnd : null;
        if (updateBroadcastSectionInPlace()) {
          var newMsgEl = $('admin-broadcast-message');
          if (newMsgEl && typeof newMsgEl.focus === 'function') {
            newMsgEl.focus();
            if (selStart !== null && typeof newMsgEl.setSelectionRange === 'function') {
              try { newMsgEl.setSelectionRange(selStart, selEnd); } catch (e) { /* ignore */ }
            }
          }
        }
      }
      return true;
    }

    return false;
  }

  function handleDelegatedChange(targetEl) {
    if (!targetEl || !isCurrentUserAdmin()) return false;

    var sortEl = closestByAttr(targetEl, 'data-admin-sort');
    if (sortEl) {
      uiState.userSort = String(sortEl.value || 'last_active');
      if (!updateUserDirectoryInPlace()) {
        render();
      }
      return true;
    }

    var ackEl = closestByAttr(targetEl, 'data-admin-delete-ack');
    if (ackEl) {
      var ackUid = ackEl.getAttribute('data-admin-delete-ack');
      if (ackUid && uiState.deleteFlow.userId === String(ackUid)) {
        uiState.deleteFlow.acknowledged = Boolean(ackEl.checked);
        uiState.deleteFlow.error = null;
        // Toggle confirm button & error banner in place so checkbox keeps keyboard focus
        var viewRoot = $('view-admin');
        var updatedInPlace = false;
        if (viewRoot && typeof viewRoot.querySelectorAll === 'function') {
          var btns = viewRoot.querySelectorAll('[data-admin-action="confirm-delete-user"]');
          for (var bi = 0; bi < btns.length; bi += 1) {
            if (btns[bi].getAttribute('data-user-id') === String(ackUid)) {
              btns[bi].disabled = !(uiState.deleteFlow.acknowledged && !uiState.deleteFlow.busy);
              updatedInPlace = true;
            }
          }
          var confirmBox = closestByAttr(ackEl, 'aria-label');
          if (confirmBox) {
            var oldErr = qs('.admin-inline-error', confirmBox);
            if (oldErr && oldErr.parentNode) oldErr.parentNode.removeChild(oldErr);
          }
        }
        if (!updatedInPlace && !updateUserDirectoryInPlace()) {
          render();
        }
      }
      return true;
    }

    var bTargetEl = closestByAttr(targetEl, 'data-admin-broadcast-target');
    if (bTargetEl) {
      var nextTarget = String(bTargetEl.value || 'notifications_enabled');
      if (VALID_BROADCAST_TARGETS.indexOf(nextTarget) !== -1) {
        uiState.broadcast.target = nextTarget;
        uiState.broadcast.confirming = false;
        uiState.broadcast.error = null;
        if (!updateBroadcastSectionInPlace()) {
          render();
        }
      }
      return true;
    }

    var bUserEl = closestByAttr(targetEl, 'data-admin-broadcast-user');
    if (bUserEl) {
      uiState.broadcast.userId = String(bUserEl.value || '');
      uiState.broadcast.confirming = false;
      uiState.broadcast.error = null;
      if (!updateBroadcastSectionInPlace()) {
        render();
      }
      return true;
    }

    return false;
  }

  function bindViewEventsIfNeeded() {
    var container = $('view-admin');
    if (!container || typeof container.addEventListener !== 'function') return;
    if (uiState.boundViewEl === container) return;
    uiState.boundViewEl = container;

    container.addEventListener('click', function (e) {
      var actBtn = closestByAttr(e.target, 'data-admin-action');
      if (actBtn) {
        e._adminHandled = true;
        handleAdminAction(actBtn);
      }
    });

    container.addEventListener('input', function (e) {
      if (handleDelegatedInput(e.target)) {
        e._adminHandled = true;
      }
    });

    container.addEventListener('change', function (e) {
      if (handleDelegatedChange(e.target)) {
        e._adminHandled = true;
      }
    });

    container.addEventListener('mouseover', function (e) {
      var tipTarget = closestByAttr(e.target, 'data-tooltip');
      if (tipTarget) showTooltip(tipTarget, e);
    });

    container.addEventListener('mousemove', function (e) {
      if (!uiState.activeTooltipTarget) return;
      var tipTarget = closestByAttr(e.target, 'data-tooltip');
      if (tipTarget === uiState.activeTooltipTarget) {
        positionTooltip(tipTarget, e);
      }
    });

    container.addEventListener('mouseout', function (e) {
      var tipTarget = closestByAttr(e.target, 'data-tooltip');
      if (!tipTarget) return;
      var related = e.relatedTarget;
      if (related && typeof tipTarget.contains === 'function' && tipTarget.contains(related)) return;
      hideTooltip();
    });

    container.addEventListener('focusin', function (e) {
      var tipTarget = closestByAttr(e.target, 'data-tooltip');
      if (tipTarget) showTooltip(tipTarget, null);
    });

    container.addEventListener('focusout', function (e) {
      if (closestByAttr(e.target, 'data-tooltip')) {
        hideTooltip();
      }
    });
  }

  function init() {
    if (uiState.initialized) {
      bindViewEventsIfNeeded();
      return;
    }
    uiState.initialized = true;

    bindViewEventsIfNeeded();

    if (global.document && typeof global.document.addEventListener === 'function' && !uiState.boundDoc) {
      uiState.boundDoc = true;
      global.document.addEventListener('click', function (e) {
        if (e && e._adminHandled) return;
        var actBtn = closestByAttr(e && e.target, 'data-admin-action');
        if (actBtn) {
          handleAdminAction(actBtn);
        }
      });

      global.document.addEventListener('input', function (e) {
        if (e && e._adminHandled) return;
        handleDelegatedInput(e && e.target);
      });

      global.document.addEventListener('change', function (e) {
        if (e && e._adminHandled) return;
        handleDelegatedChange(e && e.target);
      });
    }

    if (typeof global.addEventListener === 'function') {
      global.addEventListener('scroll', hideTooltip, { passive: true, capture: true });
      global.addEventListener('resize', hideTooltip, { passive: true });
    }

    var store = getStore();
    if (store && typeof store.subscribe === 'function') {
      store.subscribe(function () {
        var currentId = getCurrentAdminUserId();
        if (!isCurrentUserAdmin()) {
          if (uiState.snapshot || uiState.loading || uiState.error || uiState.loadedForUserId) {
            resetSnapshotState();
          }
          render();
          updateMountedCabinetUnits();
        } else if (uiState.loadedForUserId && currentId && uiState.loadedForUserId !== currentId) {
          resetSnapshotState();
          render();
          updateMountedCabinetUnits();
        } else {
          updateNavBadge();
        }
      });
    }

    updateNavBadge();
  }

  TaskFlow.AdminUI = {
    init: init,
    hideTooltip: hideTooltip,
    isCurrentUserAdmin: isCurrentUserAdmin,
    refresh: refresh,
    ensureLoaded: ensureLoaded,
    onViewActivated: onViewActivated,
    render: render,
    renderAccountQuickCardHtml: renderAccountQuickCardHtml,
    renderCabinetUnitHtml: renderCabinetUnitHtml
  };
})(typeof window !== 'undefined' ? window : globalThis);
