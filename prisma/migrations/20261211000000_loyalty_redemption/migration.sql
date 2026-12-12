-- Additive, idempotent migration for the shared PostgreSQL database.
-- Loyalty points: checkout redemption, refund on cancellation, and repair of
-- points granted by the legacy earning logic to orders that were never paid.

-- One redemption and at most one refund per order.
CREATE UNIQUE INDEX IF NOT EXISTS uq_loyalty_redeem_order
  ON loyalty_point_transactions(order_id)
  WHERE order_id IS NOT NULL AND type = 'redeem';
CREATE UNIQUE INDEX IF NOT EXISTS uq_loyalty_redeem_refund_order
  ON loyalty_point_transactions(order_id)
  WHERE order_id IS NOT NULL AND type = 'redeem_refund';

-- Redeemed points go back to the customer when the order is cancelled or
-- rejected. A trigger covers every backend that can change an order status.
CREATE OR REPLACE FUNCTION refund_redeemed_loyalty_points() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('cancelled', 'rejected_by_store') THEN
    WITH refunded AS (
      INSERT INTO loyalty_point_transactions (user_id, order_id, type, points, amount_soles, description)
      SELECT r.user_id, r.order_id, 'redeem_refund', -r.points, r.amount_soles,
             'Devolución de puntos por pedido cancelado'
      FROM loyalty_point_transactions r
      WHERE r.order_id = NEW.id AND r.type = 'redeem'
      ON CONFLICT (order_id) WHERE order_id IS NOT NULL AND type = 'redeem_refund' DO NOTHING
      RETURNING user_id, points
    )
    UPDATE customer_loyalty_accounts a
    SET points_balance = a.points_balance + f.points, updated_at = now()
    FROM refunded f WHERE a.user_id = f.user_id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_refund_redeemed_loyalty_points ON orders;
CREATE TRIGGER trg_refund_redeemed_loyalty_points AFTER UPDATE OF status ON orders
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION refund_redeemed_loyalty_points();

-- Repair: legacy logic credited points to orders that were never paid. Void
-- them (kept for audit with 0 points) and take them out of the balances.
WITH invalid AS (
  SELECT t.id, t.user_id, t.points
  FROM loyalty_point_transactions t
  JOIN orders o ON o.id = t.order_id
  WHERE t.type = 'earn' AND o.payment_status <> 'paid'
), voided AS (
  UPDATE loyalty_point_transactions t
  SET type = 'earn_void',
      description = format('Anulado: el pedido no fue pagado (%s pts)', i.points),
      points = 0,
      amount_soles = 0
  FROM invalid i WHERE t.id = i.id
  RETURNING t.id
)
UPDATE customer_loyalty_accounts a
SET points_balance = GREATEST(0, a.points_balance - l.points),
    lifetime_points = GREATEST(0, a.lifetime_points - l.points),
    updated_at = now()
FROM (SELECT user_id, sum(points)::int AS points FROM invalid GROUP BY user_id) l
WHERE a.user_id = l.user_id;

-- Repair: paid orders that never earned points (paid before awarding existed).
-- Same tiers as LoyaltyService.earnedPoints.
WITH missing AS (
  SELECT o.id, o.customer_user_id,
    CASE WHEN o.subtotal_amount - o.discount_amount >= 30 THEN 40
         WHEN o.subtotal_amount - o.discount_amount >= 20 THEN 20
         WHEN o.subtotal_amount - o.discount_amount >= 10 THEN 10
         ELSE 0 END AS points
  FROM orders o
  WHERE o.payment_status = 'paid'
    AND NOT EXISTS (SELECT 1 FROM loyalty_point_transactions t WHERE t.order_id = o.id AND t.type = 'earn')
), earned AS (
  INSERT INTO loyalty_point_transactions (user_id, order_id, type, points, amount_soles, description)
  SELECT customer_user_id, id, 'earn', points, points / 100.0, 'Puntos por pedido entregado y pagado'
  FROM missing WHERE points > 0
  ON CONFLICT (order_id) WHERE order_id IS NOT NULL AND type = 'earn' DO NOTHING
  RETURNING user_id, points
)
INSERT INTO customer_loyalty_accounts (user_id, points_balance, lifetime_points)
SELECT user_id, sum(points), sum(points) FROM earned GROUP BY user_id
ON CONFLICT (user_id) DO UPDATE
SET points_balance = customer_loyalty_accounts.points_balance + EXCLUDED.points_balance,
    lifetime_points = customer_loyalty_accounts.lifetime_points + EXCLUDED.lifetime_points,
    updated_at = now();

-- Levels follow lifetime points (LoyaltyService: oro >= 1000, platino >= 3000).
UPDATE customer_loyalty_accounts
SET level = CASE WHEN lifetime_points >= 3000 THEN 'platino'
                 WHEN lifetime_points >= 1000 THEN 'oro'
                 ELSE 'bronce' END
WHERE level IS DISTINCT FROM CASE WHEN lifetime_points >= 3000 THEN 'platino'
                                  WHEN lifetime_points >= 1000 THEN 'oro'
                                  ELSE 'bronce' END;

-- A balance can never go negative.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_loyalty_balance_non_negative') THEN
    ALTER TABLE customer_loyalty_accounts
      ADD CONSTRAINT chk_loyalty_balance_non_negative CHECK (points_balance >= 0);
  END IF;
END $$;
