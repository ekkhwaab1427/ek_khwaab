-- ============================================================================
-- EK KHWAAB — CONSOLIDATED PRODUCTION MIGRATION & ADMIN BOOTSTRAP SCRIPT
-- Generated from supabase/migrations/* (safe & idempotent in Supabase SQL Editor)
--
-- STEP 1: In Supabase Dashboard -> Authentication -> Users -> Add user:
--         Create the editor account (email: dikshanti@ekkhwaab.com) with
--         "Auto Confirm User" CHECKED.
-- STEP 2: Open Supabase Dashboard -> SQL Editor, paste this entire file, and Run.
-- ============================================================================


-- >>>> BEGIN supabase/migrations/20261105000000_security_hardening.sql <<<<
-- =====================================================================
-- EK KHAWAAB: MASTER SECURITY REMEDIATION MIGRATION
-- Migration: 20261105000000_security_hardening.sql
-- Fixes: DB-01 to DB-08, RT-01, RT-02, RT-04, RT-07, RT-08, AS-03, PC-03, PC-04, PC-07, RL-06
-- =====================================================================

-- Enable pgcrypto for secure hashing and cryptographic IDs
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. FIX DB-05 & RL-06: Fix FK circular dependency & use cryptographic Shayar IDs
ALTER TABLE public.public_shayars 
  DROP CONSTRAINT IF EXISTS public_shayars_auth_user_id_fkey,
  ADD CONSTRAINT public_shayars_auth_user_id_fkey 
    FOREIGN KEY (auth_user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

CREATE OR REPLACE FUNCTION public.generate_crypto_shayar_uid()
RETURNS TEXT
LANGUAGE sql
SET search_path = public, pg_temp
AS $$
  SELECT 'EK-' || upper(encode(gen_random_bytes(4), 'hex'));
$$;

-- Auto-provision vault & public profile via trigger on auth.users (Fixes DB-05)
CREATE OR REPLACE FUNCTION public.handle_new_authenticated_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid TEXT;
  v_takhallus TEXT;
BEGIN
  v_uid := COALESCE(NEW.raw_user_meta_data->>'shayar_uid', public.generate_crypto_shayar_uid());
  v_takhallus := COALESCE(NEW.raw_user_meta_data->>'takhallus', 'Musafir_' || substr(md5(NEW.id::text), 1, 6));

  INSERT INTO public.private_user_vault (auth_user_id, real_full_name, email)
  VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data->>'full_name', 'Anonymous Poet'),
    NEW.email
  ) ON CONFLICT (auth_user_id) DO NOTHING;

  INSERT INTO public.public_shayars (auth_user_id, shayar_uid, takhallus, takhallus_meaning, vibe_category)
  VALUES (
    NEW.id,
    v_uid,
    v_takhallus,
    COALESCE(NEW.raw_user_meta_data->>'takhallus_meaning', ''),
    COALESCE(NEW.raw_user_meta_data->>'vibe_category', 'Late Night')
  ) ON CONFLICT (auth_user_id) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_authenticated_user();

-- 2. FIX DB-06: Add strict length CHECK constraints on all user text inputs
ALTER TABLE public.public_shayars
  DROP CONSTRAINT IF EXISTS check_takhallus_len,
  ADD CONSTRAINT check_takhallus_len CHECK (char_length(takhallus) BETWEEN 2 AND 40),
  DROP CONSTRAINT IF EXISTS check_meaning_len,
  ADD CONSTRAINT check_meaning_len CHECK (char_length(COALESCE(takhallus_meaning, '')) <= 150);

ALTER TABLE public.poems
  DROP CONSTRAINT IF EXISTS check_hinglish_len,
  ADD CONSTRAINT check_hinglish_len CHECK (char_length(hinglish_text) BETWEEN 1 AND 4000),
  DROP CONSTRAINT IF EXISTS check_hindi_len,
  ADD CONSTRAINT check_hindi_len CHECK (char_length(COALESCE(hindi_text, '')) <= 4000),
  DROP CONSTRAINT IF EXISTS check_urdu_len,
  ADD CONSTRAINT check_urdu_len CHECK (char_length(COALESCE(urdu_text, '')) <= 4000),
  DROP CONSTRAINT IF EXISTS check_mood_len,
  ADD CONSTRAINT check_mood_len CHECK (char_length(mood_tag) <= 50);

ALTER TABLE public.comments
  DROP CONSTRAINT IF EXISTS check_comment_len,
  ADD CONSTRAINT check_comment_len CHECK (char_length(comment_text) BETWEEN 1 AND 600);

-- 3. FIX RT-01, RT-02, DB-01, PC-01, PC-03: Lock down secret_khats completely
ALTER TABLE public.secret_khats
  ADD COLUMN IF NOT EXISTS secret_answer_hash TEXT,
  ADD COLUMN IF NOT EXISTS recipient_token_hash TEXT,
  ADD COLUMN IF NOT EXISTS failed_attempts INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '90 days');

ALTER TABLE public.secret_khats
  DROP CONSTRAINT IF EXISTS check_khat_poem_len,
  ADD CONSTRAINT check_khat_poem_len CHECK (char_length(poem_content) BETWEEN 1 AND 3000),
  DROP CONSTRAINT IF EXISTS check_clue1_len,
  ADD CONSTRAINT check_clue1_len CHECK (char_length(clue_one) <= 250),
  DROP CONSTRAINT IF EXISTS check_clue2_len,
  ADD CONSTRAINT check_clue2_len CHECK (char_length(clue_two) <= 250);

-- Drop broken public policies on secret_khats
DROP POLICY IF EXISTS "Secret khats can be viewed by anyone with letter id" ON public.secret_khats;
DROP POLICY IF EXISTS "Letter recipient can unlock khat" ON public.secret_khats;
DROP POLICY IF EXISTS "Senders can view own sent khats" ON public.secret_khats;
DROP POLICY IF EXISTS "Senders can delete own sent khats" ON public.secret_khats;

-- Only sender can view/delete their own sent khats directly; nobody else can SELECT/UPDATE table directly
CREATE POLICY "Senders can view own sent khats"
  ON public.secret_khats FOR SELECT
  USING (sender_uid IN (SELECT shayar_uid FROM public.public_shayars WHERE auth_user_id = auth.uid()));

CREATE POLICY "Senders can delete own sent khats"
  ON public.secret_khats FOR DELETE
  USING (sender_uid IN (SELECT shayar_uid FROM public.public_shayars WHERE auth_user_id = auth.uid()));

-- RPC 1: Create Secret Khat (Hashes answer & recipient identifier server-side)
CREATE OR REPLACE FUNCTION public.create_secret_khat_rpc(
  p_recipient_identifier TEXT,
  p_poem_content TEXT,
  p_clue_one TEXT,
  p_clue_two TEXT,
  p_secret_answer TEXT,
  p_wax_seal_color TEXT DEFAULT 'crimson'
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sender_uid TEXT;
  v_khat_id UUID;
BEGIN
  SELECT shayar_uid INTO v_sender_uid FROM public.public_shayars WHERE auth_user_id = auth.uid();
  IF v_sender_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required to send a secret letter';
  END IF;

  IF char_length(trim(p_secret_answer)) < 1 OR char_length(p_secret_answer) > 100 THEN
    RAISE EXCEPTION 'Invalid secret answer length';
  END IF;

  INSERT INTO public.secret_khats (
    sender_uid,
    recipient_identifier,
    recipient_token_hash,
    poem_content,
    clue_one,
    clue_two,
    secret_answer,
    secret_answer_hash,
    wax_seal_color
  ) VALUES (
    v_sender_uid,
    '[REDACTED]', -- Never store plaintext third-party PII (Fixes PC-03)
    encode(digest(lower(trim(p_recipient_identifier)), 'sha256'), 'hex'),
    p_poem_content,
    p_clue_one,
    p_clue_two,
    '[HASHED]', -- Never store plaintext answer (Fixes RT-01)
    crypt(lower(trim(p_secret_answer)), gen_salt('bf')),
    p_wax_seal_color
  ) RETURNING id INTO v_khat_id;

  RETURN v_khat_id;
END;
$$;

-- RPC 2: Fetch Sealed Khat by ID (Never exposes answer or recipient; hides sender until unlocked)
CREATE OR REPLACE FUNCTION public.get_secret_khat_by_id(p_khat_id UUID)
RETURNS TABLE (
  id UUID,
  poem_content TEXT,
  clue_one TEXT,
  clue_two TEXT,
  wax_seal_color TEXT,
  is_unlocked BOOLEAN,
  sender_uid TEXT,
  sender_takhallus TEXT,
  created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  SELECT 
    k.id,
    k.poem_content,
    k.clue_one,
    k.clue_two,
    k.wax_seal_color,
    k.is_unlocked,
    CASE WHEN k.is_unlocked THEN k.sender_uid ELSE NULL END AS sender_uid,
    CASE WHEN k.is_unlocked THEN s.takhallus ELSE NULL END AS sender_takhallus,
    k.created_at
  FROM public.secret_khats k
  LEFT JOIN public.public_shayars s ON s.shayar_uid = k.sender_uid
  WHERE k.id = p_khat_id AND k.expires_at > NOW();
END;
$$;

-- RPC 3: Server-Side Riddle Verification & Unlock with Brute-Force Protection (Fixes RT-02, AS-01)
CREATE OR REPLACE FUNCTION public.unlock_secret_khat_rpc(p_khat_id UUID, p_guess TEXT)
RETURNS TABLE (
  unlocked BOOLEAN,
  sender_uid TEXT,
  sender_takhallus TEXT,
  remaining_attempts INT,
  error_message TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_khat RECORD;
  v_takhallus TEXT;
BEGIN
  SELECT * INTO v_khat FROM public.secret_khats WHERE id = p_khat_id AND expires_at > NOW() FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::TEXT, NULL::TEXT, 0, 'Letter not found or expired'::TEXT;
    RETURN;
  END IF;

  IF v_khat.locked_until IS NOT NULL AND v_khat.locked_until > NOW() THEN
    RETURN QUERY SELECT false, NULL::TEXT, NULL::TEXT, 0, 'Too many failed guesses. Try again in 15 minutes.'::TEXT;
    RETURN;
  END IF;

  IF v_khat.is_unlocked THEN
    SELECT takhallus INTO v_takhallus FROM public.public_shayars WHERE shayar_uid = v_khat.sender_uid;
    RETURN QUERY SELECT true, v_khat.sender_uid, v_takhallus, 5, NULL::TEXT;
    RETURN;
  END IF;

  IF v_khat.secret_answer_hash IS NOT NULL AND v_khat.secret_answer_hash = crypt(lower(trim(p_guess)), v_khat.secret_answer_hash) THEN
    UPDATE public.secret_khats SET is_unlocked = true, failed_attempts = 0 WHERE id = p_khat_id;
    SELECT takhallus INTO v_takhallus FROM public.public_shayars WHERE shayar_uid = v_khat.sender_uid;
    RETURN QUERY SELECT true, v_khat.sender_uid, v_takhallus, 5, NULL::TEXT;
  ELSE
    UPDATE public.secret_khats 
    SET 
      failed_attempts = failed_attempts + 1,
      locked_until = CASE WHEN failed_attempts + 1 >= 5 THEN NOW() + INTERVAL '15 minutes' ELSE NULL END
    WHERE id = p_khat_id;

    RETURN QUERY SELECT false, NULL::TEXT, NULL::TEXT, GREATEST(0, 5 - (v_khat.failed_attempts + 1)), 'Incorrect riddle answer'::TEXT;
  END IF;
END;
$$;

-- 4. FIX RT-04, RT-07, DB-02, PC-07: Hide auth_user_id and enforce server-side Gumnaam masking
DROP POLICY IF EXISTS "Public shayars are viewable by everyone" ON public.public_shayars;
DROP POLICY IF EXISTS "Owners can read own shayar row" ON public.public_shayars;

-- Only authenticated owner can read their raw public_shayars row (which has auth_user_id)
CREATE POLICY "Owners can read own shayar row"
  ON public.public_shayars FOR SELECT
  USING (auth.uid() = auth_user_id);

-- Public directory view without auth_user_id
CREATE OR REPLACE VIEW public.public_shayar_directory AS
  SELECT shayar_uid, takhallus, takhallus_meaning, vibe_category, created_at
  FROM public.public_shayars;

GRANT SELECT ON public.public_shayar_directory TO anon, authenticated;

-- Server-masked Poems View so is_gumnaam NEVER leaks takhallus or shayar_uid in HTTP responses
CREATE OR REPLACE VIEW public.safe_poems_feed AS
  SELECT
    p.id,
    CASE WHEN p.is_gumnaam THEN 'EK-GUMNAAM' ELSE p.shayar_uid END AS shayar_uid,
    CASE WHEN p.is_gumnaam THEN 'Gumnaam_Shayar' ELSE COALESCE(s.takhallus, 'Gumnaam_Shayar') END AS takhallus,
    p.hinglish_text,
    p.hindi_text,
    p.urdu_text,
    p.english_translation,
    p.mood_tag,
    p.format_type,
    p.seed_words,
    p.is_gumnaam,
    p.daad_count,
    p.created_at,
    (auth.uid() IS NOT NULL AND p.shayar_uid IN (SELECT shayar_uid FROM public.public_shayars WHERE auth_user_id = auth.uid())) AS is_owner
  FROM public.poems p
  LEFT JOIN public.public_shayars s ON s.shayar_uid = p.shayar_uid;

GRANT SELECT ON public.safe_poems_feed TO anon, authenticated;

-- 5. FIX AS-03, DB-03, DB-07, RT-08: Fix WITH CHECK, Poems UPDATE, Likes/Bookmarks & DELETE policies
DROP POLICY IF EXISTS "Users can manage own private vault" ON public.private_user_vault;
DROP POLICY IF EXISTS "Users can select own vault" ON public.private_user_vault;
DROP POLICY IF EXISTS "Users can insert own vault" ON public.private_user_vault;
DROP POLICY IF EXISTS "Users can update own vault" ON public.private_user_vault;

CREATE POLICY "Users can select own vault" ON public.private_user_vault FOR SELECT USING (auth.uid() = auth_user_id);
CREATE POLICY "Users can insert own vault" ON public.private_user_vault FOR INSERT WITH CHECK (auth.uid() = auth_user_id);
CREATE POLICY "Users can update own vault" ON public.private_user_vault FOR UPDATE USING (auth.uid() = auth_user_id) WITH CHECK (auth.uid() = auth_user_id);

DROP POLICY IF EXISTS "Users can update own public shayar profile" ON public.public_shayars;
CREATE POLICY "Users can update own public shayar profile"
  ON public.public_shayars FOR UPDATE
  USING (auth.uid() = auth_user_id)
  WITH CHECK (auth.uid() = auth_user_id);

-- Fix DB-03: Allow poem owners to update their own poems (e.g., saving translations)
DROP POLICY IF EXISTS "Owners can update own poems" ON public.poems;
CREATE POLICY "Owners can update own poems"
  ON public.poems FOR UPDATE
  USING (shayar_uid IN (SELECT shayar_uid FROM public.public_shayars WHERE auth_user_id = auth.uid()))
  WITH CHECK (shayar_uid IN (SELECT shayar_uid FROM public.public_shayars WHERE auth_user_id = auth.uid()));

-- Fix RT-08: Forbid UPDATE on poem_likes and bookmarks; enforce explicit INSERT/DELETE WITH CHECK
DROP POLICY IF EXISTS "Users can manage own likes" ON public.poem_likes;
DROP POLICY IF EXISTS "Public read likes" ON public.poem_likes;
DROP POLICY IF EXISTS "Users can insert own likes" ON public.poem_likes;
DROP POLICY IF EXISTS "Users can delete own likes" ON public.poem_likes;

CREATE POLICY "Public read likes" ON public.poem_likes FOR SELECT USING (true);
CREATE POLICY "Users can insert own likes" ON public.poem_likes FOR INSERT
  WITH CHECK (shayar_uid IN (SELECT shayar_uid FROM public.public_shayars WHERE auth_user_id = auth.uid()));
CREATE POLICY "Users can delete own likes" ON public.poem_likes FOR DELETE
  USING (shayar_uid IN (SELECT shayar_uid FROM public.public_shayars WHERE auth_user_id = auth.uid()));

DROP POLICY IF EXISTS "Users can manage own bookmarks" ON public.bookmarks;
DROP POLICY IF EXISTS "Users can read own bookmarks" ON public.bookmarks;
DROP POLICY IF EXISTS "Users can insert own bookmarks" ON public.bookmarks;
DROP POLICY IF EXISTS "Users can delete own bookmarks" ON public.bookmarks;

CREATE POLICY "Users can read own bookmarks" ON public.bookmarks FOR SELECT
  USING (shayar_uid IN (SELECT shayar_uid FROM public.public_shayars WHERE auth_user_id = auth.uid()));
CREATE POLICY "Users can insert own bookmarks" ON public.bookmarks FOR INSERT
  WITH CHECK (shayar_uid IN (SELECT shayar_uid FROM public.public_shayars WHERE auth_user_id = auth.uid()));
CREATE POLICY "Users can delete own bookmarks" ON public.bookmarks FOR DELETE
  USING (shayar_uid IN (SELECT shayar_uid FROM public.public_shayars WHERE auth_user_id = auth.uid()));

-- Fix DB-07: Allow users to delete their own comments
DROP POLICY IF EXISTS "Users can delete own comments" ON public.comments;
CREATE POLICY "Users can delete own comments" ON public.comments FOR DELETE
  USING (shayar_uid IN (SELECT shayar_uid FROM public.public_shayars WHERE auth_user_id = auth.uid()));

-- Fix DB-04: Harden update_poem_daad_count trigger with explicit search_path
CREATE OR REPLACE FUNCTION public.update_poem_daad_count()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.poems SET daad_count = daad_count + 1 WHERE id = NEW.poem_id;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.poems SET daad_count = GREATEST(0, daad_count - 1) WHERE id = OLD.poem_id;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

-- 6. FIX RL-03 & PC-04: Content Reports Table, Rate Limits Table & Account Erasure RPC
CREATE TABLE IF NOT EXISTS public.content_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_uid TEXT REFERENCES public.public_shayars(shayar_uid) ON DELETE SET NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('poem', 'comment', 'khat')),
  target_id UUID NOT NULL,
  reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 500),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'reviewed', 'removed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.content_reports ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Authenticated users can submit reports" ON public.content_reports;
CREATE POLICY "Authenticated users can submit reports"
  ON public.content_reports FOR INSERT
  WITH CHECK (auth.role() = 'authenticated');

-- Full Account Erasure RPC (Fixes PC-04)
CREATE OR REPLACE FUNCTION public.delete_my_account_rpc()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  DELETE FROM public.private_user_vault WHERE auth_user_id = auth.uid();
  DELETE FROM public.public_shayars WHERE auth_user_id = auth.uid();
  RETURN true;
END;
$$;
-- >>>> END supabase/migrations/20261105000000_security_hardening.sql <<<<

-- >>>> BEGIN supabase/migrations/20261110000000_fix_auth_triggers_and_rls.sql <<<<
-- =====================================================================
-- EK KHAWAAB: AUTH TRIGGER & USER VAULT REPAIR MIGRATION
-- Migration: 20261110000000_fix_auth_triggers_and_rls.sql
-- Fixes: User IDs not saving, confirmation redirects, auto-provisioning
-- =====================================================================

-- 1. Enable pgcrypto for secure hashing and cryptographic IDs
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- 2. Cryptographic Shayar ID generator
CREATE OR REPLACE FUNCTION public.generate_crypto_shayar_uid()
RETURNS TEXT
LANGUAGE sql
SET search_path = public, pg_temp
AS $$
  SELECT 'EK-' || upper(encode(gen_random_bytes(4), 'hex'));
$$;

-- 3. Automatic User Provisioning Trigger on auth.users
-- This runs with SECURITY DEFINER when any user signs up (even if unconfirmed)
CREATE OR REPLACE FUNCTION public.handle_new_authenticated_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid TEXT;
  v_takhallus TEXT;
  v_full_name TEXT;
  v_meaning TEXT;
  v_vibe TEXT;
BEGIN
  v_uid := COALESCE(NEW.raw_user_meta_data->>'shayar_uid', public.generate_crypto_shayar_uid());
  v_takhallus := COALESCE(NEW.raw_user_meta_data->>'takhallus', 'Musafir_' || substr(md5(NEW.id::text), 1, 6));
  v_full_name := COALESCE(NEW.raw_user_meta_data->>'full_name', 'Anonymous Poet');
  v_meaning := COALESCE(NEW.raw_user_meta_data->>'takhallus_meaning', '');
  v_vibe := COALESCE(NEW.raw_user_meta_data->>'vibe_category', 'Late Night Solitude');

  -- Ensure shayar_uid starts with # for consistency if not present
  IF NOT v_uid LIKE '#%' THEN
    v_uid := '#' || v_uid;
  END IF;

  -- 3a. Insert into private_user_vault
  INSERT INTO public.private_user_vault (auth_user_id, real_full_name, email)
  VALUES (
    NEW.id,
    v_full_name,
    NEW.email
  )
  ON CONFLICT (auth_user_id) DO UPDATE
    SET email = EXCLUDED.email,
        real_full_name = COALESCE(EXCLUDED.real_full_name, private_user_vault.real_full_name);

  -- 3b. Insert into public_shayars
  INSERT INTO public.public_shayars (auth_user_id, shayar_uid, takhallus, takhallus_meaning, vibe_category)
  VALUES (
    NEW.id,
    v_uid,
    v_takhallus,
    v_meaning,
    v_vibe
  )
  ON CONFLICT (auth_user_id) DO UPDATE
    SET takhallus = COALESCE(EXCLUDED.takhallus, public_shayars.takhallus),
        takhallus_meaning = COALESCE(EXCLUDED.takhallus_meaning, public_shayars.takhallus_meaning),
        vibe_category = COALESCE(EXCLUDED.vibe_category, public_shayars.vibe_category);

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- Never abort auth.users creation if profile provision has an edge collision
  RAISE WARNING 'handle_new_authenticated_user encountered error: %', SQLERRM;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_authenticated_user();

-- 4. Self-Healing RPC callable by authenticated users to ensure their profile exists
CREATE OR REPLACE FUNCTION public.sync_current_user_profile(
  p_takhallus TEXT DEFAULT NULL,
  p_shayar_uid TEXT DEFAULT NULL,
  p_full_name TEXT DEFAULT NULL
)
RETURNS TABLE (
  shayar_uid TEXT,
  takhallus TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id UUID;
  v_email TEXT;
  v_uid TEXT;
  v_tak TEXT;
  v_fn TEXT;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required to sync profile';
  END IF;

  SELECT email INTO v_email FROM auth.users WHERE id = v_user_id;

  -- Read existing or fallback
  SELECT s.shayar_uid, s.takhallus INTO v_uid, v_tak
  FROM public.public_shayars s WHERE s.auth_user_id = v_user_id;

  IF v_uid IS NULL THEN
    v_uid := COALESCE(p_shayar_uid, public.generate_crypto_shayar_uid());
    IF NOT v_uid LIKE '#%' THEN
      v_uid := '#' || v_uid;
    END IF;
    v_tak := COALESCE(p_takhallus, 'Musafir_' || substr(md5(v_user_id::text), 1, 6));
    v_fn := COALESCE(p_full_name, 'Anonymous Poet');

    INSERT INTO public.private_user_vault (auth_user_id, real_full_name, email)
    VALUES (v_user_id, v_fn, v_email)
    ON CONFLICT (auth_user_id) DO NOTHING;

    INSERT INTO public.public_shayars (auth_user_id, shayar_uid, takhallus)
    VALUES (v_user_id, v_uid, v_tak)
    ON CONFLICT (auth_user_id) DO NOTHING;
  END IF;

  RETURN QUERY SELECT v_uid, v_tak;
END;
$$;

GRANT EXECUTE ON FUNCTION public.sync_current_user_profile(TEXT, TEXT, TEXT) TO authenticated;

-- 5. Row Level Security Policies on private_user_vault and public_shayars
ALTER TABLE public.private_user_vault ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.public_shayars ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can select own vault" ON public.private_user_vault;
DROP POLICY IF EXISTS "Users can insert own vault" ON public.private_user_vault;
DROP POLICY IF EXISTS "Users can update own vault" ON public.private_user_vault;

CREATE POLICY "Users can select own vault" ON public.private_user_vault FOR SELECT USING (auth.uid() = auth_user_id);
CREATE POLICY "Users can insert own vault" ON public.private_user_vault FOR INSERT WITH CHECK (auth.uid() = auth_user_id);
CREATE POLICY "Users can update own vault" ON public.private_user_vault FOR UPDATE USING (auth.uid() = auth_user_id) WITH CHECK (auth.uid() = auth_user_id);

DROP POLICY IF EXISTS "Public shayar profiles are publicly readable" ON public.public_shayars;
DROP POLICY IF EXISTS "Public shayars are viewable by everyone" ON public.public_shayars;
DROP POLICY IF EXISTS "Owners can read own shayar row" ON public.public_shayars;
DROP POLICY IF EXISTS "Users can insert their own public shayar profile" ON public.public_shayars;
DROP POLICY IF EXISTS "Users can update own public shayar profile" ON public.public_shayars;

-- Anyone can see public shayar profiles (pen name, UID, vibe, bio)
CREATE POLICY "Public shayar profiles are publicly readable"
  ON public.public_shayars FOR SELECT
  USING (true);

-- Authenticated users can insert their own public shayar record
CREATE POLICY "Users can insert their own public shayar profile"
  ON public.public_shayars FOR INSERT
  WITH CHECK (auth.uid() = auth_user_id);

-- Authenticated users can update their own public shayar record
CREATE POLICY "Users can update own public shayar profile"
  ON public.public_shayars FOR UPDATE
  USING (auth.uid() = auth_user_id)
  WITH CHECK (auth.uid() = auth_user_id);

-- 6. Public Directory View and Safe Poems Feed View
CREATE OR REPLACE VIEW public.public_shayar_directory AS
  SELECT shayar_uid, takhallus, takhallus_meaning, vibe_category, created_at
  FROM public.public_shayars;

GRANT SELECT ON public.public_shayar_directory TO anon, authenticated;

CREATE OR REPLACE VIEW public.safe_poems_feed AS
  SELECT
    p.id,
    CASE WHEN p.is_gumnaam THEN 'EK-GUMNAAM' ELSE p.shayar_uid END AS shayar_uid,
    CASE WHEN p.is_gumnaam THEN 'Gumnaam_Shayar' ELSE COALESCE(s.takhallus, 'Gumnaam_Shayar') END AS takhallus,
    p.hinglish_text,
    p.hindi_text,
    p.urdu_text,
    p.english_translation,
    p.mood_tag,
    p.format_type,
    p.seed_words,
    p.is_gumnaam,
    p.daad_count,
    p.created_at,
    (auth.uid() IS NOT NULL AND p.shayar_uid IN (SELECT shayar_uid FROM public.public_shayars WHERE auth_user_id = auth.uid())) AS is_owner
  FROM public.poems p
  LEFT JOIN public.public_shayars s ON s.shayar_uid = p.shayar_uid;

GRANT SELECT ON public.safe_poems_feed TO anon, authenticated;
-- >>>> END supabase/migrations/20261110000000_fix_auth_triggers_and_rls.sql <<<<

-- >>>> BEGIN supabase/migrations/2026111301_high_concurrency_tx.sql <<<<
-- ============================================================================
-- EK KHWAAB - HIGH-CONCURRENCY MIGRATION (TRANSACTIONAL HALF)
-- File: 2026111301_high_concurrency_tx.sql
--
-- Apply this file FIRST, then 2026111302_concurrent_indexes_notx.sql.
--
-- This file is safe to paste into the Supabase SQL Editor as one block: every
-- statement is transactional. It contains no CREATE INDEX CONCURRENTLY.
--
-- Deploy order note: section 9 revokes anonymous access to the base tables.
-- The client must already read `safe_poems_feed` / `get_feed_page` (it does
-- after packet 03). During a rolling deploy the worst case is that the old
-- client loses the comment author join for a few minutes; the feed still
-- renders because it reads the view.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 0. Extensions (pg_trgm is used by the optional search index)
-- ----------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ----------------------------------------------------------------------------
-- 1. Identity helper
--
-- Replaces every `shayar_uid IN (SELECT ... WHERE auth_user_id = auth.uid())`
-- with a single indexed equality. SECURITY DEFINER so the lookup is not
-- filtered by public_shayars RLS (the function is the boundary, not the table).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.current_shayar_uid()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT shayar_uid
  FROM public.public_shayars
  WHERE auth_user_id = (SELECT auth.uid());
$$;

REVOKE ALL ON FUNCTION public.current_shayar_uid() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.current_shayar_uid() TO anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. Policy rewrites
--
-- Each policy below previously re-ran a correlated subquery per candidate row.
-- The semantics are identical; the plan is not.
-- ----------------------------------------------------------------------------

-- 2.1 poems: INSERT
DROP POLICY IF EXISTS "Poets can create poems" ON public.poems;
CREATE POLICY "Poets can create poems"
  ON public.poems FOR INSERT
  WITH CHECK (shayar_uid = public.current_shayar_uid());

-- 2.2 poems: DELETE
DROP POLICY IF EXISTS "Poets can delete their own poems" ON public.poems;
CREATE POLICY "Poets can delete their own poems"
  ON public.poems FOR DELETE
  USING (shayar_uid = public.current_shayar_uid());

-- 2.3 poems: UPDATE (translations)
DROP POLICY IF EXISTS "Owners can update own poems" ON public.poems;
CREATE POLICY "Owners can update own poems"
  ON public.poems FOR UPDATE
  USING (shayar_uid = public.current_shayar_uid())
  WITH CHECK (shayar_uid = public.current_shayar_uid());

-- 2.4 poem_likes: INSERT
DROP POLICY IF EXISTS "Users can insert own likes" ON public.poem_likes;
CREATE POLICY "Users can insert own likes"
  ON public.poem_likes FOR INSERT
  WITH CHECK (shayar_uid = public.current_shayar_uid());

-- 2.5 poem_likes: DELETE
DROP POLICY IF EXISTS "Users can delete own likes" ON public.poem_likes;
CREATE POLICY "Users can delete own likes"
  ON public.poem_likes FOR DELETE
  USING (shayar_uid = public.current_shayar_uid());

-- 2.6 bookmarks: SELECT
DROP POLICY IF EXISTS "Users can read own bookmarks" ON public.bookmarks;
CREATE POLICY "Users can read own bookmarks"
  ON public.bookmarks FOR SELECT
  USING (shayar_uid = public.current_shayar_uid());

-- 2.7 bookmarks: INSERT
DROP POLICY IF EXISTS "Users can insert own bookmarks" ON public.bookmarks;
CREATE POLICY "Users can insert own bookmarks"
  ON public.bookmarks FOR INSERT
  WITH CHECK (shayar_uid = public.current_shayar_uid());

-- 2.8 bookmarks: DELETE
DROP POLICY IF EXISTS "Users can delete own bookmarks" ON public.bookmarks;
CREATE POLICY "Users can delete own bookmarks"
  ON public.bookmarks FOR DELETE
  USING (shayar_uid = public.current_shayar_uid());

-- 2.9 comments: INSERT
DROP POLICY IF EXISTS "Shayars can post comments" ON public.comments;
CREATE POLICY "Shayars can post comments"
  ON public.comments FOR INSERT
  WITH CHECK (shayar_uid = public.current_shayar_uid());

-- 2.10 comments: DELETE
DROP POLICY IF EXISTS "Users can delete own comments" ON public.comments;
CREATE POLICY "Users can delete own comments"
  ON public.comments FOR DELETE
  USING (shayar_uid = public.current_shayar_uid());

-- 2.11 secret_khats: SELECT / DELETE / INSERT
DROP POLICY IF EXISTS "Senders can view own sent khats" ON public.secret_khats;
CREATE POLICY "Senders can view own sent khats"
  ON public.secret_khats FOR SELECT
  USING (sender_uid = public.current_shayar_uid());

DROP POLICY IF EXISTS "Senders can delete own sent khats" ON public.secret_khats;
CREATE POLICY "Senders can delete own sent khats"
  ON public.secret_khats FOR DELETE
  USING (sender_uid = public.current_shayar_uid());

DROP POLICY IF EXISTS "Shayars can create secret khats" ON public.secret_khats;
CREATE POLICY "Shayars can create secret khats"
  ON public.secret_khats FOR INSERT
  WITH CHECK (sender_uid = public.current_shayar_uid());

-- ----------------------------------------------------------------------------
-- 3. Narrow counter table
--
-- `poems` rows are wide (three scripts + translation). A like previously
-- rewrote the whole row, producing a new MVCC version and TOAST churn for a
-- counter. poem_stats keeps the hot write on a 32-byte row.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.poem_stats (
  poem_id    uuid PRIMARY KEY REFERENCES public.poems(id) ON DELETE CASCADE,
  daad_count integer NOT NULL DEFAULT 0 CHECK (daad_count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.poem_stats (poem_id, daad_count)
SELECT id, COALESCE(daad_count, 0) FROM public.poems
ON CONFLICT (poem_id) DO NOTHING;

ALTER TABLE public.poem_stats ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Poem stats are publicly readable" ON public.poem_stats;
CREATE POLICY "Poem stats are publicly readable"
  ON public.poem_stats FOR SELECT USING (true);

-- 3.1 Trigger now touches the narrow row, not the poem row.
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

DROP TRIGGER IF EXISTS trigger_sync_poem_daad ON public.poem_likes;
CREATE TRIGGER trigger_sync_poem_daad
  AFTER INSERT OR DELETE ON public.poem_likes
  FOR EACH ROW EXECUTE FUNCTION public.update_poem_daad_count();

-- ----------------------------------------------------------------------------
-- 4. Feed view
--
-- Changes vs. the previous definition:
--   * ownership is a LATERAL probe evaluated once, not a per-row SubPlan
--   * daad_count comes from poem_stats when available
--   * COALESCE keeps a missing profile from turning takhallus into NULL
--
-- Do NOT add `security_barrier = true`: it would stop the planner from pushing
-- `created_at` / `mood_tag` into the view and turn keyset pagination into a
-- full materialisation. The masking lives in the SELECT list, not a WHERE.
-- ----------------------------------------------------------------------------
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
  COALESCE(me.shayar_uid IS NOT NULL AND p.shayar_uid = me.shayar_uid, false) AS is_owner
FROM public.poems p
LEFT JOIN public.public_shayars s ON s.shayar_uid = p.shayar_uid
LEFT JOIN public.poem_stats st ON st.poem_id = p.id
LEFT JOIN LATERAL (
  SELECT shayar_uid
  FROM public.public_shayars
  WHERE auth_user_id = (SELECT auth.uid())
) me ON true;

-- The view is the security boundary. Run it with owner rights so anon never
-- needs SELECT on the base tables (section 9 revokes them).
ALTER VIEW public.safe_poems_feed SET (security_invoker = false);
GRANT SELECT ON public.safe_poems_feed TO anon, authenticated;

-- The public directory is also owner-rights for the same reason.
ALTER VIEW public.public_shayar_directory SET (security_invoker = false);
GRANT SELECT ON public.public_shayar_directory TO anon, authenticated;

-- ----------------------------------------------------------------------------
-- 5. One-query feed RPC
--
-- Replaces two sequential PostgREST round trips (poems, then all comments)
-- with one call that returns at most 3 comments per poem.
--
-- SECURITY DEFINER is required: section 9 revokes `comments` from anon, and
-- the lateral below reads it to attach the newest three hashiya lines. Running
-- as the owner is safe because the function is read-only, has a pinned
-- search_path, and returns only public comment text. `auth.uid()` still reads
-- the caller's JWT, so the view's is_owner predicate stays correct.
--
-- Comment authors are read from public_shayar_directory, not public_shayars,
-- so the function needs no grant on the base profile table either.
-- ----------------------------------------------------------------------------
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
  recent_comments jsonb
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT f.*, COALESCE(c.items, '[]'::jsonb)
  FROM (
    SELECT *
    FROM public.safe_poems_feed f
    WHERE (p_mood IS NULL OR f.mood_tag = p_mood)
      AND (
        p_cursor_created_at IS NULL
        OR f.created_at < p_cursor_created_at
        OR (f.created_at = p_cursor_created_at AND f.id < p_cursor_id)
      )
    ORDER BY f.created_at DESC, f.id DESC
    LIMIT LEAST(GREATEST(p_limit, 1), 50)
  ) f
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(x ORDER BY x.created_at DESC) AS items
    FROM (
      SELECT c.id, c.comment_text, c.created_at, d.takhallus
      FROM public.comments c
      LEFT JOIN public.public_shayar_directory d ON d.shayar_uid = c.shayar_uid
      WHERE c.poem_id = f.id
      ORDER BY c.created_at DESC
      LIMIT 3
    ) x
  ) c ON true
  ORDER BY f.created_at DESC, f.id DESC;
$$;

REVOKE ALL ON FUNCTION public.get_feed_page(timestamptz, uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_feed_page(timestamptz, uuid, text, integer) TO anon, authenticated;

-- ----------------------------------------------------------------------------
-- 6. Self-profile RPCs
--
-- The client must never need SELECT on public_shayars.auth_user_id to find its
-- own row. These two functions are the only supported path.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_my_shayar_profile()
RETURNS TABLE (shayar_uid text, takhallus text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.shayar_uid, s.takhallus
  FROM public.public_shayars s
  WHERE s.auth_user_id = (SELECT auth.uid());
$$;

CREATE OR REPLACE FUNCTION public.update_my_takhallus(
  p_takhallus text,
  p_meaning text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_clean text := trim(p_takhallus);
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'authentication required' USING ERRCODE = '28000';
  END IF;
  IF char_length(v_clean) < 2 OR char_length(v_clean) > 40 THEN
    RAISE EXCEPTION 'pen name must be between 2 and 40 characters';
  END IF;

  UPDATE public.public_shayars
     SET takhallus = v_clean,
         takhallus_meaning = NULLIF(trim(COALESCE(p_meaning, '')), ''),
         updated_at = now()
   WHERE auth_user_id = v_uid;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.get_my_shayar_profile() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.update_my_takhallus(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_my_shayar_profile() TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_my_takhallus(text, text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. Publish / comment throttles
--
-- Application-level checks are advisory; these are the enforcement.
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

DROP TRIGGER IF EXISTS trigger_poem_publish_rate ON public.poems;
CREATE TRIGGER trigger_poem_publish_rate
  BEFORE INSERT ON public.poems
  FOR EACH ROW EXECUTE FUNCTION public.enforce_poem_publish_rate();

CREATE OR REPLACE FUNCTION public.enforce_comment_rate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  recent int;
BEGIN
  SELECT count(*) INTO recent
  FROM public.comments
  WHERE shayar_uid = NEW.shayar_uid
    AND created_at > now() - interval '1 hour';

  IF recent >= 20 THEN
    RAISE EXCEPTION 'Comment limit reached (20/hour).';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_comment_rate ON public.comments;
CREATE TRIGGER trigger_comment_rate
  BEFORE INSERT ON public.comments
  FOR EACH ROW EXECUTE FUNCTION public.enforce_comment_rate();

-- ----------------------------------------------------------------------------
-- 8. Statement budgets
--
-- A pathological query must not hold a PostgREST backend indefinitely. The
-- DO block keeps the migration from failing on a role the current user may
-- not be allowed to alter (e.g. a restricted SQL editor session).
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  EXECUTE 'ALTER ROLE authenticated SET statement_timeout = ''8s''';
  EXECUTE 'ALTER ROLE anon SET statement_timeout = ''5s''';
EXCEPTION
  WHEN insufficient_privilege THEN
    RAISE NOTICE 'Skipping statement_timeout: current role lacks privilege. Set it from the Supabase dashboard instead.';
END;
$$;

-- ----------------------------------------------------------------------------
-- 9. Grant lockdown (the privacy fix)
--
-- anon loses the base tables entirely. It keeps:
--   * safe_poems_feed        (masked, owner-rights view)
--   * public_shayar_directory (no auth_user_id)
--   * column-level SELECT on public_shayars public fields, which the legacy
--     comments embed still needs during a rolling deploy
--
-- authenticated keeps SELECT on poems (createPoem uses .insert().select())
-- but loses the auth_user_id column. get_my_shayar_profile() and
-- update_my_takhallus() replace every client-side read/write of that column.
-- ----------------------------------------------------------------------------
REVOKE ALL ON public.poems         FROM anon;
REVOKE ALL ON public.comments      FROM anon;
REVOKE ALL ON public.poem_likes    FROM anon;
REVOKE ALL ON public.bookmarks     FROM anon;
REVOKE ALL ON public.secret_khats  FROM anon;
REVOKE ALL ON public.public_shayars FROM anon;

GRANT SELECT (
  shayar_uid, takhallus, takhallus_meaning, vibe_category,
  avatar_color, created_at, updated_at
) ON public.public_shayars TO anon;

-- Column-level REVOKE does not subtract from a table-level grant, so the
-- table grant must go first and the public columns be granted back explicitly.
REVOKE SELECT ON public.public_shayars FROM authenticated;
GRANT SELECT (
  shayar_uid, takhallus, takhallus_meaning, vibe_category,
  avatar_color, created_at, updated_at
) ON public.public_shayars TO authenticated;

GRANT SELECT ON public.safe_poems_feed TO anon;
GRANT SELECT ON public.public_shayar_directory TO anon;

-- ----------------------------------------------------------------------------
-- 10. Acceptance probes (run manually after the migration)
-- ----------------------------------------------------------------------------
-- EXPLAIN (ANALYZE, BUFFERS)
--   SELECT * FROM public.safe_poems_feed ORDER BY created_at DESC, id DESC LIMIT 21;
--   -- expect an index scan and no per-row SubPlan
--
-- SELECT id, jsonb_array_length(recent_comments) AS n
--   FROM public.get_feed_page(NULL, NULL, NULL, 20) ORDER BY n DESC LIMIT 5;
--   -- expect n <= 3
--
-- SELECT p.id, p.daad_count, st.daad_count
--   FROM public.poems p JOIN public.poem_stats st ON st.poem_id = p.id
--  WHERE p.daad_count <> st.daad_count LIMIT 10;
--   -- expect 0 rows
-- >>>> END supabase/migrations/2026111301_high_concurrency_tx.sql <<<<

-- >>>> BEGIN supabase/migrations/2026111302_concurrent_indexes_notx.sql <<<<
-- ============================================================================
-- EK KHWAAB - HIGH-CONCURRENCY INDEXES (NON-TRANSACTIONAL HALF)
-- File: 2026111302_concurrent_indexes_notx.sql
--
-- Apply AFTER 2026111301_high_concurrency_tx.sql.
--
-- ============================ HOW TO RUN ====================================
-- `CREATE INDEX CONCURRENTLY` cannot run inside a transaction block, so the
-- Supabase SQL Editor will reject this file if it wraps the whole script.
-- Two supported ways to run it:
--
--   1. psql (recommended, one autocommit per statement):
--        psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
--          -f supabase/migrations/2026111302_concurrent_indexes_notx.sql
--
--   2. Supabase SQL Editor, ONE statement at a time:
--        select a single statement, press Run, wait for it to finish, repeat.
--        Do not press "Run" on the whole file.
--
-- If a build is interrupted, Postgres leaves an INVALID index behind. Detect
-- and rebuild it with the verification block at the bottom; do not drop it in
-- a panic during traffic.
--
-- Indexes intentionally NOT created (columns/tables do not exist in this
-- schema, so the packet's SQL would fail):
--   * idx_poems_slug            - public.poems has no `slug` column; poem URLs
--                                 are derived client-side from the first line.
--   * idx_poems_translation_pending - no `translation_status` column; the
--                                 write-once translation job is a follow-up.
--   * idx_khat_attempts_ip_time - no `khat_attempts` table; brute-force lockout
--                                 is row-level on secret_khats (failed_attempts
--                                 + locked_until).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Feed keyset pagination
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_poems_feed_cursor
  ON public.poems (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_poems_mood_cursor
  ON public.poems (mood_tag, created_at DESC, id DESC);

-- ----------------------------------------------------------------------------
-- 2. Comments: the RPC fetches the newest 3 per poem
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_comments_poem_created
  ON public.comments (poem_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- 3. Profile and library reads
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_poem_likes_shayar
  ON public.poem_likes (shayar_uid, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_poems_shayar_created
  ON public.poems (shayar_uid, created_at DESC);

-- ----------------------------------------------------------------------------
-- 4. Trigram search (optional but cheap: poem writes are capped at 10/hour)
--
-- Requires pg_trgm. On Supabase enable it from Dashboard -> Database ->
-- Extensions if the CREATE EXTENSION below is rejected.
-- ----------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_poems_hinglish_trgm
  ON public.poems USING gin (
    (hinglish_text || ' ' || COALESCE(english_translation, '')) gin_trgm_ops
  );

-- ----------------------------------------------------------------------------
-- 5. Verification - run after every index above has finished
-- ----------------------------------------------------------------------------
-- SELECT c.relname
--   FROM pg_index i
--   JOIN pg_class c ON c.oid = i.indexrelid
--  WHERE NOT i.indisvalid;
-- Expect 0 rows. If an index is invalid:
--   DROP INDEX CONCURRENTLY <name>;
--   then re-run that single CREATE INDEX CONCURRENTLY statement.
--
-- SELECT indexname, indexdef
--   FROM pg_indexes
--  WHERE schemaname = 'public'
--    AND indexname IN (
--      'idx_poems_feed_cursor', 'idx_poems_mood_cursor',
--      'idx_comments_poem_created', 'idx_poem_likes_shayar',
--      'idx_poems_shayar_created', 'idx_poems_hinglish_trgm'
--    )
--  ORDER BY indexname;
-- >>>> END supabase/migrations/2026111302_concurrent_indexes_notx.sql <<<<

-- >>>> BEGIN supabase/migrations/2026111303_rooms.sql <<<<
-- ============================================================================
-- EK KHWAAB - LISTEN TOGETHER ROOM SCHEMA
-- File: 2026111303_rooms.sql
--
-- Additive and independently reversible. Requires
-- 2026111301_high_concurrency_tx.sql (current_shayar_uid).
--
-- This is a quota probe, not an analytics table: rows exist only while a
-- visible tab is inside a room. The 45 s TTL on a 20 s heartbeat absorbs two
-- missed beats plus scheduling jitter.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.room_sessions (
  room_code text        NOT NULL CHECK (room_code ~ '^[2-9A-HJKMNP-Z]{6}$'),
  user_uid  text        NOT NULL,
  role      text        NOT NULL CHECK (role IN ('host', 'guest')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_code, user_uid)
);

CREATE INDEX IF NOT EXISTS idx_room_sessions_seen
  ON public.room_sessions (last_seen DESC);

ALTER TABLE public.room_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS room_sessions_own ON public.room_sessions;
CREATE POLICY room_sessions_own ON public.room_sessions
  FOR ALL TO authenticated
  USING (user_uid = public.current_shayar_uid())
  WITH CHECK (user_uid = public.current_shayar_uid());

-- ----------------------------------------------------------------------------
-- One round trip: upsert my presence, return project-wide active sessions.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.room_heartbeat(p_code text, p_role text)
RETURNS TABLE (active integer, capacity integer, ok boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid      text := public.current_shayar_uid();
  v_active   integer;
  v_capacity integer := 120;   -- 60% of the 200-socket free-tier quota
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'authentication required' USING ERRCODE = '28000';
  END IF;

  IF p_code !~ '^[2-9A-HJKMNP-Z]{6}$' THEN
    RAISE EXCEPTION 'invalid room code';
  END IF;

  IF p_role NOT IN ('host', 'guest') THEN
    RAISE EXCEPTION 'invalid role';
  END IF;

  INSERT INTO public.room_sessions (room_code, user_uid, role, last_seen)
  VALUES (p_code, v_uid, p_role, now())
  ON CONFLICT (room_code, user_uid)
  DO UPDATE SET last_seen = now(), role = EXCLUDED.role;

  -- Opportunistic cleanup: 1 in 50 heartbeats sweeps hard-killed tabs.
  IF random() < 0.02 THEN
    DELETE FROM public.room_sessions
     WHERE last_seen < now() - interval '10 minutes';
  END IF;

  SELECT count(DISTINCT user_uid) INTO v_active
  FROM public.room_sessions
  WHERE last_seen > now() - interval '45 seconds';

  RETURN QUERY SELECT v_active, v_capacity, v_active <= v_capacity;
END;
$$;

CREATE OR REPLACE FUNCTION public.room_leave(p_code text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  DELETE FROM public.room_sessions
  WHERE room_code = p_code
    AND user_uid = public.current_shayar_uid();
$$;

REVOKE ALL ON FUNCTION public.room_heartbeat(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.room_leave(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.room_heartbeat(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.room_leave(text) TO authenticated;

-- ----------------------------------------------------------------------------
-- Optional scheduled cleanup. Wrapped so a project without pg_cron still
-- applies the rest of the migration; the opportunistic sweep above is the
-- backstop.
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule(
      'room-sessions-cleanup',
      '*/5 * * * *',
      $cron$ DELETE FROM public.room_sessions WHERE last_seen < now() - interval '10 minutes'; $cron$
    );
  END IF;
EXCEPTION
  WHEN insufficient_privilege THEN
    RAISE NOTICE 'pg_cron present but not schedulable from this role; relying on the opportunistic sweep.';
  WHEN undefined_table THEN
    RAISE NOTICE 'pg_cron schema not visible; relying on the opportunistic sweep.';
END;
$$;
-- >>>> END supabase/migrations/2026111303_rooms.sql <<<<

-- >>>> BEGIN supabase/migrations/2026120401_admin_desk.sql <<<<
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
-- >>>> END supabase/migrations/2026120401_admin_desk.sql <<<<

-- >>>> BEGIN supabase/migrations/2026121601_admin_desk_moderation.sql <<<<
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
-- >>>> END supabase/migrations/2026121601_admin_desk_moderation.sql <<<<

-- ============================================================================
-- BOOTSTRAP ADMIN ACCOUNT: dikshanti@ekkhwaab.com
-- Confirms email (if created unconfirmed), attaches app_metadata.role = "admin",
-- registers in public.app_admins, and ensures private_user_vault + public_shayars.
-- ============================================================================
DO $$
DECLARE
  v_user RECORD;
  v_uid TEXT;
  v_takhallus TEXT;
BEGIN
  SELECT id, email, raw_user_meta_data, raw_app_meta_data
    INTO v_user
    FROM auth.users
   WHERE lower(email) = 'dikshanti@ekkhwaab.com'
   LIMIT 1;

  IF v_user.id IS NULL THEN
    RAISE NOTICE 'Admin account dikshanti@ekkhwaab.com not found in auth.users yet. Create it under Authentication -> Users (Auto Confirm User), then re-run this block.';
    RETURN;
  END IF;

  UPDATE auth.users
     SET email_confirmed_at = COALESCE(email_confirmed_at, now()),
         raw_app_meta_data = COALESCE(raw_app_meta_data, '{}'::jsonb) || '{"role":"admin"}'::jsonb,
         raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb) || jsonb_build_object(
           'takhallus', COALESCE(NULLIF(raw_user_meta_data->>'takhallus', ''), 'Dikshanti_Admin')
         )
   WHERE id = v_user.id;

  INSERT INTO public.app_admins (auth_user_id, note)
  VALUES (v_user.id, 'owner-bootstrap')
  ON CONFLICT (auth_user_id) DO NOTHING;

  v_uid := '#EK-' || upper(substr(replace(v_user.id::text, '-', ''), 1, 6));
  v_takhallus := COALESCE(NULLIF(v_user.raw_user_meta_data->>'takhallus', ''), 'Dikshanti_Admin');

  INSERT INTO public.private_user_vault (auth_user_id, real_full_name, email)
  VALUES (v_user.id, 'Dikshanti Jain', v_user.email)
  ON CONFLICT (auth_user_id) DO UPDATE
    SET real_full_name = 'Dikshanti Jain',
        email = EXCLUDED.email;

  INSERT INTO public.public_shayars (auth_user_id, shayar_uid, takhallus, vibe_category)
  VALUES (v_user.id, v_uid, v_takhallus, 'Philosophy & Truth')
  ON CONFLICT (auth_user_id) DO NOTHING;

  RAISE NOTICE 'Admin role, email confirmation, and poet profile verified for %', v_user.email;
END;
$$;
