-- ============================================================================
-- EK KHWAAB — ADMIN DESK & PRIORITISED PUBLISHING
-- File: 2026120401_admin_desk.sql
--
-- Apply on top of 2026111301_high_concurrency_tx.sql when available. The feed
-- view and RPC below also work on the base 20261022190000 schema, so this is
-- safe to paste into a project that has not run the earlier hardening yet.
--
-- What this migration adds:
--   1. public.app_admins          — optional allow-list for editor accounts.
--   2. public.is_app_admin()      — trusted role check (app_metadata or table).
--   3. poems.is_featured/priority — durable prioritisation for admin posts.
--   4. safe_poems_feed columns    — the client can read the priority fields.
--   5. get_feed_page()            — pinned verses first, then chronological.
--   6. admin_set_poem_priority()  — pin/unpin any verse from the desk.
--   7. admin_dashboard()          — one server-side analytics call.
--
-- Bootstrap the first editor (choose ONE):
--   A. Dashboard -> Authentication -> Users -> app_metadata:
--        { "role": "admin" }
--   B. SQL:
--        insert into public.app_admins (auth_user_id, note)
--        select id, 'owner' from auth.users where email = 'you@example.com'
--        on conflict (auth_user_id) do nothing;
--
-- The frontend also accepts app_metadata.role = 'admin' directly, so the desk
-- works even if this migration has not reached the project yet.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Editor registry
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.app_admins (
  auth_user_id uuid PRIMARY KEY,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.app_admins ENABLE ROW LEVEL SECURITY;

-- No policies on purpose: only SECURITY DEFINER functions and the service role
-- may read this table. An editor cannot add another editor from the browser.

CREATE OR REPLACE FUNCTION public.is_app_admin(p_user_id uuid DEFAULT auth.uid())
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := COALESCE(p_user_id, auth.uid());
  v_role text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN false;
  END IF;

  SELECT lower(COALESCE(u.raw_app_meta_data ->> 'role', ''))
    INTO v_role
    FROM auth.users u
   WHERE u.id = v_uid;

  IF v_role = 'admin' THEN
    RETURN true;
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM public.app_admins a WHERE a.auth_user_id = v_uid
  );
END;
$$;

REVOKE ALL ON FUNCTION public.is_app_admin(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_app_admin(uuid) TO anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. Durable priority columns
-- ----------------------------------------------------------------------------
ALTER TABLE public.poems
  ADD COLUMN IF NOT EXISTS is_featured boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS priority integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_poems_priority
  ON public.poems (is_featured DESC, priority DESC, created_at DESC);

-- ----------------------------------------------------------------------------
-- 3. Feed view
--
-- CREATE OR REPLACE VIEW may only append columns; the two new fields therefore
-- go after the existing is_owner column. The daad count follows whichever
-- schema is live: 2026111301 moves the counter to poem_stats, while the base
-- schema keeps it on poems. A DO block picks the matching definition so this
-- migration also applies to a project that has not run the earlier hardening.
-- ----------------------------------------------------------------------------
DO $view_migration$
BEGIN
  IF to_regclass('public.poem_stats') IS NOT NULL THEN
    EXECUTE $view$
      CREATE OR REPLACE VIEW public.safe_poems_feed AS
      SELECT
        p.id,
        CASE WHEN p.is_gumnaam THEN 'EK-GUMNAAM' ELSE p.shayar_uid END AS shayar_uid,
        CASE WHEN p.is_gumnaam THEN 'Gumnaam_Shayar'
             ELSE COALESCE(s.takhallus, 'Gumnaam_Shayar') END AS takhallus,
        p.hinglish_text,
        p.hindi_text,
        p.urdu_text,
        p.english_translation,
        p.mood_tag,
        p.format_type,
        p.seed_words,
        p.is_gumnaam,
        COALESCE(st.daad_count, p.daad_count, 0) AS daad_count,
        p.created_at,
        COALESCE(me.shayar_uid IS NOT NULL AND p.shayar_uid = me.shayar_uid, false) AS is_owner,
        p.is_featured,
        p.priority
      FROM public.poems p
      LEFT JOIN public.public_shayars s ON s.shayar_uid = p.shayar_uid
      LEFT JOIN public.poem_stats st ON st.poem_id = p.id
      LEFT JOIN LATERAL (
        SELECT shayar_uid
        FROM public.public_shayars
        WHERE auth_user_id = (SELECT auth.uid())
      ) me ON true;
    $view$;
  ELSE
    EXECUTE $view$
      CREATE OR REPLACE VIEW public.safe_poems_feed AS
      SELECT
        p.id,
        CASE WHEN p.is_gumnaam THEN 'EK-GUMNAAM' ELSE p.shayar_uid END AS shayar_uid,
        CASE WHEN p.is_gumnaam THEN 'Gumnaam_Shayar'
             ELSE COALESCE(s.takhallus, 'Gumnaam_Shayar') END AS takhallus,
        p.hinglish_text,
        p.hindi_text,
        p.urdu_text,
        p.english_translation,
        p.mood_tag,
        p.format_type,
        p.seed_words,
        p.is_gumnaam,
        COALESCE(p.daad_count, 0) AS daad_count,
        p.created_at,
        COALESCE(me.shayar_uid IS NOT NULL AND p.shayar_uid = me.shayar_uid, false) AS is_owner,
        p.is_featured,
        p.priority
      FROM public.poems p
      LEFT JOIN public.public_shayars s ON s.shayar_uid = p.shayar_uid
      LEFT JOIN LATERAL (
        SELECT shayar_uid
        FROM public.public_shayars
        WHERE auth_user_id = (SELECT auth.uid())
      ) me ON true;
    $view$;
  END IF;
END;
$view_migration$;

ALTER VIEW public.safe_poems_feed SET (security_invoker = false);
GRANT SELECT ON public.safe_poems_feed TO anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4. Feed RPC — pinned first, then newest. Cursor semantics stay the same.
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_feed_page(timestamptz, uuid, text, integer);

CREATE OR REPLACE FUNCTION public.get_feed_page(
  p_cursor_created_at timestamptz DEFAULT NULL,
  p_cursor_id uuid DEFAULT NULL,
  p_mood text DEFAULT NULL,
  p_limit integer DEFAULT 20
)
RETURNS TABLE (
  id uuid,
  shayar_uid text,
  takhallus text,
  hinglish_text text,
  hindi_text text,
  urdu_text text,
  english_translation text,
  mood_tag text,
  format_type text,
  seed_words text[],
  is_gumnaam boolean,
  daad_count integer,
  created_at timestamptz,
  is_owner boolean,
  is_featured boolean,
  priority integer,
  recent_comments jsonb
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT f.*, COALESCE(c.items, '[]'::jsonb) AS recent_comments
  FROM (
    SELECT *
    FROM public.safe_poems_feed f
    WHERE (p_mood IS NULL OR f.mood_tag = p_mood)
      AND (
        p_cursor_created_at IS NULL
        OR f.created_at < p_cursor_created_at
        OR (f.created_at = p_cursor_created_at AND f.id < p_cursor_id)
      )
    ORDER BY f.is_featured DESC, f.priority DESC, f.created_at DESC, f.id DESC
    LIMIT LEAST(GREATEST(p_limit, 1), 50)
  ) f
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(x ORDER BY x.created_at DESC) AS items
    FROM (
      SELECT c.id, c.comment_text, c.created_at, d.takhallus
      FROM public.comments c
      LEFT JOIN public.public_shayars d ON d.shayar_uid = c.shayar_uid
      WHERE c.poem_id = f.id
      ORDER BY c.created_at DESC
      LIMIT 3
    ) x
  ) c ON true
  ORDER BY f.is_featured DESC, f.priority DESC, f.created_at DESC, f.id DESC;
$$;

REVOKE ALL ON FUNCTION public.get_feed_page(timestamptz, uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_feed_page(timestamptz, uuid, text, integer) TO anon, authenticated;

-- ----------------------------------------------------------------------------
-- 5. Editor action — pin/unpin any verse
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_set_poem_priority(
  p_poem_id uuid,
  p_featured boolean,
  p_priority integer DEFAULT 100
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.is_app_admin() THEN
    RAISE EXCEPTION 'editor access required' USING ERRCODE = '42501';
  END IF;

  UPDATE public.poems
     SET is_featured = p_featured,
         priority = CASE WHEN p_featured THEN GREATEST(p_priority, 1) ELSE 0 END,
         updated_at = now()
   WHERE id = p_poem_id;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_set_poem_priority(uuid, boolean, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_set_poem_priority(uuid, boolean, integer) TO authenticated;

-- ----------------------------------------------------------------------------
-- 6. Editor analytics — one call, no N+1 round trips
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_dashboard()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_result jsonb;
BEGIN
  IF NOT public.is_app_admin() THEN
    RAISE EXCEPTION 'editor access required' USING ERRCODE = '42501';
  END IF;

  SELECT jsonb_build_object(
    'totals', jsonb_build_object(
      'poets', (SELECT count(*) FROM public.public_shayars),
      'poems', (SELECT count(*) FROM public.poems),
      'daad', (SELECT count(*) FROM public.poem_likes),
      'comments', (SELECT count(*) FROM public.comments),
      'featured', (SELECT count(*) FROM public.poems WHERE is_featured)
    ),
    'activity', jsonb_build_object(
      'newPoets7d', (
        SELECT count(*) FROM public.public_shayars
         WHERE created_at >= now() - interval '7 days'
      ),
      'newPoems7d', (
        SELECT count(*) FROM public.poems
         WHERE created_at >= now() - interval '7 days'
      ),
      'newDaad7d', (
        SELECT count(*) FROM public.poem_likes
         WHERE created_at >= now() - interval '7 days'
      ),
      'activePoets7d', (
        SELECT count(DISTINCT shayar_uid) FROM public.poems
         WHERE created_at >= now() - interval '7 days'
      )
    ),
    'topPoems', COALESCE((
      SELECT jsonb_agg(t ORDER BY t.daad_count DESC, t.created_at DESC)
      FROM (
        SELECT
          f.id,
          f.shayar_uid AS "poetId",
          f.takhallus AS poet,
          f.hinglish_text,
          f.hindi_text,
          f.urdu_text,
          f.english_translation,
          f.mood_tag,
          f.format_type,
          f.daad_count,
          f.created_at,
          f.is_gumnaam,
          f.is_featured
        FROM public.safe_poems_feed f
        ORDER BY f.daad_count DESC, f.created_at DESC
        LIMIT 8
      ) t
    ), '[]'::jsonb),
    'recentPoems', COALESCE((
      SELECT jsonb_agg(t ORDER BY t.created_at DESC)
      FROM (
        SELECT
          f.id,
          f.shayar_uid AS "poetId",
          f.takhallus AS poet,
          f.hinglish_text,
          f.hindi_text,
          f.urdu_text,
          f.english_translation,
          f.mood_tag,
          f.format_type,
          f.daad_count,
          f.created_at,
          f.is_gumnaam,
          f.is_featured
        FROM public.safe_poems_feed f
        ORDER BY f.created_at DESC
        LIMIT 8
      ) t
    ), '[]'::jsonb),
    'topPoets', COALESCE((
      SELECT jsonb_agg(x ORDER BY x.daad DESC, x.poems DESC)
      FROM (
        SELECT
          f.shayar_uid AS "poetId",
          f.takhallus AS "penName",
          count(*)::integer AS poems,
          COALESCE(sum(f.daad_count), 0)::integer AS daad,
          max(f.created_at) AS "lastPublished",
          NULL::timestamptz AS "joinedAt"
        FROM public.safe_poems_feed f
        GROUP BY f.shayar_uid, f.takhallus
        ORDER BY daad DESC, poems DESC
        LIMIT 8
      ) x
    ), '[]'::jsonb),
    'recentPoets', COALESCE((
      SELECT jsonb_agg(x ORDER BY x."joinedAt" DESC)
      FROM (
        SELECT
          s.shayar_uid AS "poetId",
          s.takhallus AS "penName",
          0 AS poems,
          0 AS daad,
          NULL::timestamptz AS "lastPublished",
          s.created_at AS "joinedAt"
        FROM public.public_shayars s
        ORDER BY s.created_at DESC
        LIMIT 8
      ) x
    ), '[]'::jsonb)
  ) INTO v_result;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_dashboard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_dashboard() TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. Backfill the marker used by the pre-migration client
--
-- Admin posts published before this migration carry `__ek_featured` in
-- seed_words. Promote them once so old pins remain visible after the switch.
-- ----------------------------------------------------------------------------
UPDATE public.poems
   SET is_featured = true,
       priority = GREATEST(priority, 100)
 WHERE NOT is_featured
   AND seed_words IS NOT NULL
   AND seed_words @> ARRAY['__ek_featured']::text[];

-- ----------------------------------------------------------------------------
-- 8. Acceptance probes
-- ----------------------------------------------------------------------------
-- SELECT public.is_app_admin();                       -- true for an editor
-- SELECT public.admin_dashboard();                    -- one jsonb summary
-- SELECT * FROM public.get_feed_page(NULL, NULL, NULL, 5);
--   -- pinned rows first, then newest
-- SELECT public.admin_set_poem_priority('<uuid>', true, 100);
--   -- true; the verse moves above the stream
