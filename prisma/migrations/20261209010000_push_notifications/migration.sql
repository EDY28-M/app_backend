-- Additive migration for push notification device tokens and outbox push delivery cursor.
CREATE TABLE IF NOT EXISTS user_device_tokens (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token varchar(512) NOT NULL UNIQUE,
  platform varchar(16) NOT NULL CHECK (platform IN ('android', 'ios', 'web')),
  device_name varchar(120),
  app_version varchar(32),
  is_active boolean NOT NULL DEFAULT true,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_device_tokens_user_active
  ON user_device_tokens (user_id)
  WHERE is_active = true;

ALTER TABLE order_outbox_events
  ADD COLUMN IF NOT EXISTS push_sent_at timestamptz;

ALTER TABLE order_outbox_events
  ADD COLUMN IF NOT EXISTS push_attempts integer NOT NULL DEFAULT 0;

ALTER TABLE order_outbox_events
  ADD COLUMN IF NOT EXISTS push_next_attempt_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_order_outbox_push_pending
  ON order_outbox_events (push_next_attempt_at, id)
  WHERE push_sent_at IS NULL;
