# TaskFlow — Cloud Workspace, Telegram Companion & Daily Progress Tracker (v2)

TaskFlow is a full-stack daily task manager, cross-device focus timer, recurring routines planner, visual analytics tracker, Telegram companion bot, and owner telemetry workspace. The frontend is built with zero-dependency vanilla HTML, CSS, and JavaScript (`window.TaskFlow` IIFE modules compatible with Cloudflare Pages and local HTTP servers), backed by **Cloudflare Pages Functions**, **Cloudflare D1** SQLite storage, and a **Warm Editorial Stationery / Matte Graphite** design system.

## Key Features

- **Today Workspace**: 7-day date strip & date picker, SVG completion ring & daily goal meter, unfinished task rollover banner, quick-add bar (inline `!priority`, `#category`, `@timeBlock`, `~NNm` shorthand and multi-line paste), status/category/priority filters, time-block grouping, drag-and-drop (top/bottom indicator + empty-block drops) & keyboard reordering, inline double-click rename, completion wrap-up comments, slide-over detail drawer with subtasks, and daily check-in (morning intention, 1–5 mood, evening reflection).
- **Cross-Device Focus Timer**: Pomodoro (`25m`), Deep Focus (`50m`), Short Break (`5m`), and Stopwatch modes with wall-clock timing, multi-tab leader election, background completion recovery, live minute logging to attached tasks, cloud-synced active timer state (`/api/timer`), `document.title` readout, and optional Web Audio chimes.
- **Upcoming, Routines & Analytics**:
  - **Upcoming & Backlog**: Rolling 7-day agenda with overdue task review and per-day inline quick-add.
  - **Progress & Analytics**: `7` / `14` / `30`-day range switcher, KPI cards with period deltas, interactive SVG completion & focus trend chart, 12-week (84-day) daily consistency heatmap, category donut & priority breakdown, and recent check-in log.
  - **Daily Routines**: Recurring `daily` / `weekdays` templates with default subtasks, active toggles, completion streaks, and idempotent daily population.
- **Cloud Sync & Security Hardening**:
  - **Google Sign-In (`OAuth 2.0 + PKCE`)**: Verified-email-only accounts (`email_verified === true`), isolated per-account Cloudflare D1 cabinets (`HttpOnly` HMAC-signed sessions with `session_version` server-side revocation on logout), instant Local Guest Mode fallback, one-click local-to-cloud merge/replace import, and permanent self-service account & cloud data deletion (`DELETE /api/account`).
  - **Hardened API & Outbox**: Same-origin CSRF validation (`Origin`/`Referer`/`Sec-Fetch-Site`), strict JSON `Content-Type` (`415`) and `2MB` payload cap (`413`), CSP/security headers (`_headers`), persistent per-user outbox with coalescing barriers, `4xx` poison-op handling, routine `404` recovery, and `401` session expiration events.
- **Telegram Bot, Mini App & Scheduled Cron Worker**:
  - **Interactive Bot & Mini App**: 8-character cabinet pairing code (`/link <CODE>`), private-chat-only webhook enforcement with fail-closed secret validation (`503`), Telegram WebApp `initData` authentication, quick task capture, `/today` agenda, `/done`, check-in flows, and on-demand daily summary dispatch.
  - **Scheduled Briefings (`cron-worker/`)**: Cloudflare Cron Worker running every 5 minutes (`*/5 * * * *`) to deliver timezone-aware morning agendas, cross-midnight scheduled task reminders, focus timer completions, evening reflection check-ins, and weekly Sunday scorecards—without inflating user activity telemetry.
- **Owner Admin Panel & Account Cabinet Admin Unit (Web-Only)**:
  - **Strict Single-Owner Access**: Exclusively gated on both backend (`401` unauthenticated / `403` non-admin) and frontend Web UI to owner Gmail `ibrohimjonovlazizxon@gmail.com` only (no secondary admin email list and no `/admin` Telegram bot commands — all admin operations are strictly Web-only).
  - **Account Cabinet Integration (`#cabinet-modal`)**: Displays an owner `Admin` badge, an embedded **Admin Control Unit** quick card on the primary Google Account tab, and a dedicated **Admin Panel** summary tab inside the cabinet modal.
  - **Full Admin Dashboard (`#view-admin`, sidebar nav, Command Palette, hotkey `5`)**:
    - `GET /api/admin/overview`: SQL-aggregated, privacy-preserving D1 telemetry (never exposing other users' raw task titles, notes, completion comments, routine titles, or reflection prose; DAU/WAU/MAU derived from real activity) with 6 KPI cards, interactive `7` / `14` / `30`-day SVG daily usage charts & breakdown table, category/priority/theme/timezone/D1 breakdowns, formula-safe CSV/JSON exports, and a searchable, filterable, expandable per-user directory.
    - `DELETE /api/admin/users/:userId`: Double-confirmed removal of test or inactive user accounts from the Web Admin User Directory, cascading across all user D1 tables while protecting the owner admin account from deletion.
    - `POST /api/admin/telegram/broadcast`: Chunked, double-confirmed Web-to-Telegram announcement broadcaster with `429` retry handling and blocked-bot auto-mute.
- **Installable PWA Shell & Workspace Utilities**:
  - Service Worker (`sw.js`, `taskflow-shell-v5`) caching static shell assets (`/` and `/privacy`) offline while never intercepting `/api/*`, paired with `manifest.webmanifest` and install prompts.
  - Warm Stone & Pine Ink (Light) / Matte Graphite & Sage Mint (Dark) themes, Command Palette (`Ctrl/Cmd+K`), keyboard shortcuts (`?`, `1`–`4`, plus `5` for Admin), modal focus traps, multi-step cloud-synced snapshot undo (`Ctrl/Cmd+Z` / toast Undo), JSON/formula-safe CSV export, and schema-validated JSON import.

## File Structure

```text
WorkFlow/
├── index.html                        # Main SPA shell, views, cabinet & modals
├── privacy.html                      # Public privacy policy page
├── _headers                          # Cloudflare Pages CSP & security headers
├── manifest.webmanifest              # PWA web app manifest
├── sw.js                             # PWA service worker (static shell cache v5)
├── README.md
├── css/
│   ├── tokens.css                    # Warm Editorial / Matte Graphite palette & design tokens
│   ├── base.css                      # Reset, typography, focus rings, print layout
│   ├── layout.css                    # App shell, sidebar, sticky header, responsive grid
│   ├── components.css                # Cards, task list, drawer, auth gate, cabinet, modals
│   ├── analytics.css                 # KPIs, SVG charts, 12-week heatmap, check-in logs
│   └── admin.css                     # Owner Admin Panel & Cabinet Admin Unit styles
├── js/
│   ├── theme-init.js                 # Early non-inline theme initializer (CSP-safe)
│   ├── state.js                      # TaskFlow.Utils & TaskFlow.Store (D1 sync + outbox + local v1)
│   ├── timer.js                      # TaskFlow.Timer & Web Audio chime engine
│   ├── tasks-ui.js                   # TaskFlow.TasksUI (Today, Drawer, Comments, Upcoming)
│   ├── routines-ui.js                # TaskFlow.RoutinesUI (Daily Check-in & Routines)
│   ├── analytics-ui.js               # TaskFlow.AnalyticsUI (Progress hero & SVG charts)
│   ├── admin-ui.js                   # TaskFlow.AdminUI (Web Admin Panel, User Delete & Broadcast)
│   ├── auth-ui.js                    # TaskFlow.AuthUI (Auth gate, Personal Cabinet, Telegram & Admin tabs)
│   └── app.js                        # TaskFlow.App (Routing, Command Palette, PWA, settings, hotkeys)
├── lib/
│   ├── shared.js                     # Shared constants, validation, timer & Telegram helpers
│   └── api/
│       ├── crypto.js                 # JSON/body caps, CSRF guard, HMAC/PKCE/cookie helpers
│       ├── auth.js                   # Google OAuth PKCE, session_version auth, logout, account delete
│       ├── workspace.js              # Tasks, routines, reflections, timer, batch & import handlers
│       ├── telegram.js               # Private webhook, 8-char linking, callbacks & Mini App auth
│       └── admin.js                  # SQL-aggregated owner overview, user delete & chunked broadcast
├── functions/
│   └── api/
│       └── [[path]].js               # Slim Cloudflare Pages Functions router delegating to lib/api/*
├── cron-worker/
│   ├── package.json
│   ├── cloudflare.config.ts
│   └── src/
│       └── index.js                  # Scheduled Cloudflare Worker (*/5 * * * *) importing lib/shared.js
├── migrations/
│   ├── 0001_init.sql                 # Core v1 baseline schema
│   ├── 0002_user_preferences.sql     # Reminder & notification preferences
│   ├── 0003_telegram_chat_states.sql # Stateful Telegram conversation flows
│   ├── 0004_v2_upgrades.sql          # Completion comments, synced timer state, weekly digests
│   └── 0005_security_perf_hardening.sql # session_version, last_active_at & composite indexes
├── icons/
│   ├── icon.svg
│   ├── icon-192.png
│   └── icon-512.png
└── tests/
    ├── helpers/
    │   └── d1-mock.mjs               # Shared SQLite D1 mock running migrations 0001 -> 0005
    ├── store.test.mjs                # Store, analytics, timer, and cloud outbox tests
    ├── ui.test.mjs                   # UI flows, multi-line paste, drawer, undo & admin guard tests
    ├── api.test.mjs                  # API router, CSRF, OAuth, D1 & Telegram webhook tests
    └── admin.test.mjs                # Single-owner Admin auth, privacy, DAU, delete & broadcast tests
```

## Running Locally

### Static / Local Guest Mode
```bash
python -m http.server 8080
```
Then open `http://127.0.0.1:8080`.

### Full Cloud Stack (Cloudflare Pages + D1)
Apply migrations `migrations/0001_init.sql` through `migrations/0005_security_perf_hardening.sql` to your Cloudflare D1 binding (`DB`) and configure environment variables in Cloudflare Pages:

- `SESSION_SECRET`: HMAC secret for session cookies
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`: Google OAuth 2.0 Web Client credentials (redirect URI `/api/auth/google/callback`)
- `TELEGRAM_BOT_TOKEN` / `TELEGRAM_BOT_USERNAME` / `TELEGRAM_WEBHOOK_SECRET`: Telegram bot integration
- `APP_URL`: Canonical origin URL (e.g. `https://workflow.myclass.uz`)

## Running Tests

Requires Node.js (uses the built-in `node:test` runner):

```bash
node --test tests/api.test.mjs tests/admin.test.mjs tests/store.test.mjs tests/ui.test.mjs
```
