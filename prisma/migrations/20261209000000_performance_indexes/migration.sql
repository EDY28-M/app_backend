-- Additive performance indexes for the existing shared PostgreSQL database.
-- Idempotent: safe to re-run without dropping or modifying existing objects.

CREATE INDEX IF NOT EXISTS idx_addresses_user_id
  ON addresses (user_id);

CREATE INDEX IF NOT EXISTS idx_orders_rider_status
  ON orders (rider_user_id, status);

CREATE INDEX IF NOT EXISTS idx_orders_customer_status_created
  ON orders (customer_user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_store_created
  ON orders (store_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_status_ready
  ON orders (status, ready_for_pickup_at);

CREATE INDEX IF NOT EXISTS idx_rider_locations_profile_recorded
  ON rider_locations (rider_profile_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_merchant_profiles_owner
  ON merchant_profiles (owner_user_id);

CREATE INDEX IF NOT EXISTS idx_deliveries_rider_profile
  ON deliveries (rider_profile_id);

CREATE INDEX IF NOT EXISTS idx_catalog_items_offers_active
  ON catalog_items (updated_at DESC)
  WHERE is_on_offer = true AND is_active = true;

CREATE INDEX IF NOT EXISTS idx_catalog_items_category
  ON catalog_items (category_id);

CREATE INDEX IF NOT EXISTS idx_branch_catalog_lookup
  ON branch_catalog_items (branch_id, catalog_item_id, variant_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_branch_catalog_item_no_variant
  ON branch_catalog_items (branch_id, catalog_item_id)
  WHERE variant_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_order_outbox_socket_pending
  ON order_outbox_events (socket_next_attempt_at, id)
  WHERE socket_sent_at IS NULL;

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_catalog_items_name_trgm
  ON catalog_items USING gin (name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_catalog_items_description_trgm
  ON catalog_items USING gin (description gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_catalog_items_brand_trgm
  ON catalog_items USING gin (brand gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_stores_name_trgm
  ON stores USING gin (name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_catalog_categories_name_trgm
  ON catalog_categories USING gin (name gin_trgm_ops);
