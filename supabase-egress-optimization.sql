-- ==============================================================================
-- DEUCE OS - SUPABASE FREE PLAN OPTIMIZATION & 3-MONTH ABSTRACT SALES MIGRATION
-- Safe & Idempotent: Does NOT delete any existing tables, auth, or cloud data.
-- Run this in Supabase SQL Editor.
-- ==============================================================================

-- 1. Activity-Wise Daily Abstract Sales Summary (3-Month Rolling Cloud Retention)
CREATE TABLE IF NOT EXISTS "daily_activity_sales_summary" (
  "id" TEXT PRIMARY KEY,
  "business_date" DATE NOT NULL,
  "activity_id" TEXT NOT NULL,
  "activity_name" TEXT NOT NULL,
  "sales_count" INTEGER NOT NULL DEFAULT 0,
  "total_net_sales" NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
  "last_synced_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "uq_activity_summary_date_activity" UNIQUE ("business_date", "activity_id")
);

CREATE INDEX IF NOT EXISTS "idx_daily_activity_summary_date"
  ON "daily_activity_sales_summary" ("business_date" DESC);

ALTER TABLE "daily_activity_sales_summary" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow read daily activity sales summary" ON "daily_activity_sales_summary";
CREATE POLICY "Allow read daily activity sales summary"
  ON "daily_activity_sales_summary" FOR SELECT
  USING (true);

DROP POLICY IF EXISTS "Allow upsert delete daily activity sales summary" ON "daily_activity_sales_summary";
CREATE POLICY "Allow upsert delete daily activity sales summary"
  ON "daily_activity_sales_summary" FOR ALL
  USING (true)
  WITH CHECK (true);

-- 2. Date & Status Indexes for Server-Side Paginated & Date-Filtered Queries
CREATE INDEX IF NOT EXISTS "idx_bookings_date" ON "bookings" ("date" DESC);
CREATE INDEX IF NOT EXISTS "idx_tickets_date_status" ON "tickets" ("date" DESC, "status");
CREATE INDEX IF NOT EXISTS "idx_payments_timestamp_status" ON "payments" ("timestamp" DESC, "status");
CREATE INDEX IF NOT EXISTS "idx_food_orders_created_at" ON "food_orders" ("createdAt" DESC);

-- 3. Database-Side Aggregation RPC for Dashboard Statistics
CREATE OR REPLACE FUNCTION get_dashboard_stats(p_start_date TEXT, p_end_date TEXT)
RETURNS TABLE (
  total_bookings BIGINT,
  total_tickets BIGINT,
  paid_revenue NUMERIC,
  cash_revenue NUMERIC,
  upi_revenue NUMERIC,
  card_revenue NUMERIC,
  refunded_amount NUMERIC
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    (SELECT COUNT(*) FROM "bookings" WHERE "date" >= p_start_date AND "date" <= p_end_date AND "paymentStatus" NOT IN ('cancelled', 'failed')) AS total_bookings,
    (SELECT COALESCE(SUM("quantity"), 0) FROM "tickets" WHERE "date" >= p_start_date AND "date" <= p_end_date AND "status" <> 'cancelled') AS total_tickets,
    (SELECT COALESCE(SUM("amount"), 0) FROM "payments" WHERE LEFT("timestamp", 10) >= p_start_date AND LEFT("timestamp", 10) <= p_end_date AND "status" IN ('paid', 'success')) AS paid_revenue,
    (SELECT COALESCE(SUM("amount"), 0) FROM "payments" WHERE LEFT("timestamp", 10) >= p_start_date AND LEFT("timestamp", 10) <= p_end_date AND "status" IN ('paid', 'success') AND "method" = 'cash') AS cash_revenue,
    (SELECT COALESCE(SUM("amount"), 0) FROM "payments" WHERE LEFT("timestamp", 10) >= p_start_date AND LEFT("timestamp", 10) <= p_end_date AND "status" IN ('paid', 'success') AND "method" IN ('upi', 'qrcode')) AS upi_revenue,
    (SELECT COALESCE(SUM("amount"), 0) FROM "payments" WHERE LEFT("timestamp", 10) >= p_start_date AND LEFT("timestamp", 10) <= p_end_date AND "status" IN ('paid', 'success') AND "method" LIKE 'card%') AS card_revenue,
    (SELECT COALESCE(SUM("amount"), 0) FROM "payments" WHERE LEFT("timestamp", 10) >= p_start_date AND LEFT("timestamp", 10) <= p_end_date AND "status" = 'refunded') AS refunded_amount;
$$;
