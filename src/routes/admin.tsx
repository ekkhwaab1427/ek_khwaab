import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import {
  AlertCircle,
  ArrowRight,
  BarChart3,
  BookOpen,
  Check,
  Crown,
  Feather,
  Flag,
  Heart,
  Loader2,
  LogOut,
  MessageCircle,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { MOODS } from "@/data/poems";
import { useStore } from "@/lib/store";
import { signInWithIdentifier, signOut } from "@/lib/auth.service";
import { patchFeedPoem, prependFeedPoem, removeFeedPoem } from "@/lib/feed-cache";
import { detectScript, triggerAutoTranslation } from "@/lib/translation.service";
import {
  deleteAdminPoem,
  fetchAdminDashboard,
  fetchAdminReports,
  fetchAllAdminPoems,
  getAdminSession,
  publishAdminPoem,
  resolveAdminReport,
  setPoemFeatured,
  type AdminIdentity,
  type AdminPoem,
  type AdminReport,
} from "@/lib/admin.service";
import { Modal } from "@/components/Modal";
import { cn } from "@/lib/utils";
import { btnGhost, btnOutline, btnPrimary, card, chip, input, label } from "@/components/kit";

export const Route = createFileRoute("/admin")({
  head: () => ({
    meta: [
      { title: "Editor's Desk — Ek Khwaab" },
      { name: "robots", content: "noindex, nofollow, noarchive" },
      { name: "description", content: "Private editorial desk for Ek Khwaab." },
    ],
  }),
  component: AdminPage,
});

const FORMATS = ["Sher", "Nazm", "Ghazal", "Qata"] as const;

function relativeTime(value: string | null | undefined): string {
  if (!value) return "—";
  try {
    return formatDistanceToNow(new Date(value), { addSuffix: true });
  } catch {
    return "—";
  }
}

function twoLines(lines: string[]): string {
  return lines.slice(0, 2).join(" / ");
}

function StatCard({
  label: statLabel,
  value,
  hint,
  icon: Icon,
  accent,
}: {
  label: string;
  value: number;
  hint: string;
  icon: typeof Users;
  accent?: boolean;
}) {
  return (
    <div className={cn(card, "p-4 sm:p-5", accent && "border-royal/25 bg-wash/40")}>
      <div className="flex items-start justify-between gap-2">
        <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-subtle sm:text-[11px]">
          {statLabel}
        </p>
        <Icon className="size-3.5 text-royal/70 sm:size-4" />
      </div>
      <p className="mt-2 font-serif text-2xl font-bold leading-none text-ink sm:text-3xl">
        {value.toLocaleString("en-IN")}
      </p>
      <p className="mt-1.5 text-[11px] leading-snug text-muted-foreground sm:text-xs">{hint}</p>
    </div>
  );
}

function AdminPage() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const { user, set, updatePoem } = useStore();

  const [checking, setChecking] = useState(true);
  const [session, setSession] = useState<AdminIdentity | null>(null);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [unauthenticated, setUnauthenticated] = useState(false);
  const [networkError, setNetworkError] = useState(false);

  // Inline editor sign-in form states
  const [loginEmail, setLoginEmail] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [signingIn, setSigningIn] = useState(false);

  // Composer states
  const [text, setText] = useState("");
  const [mood, setMood] = useState<string>(MOODS[0]!);
  const [format, setFormat] = useState<string>("Sher");
  const [tagsDraft, setTagsDraft] = useState("");
  const [autoTranslate, setAutoTranslate] = useState(true);
  const [pin, setPin] = useState(true);
  const [publishing, setPublishing] = useState(false);

  // Moderation & Pinning states
  const [pinningId, setPinningId] = useState<string | null>(null);
  const [poemSearch, setPoemSearch] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<AdminPoem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  const loadAdminSession = async () => {
    setChecking(true);
    const result = await getAdminSession();
    setSession(result.admin);
    setAccessError(result.error);
    setUnauthenticated(result.unauthenticated);
    setNetworkError(Boolean(result.networkError));
    setChecking(false);
  };

  useEffect(() => {
    void loadAdminSession();
  }, []);

  const dashboard = useQuery({
    queryKey: ["admin", "dashboard", session?.userId],
    queryFn: fetchAdminDashboard,
    enabled: Boolean(session),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const poemsLibrary = useQuery({
    queryKey: ["admin", "poems", session?.userId, poemSearch],
    queryFn: () => fetchAllAdminPoems(poemSearch),
    enabled: Boolean(session),
    staleTime: 20_000,
    refetchOnWindowFocus: false,
  });

  const reportsQuery = useQuery({
    queryKey: ["admin", "reports", session?.userId],
    queryFn: fetchAdminReports,
    enabled: Boolean(session),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const data = dashboard.data;
  const topPoems = useMemo(() => data?.topPoems ?? [], [data]);
  const topPoets = useMemo(() => data?.topPoets ?? [], [data]);
  const recentPoets = useMemo(() => data?.recentPoets ?? [], [data]);
  const recentPoems = useMemo(() => data?.recentPoems ?? [], [data]);
  const moderatedPoems = useMemo(() => poemsLibrary.data?.poems ?? [], [poemsLibrary.data]);
  const reports = useMemo(() => reportsQuery.data?.reports ?? [], [reportsQuery.data]);

  const refreshAll = () => {
    void dashboard.refetch();
    void poemsLibrary.refetch();
    void reportsQuery.refetch();
  };

  const handleInlineSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loginEmail.trim() || !loginPassword) {
      toast.error("Enter both your editor email and password.");
      return;
    }
    setSigningIn(true);
    try {
      const res = await signInWithIdentifier(loginEmail.trim(), loginPassword);
      if (res.error || !res.user) {
        toast.error(res.error || "Sign in failed.");
        return;
      }
      set({ user: res.user });
      setLoginPassword("");
      await loadAdminSession();
    } finally {
      setSigningIn(false);
    }
  };

  const handlePublish = async () => {
    const lines = text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

    if (lines.length < 2) {
      toast.error("Please write at least two lines for the shayari.");
      return;
    }

    const parsedTags = tagsDraft
      .split(/[\s,]+/)
      .map((t) => t.trim().replace(/^#+/, ""))
      .filter(Boolean)
      .slice(0, 8);

    setPublishing(true);
    try {
      const result = await publishAdminPoem({
        lines,
        moodTag: mood,
        formatType: format,
        ...(parsedTags.length ? { tags: parsedTags } : {}),
        featured: pin,
      });

      if (result.error || !result.poem) {
        toast.error(result.error || "Could not publish the shayari.");
        return;
      }

      const published = result.poem;
      prependFeedPoem(qc, published);
      set((s) => ({ poems: [published, ...s.poems] }));

      if (autoTranslate) {
        const sourceScript = detectScript(lines.join("\n"));
        void triggerAutoTranslation(published.id, lines, sourceScript, (updates) => {
          updatePoem(published.id, updates);
          patchFeedPoem(qc, published.id, updates);
        });
      }

      setText("");
      setTagsDraft("");
      toast.success(
        pin
          ? "Published and pinned above the feed. It is live now."
          : "Published to the feed. It is live now.",
      );
      refreshAll();
    } finally {
      setPublishing(false);
    }
  };

  const handlePin = async (poem: AdminPoem) => {
    setPinningId(poem.id);
    try {
      const result = await setPoemFeatured(poem.id, !poem.featured);
      if (!result.success) {
        toast.error(result.error || "Could not update the pin.");
        return;
      }
      toast.success(poem.featured ? "Unpinned from the top." : "Pinned above the feed.");
      refreshAll();
    } finally {
      setPinningId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const res = await deleteAdminPoem(deleteTarget.id);
      if (!res.success) {
        toast.error(res.error || "Could not delete the verse.");
        return;
      }
      removeFeedPoem(qc, deleteTarget.id);
      set((s) => ({ poems: s.poems.filter((p) => p.id !== deleteTarget.id) }));
      toast.success("Verse removed from the feed.");
      setDeleteTarget(null);
      refreshAll();
    } finally {
      setDeleting(false);
    }
  };

  const handleResolveReport = async (report: AdminReport, status: "reviewed" | "removed") => {
    setResolvingId(report.id);
    try {
      const res = await resolveAdminReport(report.id, status);
      if (!res.success) {
        toast.error(res.error || "Could not resolve report.");
        return;
      }
      if (status === "removed" && report.targetType === "poem") {
        removeFeedPoem(qc, report.targetId);
      }
      toast.success(
        status === "removed" ? "Reported content removed." : "Report marked as reviewed.",
      );
      refreshAll();
    } finally {
      setResolvingId(null);
    }
  };

  const handleSignOut = async () => {
    await signOut();
    set({ user: null });
    setSession(null);
    setUnauthenticated(true);
    setNetworkError(false);
    nav({ to: "/auth", search: { mode: "signin" } });
  };

  if (checking) {
    return (
      <div className="grid min-h-[60vh] place-items-center bg-secondary">
        <div className="text-center">
          <Loader2 className="mx-auto size-6 animate-spin text-royal" />
          <p className="mt-3 text-sm text-muted-foreground">Opening the editor's desk…</p>
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="bg-secondary px-3.5 py-10 sm:px-6 sm:py-16 md:py-20">
        <div className={cn(card, "mx-auto max-w-xl p-6 text-center sm:p-10")}>
          <div className="mx-auto grid size-14 place-items-center rounded-full bg-wash text-royal">
            <ShieldCheck className="size-7" />
          </div>
          <p className="mt-5 font-mono text-[11px] font-semibold uppercase tracking-[0.18em] text-gold-ink">
            Private editorial desk
          </p>
          <h1 className="mt-2 font-serif text-2xl font-semibold text-ink sm:text-4xl">
            The Editor's Desk
          </h1>

          {unauthenticated ? (
            <>
              <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                Sign in with the editor account to see the mushaira's numbers, publish a shayari,
                pin featured verses, and moderate reports.
              </p>
              <form onSubmit={handleInlineSignIn} className="mt-6 space-y-3 text-left">
                <div>
                  <label className={label} htmlFor="admin-email">
                    Editor email
                  </label>
                  <input
                    id="admin-email"
                    type="email"
                    required
                    autoComplete="email"
                    value={loginEmail}
                    onChange={(e) => setLoginEmail(e.target.value)}
                    placeholder="dikshanti@ekkhwaab.com"
                    className={input}
                  />
                </div>
                <div>
                  <label className={label} htmlFor="admin-password">
                    Password
                  </label>
                  <input
                    id="admin-password"
                    type="password"
                    required
                    autoComplete="current-password"
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    placeholder="Enter editor password"
                    className={input}
                  />
                </div>
                <div className="flex flex-wrap gap-2.5 pt-2">
                  <button type="submit" disabled={signingIn} className={cn(btnPrimary, "flex-1")}>
                    {signingIn ? (
                      <span className="flex items-center justify-center gap-2">
                        <Loader2 className="size-4 animate-spin" /> Signing in…
                      </span>
                    ) : (
                      "Sign in to Editor Desk"
                    )}
                  </button>
                  <Link to="/feed" className={btnOutline}>
                    Back to feed
                  </Link>
                </div>
              </form>
            </>
          ) : networkError ? (
            <>
              <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                {accessError ||
                  "The Ek Khwaab backend API could not be reached from this browser."}
              </p>
              <div className="mt-5 rounded-2xl border border-hairline bg-secondary/60 p-4 text-left text-xs leading-relaxed text-muted-foreground">
                <p className="font-semibold text-ink">Checklist if CORS or 405/502 appears</p>
                <ol className="mt-1.5 list-inside list-decimal space-y-1">
                  <li>
                    In Render Settings, set <code className="rounded bg-muted px-1 py-0.5 font-mono">Root Directory</code> to{" "}
                    <code className="rounded bg-muted px-1 py-0.5 font-mono">render-api</code> and Start Command to{" "}
                    <code className="rounded bg-muted px-1 py-0.5 font-mono">node server.mjs</code>.
                  </li>
                  <li>
                    Confirm <code className="rounded bg-muted px-1 py-0.5 font-mono">/ready</code> returns JSON with{" "}
                    <code className="rounded bg-muted px-1 py-0.5 font-mono">"ready": true</code>.
                  </li>
                  <li>
                    Confirm Hostinger serves the matching <code className="rounded bg-muted px-1 py-0.5 font-mono">dist.zip</code> build and purge cache.
                  </li>
                </ol>
              </div>
              <div className="mt-6 flex flex-wrap justify-center gap-2.5">
                <button
                  type="button"
                  onClick={() => void loadAdminSession()}
                  className={btnPrimary}
                >
                  <RefreshCw className="size-4" /> Retry connection
                </button>
                <Link to="/feed" className={btnOutline}>
                  Back to the feed
                </Link>
              </div>
            </>
          ) : (
            <>
              <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                {accessError || "This account does not have editor access yet."}
              </p>
              <div className="mt-5 rounded-2xl border border-hairline bg-secondary/60 p-4 text-left text-xs leading-relaxed text-muted-foreground">
                <p className="font-semibold text-ink">How to grant access in Neon</p>
                <ol className="mt-1.5 list-inside list-decimal space-y-1">
                  <li>Open Neon Console → SQL Editor for your Ek Khwaab database.</li>
                  <li>
                    Insert the verified user ID into{" "}
                    <code className="rounded bg-muted px-1 py-0.5 font-mono">public.app_admins</code>{" "}
                    or set{" "}
                    <code className="rounded bg-muted px-1 py-0.5 font-mono">
                      neon_auth."user".role = 'admin'
                    </code>
                    .
                  </li>
                  <li>Sign out and back in so the fresh session reaches this browser.</li>
                </ol>
              </div>
              <div className="mt-6 flex flex-wrap justify-center gap-2.5">
                <button type="button" onClick={handleSignOut} className={btnOutline}>
                  <LogOut className="size-4" /> Sign out
                </button>
                <Link to="/feed" className={btnPrimary}>
                  Back to the feed
                </Link>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="bg-secondary/70">
      <div className="mx-auto max-w-6xl px-3.5 py-7 sm:px-6 sm:py-10 md:px-12 md:py-14">
        {/* Header */}
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.18em] text-gold-ink">
              Ek Khwaab · Editor's Desk
            </p>
            <h1 className="mt-1.5 font-serif text-2xl font-semibold text-ink sm:text-4xl">
              A quiet view of the mushaira.
            </h1>
            <p className="mt-1.5 max-w-xl text-xs leading-relaxed text-muted-foreground sm:text-sm">
              The numbers, the new voices, and the verses readers are lifting above the rest.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2 rounded-full border border-hairline bg-card px-3 py-1.5">
              <span className="grid size-6 place-items-center rounded-full bg-wash font-serif text-xs font-bold text-royal">
                {session.penName[0]?.toUpperCase()}
              </span>
              <span className="text-[11px] font-medium text-ink sm:text-xs">
                @{session.penName}
              </span>
              <span className="rounded-full bg-gold-line/40 px-2 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-wider text-gold-ink">
                Admin
              </span>
            </div>
            <button
              type="button"
              onClick={refreshAll}
              disabled={dashboard.isFetching || poemsLibrary.isFetching}
              className={cn(btnGhost, "px-2.5 py-2")}
              aria-label="Refresh dashboard"
            >
              <RefreshCw
                className={cn(
                  "size-4",
                  (dashboard.isFetching || poemsLibrary.isFetching) && "animate-spin",
                )}
              />
            </button>
            <button type="button" onClick={handleSignOut} className={cn(btnOutline, "px-2.5 py-2")}>
              <LogOut className="size-4" />
            </button>
          </div>
        </div>

        {data?.error && (
          <div className="mt-5 flex items-start gap-2 rounded-xl border border-crimson/25 bg-crimson/5 px-3.5 py-3 text-xs leading-relaxed text-crimson">
            <AlertCircle className="mt-0.5 size-4 shrink-0" />
            <span>
              Some analytics could not load: {data.error}. Publishing still works; the admin
              migration removes these read limits.
            </span>
          </div>
        )}

        {/* Numbers */}
        <div className="mt-6 grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3 lg:grid-cols-6">
          <StatCard
            label="Poets"
            value={data?.totals.poets ?? 0}
            hint="Pen names in the directory"
            icon={Users}
          />
          <StatCard
            label="Shayaris"
            value={data?.totals.poems ?? 0}
            hint="Verses published live"
            icon={Feather}
            accent
          />
          <StatCard
            label="Daad"
            value={data?.totals.daad ?? 0}
            hint="Appreciations given"
            icon={Heart}
          />
          <StatCard
            label="Hashiya"
            value={data?.totals.comments ?? 0}
            hint="Comments on verses"
            icon={MessageCircle}
          />
          <StatCard
            label="New poets"
            value={data?.activity.newPoets7d ?? 0}
            hint="Joined in the last 7 days"
            icon={Sparkles}
          />
          <StatCard
            label="Active poets"
            value={data?.activity.activePoets7d ?? 0}
            hint="Published in the last 7 days"
            icon={BarChart3}
          />
        </div>

        <div className="mt-6 grid gap-4 lg:grid-cols-[1.02fr_0.98fr] lg:gap-5">
          {/* Publish */}
          <section className={cn(card, "p-4 sm:p-6")}>
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-gold-ink">
                  Publish
                </p>
                <h2 className="mt-1 font-serif text-xl font-semibold text-ink sm:text-2xl">
                  Place a verse on the desk
                </h2>
                <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground sm:text-xs">
                  Published as <span className="font-medium text-ink">@{session.penName}</span> ·{" "}
                  <span className="font-mono">{session.poetId}</span>
                </p>
              </div>
              <Feather className="size-5 text-royal/60" />
            </div>

            <div className="mt-4">
              <label className={label} htmlFor="admin-verse">
                The shayari
              </label>
              <textarea
                id="admin-verse"
                value={text}
                onChange={(event) => setText(event.target.value)}
                rows={5}
                placeholder={
                  "Tumhare baad bhi mehfil mein roshni thi,\nBas ek sitara kam tha mere naam ka."
                }
                className={cn(input, "font-serif text-base leading-relaxed sm:text-lg")}
              />
              <p className="mt-1 text-[11px] text-subtle">
                One line per row. Two lines make a sher.
              </p>
            </div>

            <div className="mt-3">
              <label className={label}>Mood</label>
              <div className="flex flex-wrap gap-1.5">
                {MOODS.map((option) => (
                  <button
                    key={option}
                    type="button"
                    onClick={() => setMood(option)}
                    className={chip(mood === option)}
                  >
                    {option}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
              <div>
                <label className={label} htmlFor="admin-format">
                  Form
                </label>
                <select
                  id="admin-format"
                  value={format}
                  onChange={(event) => setFormat(event.target.value)}
                  className={input}
                >
                  {FORMATS.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={label} htmlFor="admin-tags">
                  Tags &amp; Poet Credit (optional)
                </label>
                <input
                  id="admin-tags"
                  type="text"
                  value={tagsDraft}
                  onChange={(event) => setTagsDraft(event.target.value)}
                  placeholder="Lucky, betiii, Aadat"
                  className={input}
                />
              </div>
            </div>

            <div className="mt-3 flex flex-wrap gap-2">
              <label className="flex flex-1 cursor-pointer items-center gap-2 rounded-xl border border-hairline bg-background px-3 py-2.5 text-[11px] font-medium text-ink sm:text-xs">
                <input
                  type="checkbox"
                  checked={pin}
                  onChange={(event) => setPin(event.target.checked)}
                  className="size-3.5 accent-[var(--royal)]"
                />
                Pin above the feed
              </label>
              <label className="flex flex-1 cursor-pointer items-center gap-2 rounded-xl border border-hairline bg-background px-3 py-2.5 text-[11px] font-medium text-ink sm:text-xs">
                <input
                  type="checkbox"
                  checked={autoTranslate}
                  onChange={(event) => setAutoTranslate(event.target.checked)}
                  className="size-3.5 accent-[var(--royal)]"
                />
                Auto-translate (HI / UR / EN)
              </label>
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
              <p className="text-[11px] leading-snug text-subtle">
                {pin
                  ? "Pinned verses stay above the chronological stream."
                  : "The verse appears in chronological order."}
              </p>
              <button
                type="button"
                onClick={handlePublish}
                disabled={publishing}
                className={btnPrimary}
              >
                {publishing ? (
                  <span className="flex items-center gap-1.5">
                    <Loader2 className="size-4 animate-spin" /> Publishing…
                  </span>
                ) : (
                  <>
                    <Feather className="size-4" /> {pin ? "Publish & pin" : "Publish"}
                  </>
                )}
              </button>
            </div>
          </section>

          {/* Best shayaris */}
          <section className={cn(card, "p-4 sm:p-6")}>
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-gold-ink">
                  Best shayaris
                </p>
                <h2 className="mt-1 font-serif text-xl font-semibold text-ink sm:text-2xl">
                  Lifted by readers
                </h2>
              </div>
              <Crown className="size-5 text-gold-ink/70" />
            </div>

            <div className="mt-3 divide-y divide-hairline">
              {dashboard.isLoading && (
                <div className="space-y-3 py-4">
                  {[0, 1, 2].map((key) => (
                    <div key={key} className="h-14 animate-pulse rounded-xl bg-muted/70" />
                  ))}
                </div>
              )}
              {!dashboard.isLoading && !topPoems.length && (
                <p className="py-8 text-center text-xs text-muted-foreground">
                  No shayaris yet. Publish the first one from the desk.
                </p>
              )}
              {topPoems.map((poem, index) => (
                <article key={poem.id} className="flex items-start gap-2.5 py-2.5">
                  <span className="mt-0.5 w-4 shrink-0 font-serif text-sm font-bold text-gold-ink/70">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <div className="min-w-0 flex-1">
                    <Link
                      to="/poetry/$slug"
                      params={{ slug: poem.id }}
                      className="line-clamp-2 font-serif text-[13px] italic leading-snug text-ink transition hover:text-royal sm:text-sm"
                    >
                      {twoLines(poem.lines)}
                    </Link>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-subtle sm:text-[11px]">
                      <span className="font-medium text-muted-foreground">{poem.poet}</span>
                      <span aria-hidden>·</span>
                      <span>{poem.mood}</span>
                      <span aria-hidden>·</span>
                      <span className="inline-flex items-center gap-0.5">
                        <Heart className="size-2.5" /> {poem.daad}
                      </span>
                      {poem.featured && (
                        <span className="rounded-full bg-gold-line/35 px-1.5 py-px font-semibold text-gold-ink">
                          Pinned
                        </span>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handlePin(poem)}
                    disabled={pinningId === poem.id}
                    className={cn(
                      "mt-0.5 grid size-7 shrink-0 place-items-center rounded-full border border-hairline text-subtle transition hover:border-royal hover:text-royal",
                      poem.featured && "border-royal/30 bg-wash text-royal",
                    )}
                    aria-label={poem.featured ? "Unpin this verse" : "Pin this verse"}
                    title={poem.featured ? "Unpin" : "Pin to the top"}
                  >
                    {pinningId === poem.id ? (
                      <Loader2 className="size-3 animate-spin" />
                    ) : poem.featured ? (
                      <PinOff className="size-3" />
                    ) : (
                      <Pin className="size-3" />
                    )}
                  </button>
                </article>
              ))}
            </div>
          </section>
        </div>

        <div className="mt-4 grid gap-4 lg:grid-cols-[1.35fr_0.65fr] lg:gap-5">
          {/* Top poets */}
          <section className={cn(card, "p-4 sm:p-6")}>
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-gold-ink">
                  Top poets
                </p>
                <h2 className="mt-1 font-serif text-xl font-semibold text-ink sm:text-2xl">
                  Voices carrying the mehfil
                </h2>
              </div>
              <BookOpen className="size-5 text-royal/60" />
            </div>

            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[26rem] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-hairline font-mono text-[10px] uppercase tracking-wider text-subtle">
                    <th className="py-2 pr-3 font-medium">Poet</th>
                    <th className="px-2 py-2 text-right font-medium">Verses</th>
                    <th className="px-2 py-2 text-right font-medium">Daad</th>
                    <th className="py-2 pl-2 text-right font-medium">Last verse</th>
                  </tr>
                </thead>
                <tbody>
                  {topPoets.map((poet) => (
                    <tr key={poet.poetId} className="border-b border-hairline/70 last:border-0">
                      <td className="py-2 pr-3">
                        <span className="font-medium text-ink">{poet.penName}</span>
                        <span className="ml-1.5 font-mono text-[10px] text-subtle">
                          {poet.poetId}
                        </span>
                      </td>
                      <td className="px-2 py-2 text-right tabular-nums text-muted-foreground">
                        {poet.poems}
                      </td>
                      <td className="px-2 py-2 text-right font-semibold tabular-nums text-royal">
                        {poet.daad}
                      </td>
                      <td className="py-2 pl-2 text-right text-[11px] text-subtle">
                        {relativeTime(poet.lastPublished)}
                      </td>
                    </tr>
                  ))}
                  {!topPoets.length && (
                    <tr>
                      <td colSpan={4} className="py-8 text-center text-muted-foreground">
                        Poet rankings appear after the first verses are published.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* New voices */}
          <section className={cn(card, "p-4 sm:p-6")}>
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-gold-ink">
                  New voices
                </p>
                <h2 className="mt-1 font-serif text-xl font-semibold text-ink sm:text-2xl">
                  Recently joined
                </h2>
              </div>
              <Sparkles className="size-5 text-gold-ink/70" />
            </div>
            <ul className="mt-3 space-y-2.5">
              {recentPoets.map((poet) => (
                <li key={poet.poetId} className="flex items-center gap-2.5">
                  <span className="grid size-7 shrink-0 place-items-center rounded-full bg-wash font-serif text-[11px] font-bold text-royal">
                    {poet.penName[0]?.toUpperCase() ?? "?"}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-ink">
                      {poet.penName}
                    </span>
                    <span className="block font-mono text-[10px] text-subtle">{poet.poetId}</span>
                  </span>
                  <span className="shrink-0 text-[10px] text-subtle">
                    {relativeTime(poet.joinedAt)}
                  </span>
                </li>
              ))}
              {!recentPoets.length && (
                <li className="py-6 text-center text-xs text-muted-foreground">
                  New pen names will appear here.
                </li>
              )}
            </ul>
          </section>
        </div>

        {/* Moderation Library: search, pin, and delete any live verse */}
        <section className={cn(card, "mt-4 p-4 sm:p-6")}>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-gold-ink">
                Moderation Library
              </p>
              <h2 className="mt-1 font-serif text-xl font-semibold text-ink sm:text-2xl">
                Manage published verses
              </h2>
            </div>
            <div className="relative w-full sm:w-72">
              <Search className="absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-subtle" />
              <input
                type="search"
                value={poemSearch}
                onChange={(e) => setPoemSearch(e.target.value)}
                placeholder="Search verses, tags, pen name…"
                className={cn(input, "py-2 pl-9 text-xs")}
              />
            </div>
          </div>

          <div className="mt-4 divide-y divide-hairline">
            {poemsLibrary.isLoading && (
              <div className="space-y-2 py-4">
                {[0, 1, 2].map((k) => (
                  <div key={k} className="h-12 animate-pulse rounded-xl bg-muted/70" />
                ))}
              </div>
            )}
            {!poemsLibrary.isLoading && !moderatedPoems.length && (
              <p className="py-6 text-center text-xs text-muted-foreground">
                No matching live verses found in Supabase.
              </p>
            )}
            {moderatedPoems.map((poem) => (
              <div key={poem.id} className="flex items-start justify-between gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <Link
                    to="/poetry/$slug"
                    params={{ slug: poem.id }}
                    className="line-clamp-2 font-serif text-sm italic text-ink hover:text-royal"
                  >
                    {twoLines(poem.lines)}
                  </Link>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-subtle">
                    <span className="font-medium text-muted-foreground">@{poem.poet}</span>
                    <span>·</span>
                    <span>{poem.mood}</span>
                    <span>·</span>
                    <span>{poem.format}</span>
                    <span>·</span>
                    <span>{relativeTime(poem.createdAt)}</span>
                    {poem.featured && (
                      <span className="rounded-full bg-gold-line/35 px-1.5 py-px font-semibold text-gold-ink">
                        Pinned
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handlePin(poem)}
                    disabled={pinningId === poem.id}
                    className={cn(
                      "grid size-8 place-items-center rounded-full border border-hairline text-subtle transition hover:border-royal hover:text-royal",
                      poem.featured && "border-royal/30 bg-wash text-royal",
                    )}
                    title={poem.featured ? "Unpin" : "Pin to top"}
                    aria-label={poem.featured ? "Unpin verse" : "Pin verse"}
                  >
                    {pinningId === poem.id ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : poem.featured ? (
                      <PinOff className="size-3.5" />
                    ) : (
                      <Pin className="size-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeleteTarget(poem)}
                    className="grid size-8 place-items-center rounded-full border border-hairline text-subtle transition hover:border-crimson hover:bg-blush hover:text-crimson"
                    title="Delete verse"
                    aria-label="Delete verse"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Content Reports Moderation Queue */}
        <section className={cn(card, "mt-4 p-4 sm:p-6")}>
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-gold-ink">
                Safety &amp; Moderation
              </p>
              <h2 className="mt-1 font-serif text-xl font-semibold text-ink sm:text-2xl">
                Community reports
              </h2>
            </div>
            <Flag className="size-5 text-crimson/70" />
          </div>

          {reportsQuery.data?.migrationMissing ? (
            <p className="mt-3 rounded-xl border border-hairline bg-secondary/50 p-3 text-xs text-muted-foreground">
              Reports moderation unlocks once{" "}
              <code className="font-mono text-ink">neon/001_schema.sql</code>{" "}
              is applied in Neon Postgres.
            </p>
          ) : !reports.length ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              No pending or past community reports.
            </p>
          ) : (
            <div className="mt-3 divide-y divide-hairline">
              {reports.map((rep) => (
                <div
                  key={rep.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] uppercase text-ink">
                        {rep.targetType}
                      </span>
                      <span
                        className={cn(
                          "rounded-full px-2 py-0.5 font-mono text-[10px] uppercase",
                          rep.status === "pending"
                            ? "bg-blush text-crimson"
                            : rep.status === "removed"
                              ? "bg-ink text-white"
                              : "bg-wash text-royal",
                        )}
                      >
                        {rep.status}
                      </span>
                      <span className="text-[11px] text-subtle">{relativeTime(rep.createdAt)}</span>
                    </div>
                    <p className="mt-1 text-xs font-medium text-ink">{rep.reason}</p>
                    {rep.preview && (
                      <p className="mt-0.5 line-clamp-1 font-serif text-xs italic text-muted-foreground">
                        “{rep.preview}”
                      </p>
                    )}
                  </div>
                  {rep.status === "pending" && (
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        disabled={resolvingId === rep.id}
                        onClick={() => void handleResolveReport(rep, "reviewed")}
                        className={cn(btnOutline, "px-3 py-1.5 text-xs")}
                      >
                        <Check className="size-3.5" /> Dismiss
                      </button>
                      <button
                        type="button"
                        disabled={resolvingId === rep.id}
                        onClick={() => void handleResolveReport(rep, "removed")}
                        className={cn(
                          btnPrimary,
                          "bg-crimson px-3 py-1.5 text-xs hover:bg-crimson/90",
                        )}
                      >
                        <Trash2 className="size-3.5" /> Remove Content
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Latest verses */}
        <section className={cn(card, "mt-4 p-4 sm:p-6")}>
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-gold-ink">
                Latest activity
              </p>
              <h2 className="mt-1 font-serif text-xl font-semibold text-ink sm:text-2xl">
                Freshly inked
              </h2>
            </div>
            <Link
              to="/feed"
              className="inline-flex items-center gap-1 text-[11px] font-medium text-royal hover:underline sm:text-xs"
            >
              Open the feed <ArrowRight className="size-3" />
            </Link>
          </div>

          <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
            {recentPoems.map((poem) => (
              <Link
                key={poem.id}
                to="/poetry/$slug"
                params={{ slug: poem.id }}
                className="group rounded-xl border border-hairline/80 bg-secondary/35 p-3 transition hover:border-royal/40 hover:bg-wash/40"
              >
                <p className="line-clamp-2 font-serif text-[13px] italic leading-snug text-ink group-hover:text-royal sm:text-sm">
                  {twoLines(poem.lines)}
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-subtle sm:text-[11px]">
                  <span className="font-medium text-muted-foreground">{poem.poet}</span>
                  <span aria-hidden>·</span>
                  <span>{poem.format}</span>
                  <span aria-hidden>·</span>
                  <span>{relativeTime(poem.createdAt)}</span>
                  {poem.featured && <span className="font-semibold text-gold-ink">· Pinned</span>}
                </div>
              </Link>
            ))}
            {!recentPoems.length && (
              <p className="py-6 text-center text-xs text-muted-foreground sm:col-span-2">
                The latest published verses will appear here.
              </p>
            )}
          </div>
        </section>

        <p className="mt-5 text-center text-[10px] text-subtle">
          Signed in as {session.email || `@${session.penName}`} · {user?.poetId ?? session.poetId}
        </p>
      </div>

      <Modal
        open={Boolean(deleteTarget)}
        onClose={() => !deleting && setDeleteTarget(null)}
        title="Delete this verse from Ek Khwaab?"
        tone="danger"
        description="This permanently deletes the poem and its likes/comments from the database."
        footer={
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={deleting}
              onClick={() => setDeleteTarget(null)}
              className={btnOutline}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
              className={cn(btnPrimary, "bg-crimson hover:bg-crimson/90")}
            >
              {deleting ? "Deleting…" : "Confirm Delete"}
            </button>
          </div>
        }
      >
        {deleteTarget && (
          <p className="rounded-xl bg-blush/50 p-3 font-serif text-sm italic text-ink">
            {twoLines(deleteTarget.lines)}
          </p>
        )}
      </Modal>
    </div>
  );
}
