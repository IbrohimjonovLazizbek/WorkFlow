# TaskFlow — Cloud Workspace, Telegram Companion & Daily Progress Tracker (v2)

TaskFlow is a full-stack daily task manager, cross-device focus timer, recurring routines planner, visual analytics tracker, Telegram companion bot, and owner telemetry workspace. The frontend is built with zero-dependency vanilla HTML, CSS, and JavaScript (`window.TaskFlow` IIFE modules compatible with Cloudflare Pages, local HTTP servers, and offline `file://`), backed by **Cloudflare Pages Functions** and **Cloudflare D1** SQLite storage.

## Key Features

- **Today Workspace**: 7-day date strip & date picker, SVG completion ring & daily goal meter, unfinished task rollover banner, quick-add bar (inline `!priority`, `#category`, `@timeBlock`, `~NNm` shorthand and multi-line paste), status/category/priority filters, time-block grouping, drag-and-drop & keyboard reordering, inline double-click rename, completion wrap-up comments, slide-over detail drawer with subtasks, and daily check-in (morning intention, 1–5 mood, evening reflection).
- **Cross-Device Focus Timer**: Pomodoro (`25m`), Deep Focus (`50m`), Short Break (`5m`), and Stopwatch modes with wall-clock timing, live minute logging to attached tasks, cloud-synced active timer state (`/api/timer`), `document.title` readout, and optional Web Audio chimes.
- **Upcoming, Routines & Analytics**:
  - **Upcoming & Backlog**: Rolling 7-day agenda with overdue task review and per-day inline quick-add.
  - **Progress & Analytics**: `7` / `14` / `30`-day range switcher, KPI cards with period deltas, interactive SVG completion & focus trend chart, 12-week (84-day) daily consistency heatmap, category donut & priority breakdown, and recent check-in log.
  - **Daily Routines**: Recurring `daily` / `weekdays` templates with default subtasks, active toggles, completion streaks, and idempotent daily population.
- **Cloud Sync & Google OAuth PKCE Cabinet**:
  - **Google Sign-In (`OAuth 2.0 + PKCE`)**: Isolated per-account Cloudflare D1 cabinets (`HttpOnly` HMAC-signed sessions) with instant Local Guest Mode fallback, one-click local-to-cloud merge/replace import, and permanent self-service account & cloud data deletion (`DELETE /api/account`).
  - **Offline-Resilient Outbox**: Persistent per-user mutation outbox with `keepalive` writes, automatic retry backoff, coalesced `PATCH`/`PUT` updates, and background live diff reconciliation.
- **Telegram Bot, Mini App & Scheduled Cron Worker**:
  - **Interactive Bot & Mini App**: 6-character cabinet pairing (`/link <CODE>`), Telegram WebApp `initData` authentication, quick task capture, `/today` agenda, `/done`, check-in flows, and on-demand daily summary dispatch.
  - **Scheduled Briefings (`cron-worker/`)**: Cloudflare Cron Worker running every 15 minutes to deliver timezone-aware morning agendas, evening reflection check-ins, and weekly digests.
- **Owner Admin Panel & Account Cabinet Admin Unit (Web-Only)**:
  - **Strict Single-Owner Access**: Exclusively gated on both backend (`401` unauthenticated / `403` non-admin) and frontend Web UI to owner Gmail `ibrohimjonovlazizxon@gmail.com` only (no secondary admin email list and no `/admin` Telegram bot commands — all admin operations are strictly Web-only).
  - **Account Cabinet Integration (`#cabinet-modal`)**: Displays an owner `Admin` badge, an embedded **Admin Control Unit** quick card on the primary Google Account tab (live user & daily usage counters + quick launch), and a dedicated **Admin Panel** summary tab inside the cabinet modal.
  - **Full Admin Dashboard (`#view-admin`, sidebar nav, Command Palette, hotkey `5`)**:
    - `GET /api/admin/overview`: Privacy-preserving D1 telemetry (never exposing other users' raw task titles, notes, completion comments, routine titles, or reflection prose) with 6 platform KPI cards, interactive `7` / `14` / `30`-day SVG daily usage charts & daily breakdown table, category/priority/theme/timezone/D1 table breakdowns, CSV/JSON exports, and a searchable, filterable, expandable per-user directory.
    - `DELETE /api/admin/users/:userId`: Double-confirmed removal of test or inactive user accounts from the Web Admin User Directory, cascading across all user D1 tables (`tasks`, `routines`, `reflections`, `user_settings`, `telegram_link_codes`, `telegram_chat_states`, `users`) while protecting the owner admin account from deletion.
    - `POST /api/admin/telegram/broadcast`: Double-confirmed Web-to-Telegram announcement broadcaster inside `#view-admin` targeting linked users with notifications enabled, all linked users, or a single linked user.
- **Installable PWA Shell & Workspace Utilities**:
  - Service Worker (`sw.js`, `taskflow-shell-v4`) caching static shell assets offline while never intercepting `/api/*`, paired with `manifest.webmanifest` and install prompts.
  - Light/Dark theme (`[data-theme]`), Command Palette (`Ctrl/Cmd+K`), keyboard shortcuts (`?`, `1`–`4`, plus `5` for Admin), multi-step snapshot undo (`Ctrl/Cmd+Z` / toast Undo), JSON/CSV export, and schema-validated JSON import.

## File Structure

```text
WorkFlow/
├── index.html                        # Main SPA shell, views, cabinet & modals
├── privacy.html                      # Public privacy policy page
├── manifest.webmanifest              # PWA web app manifest
├── sw.js                             # PWA service worker (static shell cache v4)
├── README.md
├── css/
│   ├── tokens.css                    # Light/dark palette & design tokens
│   ├── base.css                      # Reset, typography, focus rings, print layout
│   ├── layout.css                    # App shell, sidebar, sticky header, responsive grid
│   ├── components.css                # Cards, task list, drawer, auth gate, cabinet, modals
│   ├── analytics.css                 # KPIs, SVG charts, 12-week heatmap, check-in logs
│   └── admin.css                     # Owner Admin Panel & Cabinet Admin Unit styles
├── js/
│   ├── state.js                      # TaskFlow.Utils & TaskFlow.Store (D1 sync + outbox + local v1)
│   ├── timer.js                      # TaskFlow.Timer & Web Audio chime engine
│   ├── tasks-ui.js                   # TaskFlow.TasksUI (Today, Drawer, Comments, Upcoming)
│   ├── routines-ui.js                # TaskFlow.RoutinesUI (Daily Check-in & Routines)
│   ├── analytics-ui.js               # TaskFlow.AnalyticsUI (Progress hero & SVG charts)
│   ├── admin-ui.js                   # TaskFlow.AdminUI (Web Admin Panel, User Delete & Broadcast)
│   ├── auth-ui.js                    # TaskFlow.AuthUI (Auth gate, Personal Cabinet, Telegram & Admin tabs)
│   └── app.js                        # TaskFlow.App (Routing, Command Palette, PWA, settings, hotkeys)
├── functions/
│   └── api/
│       └── [[path]].js               # Cloudflare Pages Functions API (OAuth, Workspace, Telegram, Admin)
├── cron-worker/
│   ├── package.json
│   ├── cloudflare.config.ts
│   └── src/
│       └── index.js                  # Scheduled Cloudflare Worker for Telegram daily/weekly briefings
├── migrations/
│   ├── 0001_init.sql                 # Core D1 schema (users, user_settings, tasks, routines, reflections)
│   ├── 0002_user_preferences.sql     # Reminder & notification preferences
│   ├── 0003_telegram_chat_states.sql # Stateful Telegram conversation flows
│   └── 0004_v2_upgrades.sql          # Task completion comments, synced timer state, weekly digests
├── icons/
│   ├── icon.svg
│   ├── icon-192.png
│   └── icon-512.png
└── tests/
    ├── store.test.mjs                # Store, analytics, timer, and cloud outbox unit/integration tests
    ├── api.test.mjs                  # Cloudflare Pages Functions API, OAuth, D1 & Telegram webhook tests
    └── admin.test.mjs                # Single-owner Admin auth, privacy, user delete & broadcast tests
```

## Running Locally

### Static / Local Guest Mode
Because TaskFlow uses classic IIFE scripts with zero build step, you can open `index.html` directly or serve the project over local HTTP:

```bash
python -m http.server 8080
```

Then open `http://127.0.0.1:8080`.

### Full Cloud Stack (Cloudflare Pages + D1)
Apply the D1 migrations (`migrations/0001_init.sql` through `migrations/0004_v2_upgrades.sql`) to your Cloudflare D1 binding (`DB`) and configure environment variables in Cloudflare Pages:

- `SESSION_SECRET`: HMAC secret for session cookies
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`: Google OAuth 2.0 Web Client credentials (redirect URI `/api/auth/google/callback`)
- `TELEGRAM_BOT_TOKEN` / `TELEGRAM_BOT_USERNAME` / `TELEGRAM_WEBHOOK_SECRET`: Telegram bot integration

## Running Tests

Requires Node.js (uses the built-in `node:test` runner across all 3 test suites):

```bash
node --test tests/store.test.mjs tests/api.test.mjs tests/admin.test.mjs
```
