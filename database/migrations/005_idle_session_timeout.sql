-- Idle-session tracking and configurable inactivity timeout policy

ALTER TABLE sessions ADD COLUMN last_activity_at TEXT;

INSERT OR IGNORE INTO system_settings (key, value, description) VALUES
  ('idle_session_timeout_seconds', '900', 'Server-enforced idle session timeout in seconds before automatic sign-out'),
  ('idle_warning_seconds', '60', 'Client countdown warning duration in seconds before idle sign-out');
