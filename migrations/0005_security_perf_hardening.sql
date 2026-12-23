-- Phase 5 hardening: server-side session revocation, real user activity tracking, and D1 indexes
ALTER TABLE users ADD COLUMN session_version INTEGER DEFAULT 0;
ALTER TABLE users ADD COLUMN last_active_at TEXT;

CREATE INDEX IF NOT EXISTS idx_telegram_link_codes_expires ON telegram_link_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_tasks_user_date_order ON tasks(user_id, date, sort_order, created_at);
CREATE INDEX IF NOT EXISTS idx_users_tg_active ON users(telegram_chat_id)
  WHERE telegram_chat_id IS NOT NULL AND telegram_chat_id != '' AND COALESCE(telegram_notifications_enabled, 1) = 1;
