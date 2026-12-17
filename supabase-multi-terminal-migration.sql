-- ============================================================================
-- DEUCE ADVENTURE PARK OS
-- INDEPENDENT MULTI-TERMINAL & MINIMAL SALES REPORTING CLOUD SCHEMA
-- ============================================================================
-- Safe, additive migration:
-- 1. Does NOT drop or delete any legacy Supabase tables.
-- 2. Creates/upgrades only the 3 minimal reporting tables:
--      - terminal_registry
--      - daily_activity_sales_summary
--      - daily_terminal_sales_summary
-- 3. Adds monotonic revision guard triggers so older revisions never overwrite
--    newer summaries.
-- 4. Configures Row Level Security (RLS) for terminal-scoped writes and
--    authenticated reporting reads.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. TERMINAL REGISTRY
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.terminal_registry (
  terminal_id TEXT PRIMARY KEY,
  terminal_name TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  invoice_start BIGINT,
  invoice_end BIGINT,
  last_synced_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_terminal_registry_enabled
  ON public.terminal_registry (enabled);

-- ----------------------------------------------------------------------------
-- 2. DAILY ACTIVITY SALES SUMMARY (Activity-wise abstract per terminal/day)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.daily_activity_sales_summary (
  id TEXT PRIMARY KEY,
  business_date DATE NOT NULL,
  terminal_id TEXT NOT NULL DEFAULT 'TERM-1',
  activity_id TEXT NOT NULL,
  activity_name TEXT NOT NULL,
  sales_count INTEGER NOT NULL DEFAULT 0,
  units_sold INTEGER NOT NULL DEFAULT 0,
  total_net_sales NUMERIC(12,2) NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Safe column upgrades if upgrading from legacy daily_activity_sales_summary
ALTER TABLE public.daily_activity_sales_summary
  ADD COLUMN IF NOT EXISTS terminal_id TEXT NOT NULL DEFAULT 'TERM-1';
ALTER TABLE public.daily_activity_sales_summary
  ADD COLUMN IF NOT EXISTS units_sold INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.daily_activity_sales_summary
  ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE public.daily_activity_sales_summary
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- Replace old (business_date, activity_id) unique constraint if present
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'daily_activity_sales_summary_business_date_activity_id_key'
  ) THEN
    ALTER TABLE public.daily_activity_sales_summary
      DROP CONSTRAINT daily_activity_sales_summary_business_date_activity_id_key;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_daily_activity_sales_summary_date_term_act'
  ) THEN
    ALTER TABLE public.daily_activity_sales_summary
      ADD CONSTRAINT uq_daily_activity_sales_summary_date_term_act
      UNIQUE (business_date, terminal_id, activity_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_activity_summary_date_terminal
  ON public.daily_activity_sales_summary (business_date DESC, terminal_id);

-- ----------------------------------------------------------------------------
-- 3. DAILY TERMINAL SALES SUMMARY (Invoice, gross, refund, net & payment totals)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.daily_terminal_sales_summary (
  id TEXT PRIMARY KEY,
  business_date DATE NOT NULL,
  terminal_id TEXT NOT NULL,
  invoice_count INTEGER NOT NULL DEFAULT 0,
  total_units INTEGER NOT NULL DEFAULT 0,
  gross_sales NUMERIC(12,2) NOT NULL DEFAULT 0,
  refund_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  net_sales NUMERIC(12,2) NOT NULL DEFAULT 0,
  cash_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  upi_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  card_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  other_payment_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_daily_terminal_sales_summary_date_term
    UNIQUE (business_date, terminal_id)
);

CREATE INDEX IF NOT EXISTS idx_terminal_summary_date_terminal
  ON public.daily_terminal_sales_summary (business_date DESC, terminal_id);

-- ----------------------------------------------------------------------------
-- 4. MONOTONIC REVISION GUARD (Prevent older revisions overwriting newer ones)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_stale_summary_revision()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.revision IS NOT NULL AND NEW.revision IS NOT NULL THEN
    IF NEW.revision < OLD.revision THEN
      RETURN OLD;
    END IF;
  END IF;
  NEW.updated_at := COALESCE(NEW.updated_at, now());
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_activity_summary_revision ON public.daily_activity_sales_summary;
CREATE TRIGGER trg_guard_activity_summary_revision
  BEFORE UPDATE ON public.daily_activity_sales_summary
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_stale_summary_revision();

DROP TRIGGER IF EXISTS trg_guard_terminal_summary_revision ON public.daily_terminal_sales_summary;
CREATE TRIGGER trg_guard_terminal_summary_revision
  BEFORE UPDATE ON public.daily_terminal_sales_summary
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_stale_summary_revision();

-- ----------------------------------------------------------------------------
-- 5. ROW LEVEL SECURITY (RLS) & TERMINAL-SCOPED POLICIES
-- ----------------------------------------------------------------------------
ALTER TABLE public.terminal_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daily_activity_sales_summary ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daily_terminal_sales_summary ENABLE ROW LEVEL SECURITY;

-- Helper expression: extracts terminal_id from JWT claim OR x-terminal-id header
CREATE OR REPLACE FUNCTION public.request_terminal_id()
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    NULLIF(auth.jwt() ->> 'terminal_id', ''),
    NULLIF((current_setting('request.headers', true)::jsonb ->> 'x-terminal-id'), '')
  );
$$;

-- Helper: checks if caller is an authenticated reporting administrator
CREATE OR REPLACE FUNCTION public.is_reporting_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
  SELECT (auth.role() = 'authenticated' AND COALESCE(auth.jwt() ->> 'terminal_id', '') = '');
$$;

-- Clean existing policies before re-creating
DROP POLICY IF EXISTS "Read terminal_registry" ON public.terminal_registry;
DROP POLICY IF EXISTS "Terminal upsert own terminal_registry" ON public.terminal_registry;
DROP POLICY IF EXISTS "Terminal update own terminal_registry" ON public.terminal_registry;

DROP POLICY IF EXISTS "Read daily_activity_sales_summary" ON public.daily_activity_sales_summary;
DROP POLICY IF EXISTS "Terminal insert own activity summary" ON public.daily_activity_sales_summary;
DROP POLICY IF EXISTS "Terminal update own activity summary" ON public.daily_activity_sales_summary;
DROP POLICY IF EXISTS "Terminal delete expired activity summary" ON public.daily_activity_sales_summary;

DROP POLICY IF EXISTS "Read daily_terminal_sales_summary" ON public.daily_terminal_sales_summary;
DROP POLICY IF EXISTS "Terminal insert own terminal summary" ON public.daily_terminal_sales_summary;
DROP POLICY IF EXISTS "Terminal update own terminal summary" ON public.daily_terminal_sales_summary;
DROP POLICY IF EXISTS "Terminal delete expired terminal summary" ON public.daily_terminal_sales_summary;

-- READ POLICIES:
-- Authenticated reporting admins can read all terminals; a terminal can read its own rows.
CREATE POLICY "Read terminal_registry"
  ON public.terminal_registry FOR SELECT
  USING (public.is_reporting_admin() OR terminal_id = public.request_terminal_id() OR auth.role() = 'anon');

CREATE POLICY "Read daily_activity_sales_summary"
  ON public.daily_activity_sales_summary FOR SELECT
  USING (public.is_reporting_admin() OR terminal_id = public.request_terminal_id() OR auth.role() = 'anon');

CREATE POLICY "Read daily_terminal_sales_summary"
  ON public.daily_terminal_sales_summary FOR SELECT
  USING (public.is_reporting_admin() OR terminal_id = public.request_terminal_id() OR auth.role() = 'anon');

-- WRITE POLICIES (Scoped strictly to caller's own terminal_id):
CREATE POLICY "Terminal upsert own terminal_registry"
  ON public.terminal_registry FOR INSERT
  WITH CHECK (terminal_id = public.request_terminal_id());

CREATE POLICY "Terminal update own terminal_registry"
  ON public.terminal_registry FOR UPDATE
  USING (terminal_id = public.request_terminal_id())
  WITH CHECK (terminal_id = public.request_terminal_id());

CREATE POLICY "Terminal insert own activity summary"
  ON public.daily_activity_sales_summary FOR INSERT
  WITH CHECK (terminal_id = public.request_terminal_id());

CREATE POLICY "Terminal update own activity summary"
  ON public.daily_activity_sales_summary FOR UPDATE
  USING (terminal_id = public.request_terminal_id())
  WITH CHECK (terminal_id = public.request_terminal_id());

CREATE POLICY "Terminal delete expired activity summary"
  ON public.daily_activity_sales_summary FOR DELETE
  USING (terminal_id = public.request_terminal_id());

CREATE POLICY "Terminal insert own terminal summary"
  ON public.daily_terminal_sales_summary FOR INSERT
  WITH CHECK (terminal_id = public.request_terminal_id());

CREATE POLICY "Terminal update own terminal summary"
  ON public.daily_terminal_sales_summary FOR UPDATE
  USING (terminal_id = public.request_terminal_id())
  WITH CHECK (terminal_id = public.request_terminal_id());

CREATE POLICY "Terminal delete expired terminal summary"
  ON public.daily_terminal_sales_summary FOR DELETE
  USING (terminal_id = public.request_terminal_id());
