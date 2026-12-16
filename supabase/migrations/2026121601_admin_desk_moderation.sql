-- ============================================================================
-- EK KHWAAB — ADMIN MODERATION, REPORTS & BATCH PUBLISHING UPGRADE
-- File: 2026121601_admin_desk_moderation.sql
--
-- Apply on top of 2026120401_admin_desk.sql.
-- Safe and idempotent to run in Supabase SQL Editor.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Exempt verified editors from the 10-poems/hour anti-spam trigger
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_poem_publish_rate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  recent int;
BEGIN
  IF public.is_app_admin() THEN
    RETURN NEW;
  END IF;

  SELECT count(*) INTO recent
  FROM public.poems
  WHERE shayar_uid = NEW.shayar_uid
    AND created_at > now() - interval '1 hour';

  IF recent >= 10 THEN
    RAISE EXCEPTION 'Publish limit reached (10 poems/hour).';
  END IF;
  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. Admin RLS policies on poems & content_reports
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS "Admins can update any poem" ON public.poems;
CREATE POLICY "Admins can update any poem"
  ON public.poems FOR UPDATE
  USING (public.is_app_admin())
  WITH CHECK (public.is_app_admin());

DROP POLICY IF EXISTS "Admins can delete any poem" ON public.poems;
CREATE POLICY "Admins can delete any poem"
  ON public.poems FOR DELETE
  USING (public.is_app_admin());

DROP POLICY IF EXISTS "Admins can view content reports" ON public.content_reports;
CREATE POLICY "Admins can view content reports"
  ON public.content_reports FOR SELECT
  USING (public.is_app_admin());

DROP POLICY IF EXISTS "Admins can update content reports" ON public.content_reports;
CREATE POLICY "Admins can update content reports"
  ON public.content_reports FOR UPDATE
  USING (public.is_app_admin())
  WITH CHECK (public.is_app_admin());

-- ----------------------------------------------------------------------------
-- 3. Search & list all live poems for Editor's Desk moderation
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_list_poems(
  p_search text DEFAULT NULL,
  p_limit integer DEFAULT 40
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_q text := NULLIF(trim(COALESCE(p_search, '')), '');
  v_rows jsonb;
BEGIN
  IF NOT public.is_app_admin() THEN
    RAISE EXCEPTION 'editor access required' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  INTO v_rows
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
      f.seed_words,
      f.daad_count,
      f.created_at,
      f.is_gumnaam,
      f.is_featured
    FROM public.safe_poems_feed f
    WHERE v_q IS NULL
       OR f.hinglish_text ILIKE '%' || v_q || '%'
       OR COALESCE(f.takhallus, '') ILIKE '%' || v_q || '%'
       OR COALESCE(f.mood_tag, '') ILIKE '%' || v_q || '%'
       OR COALESCE(array_to_string(f.seed_words, ' '), '') ILIKE '%' || v_q || '%'
    ORDER BY f.is_featured DESC, f.priority DESC, f.created_at DESC
    LIMIT LEAST(GREATEST(p_limit, 1), 100)
  ) t;

  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_poems(text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_list_poems(text, integer) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. Delete any poem cleanly from Editor's Desk
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_delete_poem(p_poem_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.is_app_admin() THEN
    RAISE EXCEPTION 'editor access required' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.poems WHERE id = p_poem_id;
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_delete_poem(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_delete_poem(uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. Content reports moderation RPCs
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_list_reports()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rows jsonb;
BEGIN
  IF NOT public.is_app_admin() THEN
    RAISE EXCEPTION 'editor access required' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb)
  INTO v_rows
  FROM (
    SELECT
      r.id,
      r.target_type AS "targetType",
      r.target_id AS "targetId",
      r.reason,
      r.status,
      r.created_at AS "createdAt",
      CASE
        WHEN r.target_type = 'poem' THEN (SELECT left(p.hinglish_text, 160) FROM public.poems p WHERE p.id = r.target_id)
        WHEN r.target_type = 'comment' THEN (SELECT left(c.comment_text, 160) FROM public.comments c WHERE c.id = r.target_id)
        ELSE NULL
      END AS preview
    FROM public.content_reports r
    ORDER BY
      CASE r.status WHEN 'pending' THEN 0 WHEN 'reviewed' THEN 1 ELSE 2 END,
      r.created_at DESC
    LIMIT 50
  ) t;

  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_reports() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_list_reports() TO authenticated;

CREATE OR REPLACE FUNCTION public.admin_resolve_report(
  p_report_id uuid,
  p_status text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_report RECORD;
BEGIN
  IF NOT public.is_app_admin() THEN
    RAISE EXCEPTION 'editor access required' USING ERRCODE = '42501';
  END IF;

  IF p_status NOT IN ('pending', 'reviewed', 'removed') THEN
    RAISE EXCEPTION 'invalid report status';
  END IF;

  SELECT * INTO v_report FROM public.content_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF p_status = 'removed' THEN
    IF v_report.target_type = 'poem' THEN
      DELETE FROM public.poems WHERE id = v_report.target_id;
    ELSIF v_report.target_type = 'comment' THEN
      DELETE FROM public.comments WHERE id = v_report.target_id;
    ELSIF v_report.target_type = 'khat' THEN
      DELETE FROM public.secret_khats WHERE id = v_report.target_id;
    END IF;
  END IF;

  UPDATE public.content_reports
     SET status = p_status
   WHERE id = p_report_id;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_resolve_report(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_resolve_report(uuid, text) TO authenticated;
