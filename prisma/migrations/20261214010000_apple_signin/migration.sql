ALTER TYPE auth_provider_type ADD VALUE IF NOT EXISTS 'apple';

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS apple_sub VARCHAR(255);

CREATE UNIQUE INDEX IF NOT EXISTS users_apple_sub_key
  ON users (apple_sub)
  WHERE apple_sub IS NOT NULL;
