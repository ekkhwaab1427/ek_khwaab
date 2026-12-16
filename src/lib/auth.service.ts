import { supabase } from "@/integrations/supabase/client";
import type { User } from "@/lib/store";

export type SignUpPayload = {
  email: string;
  password: string;
  fullName: string;
  phone?: string;
  takhallus: string;
  shayarUid: string;
  vibeCategory?: string;
  takhallusMeaning?: string;
};

export type AuthResponse = {
  user: User | null;
  needsEmailConfirmation?: boolean;
  email?: string;
  error: string | null;
};

export type SupabaseAuthUserLike = {
  id: string;
  email?: string | null;
  user_metadata?: Record<string, unknown> | null;
};

export function isMissingRpcOrRelationError(message?: string | null): boolean {
  return Boolean(
    message &&
    /PGRST20[25]|Could not find the function|Could not find the table|does not exist|schema cache/i.test(
      message,
    ),
  );
}

function normalizePenName(raw: string): string {
  return raw
    .trim()
    .replace(/^@/, "")
    .replace(/[\s-]+/g, "_");
}

function normalizePoetId(raw: string | undefined, userId: string): string {
  const cleaned = (raw ?? "").trim();
  if (!cleaned) return `#EK-${userId.slice(0, 6).toUpperCase()}`;
  return cleaned.startsWith("#") ? cleaned : `#${cleaned}`;
}

/**
 * Resolve the signed-in user's real DB pen name & #EK-ID, healing missing
 * vault/profile rows only when none exist. Works both before and after the
 * hardened schema migrations (where public_shayars.auth_user_id SELECT may be
 * hidden behind get_my_shayar_profile()).
 */
export async function resolveOrProvisionPoetProfile(
  authUser: SupabaseAuthUserLike,
  preferred?: {
    penName?: string;
    poetId?: string;
    fullName?: string;
    vibeCategory?: string;
    takhallusMeaning?: string;
  },
): Promise<{ penName: string; poetId: string; fullName?: string }> {
  const meta = (authUser.user_metadata ?? {}) as Record<string, unknown>;
  const metaFullName =
    preferred?.fullName?.trim() ||
    (typeof meta["full_name"] === "string" ? meta["full_name"].trim() : "");

  // 1. Primary path: SECURITY DEFINER RPC (hardened schema)
  try {
    const { data: rows, error } = await supabase.rpc("get_my_shayar_profile");
    const row = (rows as { shayar_uid?: string; takhallus?: string }[] | null)?.[0];
    if (!error && row?.shayar_uid && row.takhallus) {
      return {
        penName: row.takhallus,
        poetId: row.shayar_uid,
        ...(metaFullName ? { fullName: metaFullName } : {}),
      };
    }
  } catch {
    // Fall through to table probe below.
  }

  // 2. Fallback path: direct query by auth_user_id (legacy/base schema)
  try {
    const query = supabase
      .from("public_shayars")
      .select("shayar_uid,takhallus")
      .eq("auth_user_id", authUser.id);
    if (typeof query?.maybeSingle === "function") {
      const { data: direct } = await query.maybeSingle();
      if (direct?.shayar_uid && direct.takhallus) {
        return {
          penName: direct.takhallus,
          poetId: direct.shayar_uid,
          ...(metaFullName ? { fullName: metaFullName } : {}),
        };
      }
    }
  } catch {
    // Column SELECT on auth_user_id may be revoked on hardened projects.
  }

  // 3. Provision vault & public profile when missing
  const rawPen =
    preferred?.penName ||
    (typeof meta["takhallus"] === "string" ? meta["takhallus"] : "") ||
    authUser.email?.split("@")[0] ||
    "Musafir";
  const basePen = normalizePenName(rawPen).slice(0, 36) || "Musafir";
  const poetId = normalizePoetId(
    preferred?.poetId || (typeof meta["shayar_uid"] === "string" ? meta["shayar_uid"] : undefined),
    authUser.id,
  );

  try {
    await supabase.from("private_user_vault").upsert(
      {
        auth_user_id: authUser.id,
        real_full_name: metaFullName || "Anonymous Poet",
        email: authUser.email || `${authUser.id}@ekkhwaab.local`,
      },
      { onConflict: "auth_user_id" },
    );

    const insertPayload = {
      auth_user_id: authUser.id,
      shayar_uid: poetId,
      takhallus: basePen,
      takhallus_meaning:
        preferred?.takhallusMeaning?.trim() ||
        (typeof meta["takhallus_meaning"] === "string" ? meta["takhallus_meaning"] : null),
      vibe_category:
        preferred?.vibeCategory ||
        (typeof meta["vibe_category"] === "string" ? meta["vibe_category"] : null),
    };

    const { error: insertErr } = await supabase.from("public_shayars").insert(insertPayload);

    if (insertErr && /duplicate|unique|takhallus/i.test(insertErr.message)) {
      const disambiguated = `${basePen.slice(0, 30)}_${authUser.id.slice(0, 4)}`;
      await supabase.from("public_shayars").insert({
        ...insertPayload,
        takhallus: disambiguated,
      });
    }

    // Re-read authoritative row after heal (handles race conditions and triggers)
    const { data: rpcAfter } = await supabase.rpc("get_my_shayar_profile");
    const healedRpc = (rpcAfter as { shayar_uid?: string; takhallus?: string }[] | null)?.[0];
    if (healedRpc?.shayar_uid && healedRpc.takhallus) {
      return {
        penName: healedRpc.takhallus,
        poetId: healedRpc.shayar_uid,
        ...(metaFullName ? { fullName: metaFullName } : {}),
      };
    }

    const qAfter = supabase
      .from("public_shayars")
      .select("shayar_uid,takhallus")
      .eq("auth_user_id", authUser.id);
    if (typeof qAfter?.maybeSingle === "function") {
      const { data: directAfter } = await qAfter.maybeSingle();
      if (directAfter?.shayar_uid && directAfter.takhallus) {
        return {
          penName: directAfter.takhallus,
          poetId: directAfter.shayar_uid,
          ...(metaFullName ? { fullName: metaFullName } : {}),
        };
      }
    }
  } catch {
    // Non-fatal: fallback below still returns consistent session identity.
  }

  return {
    penName: basePen,
    poetId,
    ...(metaFullName ? { fullName: metaFullName } : {}),
  };
}

/**
 * Safely resolves the live redirect URL for auth email operations (confirmation, recovery).
 * The canonical site URL wins for deployed/preview builds so the link is always
 * present in the Supabase redirect allow-list. Localhost stays local for dev.
 */
export function getAuthRedirectUrl(path: string = "/auth"): string {
  const configured =
    (typeof import.meta !== "undefined" && import.meta.env?.["VITE_SITE_URL"]) ||
    (typeof process !== "undefined" && (process.env["VITE_SITE_URL"] || process.env["SITE_URL"])) ||
    "";

  let origin = (configured || "https://ekkhwaab.in").replace(/\/+$/, "");
  if (typeof window !== "undefined" && window.location?.origin) {
    const browserOrigin = window.location.origin;
    const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(browserOrigin);
    if (isLocal || !configured) origin = browserOrigin;
  }

  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${origin.replace(/\/+$/, "")}${cleanPath}`;
}

/**
 * Supabase's built-in mailer has a very small hourly allowance and surfaces
 * provider failures as raw errors. Translate the common ones into an action the
 * reader (or the site owner) can actually take.
 */
export function explainAuthEmailError(message: string): string {
  const lower = message.toLowerCase();

  if (/rate limit|too many|once every|security purposes|email limit/.test(lower)) {
    return "Supabase is throttling confirmation emails for this address. Wait about an hour, then resend once. For reliable delivery the site owner should connect custom SMTP in Supabase → Authentication → Emails.";
  }
  if (
    /smtp|mailer|error sending|email provider|sending confirmation|sending recovery/.test(lower)
  ) {
    return "Supabase could not hand the email to a mail provider. The site owner needs to configure custom SMTP (for example Resend or Brevo) in Supabase → Authentication → Emails, then verify the sending domain.";
  }
  if (/redirect|not allowed|url/.test(lower)) {
    return "The confirmation link points to a URL that is not allow-listed. Add https://ekkhwaab.in/auth (and your localhost origin) under Supabase → Authentication → URL Configuration → Redirect URLs.";
  }
  return message;
}

/**
 * Split-Vault Sign Up (Email & Password Auth)
 * Authenticates with Supabase and provisions private_user_vault & public_shayars.
 * NO fabricated success on error (Fixes RT-03, AS-02, DB-05).
 */
export async function signUpWithVault(payload: SignUpPayload): Promise<AuthResponse> {
  const cleanEmail = payload.email.trim().toLowerCase();
  const cleanTakhallus = payload.takhallus.trim().replace(/[\s-]+/g, "_");
  const cleanUid = payload.shayarUid.startsWith("#") ? payload.shayarUid : `#${payload.shayarUid}`;

  if (!cleanEmail || !cleanEmail.includes("@")) {
    return { user: null, error: "A valid email address is required." };
  }
  if (!payload.password || payload.password.length < 6) {
    return { user: null, error: "Password must be at least 6 characters long." };
  }
  if (cleanTakhallus.length < 2 || cleanTakhallus.length > 40) {
    return { user: null, error: "Pen name (Takhallus) must be between 2 and 40 characters." };
  }

  try {
    const confirmationRedirect = `${getAuthRedirectUrl("/auth")}?mode=signin&confirmed=true`;

    // 1. Supabase Auth registration with explicit live emailRedirectTo
    const { data: authData, error: authError } = await supabase.auth.signUp({
      email: cleanEmail,
      password: payload.password,
      options: {
        emailRedirectTo: confirmationRedirect,
        data: {
          takhallus: cleanTakhallus,
          shayar_uid: cleanUid,
          full_name: payload.fullName.trim(),
          takhallus_meaning: payload.takhallusMeaning?.trim() || "",
          vibe_category: payload.vibeCategory || "Late Night",
        },
      },
    });

    if (authError) {
      return { user: null, error: explainAuthEmailError(authError.message) };
    }

    const authUserId = authData.user?.id;
    if (!authUserId) {
      return { user: null, error: "Failed to create user account. Please try again." };
    }

    // Supabase deliberately obfuscates an existing confirmed account: signUp
    // succeeds with an empty identities array and sends no new email. Say so
    // instead of leaving the reader waiting for a message that will never come.
    const identities = authData.user?.identities;
    if (Array.isArray(identities) && identities.length === 0) {
      return {
        user: null,
        error:
          "This email already has an account. Sign in instead, or use a different email address.",
      };
    }

    const authUser = authData.user;
    // When email confirmation is required by Supabase, session is null until user clicks email link
    if (!authData.session || !authUser) {
      return {
        user: null,
        needsEmailConfirmation: true,
        email: cleanEmail,
        error: null,
      };
    }

    // 2. Ensure private_user_vault and public_shayars records exist if immediately authenticated
    const resolved = await resolveOrProvisionPoetProfile(authUser, {
      penName: cleanTakhallus,
      poetId: cleanUid,
      fullName: payload.fullName.trim(),
      ...(payload.vibeCategory ? { vibeCategory: payload.vibeCategory } : {}),
      ...(payload.takhallusMeaning ? { takhallusMeaning: payload.takhallusMeaning } : {}),
    });

    // Save optional phone number into vault if provided
    if (payload.phone?.trim()) {
      await supabase
        .from("private_user_vault")
        .update({ phone_number: payload.phone.trim() })
        .eq("auth_user_id", authUserId);
    }

    return {
      user: {
        penName: resolved.penName,
        poetId: resolved.poetId,
        email: authUser.email ?? cleanEmail,
        ...(resolved.fullName ? { fullName: resolved.fullName } : {}),
      },
      error: null,
    };
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : "An unexpected error occurred during signup.";
    return { user: null, error: message };
  }
}

/**
 * Sign In with Email & Password
 * Strict verification against Supabase Auth (Fixes RT-03, AS-02).
 * Rejects unknown users and invalid passwords with real error messages.
 * Includes automatic self-healing profile sync if public_shayars is missing.
 */
export async function signInWithIdentifier(
  identifier: string,
  password: string,
): Promise<AuthResponse> {
  const cleanIdent = identifier.trim();

  if (!cleanIdent) {
    return { user: null, error: "Please enter your registered email address." };
  }

  if (!cleanIdent.includes("@")) {
    return {
      user: null,
      error:
        "Please sign in using your registered email address. Signing in via pen name or phone number is not supported.",
    };
  }

  if (!password) {
    return { user: null, error: "Please enter your password." };
  }

  try {
    const { data, error } = await supabase.auth.signInWithPassword({
      email: cleanIdent.toLowerCase(),
      password,
    });

    if (error || !data.user || !data.session) {
      const errMsg = error?.message || "Invalid email or password.";
      if (errMsg.toLowerCase().includes("email not confirmed")) {
        return {
          user: null,
          needsEmailConfirmation: true,
          email: cleanIdent.toLowerCase(),
          error:
            "Your email address has not been confirmed yet. Please verify your email via the link sent to your inbox, or click 'Resend' below.",
        };
      }
      return {
        user: null,
        error: errMsg,
      };
    }

    // Resolve real public poet profile (RPC first, base-table fallback when un-migrated, auto-heal if missing)
    const resolved = await resolveOrProvisionPoetProfile(data.user);

    return {
      user: {
        penName: resolved.penName,
        poetId: resolved.poetId,
        email: data.user.email ?? cleanIdent.toLowerCase(),
        ...(resolved.fullName ? { fullName: resolved.fullName } : {}),
      },
      error: null,
    };
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : "Sign in failed. Please check your credentials.";
    return { user: null, error: message };
  }
}

/**
 * Sign out of active session
 */
export async function signOut(): Promise<{ error: string | null }> {
  try {
    const { error } = await supabase.auth.signOut();
    return { error: error?.message || null };
  } catch (err: unknown) {
    return { error: err instanceof Error ? err.message : "Failed to sign out." };
  }
}

/**
 * Change Vault Password
 * Returns real Supabase response instead of fabricated success (Fixes AS-02).
 */
export async function updateVaultPassword(
  newPassword: string,
): Promise<{ success: boolean; error: string | null }> {
  if (!newPassword || newPassword.length < 6) {
    return { success: false, error: "New password must be at least 6 characters." };
  }

  try {
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) {
      return { success: false, error: error.message };
    }
    return { success: true, error: null };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to update password.",
    };
  }
}

/**
 * Request Password Reset Email with explicit live site redirectTo
 */
export async function sendPasswordResetEmail(
  email: string,
): Promise<{ success: boolean; error: string | null }> {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes("@")) {
    return { success: false, error: "Please provide a valid email address." };
  }

  try {
    const redirectUrl = `${getAuthRedirectUrl("/auth")}?mode=reset`;
    const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
      redirectTo: redirectUrl,
    });
    if (error) {
      return { success: false, error: explainAuthEmailError(error.message) };
    }
    return { success: true, error: null };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to send reset email.",
    };
  }
}

/**
 * Resend Email Confirmation Link with explicit live site emailRedirectTo
 */
export async function resendConfirmationEmail(
  email: string,
): Promise<{ success: boolean; error: string | null }> {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes("@")) {
    return { success: false, error: "Please provide a valid email address." };
  }

  try {
    const redirectUrl = `${getAuthRedirectUrl("/auth")}?mode=signin&confirmed=true`;
    const { error } = await supabase.auth.resend({
      type: "signup",
      email: cleanEmail,
      options: {
        emailRedirectTo: redirectUrl,
      },
    });
    if (error) {
      return { success: false, error: explainAuthEmailError(error.message) };
    }
    return { success: true, error: null };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to resend confirmation email.",
    };
  }
}

/**
 * Update Public Pen Name (Takhallus)
 * Returns real Supabase response (Fixes AS-02).
 */
export async function updatePublicTakhallus(
  newTakhallus: string,
  meaning?: string,
): Promise<{ success: boolean; penName: string; error: string | null }> {
  const cleanTakhallus = newTakhallus.trim().replace(/[\s-]+/g, "_");
  if (cleanTakhallus.length < 2 || cleanTakhallus.length > 40) {
    return {
      success: false,
      penName: cleanTakhallus,
      error: "Pen name must be between 2 and 40 characters.",
    };
  }

  try {
    const { data: authData, error: userError } = await supabase.auth.getUser();
    if (userError || !authData.user?.id) {
      return {
        success: false,
        penName: cleanTakhallus,
        error: "You must be signed in to change your pen name.",
      };
    }

    const { data: updated, error } = await supabase.rpc("update_my_takhallus", {
      p_takhallus: cleanTakhallus,
      p_meaning: meaning?.trim() || null,
    });

    if (error) {
      if (!isMissingRpcOrRelationError(error.message)) {
        if (/duplicate|unique/i.test(error.message)) {
          return {
            success: false,
            penName: cleanTakhallus,
            error: "That pen name is already taken. Try another.",
          };
        }
        return { success: false, penName: cleanTakhallus, error: error.message };
      }

      // Base schema fallback when update_my_takhallus RPC is not deployed yet.
      const { data: fallbackUpdated, error: fallbackError } = await supabase
        .from("public_shayars")
        .update({
          takhallus: cleanTakhallus,
          ...(meaning !== undefined ? { takhallus_meaning: meaning.trim() || null } : {}),
          updated_at: new Date().toISOString(),
        })
        .eq("auth_user_id", authData.user.id)
        .select("shayar_uid")
        .maybeSingle();

      if (fallbackError) {
        if (/duplicate|unique/i.test(fallbackError.message)) {
          return {
            success: false,
            penName: cleanTakhallus,
            error: "That pen name is already taken. Try another.",
          };
        }
        return { success: false, penName: cleanTakhallus, error: fallbackError.message };
      }
      if (!fallbackUpdated) {
        return {
          success: false,
          penName: cleanTakhallus,
          error: "No public profile found for this account. Please sign in again.",
        };
      }
      await supabase.auth.updateUser({ data: { takhallus: cleanTakhallus } });
      return { success: true, penName: cleanTakhallus, error: null };
    }
    if (!updated) {
      return {
        success: false,
        penName: cleanTakhallus,
        error: "No public profile found for this account. Please sign in again.",
      };
    }

    await supabase.auth.updateUser({ data: { takhallus: cleanTakhallus } });
    return { success: true, penName: cleanTakhallus, error: null };
  } catch (err: unknown) {
    return {
      success: false,
      penName: cleanTakhallus,
      error: err instanceof Error ? err.message : "Failed to update pen name.",
    };
  }
}

/**
 * Full Account Erasure (Fixes PC-04)
 * Executes delete_my_account_rpc to erase private vault and public profiles.
 */
export async function deleteMyAccount(): Promise<{ success: boolean; error: string | null }> {
  try {
    const { error } = await supabase.rpc("delete_my_account_rpc");
    if (error) {
      if (!isMissingRpcOrRelationError(error.message)) {
        return { success: false, error: error.message };
      }
      return {
        success: false,
        error: "Account erasure RPC is not active yet. Apply database security migrations first.",
      };
    }
    await supabase.auth.signOut();
    return { success: true, error: null };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to delete account.",
    };
  }
}
