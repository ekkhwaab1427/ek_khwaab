import {
  apiFetch,
  clearJwtCache,
  getNeonAuthUrl,
  getSession,
  neonAuthRequest,
  notifyAuthChange,
  type NeonAuthUser,
} from "@/lib/neon-client";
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
  isNewProfile?: boolean;
  error: string | null;
};

export type AuthUserLike = NeonAuthUser;

const PENDING_PROFILE_KEY = "ek-pending-signup-profile";

type PendingProfile = {
  penName?: string;
  poetId?: string;
  fullName?: string;
  phone?: string;
  vibeCategory?: string;
  takhallusMeaning?: string;
};

function savePendingProfile(p: PendingProfile): void {
  try {
    sessionStorage.setItem(PENDING_PROFILE_KEY, JSON.stringify(p));
  } catch {
    // ignore storage errors
  }
}

function consumePendingProfile(): PendingProfile | undefined {
  try {
    const raw = sessionStorage.getItem(PENDING_PROFILE_KEY);
    if (!raw) return undefined;
    sessionStorage.removeItem(PENDING_PROFILE_KEY);
    return JSON.parse(raw) as PendingProfile;
  } catch {
    return undefined;
  }
}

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
  if (!cleaned) return `#EK-${userId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
  return cleaned.startsWith("#") ? cleaned : `#${cleaned}`;
}

export function getAuthRedirectUrl(path: string = "/auth"): string {
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  if (typeof window !== "undefined" && window.location?.origin) {
    return `${window.location.origin.replace(/\/+$/, "")}${cleanPath}`;
  }
  const envSite =
    (typeof import.meta !== "undefined" && import.meta.env?.["VITE_SITE_URL"]) ||
    (typeof process !== "undefined" && (process.env["VITE_SITE_URL"] || process.env["SITE_URL"])) ||
    "https://ekkhwaab.in";
  return `${String(envSite).replace(/\/+$/, "")}${cleanPath}`;
}

export function explainAuthEmailError(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes("rate limit") || lower.includes("too many")) {
    return "Too many email requests in a short window. Wait a few minutes before trying again.";
  }
  if (lower.includes("invalid_origin") || lower.includes("redirect")) {
    return "Auth origin not allowlisted yet. Check Trusted Domains in Neon Auth Console.";
  }
  return message;
}

type SyncProfileApiResp = {
  profile?: {
    userId: string;
    poetId: string;
    penName: string;
    fullName?: string;
    isAdmin?: boolean;
    isNewProfile?: boolean;
  };
};

/**
 * Sync the authenticated Neon user with Neon Postgres `public_shayars` &
 * `private_user_vault` via Render API, ensuring every user (Email or Google OAuth)
 * gets a real cryptographic #EK-ID and unique pen name.
 */
export async function resolveOrProvisionPoetProfile(
  authUser: AuthUserLike,
  preferred?: PendingProfile,
): Promise<{ penName: string; poetId: string; fullName?: string; isNewProfile?: boolean }> {
  const mergedPreferred = preferred ?? consumePendingProfile();
  const body = {
    ...(mergedPreferred?.penName ? { penName: mergedPreferred.penName } : {}),
    ...(mergedPreferred?.poetId ? { poetId: mergedPreferred.poetId } : {}),
    ...(mergedPreferred?.fullName || authUser.name
      ? { fullName: mergedPreferred?.fullName || authUser.name || undefined }
      : {}),
    ...(mergedPreferred?.phone ? { phone: mergedPreferred.phone } : {}),
    ...(mergedPreferred?.vibeCategory ? { vibeCategory: mergedPreferred.vibeCategory } : {}),
    ...(mergedPreferred?.takhallusMeaning
      ? { takhallusMeaning: mergedPreferred.takhallusMeaning }
      : {}),
  };

  const { data, error } = await apiFetch<SyncProfileApiResp>("/api/me/sync", {
    method: "POST",
    body,
    auth: "required",
  });

  if (!error && data?.profile?.poetId && data.profile.penName) {
    return {
      penName: data.profile.penName,
      poetId: data.profile.poetId,
      ...(data.profile.fullName ? { fullName: data.profile.fullName } : {}),
      ...(data.profile.isNewProfile !== undefined
        ? { isNewProfile: data.profile.isNewProfile }
        : {}),
    };
  }

  // Minimal deterministic fallback only if API is unreachable during transient offline state
  const basePen =
    normalizePenName(mergedPreferred?.penName || authUser.name || authUser.email?.split("@")[0] || "Musafir") ||
    "Musafir";
  return {
    penName: basePen.slice(0, 36),
    poetId: normalizePoetId(mergedPreferred?.poetId, authUser.id),
    ...(authUser.name ? { fullName: authUser.name } : {}),
  };
}

/**
 * Email + Password Sign Up with Neon Auth + Email OTP Verification
 */
export async function signUpWithVault(payload: SignUpPayload): Promise<AuthResponse> {
  const cleanEmail = payload.email.trim().toLowerCase();
  const cleanTakhallus = normalizePenName(payload.takhallus);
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

  const preferred: PendingProfile = {
    penName: cleanTakhallus,
    poetId: cleanUid,
    fullName: payload.fullName.trim(),
    ...(payload.phone?.trim() ? { phone: payload.phone.trim() } : {}),
    vibeCategory: payload.vibeCategory || "Late Night Solitude",
    takhallusMeaning: payload.takhallusMeaning?.trim() || "",
  };
  savePendingProfile(preferred);

  const signUpRes = await neonAuthRequest<{ user?: NeonAuthUser; token?: string | null }>(
    "/sign-up/email",
    {
      method: "POST",
      body: {
        name: cleanTakhallus,
        email: cleanEmail,
        password: payload.password,
        callbackURL: `${getAuthRedirectUrl("/auth")}?mode=signin&confirmed=true`,
      },
    },
  );

  if (!signUpRes.ok) {
    const msg = signUpRes.error || "Failed to create account.";
    return { user: null, error: explainAuthEmailError(msg) };
  }

  const authUser = signUpRes.data?.user;
  if (!authUser?.id) {
    return { user: null, error: "Failed to create user account. Please try again." };
  }

  // If Neon Auth requires verification (standard production setting), trigger 6-digit OTP email.
  if (!authUser.emailVerified) {
    await sendVerificationOtp(cleanEmail, "email-verification");
    return {
      user: null,
      needsEmailConfirmation: true,
      email: cleanEmail,
      error: null,
    };
  }

  const session = await getSession();
  const resolved = await resolveOrProvisionPoetProfile(session?.user ?? authUser, preferred);
  notifyAuthChange("SIGNED_IN", session ?? { user: authUser });

  return {
    user: {
      penName: resolved.penName,
      poetId: resolved.poetId,
      email: authUser.email ?? cleanEmail,
      ...(resolved.fullName ? { fullName: resolved.fullName } : {}),
    },
    error: null,
  };
}

/**
 * Send Email OTP via Neon Auth (`email-verification` or `forget-password`)
 */
export async function sendVerificationOtp(
  email: string,
  type: "email-verification" | "forget-password" = "email-verification",
): Promise<{ success: boolean; error: string | null }> {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes("@")) {
    return { success: false, error: "Please provide a valid email address." };
  }

  const res = await neonAuthRequest("/email-otp/send-verification-otp", {
    method: "POST",
    body: { email: cleanEmail, type },
  });

  if (!res.ok) {
    return { success: false, error: explainAuthEmailError(res.error || "Failed to send verification code.") };
  }
  return { success: true, error: null };
}

/**
 * Verify 6-digit Email OTP & complete login + profile provisioning
 */
export async function verifyEmailOtp(email: string, otp: string): Promise<AuthResponse> {
  const cleanEmail = email.trim().toLowerCase();
  const cleanOtp = otp.trim().replace(/\s+/g, "");
  if (!cleanEmail || !cleanOtp) {
    return { user: null, error: "Please enter the verification code from your email." };
  }

  const res = await neonAuthRequest<{ user?: NeonAuthUser; token?: string }>("/email-otp/verify-email", {
    method: "POST",
    body: { email: cleanEmail, otp: cleanOtp },
  });

  if (!res.ok) {
    return { user: null, error: res.error || "Invalid or expired verification code." };
  }

  clearJwtCache();
  const session = await getSession();
  const authUser = session?.user ?? res.data?.user;
  if (!authUser?.id) {
    return { user: null, error: "Verified! Please sign in with your email and password." };
  }

  const resolved = await resolveOrProvisionPoetProfile(authUser);
  notifyAuthChange("SIGNED_IN", session ?? { user: authUser });
  return {
    user: {
      penName: resolved.penName,
      poetId: resolved.poetId,
      email: authUser.email ?? cleanEmail,
      ...(resolved.fullName ? { fullName: resolved.fullName } : {}),
    },
    ...(resolved.isNewProfile !== undefined ? { isNewProfile: resolved.isNewProfile } : {}),
    error: null,
  };
}

/**
 * Sign In with Email & Password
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
      error: "Please sign in using your registered email address.",
    };
  }
  if (!password) {
    return { user: null, error: "Please enter your password." };
  }

  const cleanEmail = cleanIdent.toLowerCase();
  const res = await neonAuthRequest<{ user?: NeonAuthUser; token?: string }>("/sign-in/email", {
    method: "POST",
    body: { email: cleanEmail, password },
  });

  if (!res.ok || !res.data?.user?.id) {
    const errMsg = res.error || "Invalid email or password.";
    if (/not verified|verify/i.test(errMsg)) {
      await sendVerificationOtp(cleanEmail, "email-verification");
      return {
        user: null,
        needsEmailConfirmation: true,
        email: cleanEmail,
        error: "Your email is not verified yet. Enter the 6-digit code sent to your inbox.",
      };
    }
    return { user: null, error: errMsg };
  }

  clearJwtCache();
  const session = await getSession();
  const authUser = session?.user ?? res.data.user;
  const resolved = await resolveOrProvisionPoetProfile(authUser);
  notifyAuthChange("SIGNED_IN", session ?? { user: authUser });

  return {
    user: {
      penName: resolved.penName,
      poetId: resolved.poetId,
      email: authUser.email ?? cleanEmail,
      ...(resolved.fullName ? { fullName: resolved.fullName } : {}),
    },
    error: null,
  };
}

/**
 * Launch Google OAuth flow via Neon Auth (Managed Better Auth Social Sign-In)
 */
export async function signInWithGoogle(next?: string): Promise<{ error: string | null }> {
  if (!getNeonAuthUrl()) {
    return { error: "Google login is not configured yet (missing VITE_NEON_AUTH_URL)." };
  }

  const suffix = next ? `&next=${encodeURIComponent(next)}` : "";
  const callbackURL = `${getAuthRedirectUrl("/auth")}?mode=signin&oauth=google${suffix}`;
  const newUserCallbackURL = `${getAuthRedirectUrl("/auth")}?mode=signup&oauth=google${suffix}`;
  const errorCallbackURL = `${getAuthRedirectUrl("/auth")}?mode=signin&oauth_error=1${suffix}`;

  const res = await neonAuthRequest<{ url?: string; redirect?: boolean }>("/sign-in/social", {
    method: "POST",
    body: {
      provider: "google",
      callbackURL,
      newUserCallbackURL,
      errorCallbackURL,
      disableRedirect: true,
    },
  });

  if (!res.ok || !res.data?.url) {
    return {
      error: explainAuthEmailError(
        res.error || "Could not start Google Sign-In. Check Neon Auth social provider config.",
      ),
    };
  }

  window.location.assign(res.data.url);
  return { error: null };
}

/**
 * Resolve an active Neon Auth cookie session (e.g. after returning from Google OAuth)
 */
export async function completeOAuthSession(): Promise<AuthResponse> {
  clearJwtCache();
  const session = await getSession();
  if (!session?.user?.id) {
    return { user: null, error: "No active Google session found. Please try signing in again." };
  }

  const resolved = await resolveOrProvisionPoetProfile(session.user);
  notifyAuthChange("SIGNED_IN", session);
  return {
    user: {
      penName: resolved.penName,
      poetId: resolved.poetId,
      ...(session.user.email ? { email: session.user.email } : {}),
      ...(resolved.fullName ? { fullName: resolved.fullName } : {}),
    },
    ...(resolved.isNewProfile !== undefined ? { isNewProfile: resolved.isNewProfile } : {}),
    error: null,
  };
}

/**
 * Sign out of active Neon Auth session
 */
export async function signOut(): Promise<{ error: string | null }> {
  const res = await neonAuthRequest("/sign-out", { method: "POST", body: {} });
  notifyAuthChange("SIGNED_OUT", null);
  return { error: res.ok ? null : res.error };
}

/**
 * Change password for signed-in user (`/change-password`)
 */
export async function updateVaultPassword(
  newPassword: string,
  currentPassword?: string,
): Promise<{ success: boolean; error: string | null }> {
  if (!newPassword || newPassword.length < 6) {
    return { success: false, error: "New password must be at least 6 characters." };
  }
  if (!currentPassword) {
    return { success: false, error: "Current password is required to change your password." };
  }

  const res = await neonAuthRequest("/change-password", {
    method: "POST",
    body: {
      currentPassword,
      newPassword,
      revokeOtherSessions: true,
    },
  });

  if (!res.ok) {
    return { success: false, error: res.error || "Failed to update password." };
  }
  return { success: true, error: null };
}

/**
 * Send password reset OTP to registered email
 */
export async function sendPasswordResetEmail(
  email: string,
): Promise<{ success: boolean; error: string | null }> {
  return sendVerificationOtp(email, "forget-password");
}

/**
 * Reset password using OTP code + email
 */
export async function resetPasswordWithOtp(
  email: string,
  otp: string,
  newPassword: string,
): Promise<{ success: boolean; error: string | null }> {
  const cleanEmail = email.trim().toLowerCase();
  const cleanOtp = otp.trim().replace(/\s+/g, "");
  if (!cleanEmail || !cleanOtp) {
    return { success: false, error: "Email and 6-digit verification code are required." };
  }
  if (!newPassword || newPassword.length < 6) {
    return { success: false, error: "New password must be at least 6 characters." };
  }

  const res = await neonAuthRequest("/email-otp/reset-password", {
    method: "POST",
    body: { email: cleanEmail, otp: cleanOtp, password: newPassword },
  });
  if (!res.ok) {
    return { success: false, error: res.error || "Invalid code or password reset failed." };
  }
  return { success: true, error: null };
}

/**
 * Reset password using emailed link token (`/reset-password`)
 */
export async function resetPasswordWithToken(
  token: string,
  newPassword: string,
): Promise<{ success: boolean; error: string | null }> {
  if (!newPassword || newPassword.length < 6) {
    return { success: false, error: "New password must be at least 6 characters." };
  }
  const res = await neonAuthRequest("/reset-password", {
    method: "POST",
    body: { token, newPassword },
  });
  if (!res.ok) {
    return { success: false, error: res.error || "Reset link is invalid or expired." };
  }
  return { success: true, error: null };
}

/**
 * Resend Email Verification OTP
 */
export async function resendConfirmationEmail(
  email: string,
): Promise<{ success: boolean; error: string | null }> {
  return sendVerificationOtp(email, "email-verification");
}

/**
 * Update Public Pen Name (Takhallus) via Render API
 */
export async function updatePublicTakhallus(
  newTakhallus: string,
  meaning?: string,
): Promise<{ success: boolean; penName: string; error: string | null }> {
  const cleanTakhallus = normalizePenName(newTakhallus);
  if (cleanTakhallus.length < 2 || cleanTakhallus.length > 40) {
    return {
      success: false,
      penName: cleanTakhallus,
      error: "Pen name must be between 2 and 40 characters.",
    };
  }

  const { data, error } = await apiFetch<{ ok?: boolean; penName?: string }>("/api/me/takhallus", {
    method: "PATCH",
    body: { takhallus: cleanTakhallus, meaning: meaning?.trim() || null },
    auth: "required",
  });

  if (error || !data?.ok) {
    return {
      success: false,
      penName: cleanTakhallus,
      error: error || "Could not update pen name.",
    };
  }

  return { success: true, penName: data.penName || cleanTakhallus, error: null };
}

/**
 * Full Account Erasure (Vault, Public Profile, Poems & Auth user)
 */
export async function deleteMyAccount(): Promise<{ success: boolean; error: string | null }> {
  const { data, error } = await apiFetch<{ ok?: boolean }>("/api/me", {
    method: "DELETE",
    auth: "required",
  });
  if (error || !data?.ok) {
    return { success: false, error: error || "Failed to delete account." };
  }
  notifyAuthChange("SIGNED_OUT", null);
  return { success: true, error: null };
}
