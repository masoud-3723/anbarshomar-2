-- AnbarShomar 2 (Supabase PostgreSQL Schema + Realtime + Stats RPC)
-- Completely isolated from AnbarShomar 1 (Google Sheets / Apps Script)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Companies (بسپار شیمی & سپید شیمی strictly isolated by company_id)
CREATE TABLE IF NOT EXISTS public.companies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  slug TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Inventory Periods
CREATE TABLE IF NOT EXISTS public.periods (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  is_closed BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ
);

-- 3. Warehouses
CREATE TABLE IF NOT EXISTS public.warehouses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  period_id UUID NOT NULL REFERENCES public.periods(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  is_onsite BOOLEAN NOT NULL DEFAULT false,
  file_name TEXT NOT NULL DEFAULT '',
  product_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(company_id, period_id, name)
);
CREATE INDEX IF NOT EXISTS idx_warehouses_company_period ON public.warehouses(company_id, period_id);

-- 4. Warehouse Products (code & tag are TEXT to preserve leading zeros)
CREATE TABLE IF NOT EXISTS public.products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  warehouse_id UUID NOT NULL REFERENCES public.warehouses(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  product_key TEXT NOT NULL,
  name TEXT NOT NULL,
  code TEXT NOT NULL DEFAULT '',
  tag TEXT NOT NULL DEFAULT '',
  system_stock TEXT NOT NULL DEFAULT '',
  source_row INTEGER,
  is_reference BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(warehouse_id, product_key)
);
CREATE INDEX IF NOT EXISTS idx_products_warehouse ON public.products(warehouse_id);
CREATE INDEX IF NOT EXISTS idx_products_warehouse_tag ON public.products(warehouse_id, tag);
CREATE INDEX IF NOT EXISTS idx_products_warehouse_code ON public.products(warehouse_id, code);

-- 5. Company Reference Catalog (separate per company)
CREATE TABLE IF NOT EXISTS public.reference_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  tag TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(company_id, code)
);
CREATE INDEX IF NOT EXISTS idx_ref_company ON public.reference_items(company_id);

-- 6. Count Entries (idempotent by client UUID, BIGINT qty_milli avoids float errors)
CREATE TABLE IF NOT EXISTS public.count_entries (
  id TEXT PRIMARY KEY,
  warehouse_id UUID NOT NULL REFERENCES public.warehouses(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  round SMALLINT NOT NULL CHECK (round IN (1, 2, 3)),
  qty_milli BIGINT NOT NULL CHECK (qty_milli >= 0),
  operator TEXT NOT NULL,
  device_id TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1,
  changes JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_entries_wh_round ON public.count_entries(warehouse_id, round);
CREATE INDEX IF NOT EXISTS idx_entries_wh_prod_round ON public.count_entries(warehouse_id, product_id, round);
CREATE INDEX IF NOT EXISTS idx_entries_operator ON public.count_entries(warehouse_id, operator);

-- 7. Team Broadcasts
CREATE TABLE IF NOT EXISTS public.broadcasts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  text TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'مدیر',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Enable Row Level Security with initial open policies for the dedicated app key
ALTER TABLE public.companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.warehouses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reference_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.count_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.broadcasts ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['companies','periods','warehouses','products','reference_items','count_entries','broadcasts']
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS allow_all_%I ON public.%I', tbl, tbl);
    EXECUTE format('CREATE POLICY allow_all_%I ON public.%I FOR ALL USING (true) WITH CHECK (true)', tbl, tbl);
  END LOOP;
END $$;

-- Seed default isolated companies
INSERT INTO public.companies (name, slug)
VALUES
  ('بسپار شیمی', 'baspar'),
  ('سپید شیمی', 'sepid')
ON CONFLICT (name) DO NOTHING;

-- Enable Supabase Realtime on live tables
DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['periods','warehouses','products','count_entries','broadcasts']
  LOOP
    BEGIN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', tbl);
    EXCEPTION WHEN duplicate_object THEN
      NULL;
    END;
  END LOOP;
END $$;

-- Fast server-side RPC for live warehouse progress & per-counter breakdown
CREATE OR REPLACE FUNCTION public.get_warehouse_stats(p_warehouse_id UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
AS $$
  WITH total_items AS (
    SELECT COUNT(*)::INT AS cnt
    FROM public.products
    WHERE warehouse_id = p_warehouse_id
  ),
  counted_items AS (
    SELECT COUNT(DISTINCT product_id)::INT AS cnt
    FROM public.count_entries
    WHERE warehouse_id = p_warehouse_id
  ),
  counters AS (
    SELECT
      TRIM(operator) AS name,
      COUNT(DISTINCT product_id)::INT AS items,
      COUNT(*)::INT AS entries
    FROM public.count_entries
    WHERE warehouse_id = p_warehouse_id
    GROUP BY TRIM(operator)
    ORDER BY items DESC, entries DESC
  )
  SELECT jsonb_build_object(
    'total', (SELECT cnt FROM total_items),
    'counted', (SELECT cnt FROM counted_items),
    'remaining', GREATEST(0, (SELECT cnt FROM total_items) - (SELECT cnt FROM counted_items)),
    'percent', CASE
      WHEN (SELECT cnt FROM total_items) > 0
        THEN LEAST(100, ROUND(((SELECT cnt FROM counted_items)::NUMERIC / (SELECT cnt FROM total_items)::NUMERIC) * 100)::INT)
      WHEN (SELECT cnt FROM counted_items) > 0 THEN 100
      ELSE 0
    END,
    'counters', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', name, 'items', items, 'entries', entries)) FROM counters), '[]'::jsonb)
  );
$$;

-- Grant API privileges to anon and authenticated roles (required on newer Supabase projects)
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.companies,
  public.periods,
  public.warehouses,
  public.products,
  public.reference_items,
  public.count_entries,
  public.broadcasts
TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_warehouse_stats(UUID) TO anon, authenticated;
