-- ============================================================================
-- EK KHWAAB — PRODUCTION NEON POSTGRES SCHEMA (Postgres 18 + Neon Auth)
-- Safe and idempotent to run repeatedly on Neon.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- ----------------------------------------------------------------------------
-- 1. Cryptographic Shayar ID Generator
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.generate_crypto_shayar_uid()
RETURNS TEXT
LANGUAGE sql
SET search_path = public, pg_temp
AS $$
  SELECT '#EK-' || upper(encode(gen_random_bytes(3), 'hex'));
$$;

-- ----------------------------------------------------------------------------
-- 2. Split-Identity Vault & Public Pen-Name Directory
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.private_user_vault (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_user_id uuid NOT NULL UNIQUE,
  real_full_name text NOT NULL DEFAULT 'Anonymous Poet',
  email text NOT NULL,
  phone_number text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.public_shayars (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_user_id uuid UNIQUE,
  shayar_uid text NOT NULL UNIQUE,
  takhallus text NOT NULL,
  takhallus_meaning text,
  vibe_category text,
  avatar_color text DEFAULT 'royal',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT check_takhallus_len CHECK (char_length(takhallus) BETWEEN 2 AND 40),
  CONSTRAINT check_meaning_len CHECK (char_length(COALESCE(takhallus_meaning, '')) <= 150)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_public_shayars_takhallus_lower
  ON public.public_shayars (lower(takhallus));

CREATE INDEX IF NOT EXISTS idx_public_shayars_created
  ON public.public_shayars (created_at DESC);

-- ----------------------------------------------------------------------------
-- 3. Poems & Narrow Daad Counter Table
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.poems (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shayar_uid text NOT NULL REFERENCES public.public_shayars(shayar_uid) ON DELETE CASCADE,
  hinglish_text text NOT NULL CHECK (char_length(hinglish_text) BETWEEN 1 AND 8000),
  hindi_text text NOT NULL DEFAULT '' CHECK (char_length(COALESCE(hindi_text, '')) <= 8000),
  urdu_text text NOT NULL DEFAULT '' CHECK (char_length(COALESCE(urdu_text, '')) <= 8000),
  english_translation text CHECK (char_length(COALESCE(english_translation, '')) <= 8000),
  mood_tag text NOT NULL DEFAULT 'Unspoken Love' CHECK (char_length(mood_tag) <= 50),
  format_type text NOT NULL DEFAULT 'Sher' CHECK (char_length(format_type) <= 40),
  seed_words text[],
  is_gumnaam boolean NOT NULL DEFAULT false,
  daad_count integer NOT NULL DEFAULT 0 CHECK (daad_count >= 0),
  is_featured boolean NOT NULL DEFAULT false,
  priority integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.poem_stats (
  poem_id uuid PRIMARY KEY REFERENCES public.poems(id) ON DELETE CASCADE,
  daad_count integer NOT NULL DEFAULT 0 CHECK (daad_count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.update_poem_daad_count()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.poem_stats (poem_id, daad_count, updated_at)
    VALUES (NEW.poem_id, 1, now())
    ON CONFLICT (poem_id) DO UPDATE
      SET daad_count = public.poem_stats.daad_count + 1,
          updated_at = now();
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.poem_stats
       SET daad_count = GREATEST(0, daad_count - 1),
           updated_at = now()
     WHERE poem_id = OLD.poem_id;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Likes, Bookmarks & Hashiya Comments
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.poem_likes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  poem_id uuid NOT NULL REFERENCES public.poems(id) ON DELETE CASCADE,
  shayar_uid text NOT NULL REFERENCES public.public_shayars(shayar_uid) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_poem_likes_poem_shayar UNIQUE (poem_id, shayar_uid)
);

DROP TRIGGER IF EXISTS trigger_sync_poem_daad ON public.poem_likes;
CREATE TRIGGER trigger_sync_poem_daad
  AFTER INSERT OR DELETE ON public.poem_likes
  FOR EACH ROW EXECUTE FUNCTION public.update_poem_daad_count();

CREATE TABLE IF NOT EXISTS public.bookmarks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  poem_id uuid NOT NULL REFERENCES public.poems(id) ON DELETE CASCADE,
  shayar_uid text NOT NULL REFERENCES public.public_shayars(shayar_uid) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_bookmarks_poem_shayar UNIQUE (poem_id, shayar_uid)
);

CREATE TABLE IF NOT EXISTS public.comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  poem_id uuid NOT NULL REFERENCES public.poems(id) ON DELETE CASCADE,
  shayar_uid text NOT NULL REFERENCES public.public_shayars(shayar_uid) ON DELETE CASCADE,
  comment_text text NOT NULL CHECK (char_length(comment_text) BETWEEN 1 AND 600),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- 5. Moderation Reports, Secret Khats & Hum-Nawa Room Sessions
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.content_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_uid text REFERENCES public.public_shayars(shayar_uid) ON DELETE SET NULL,
  target_type text NOT NULL CHECK (target_type IN ('poem', 'comment', 'khat')),
  target_id uuid NOT NULL,
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 500),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'reviewed', 'removed')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.secret_khats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_uid text NOT NULL REFERENCES public.public_shayars(shayar_uid) ON DELETE CASCADE,
  recipient_identifier text NOT NULL DEFAULT '[REDACTED]',
  recipient_token_hash text,
  poem_content text NOT NULL CHECK (char_length(poem_content) BETWEEN 1 AND 3000),
  clue_one text NOT NULL CHECK (char_length(clue_one) <= 250),
  clue_two text NOT NULL CHECK (char_length(clue_two) <= 250),
  secret_answer text NOT NULL DEFAULT '[HASHED]',
  secret_answer_hash text,
  wax_seal_color text NOT NULL DEFAULT 'crimson' CHECK (wax_seal_color IN ('crimson', 'royal')),
  is_unlocked boolean NOT NULL DEFAULT false,
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '90 days'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.room_sessions (
  room_code text NOT NULL CHECK (room_code ~ '^[2-9A-HJKMNP-Z]{6}$'),
  user_uid text NOT NULL,
  role text NOT NULL CHECK (role IN ('host', 'guest')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_code, user_uid)
);

CREATE TABLE IF NOT EXISTS public.app_admins (
  auth_user_id uuid PRIMARY KEY,
  email text,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- 6. High-Concurrency Indexes
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_poems_priority
  ON public.poems (is_featured DESC, priority DESC, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_poems_feed_cursor
  ON public.poems (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_poems_mood_cursor
  ON public.poems (mood_tag, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_poems_shayar_created
  ON public.poems (shayar_uid, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_comments_poem_created
  ON public.comments (poem_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_poem_likes_shayar
  ON public.poem_likes (shayar_uid, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_bookmarks_shayar
  ON public.bookmarks (shayar_uid, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_room_sessions_seen
  ON public.room_sessions (last_seen DESC);

CREATE INDEX IF NOT EXISTS idx_poems_hinglish_trgm
  ON public.poems USING gin (
    (hinglish_text || ' ' || COALESCE(english_translation, '')) gin_trgm_ops
  );

-- ----------------------------------------------------------------------------
-- 7. Safe Read Views (Never leak Gumnaam author or auth_user_id)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.public_shayar_directory AS
  SELECT shayar_uid, takhallus, takhallus_meaning, vibe_category, created_at
  FROM public.public_shayars;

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
  p.is_featured,
  p.priority
FROM public.poems p
LEFT JOIN public.public_shayars s ON s.shayar_uid = p.shayar_uid
LEFT JOIN public.poem_stats st ON st.poem_id = p.id;

-- ----------------------------------------------------------------------------
-- 8. Row-Level Security & Least-Privilege Data API Grants
-- ----------------------------------------------------------------------------
ALTER TABLE public.private_user_vault ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.public_shayars ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.poems ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.poem_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.poem_likes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bookmarks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.secret_khats ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.room_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_admins ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "vault_owner_only" ON public.private_user_vault;
CREATE POLICY "vault_owner_only" ON public.private_user_vault
  FOR ALL TO authenticated
  USING (auth_user_id = auth.uid())
  WITH CHECK (auth_user_id = auth.uid());

DROP POLICY IF EXISTS "shayar_owner_select" ON public.public_shayars;
CREATE POLICY "shayar_owner_select" ON public.public_shayars
  FOR SELECT TO authenticated
  USING (auth_user_id = auth.uid());

DROP POLICY IF EXISTS "poem_stats_public_read" ON public.poem_stats;
CREATE POLICY "poem_stats_public_read" ON public.poem_stats
  FOR SELECT TO authenticated, anonymous USING (true);

GRANT USAGE ON SCHEMA public TO authenticated, anonymous;
GRANT SELECT ON public.safe_poems_feed, public.public_shayar_directory, public.poem_stats TO authenticated, anonymous;
