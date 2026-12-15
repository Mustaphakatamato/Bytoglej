-- Rate limiting for offentlige endpoints (support-chat, AI-billedsøgning m.fl.)
--
-- Én række pr. (nøgle, tidsvindue). rate_limit_hit() tæller atomisk op og
-- returnerer true hvis kaldet er inden for grænsen. Bruges af lib/rate-limit.js.
-- Kun service role må kalde funktionen; tabellen har RLS uden policies
-- (= deny-all for anon/authenticated).
--
-- Kør i Supabase → SQL Editor. Idempotent.

CREATE TABLE IF NOT EXISTS public.rate_limits (
  key          text        NOT NULL,
  window_start timestamptz NOT NULL,
  hits         integer     NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);

ALTER TABLE public.rate_limits ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.rate_limit_hit(p_key text, p_window_seconds integer, p_max integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_window timestamptz := to_timestamp(floor(extract(epoch FROM now()) / p_window_seconds) * p_window_seconds);
  v_hits   integer;
BEGIN
  INSERT INTO rate_limits (key, window_start, hits)
  VALUES (p_key, v_window, 1)
  ON CONFLICT (key, window_start) DO UPDATE SET hits = rate_limits.hits + 1
  RETURNING hits INTO v_hits;

  -- Ryd lejlighedsvis gamle vinduer op (ca. 1 % af kaldene).
  IF random() < 0.01 THEN
    DELETE FROM rate_limits WHERE window_start < now() - interval '1 day';
  END IF;

  RETURN v_hits <= p_max;
END;
$$;

REVOKE ALL ON FUNCTION public.rate_limit_hit(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rate_limit_hit(text, integer, integer) TO service_role;
