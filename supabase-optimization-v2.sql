-- ==============================================================================
-- DEUCE OS — SUPABASE OPTIMIZATION V2 MIGRATION
-- Safe & Idempotent: Does NOT delete existing bookings, payments, tickets, or users.
-- Review and run in Supabase SQL Editor after taking a database backup.
-- ==============================================================================

-- 1. Combo Packs & Combo Redemptions Tables (Cross-Counter Synchronization)
CREATE TABLE IF NOT EXISTS "combo_packs" (
  "id" TEXT PRIMARY KEY,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "price" NUMERIC(12, 2) NOT NULL DEFAULT 0,
  "originalPrice" NUMERIC(12, 2),
  "image" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "validityDays" INTEGER DEFAULT 1,
  "entitlements" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "updatedAt" TEXT
);

CREATE TABLE IF NOT EXISTS "combo_redemptions" (
  "id" TEXT PRIMARY KEY,
  "comboPackId" TEXT NOT NULL,
  "comboPackName" TEXT,
  "bookingId" TEXT,
  "ticketId" TEXT NOT NULL,
  "customerName" TEXT,
  "customerPhone" TEXT,
  "activityId" TEXT NOT NULL,
  "activityName" TEXT,
  "redeemedQuantity" INTEGER NOT NULL DEFAULT 1,
  "remainingQuantity" INTEGER NOT NULL DEFAULT 0,
  "redeemedBy" TEXT,
  "terminalId" TEXT,
  "redeemedAt" TEXT NOT NULL,
  "updatedAt" TEXT
);

CREATE INDEX IF NOT EXISTS "idx_combo_redemptions_ticket_activity"
  ON "combo_redemptions" ("ticketId", "activityId");

ALTER TABLE "combo_packs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "combo_redemptions" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow read combo_packs" ON "combo_packs";
CREATE POLICY "Allow read combo_packs" ON "combo_packs" FOR SELECT USING (true);
DROP POLICY IF EXISTS "Allow write combo_packs" ON "combo_packs";
CREATE POLICY "Allow write combo_packs" ON "combo_packs" FOR ALL USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Allow read combo_redemptions" ON "combo_redemptions";
CREATE POLICY "Allow read combo_redemptions" ON "combo_redemptions" FOR SELECT USING (true);
DROP POLICY IF EXISTS "Allow write combo_redemptions" ON "combo_redemptions";
CREATE POLICY "Allow write combo_redemptions" ON "combo_redemptions" FOR ALL USING (true) WITH CHECK (true);

-- 2. Atomic Combo Redemption RPC (Prevents Duplicate & Over-Redemption)
CREATE OR REPLACE FUNCTION redeem_combo_atomic(
  p_id TEXT,
  p_combo_pack_id TEXT,
  p_combo_pack_name TEXT,
  p_booking_id TEXT,
  p_ticket_id TEXT,
  p_activity_id TEXT,
  p_activity_name TEXT,
  p_redeemed_qty INTEGER,
  p_allowed_qty INTEGER,
  p_redeemed_by TEXT,
  p_terminal_id TEXT
)
RETURNS TABLE (
  success BOOLEAN,
  remaining_quantity INTEGER,
  message TEXT
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_already_redeemed INTEGER := 0;
  v_remaining INTEGER := 0;
  v_now TEXT := to_char(timezone('utc', now()), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  -- Serialize concurrent redemptions for the same ticket+activity
  PERFORM pg_advisory_xact_lock(hashtext(p_ticket_id || ':' || p_activity_id));

  IF EXISTS (SELECT 1 FROM "combo_redemptions" WHERE "id" = p_id) THEN
    RETURN QUERY SELECT false, 0, 'Duplicate redemption ID rejected';
    RETURN;
  END IF;

  SELECT COALESCE(SUM("redeemedQuantity"), 0)
    INTO v_already_redeemed
    FROM "combo_redemptions"
   WHERE "ticketId" = p_ticket_id
     AND "activityId" = p_activity_id;

  IF (v_already_redeemed + p_redeemed_qty) > p_allowed_qty THEN
    v_remaining := GREATEST(0, p_allowed_qty - v_already_redeemed);
    RETURN QUERY SELECT false, v_remaining, 'Over-redemption blocked: limit reached';
    RETURN;
  END IF;

  v_remaining := GREATEST(0, p_allowed_qty - (v_already_redeemed + p_redeemed_qty));

  INSERT INTO "combo_redemptions" (
    "id", "comboPackId", "comboPackName", "bookingId", "ticketId",
    "activityId", "activityName", "redeemedQuantity", "remainingQuantity",
    "redeemedBy", "terminalId", "redeemedAt", "updatedAt"
  ) VALUES (
    p_id, p_combo_pack_id, p_combo_pack_name, p_booking_id, p_ticket_id,
    p_activity_id, p_activity_name, p_redeemed_qty, v_remaining,
    p_redeemed_by, p_terminal_id, v_now, v_now
  );

  RETURN QUERY SELECT true, v_remaining, 'Combo entitlement redeemed';
END;
$$;

-- 3. Sync Tombstones Table (Tracks deletions for incremental multi-counter sync)
CREATE TABLE IF NOT EXISTS "sync_tombstones" (
  "id" TEXT PRIMARY KEY,
  "table_name" TEXT NOT NULL,
  "record_id" TEXT NOT NULL,
  "deleted_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS "idx_sync_tombstones_table_deleted"
  ON "sync_tombstones" ("table_name", "deleted_at" DESC);

ALTER TABLE "sync_tombstones" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow read sync_tombstones" ON "sync_tombstones";
CREATE POLICY "Allow read sync_tombstones" ON "sync_tombstones" FOR SELECT USING (true);
DROP POLICY IF EXISTS "Allow write sync_tombstones" ON "sync_tombstones";
CREATE POLICY "Allow write sync_tombstones" ON "sync_tombstones" FOR ALL USING (true) WITH CHECK (true);

-- 4. Incremental Sync Indexes (updatedAt + id)
CREATE INDEX IF NOT EXISTS "idx_bookings_updated_at" ON "bookings" ("updatedAt", "id");
CREATE INDEX IF NOT EXISTS "idx_tickets_updated_at" ON "tickets" ("updatedAt", "id");
CREATE INDEX IF NOT EXISTS "idx_payments_updated_at" ON "payments" ("updatedAt", "id");
CREATE INDEX IF NOT EXISTS "idx_food_orders_updated_at" ON "food_orders" ("updatedAt", "id");
CREATE INDEX IF NOT EXISTS "idx_activities_updated_at" ON "activities" ("updatedAt", "id");
CREATE INDEX IF NOT EXISTS "idx_menu_items_updated_at" ON "menu_items" ("updatedAt", "id");
CREATE INDEX IF NOT EXISTS "idx_food_vendors_updated_at" ON "food_vendors" ("updatedAt", "id");
CREATE INDEX IF NOT EXISTS "idx_inventory_updated_at" ON "inventory" ("updatedAt", "id");
CREATE INDEX IF NOT EXISTS "idx_users_updated_at" ON "users" ("updatedAt", "id");
CREATE INDEX IF NOT EXISTS "idx_combo_packs_updated_at" ON "combo_packs" ("updatedAt", "id");
CREATE INDEX IF NOT EXISTS "idx_combo_redemptions_updated_at" ON "combo_redemptions" ("updatedAt", "id");

-- 5. Reduce Realtime WAL/CDC Payload Size (Switch heavy/static tables from FULL to DEFAULT)
ALTER TABLE "activities" REPLICA IDENTITY DEFAULT;
ALTER TABLE "food_vendors" REPLICA IDENTITY DEFAULT;
ALTER TABLE "menu_items" REPLICA IDENTITY DEFAULT;
ALTER TABLE "inventory" REPLICA IDENTITY DEFAULT;
ALTER TABLE "food_orders" REPLICA IDENTITY DEFAULT;
ALTER TABLE "payments" REPLICA IDENTITY DEFAULT;
ALTER TABLE "users" REPLICA IDENTITY DEFAULT;
ALTER TABLE "notifications" REPLICA IDENTITY DEFAULT;
ALTER TABLE "waivers" REPLICA IDENTITY DEFAULT;
ALTER TABLE "lap_records" REPLICA IDENTITY DEFAULT;

-- 6. Storage Bucket for Catalog Images (deuce-media)
INSERT INTO storage.buckets (id, name, public)
VALUES ('deuce-media', 'deuce-media', true)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Public read deuce-media" ON storage.objects;
CREATE POLICY "Public read deuce-media"
  ON storage.objects FOR SELECT
  USING (bucket_id = 'deuce-media');

DROP POLICY IF EXISTS "Authenticated or anon upload deuce-media" ON storage.objects;
CREATE POLICY "Authenticated or anon upload deuce-media"
  ON storage.objects FOR INSERT
  WITH CHECK (bucket_id = 'deuce-media');

DROP POLICY IF EXISTS "Authenticated or anon update deuce-media" ON storage.objects;
CREATE POLICY "Authenticated or anon update deuce-media"
  ON storage.objects FOR UPDATE
  USING (bucket_id = 'deuce-media');
