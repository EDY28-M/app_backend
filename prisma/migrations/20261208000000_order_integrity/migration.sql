-- Additive migration for the existing shared PostgreSQL database.
CREATE TABLE IF NOT EXISTS order_outbox_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  history_id uuid NOT NULL UNIQUE REFERENCES order_status_history(id) ON DELETE CASCADE,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  socket_sent_at timestamptz,
  admin_sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_order_outbox_pending ON order_outbox_events(next_attempt_at, id) WHERE socket_sent_at IS NULL OR admin_sent_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_order_outbox_order ON order_outbox_events(order_id, id);
ALTER TABLE order_outbox_events ADD COLUMN IF NOT EXISTS socket_next_attempt_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE order_outbox_events ADD COLUMN IF NOT EXISTS socket_attempts integer NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION enqueue_order_status_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO order_outbox_events(history_id, order_id, payload)
  SELECT NEW.id, o.id, jsonb_build_object(
    'event_id', NEW.id, 'order_id', o.id, 'order_code', o.order_code,
    'status', NEW.new_status, 'previous_status', NEW.old_status, 'source', NEW.source,
    'store_id', o.store_id, 'merchant_id', s.merchant_id,
    'customer_user_id', o.customer_user_id, 'rider_user_id', o.rider_user_id,
    'changed_at', NEW.created_at, 'notes', NEW.notes)
  FROM orders o JOIN stores s ON s.id = o.store_id WHERE o.id = NEW.order_id
  ON CONFLICT (history_id) DO NOTHING;
  -- Delivered by PostgreSQL only after the enclosing transaction commits.
  PERFORM pg_notify('order_outbox_events', NEW.order_id::text);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_order_status_outbox ON order_status_history;
CREATE TRIGGER trg_order_status_outbox AFTER INSERT ON order_status_history
FOR EACH ROW EXECUTE FUNCTION enqueue_order_status_event();

-- Only track stock actually debited by new orders. Never infer historical debits.
CREATE TABLE IF NOT EXISTS order_stock_debits (
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  branch_catalog_item_id uuid NOT NULL REFERENCES branch_catalog_items(id),
  qty integer NOT NULL CHECK (qty > 0),
  restored_at timestamptz,
  PRIMARY KEY(order_id, branch_catalog_item_id)
);
CREATE OR REPLACE FUNCTION restore_unprepared_order_stock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('cancelled', 'rejected_by_store')
    AND OLD.status IN ('created', 'pending_store_acceptance', 'accepted_by_store') THEN
    WITH restored AS (
      UPDATE order_stock_debits SET restored_at = now()
      WHERE order_id = NEW.id AND restored_at IS NULL
        AND EXISTS (SELECT 1 FROM branch_catalog_items b WHERE b.id = order_stock_debits.branch_catalog_item_id AND b.stock_qty IS NOT NULL)
      RETURNING branch_catalog_item_id, qty
    )
    UPDATE branch_catalog_items b SET stock_qty = b.stock_qty + r.qty, updated_at = now()
    FROM restored r WHERE b.id = r.branch_catalog_item_id AND b.stock_qty IS NOT NULL;
  END IF;
  IF NEW.status IN ('cancelled', 'rejected_by_store') THEN
    UPDATE payments p SET status = 'failed', updated_at = now()
    FROM payment_methods m WHERE p.order_id = NEW.id AND p.payment_method_id = m.id
      AND m.code = 'cash' AND p.status = 'pending';
    IF NEW.payment_status = 'pending' THEN NEW.payment_status := 'failed'; END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_restore_order_stock ON orders;
CREATE TRIGGER trg_restore_order_stock BEFORE UPDATE OF status ON orders
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION restore_unprepared_order_stock();

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_cart_per_branch ON carts(customer_user_id, store_id, branch_id) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS uq_cart_branch_item ON cart_items(cart_id, branch_catalog_item_id);

CREATE TABLE IF NOT EXISTS order_reviews (
  order_id uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  rating integer NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment varchar(500),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cash_payment_confirmations (
  payment_id uuid PRIMARY KEY REFERENCES payments(id),
  confirmed_by uuid NOT NULL REFERENCES users(id),
  confirmed_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_loyalty_earn_order ON loyalty_point_transactions(order_id) WHERE order_id IS NOT NULL AND type = 'earn';
