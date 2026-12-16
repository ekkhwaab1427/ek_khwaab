import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { Heart, Palette, Share2, ShieldCheck, Sparkles, Languages, Image as Img, ArrowRight, ChevronLeft, ChevronRight, Bookmark, Linkedin, Mail, BookOpen } from "lucide-react";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { POEMS, poetId, getPoemSlug, isLivePoemId, type Poem, type Script } from "@/data/poems";
import { useStore } from "@/lib/store";
import { togglePoemLike, togglePoemBookmark } from "@/lib/poems.service";
import { isFeaturedPoem, patchFeedPoem, useFeed } from "@/lib/feed-cache";
import { sharePoem } from "@/lib/share";
import { useSignInPrompt } from "@/components/SignInPrompt";
import { useDocumentSEO } from "@/hooks/useDocumentSEO";
import { IdBadge, Pill, ScriptSwitch, Verse, btnOutline, btnPrimary, btnRoyal, card } from "@/components/kit";
import { SurpriseVerse } from "@/components/SurpriseVerse";
import { TimeGreeting } from "@/components/TimeGreeting";
import { SeoComparison, SeoFaq } from "@/components/SeoAuthority";
import { cn } from "@/lib/utils";

const HOME_TOPIC_LINKS = [
  ["ai-shayari-generator", "AI Shayari Generator", "Your words, in meter"],
  ["two-line-shayari", "2-Line Shayari", "Do line sher"],
  ["heartbreak-shayari", "Heartbreak & Hijr", "Dard, firaaq, farewell"],
  ["love-shayari", "Love & Ishq", "Unspoken mohabbat"],
  ["loneliness-shayari", "Late Night Tanhai", "2 AM solitude"],
  ["jaun-elia-style-shayari", "Jaun Elia Style", "Existential irony"],
  ["gulzar-style-poetry", "Gulzar Style", "Nostalgic nazms"],
  ["shayari-for-instagram", "Instagram Shayari", "9:16 card-ready"],
] as const;

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Ek Khwaab — First AI-Native Multi-Script Shayari Platform | Hindi, Urdu & Hinglish" },
      {
        name: "description",
        content:
          "Ek Khwaab is the first AI-native multi-script shayari platform. Generate word-seeded poetry in Hinglish, Hindi and Urdu, read ghazals and nazms in 4 scripts, send wax-sealed letters, explore the 7 stages of love, and export 9:16 cards.",
      },
      { name: "author", content: "Dikshanti Jain" },
      { property: "og:title", content: "Ek Khwaab — First AI-Native Multi-Script Shayari Platform" },
      {
        property: "og:description",
        content:
          "Word-seeded AI shayari, instant 3-script reading, anonymous Khwaab Khat letters, Saat Muqaam-e-Ishq, HD 9:16 cards and Hum-Nawa co-listening.",
      },
      { property: "og:url", content: "https://ekkhwaab.in/" },
      { name: "twitter:title", content: "Ek Khwaab — First AI-Native Multi-Script Shayari Platform" },
      {
        name: "twitter:description",
        content:
          "AI shayari in Hinglish, Hindi and Urdu. Read, write, seal a letter, or design a story card.",
      },
    ],
    links: [
      { rel: "canonical", href: "https://ekkhwaab.in/" },
    ],
  }),
  component: Home,
});

const FEATURES = [
  { i: ShieldCheck, t: "100% Masked Identity", d: "Your real details stay private. Only your pen name and #EK-ID ever represent you." },
  { i: Sparkles, t: "Word-to-Verse AI Co-Writer", d: "Give 3–5 of your own words and let AI weave them into metered shayari." },
  { i: Languages, t: "Instant Multi-Script Reader", d: "Read any poem in Hinglish, Hindi or Urdu with a single click." },
  { i: Img, t: "High-Res Card Studio & Secret Letters", d: "Download 9:16 story cards, or send wax-sealed riddle letters." },
];

function Home() {
  useDocumentSEO({
    title: "Ek Khwaab — First AI-Native Multi-Script Shayari Platform | Hindi, Urdu & Hinglish",
    description:
      "Ek Khwaab is the first AI-native multi-script shayari platform. Generate word-seeded poetry in Hinglish, Hindi and Urdu, read ghazals and nazms in 4 scripts, send wax-sealed letters, explore the 7 stages of love, and export 9:16 cards.",
    canonicalPath: "/",
  });
  const [s, setS] = useState<Script>("hinglish");
  const { liked, saved, set, user } = useStore();
  const nav = useNavigate();
  const qc = useQueryClient();
  const { promptSignIn } = useSignInPrompt();
  const demo = POEMS[0]!;
  const on = liked.includes(demo.id);
  const canWrite = Boolean(user && !user.guest);
  const { data: liveFeed } = useFeed(user?.poetId ?? "anon");
  const allPoems = liveFeed?.poems ?? POEMS;

  const [counts, setCounts] = useState<Record<string, number>>({});
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const daadOf = (poem: { id: string; daad: number }) =>
    isLivePoemId(poem.id) ? (counts[poem.id] ?? poem.daad) : poem.daad + (liked.includes(poem.id) ? 1 : 0);

  // Featured & new shayaris (live pinned + Lucky & betiii collection)
  const featuredPoems = allPoems.filter(isFeaturedPoem);
  const tickerPoems = (featuredPoems.length ? featuredPoems : POEMS).slice(0, 8);
  const [tickerIndex, setTickerIndex] = useState(0);
  const safeTickerIdx = tickerIndex % tickerPoems.length;
  const activeTickerPoem = tickerPoems[safeTickerIdx]!;
  const tickerLines = activeTickerPoem[s]?.length ? activeTickerPoem[s] : activeTickerPoem.hinglish;
  const tickerLine0 = tickerLines[0] ?? "";
  const tickerPreview =
    tickerLine0.length > 0 && tickerLine0.length < 22 && tickerLines[1]
      ? `${tickerLine0} — ${tickerLines[1]}`
      : tickerLine0;

  // Classic archive couplets
  const curatedPoems = POEMS.slice(0, 6);

  const toggleExpand = (id: string) =>
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));

  const renderHomePoemCard = (poem: Poem) => {
    const isLiked = liked.includes(poem.id);
    const isSaved = saved.includes(poem.id);
    const lines = poem[s]?.length ? poem[s] : poem.hinglish;
    const isLong = lines.length > 6;
    const isExpanded = Boolean(expandedIds[poem.id]);
    const visibleLines = isLong && !isExpanded ? lines.slice(0, 6) : lines;
    const badgeId = !isLivePoemId(poem.id) ? poetId(poem.takhallus) : poem.shayarUid || poetId(poem.takhallus);

    return (
      <article
        key={poem.id}
        className={cn(card, "flex flex-col justify-between p-4 sm:p-6 md:p-8 transition hover:shadow-float")}
      >
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 sm:gap-2">
              <span className="text-sm font-semibold text-ink sm:text-base">@{poem.takhallus}</span>
              <IdBadge id={badgeId} />
              <Pill tone="blue">{poem.mood}</Pill>
            </div>
            <span className="rounded-full bg-wash px-2 py-0.5 font-mono text-[10px] font-medium text-wash-foreground sm:text-[11px]">
              {poem.format}
            </span>
          </div>

          <div className="py-5 sm:py-7">
            <Verse lines={visibleLines} script={s} />
            {isLong && (
              <div className="mt-3 text-center">
                <button
                  type="button"
                  onClick={() => toggleExpand(poem.id)}
                  className="rounded-full border border-gold-line bg-cashmere px-3 py-1 text-[11px] font-semibold text-gold-ink transition hover:bg-cashmere-hover"
                >
                  {isExpanded ? "Show less" : `Read full shayari (${lines.length} lines)`}
                </button>
              </div>
            )}
            {poem.tags && poem.tags.length > 0 && (
              <div className="mt-4 flex flex-wrap items-center justify-center gap-1.5 sm:gap-2">
                {poem.tags
                  .filter((tag) => tag !== "#__ek_featured")
                  .map((tag) => (
                    <span
                      key={tag}
                      onClick={() => nav({ to: "/feed", search: { q: tag.replace(/^#/, "") } })}
                      className="cursor-pointer rounded-full bg-wash/80 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-royal transition-all hover:bg-royal hover:text-white sm:text-xs"
                    >
                      {tag.startsWith("#") ? tag : `#${tag}`}
                    </span>
                  ))}
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-3 sm:pt-4">
          <div className="flex items-center gap-1 sm:gap-2">
            <button
              type="button"
              onClick={() => void toggleLiked(poem.id, poem.daad)}
              className={cn(
                "flex items-center gap-1 rounded-full px-2.5 py-1 text-xs transition sm:px-3 sm:py-1.5 sm:text-sm",
                isLiked ? "bg-blush font-semibold text-crimson" : "text-muted-foreground hover:bg-muted hover:text-ink"
              )}
            >
              <Heart className={cn("size-3.5 sm:size-4", isLiked && "fill-current text-crimson")} />
              <span>{daadOf(poem) > 0 ? daadOf(poem) : "Appreciate"}</span>
            </button>

            <button
              type="button"
              onClick={() => void toggleSaved(poem.id)}
              className={cn(
                "rounded-full p-1.5 transition sm:p-2",
                isSaved ? "text-royal" : "text-muted-foreground hover:bg-muted hover:text-ink"
              )}
              title={isSaved ? "Saved" : "Save"}
              aria-label="Save poem"
            >
              <Bookmark className={cn("size-3.5 sm:size-4", isSaved && "fill-current text-royal")} />
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <Link
              to="/poetry/$slug"
              params={{ slug: getPoemSlug(poem) }}
              className={cn(btnOutline, "py-1 px-2.5 text-xs sm:py-1.5 sm:px-3")}
            >
              <BookOpen className="size-3 sm:size-3.5" /> Read Full
            </Link>
            <button
              type="button"
              onClick={() => {
                set({ studio: { lines: lines, penName: poem.takhallus } });
                nav({ to: "/studio" });
              }}
              className={cn(btnOutline, "py-1 px-2.5 text-xs sm:py-1.5 sm:px-3")}
            >
              <Palette className="size-3 sm:size-3.5" /> Studio
            </button>
          </div>
        </div>
      </article>
    );
  };

  const toggleLiked = async (poemId: string, baseDaad: number) => {
    if (!canWrite || !user) {
      promptSignIn("appreciate");
      return;
    }
    const isOn = liked.includes(poemId);

    // Curated archive verses are not database rows; keep the appreciation
    // personal instead of attempting an insert that cannot succeed.
    if (!isLivePoemId(poemId)) {
      set((st) => ({
        liked: isOn ? st.liked.filter((x) => x !== poemId) : [...st.liked, poemId],
      }));
      return;
    }

    const next = Math.max(0, baseDaad + (isOn ? -1 : 1));
    const previous = liked;

    setCounts((c) => ({ ...c, [poemId]: next }));
    set((st) => ({
      liked: st.liked.includes(poemId) ? st.liked.filter((x) => x !== poemId) : [...st.liked, poemId],
    }));
    patchFeedPoem(qc, poemId, { daad: next });

    const res = await togglePoemLike(poemId, user.poetId, isOn);
    if (!res.success) {
      setCounts((c) => ({ ...c, [poemId]: baseDaad }));
      set({ liked: previous });
      patchFeedPoem(qc, poemId, { daad: baseDaad });
      toast.error(res.error || "Could not update your appreciation.");
    }
  };

  const toggleSaved = async (poemId: string) => {
    if (!canWrite || !user) {
      promptSignIn("save");
      return;
    }
    const isSaved = saved.includes(poemId);
    const previous = saved;
    set((st) => ({
      saved: isSaved ? st.saved.filter((x) => x !== poemId) : [...st.saved, poemId],
    }));

    // Local collection for curated archive verses.
    if (!isLivePoemId(poemId)) {
      toast.success(isSaved ? "Removed from Saved Poems" : "Saved to your collection");
      return;
    }

    const res = await togglePoemBookmark(poemId, user.poetId, isSaved);
    if (!res.success) {
      set({ saved: previous });
      toast.error(res.error || "Could not update your saved poems.");
      return;
    }
    toast.success(isSaved ? "Removed from Saved Poems" : "Saved to your collection");
  };

  return (
    <div>
      {/* Hero Section */}
      <section className="mx-auto grid max-w-6xl items-center gap-8 px-4 py-8 sm:px-6 sm:py-12 md:gap-14 md:px-12 md:py-18 lg:grid-cols-[1.1fr_1fr]">
        <div>
          <div className="mb-4 flex items-center gap-2.5 sm:mb-6">
            <img src="/logo-icon.png" alt="Ek Khwaab Insignia" className="size-8 sm:size-10 object-contain drop-shadow-sm" />
            <span className="rounded-full bg-wash px-3 py-1 text-[11px] font-semibold tracking-wide text-royal sm:px-4 sm:py-1.5 sm:text-xs">
              ANONYMOUS LITERARY SANCTUARY
            </span>
            <TimeGreeting />
          </div>
          <h1 className="mt-3 text-3xl font-semibold leading-[1.15] tracking-tight text-ink sm:text-4xl md:text-5xl lg:text-6xl">
            Where unspoken feelings find their verse, <span className="italic text-crimson">anonymously.</span>
          </h1>
          <p className="mt-4 max-w-xl text-sm leading-relaxed text-muted-foreground sm:text-base md:text-lg">
            Write, read, and share deep poetry in Hinglish, Hindi, Urdu, and English. Your real identity stays private—only your pen name and words appear in the feed.
          </p>
          <div className="mt-6 flex flex-wrap items-center gap-3 sm:mt-8 sm:gap-4">
            <Link to="/feed" className={cn(btnPrimary, "px-5 py-2.5 text-xs sm:px-6 sm:py-3 sm:text-sm md:text-base")}>
              Explore Poetry Feed
            </Link>
            <Link to="/auth" search={{ mode: "signup" }} className={cn(btnOutline, "px-5 py-2.5 text-xs sm:px-6 sm:py-3 sm:text-sm md:text-base")}>
              Create Your Pen Name
            </Link>
            <SurpriseVerse className="px-5 py-2.5 text-xs sm:px-6 sm:py-3 sm:text-sm md:text-base" />
          </div>
        </div>

        {/* Interactive Featured Poetry Card */}
        <div className="rounded-3xl border border-hairline bg-card p-4 sm:p-6 md:p-8 shadow-float">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-ink sm:text-base">@{demo.takhallus}</span>
              <IdBadge id={poetId(demo.takhallus)} />
              <Pill tone="red">{demo.mood}</Pill>
            </div>
            <ScriptSwitch value={s} onChange={setS} />
          </div>
          <div className="py-6 sm:py-8 md:py-10">
            <Verse lines={demo[s]} script={s} />
            {demo.tags && demo.tags.length > 0 && (
              <div className="mt-6 flex flex-wrap items-center justify-center gap-1.5 sm:gap-2">
                {demo.tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-full bg-wash/80 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-royal sm:text-xs"
                  >
                    {tag.startsWith("#") ? tag : `#${tag}`}
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 border-t border-hairline pt-3 sm:pt-4">
            <button
              type="button"
              onClick={() => void toggleLiked(demo.id, demo.daad)}
              className={cn(btnOutline, "py-1.5 px-3 text-xs sm:text-sm", on && "border-crimson text-crimson")}
            >
              <Heart className={cn("size-3.5 sm:size-4", on && "fill-current text-crimson")} />
              <span>{daadOf(demo) > 0 ? daadOf(demo) : "Appreciate"}</span>
            </button>
            <Link
              to="/studio"
              onClick={() => set({ studio: { lines: demo[s], penName: demo.takhallus } })}
              className={cn(btnOutline, "py-1.5 px-3 text-xs sm:text-sm")}
            >
              <Palette className="size-3.5 sm:size-4" />
              <span>Studio</span>
            </Link>
            <Link
              to="/poetry/$slug"
              params={{ slug: getPoemSlug(demo) }}
              className={cn(btnOutline, "py-1.5 px-3 text-xs sm:text-sm")}
            >
              <BookOpen className="size-3.5 sm:size-4" />
              <span>Read Full</span>
            </Link>
            <button
              type="button"
              onClick={() => void sharePoem(demo, s)}
              className={cn(btnOutline, "py-1.5 px-3 text-xs sm:text-sm")}
            >
              <Share2 className="size-3.5 sm:size-4" />
              <span>Share</span>
            </button>
          </div>
          <p className="mt-3 text-[11px] text-subtle sm:text-xs">Tap any underlined word to view vocabulary meaning in Lughat.</p>
        </div>
      </section>

      {/* Featured Couplet Showcase (Tranquil, No auto-sliding page shifts) */}
      <section className="border-y border-hairline bg-wash/40 py-4 sm:py-5">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-3 px-4 sm:px-6 md:flex-row md:px-12">
          <div className="flex items-center gap-2.5">
            <span className="flex items-center gap-1 rounded-full bg-blush px-2.5 py-0.5 font-mono text-[10px] font-semibold text-crimson sm:text-xs">
              <Sparkles className="size-3 sm:size-3.5" /> FEATURED
            </span>
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span>@{activeTickerPoem.takhallus}</span>
              <IdBadge id={poetId(activeTickerPoem.takhallus)} />
            </div>
          </div>

          <Link
            to="/poetry/$slug"
            params={{ slug: getPoemSlug(activeTickerPoem) }}
            className="text-center font-serif text-base italic text-ink transition hover:text-crimson sm:text-lg md:px-6"
          >
            <p>"{tickerPreview}"</p>
          </Link>

          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-label="Previous featured verse"
              onClick={() => setTickerIndex((prev) => (prev - 1 + tickerPoems.length) % tickerPoems.length)}
              className="rounded-full border border-hairline bg-background p-1.5 text-muted-foreground transition hover:text-ink"
            >
              <ChevronLeft className="size-3.5 sm:size-4" />
            </button>
            <span className="font-mono text-[11px] text-subtle sm:text-xs">
              {safeTickerIdx + 1}/{tickerPoems.length}
            </span>
            <button
              type="button"
              aria-label="Next featured verse"
              onClick={() => setTickerIndex((prev) => (prev + 1) % tickerPoems.length)}
              className="rounded-full border border-hairline bg-background p-1.5 text-muted-foreground transition hover:text-ink"
            >
              <ChevronRight className="size-3.5 sm:size-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                set({ studio: { lines: activeTickerPoem[s], penName: activeTickerPoem.takhallus } });
                nav({ to: "/studio" });
              }}
              className="ml-1 rounded-full border border-hairline bg-background px-2.5 py-1 text-xs font-medium text-royal transition hover:border-royal"
            >
              Studio
            </button>
          </div>
        </div>
      </section>

      {/* Featured New Collection — All 8 Shayaris + Live Feed */}
      <section className="bg-secondary/60 py-8 sm:py-12 md:py-18">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 md:px-12">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <span className="flex items-center gap-1.5 font-mono text-xs font-semibold uppercase tracking-wider text-crimson">
                <Sparkles className="size-3.5 sm:size-4" /> FEATURED COLLECTION · LUCKY &amp; BETIII
              </span>
              <h2 className="mt-1 text-2xl font-semibold text-ink sm:text-3xl md:text-4xl">
                Latest Shayaris &amp; Nazms ({featuredPoems.length})
              </h2>
              <p className="mt-1 text-xs text-muted-foreground sm:text-sm md:text-base">
                Every verse reads in Hinglish, Devanagari Hindi, Nastaliq Urdu, and English.
              </p>
            </div>
            <Link to="/feed" className="inline-flex items-center gap-1 text-xs font-semibold text-royal hover:underline sm:text-sm">
              Open Explore Feed <ArrowRight className="size-3.5 sm:size-4" />
            </Link>
          </div>

          <div className="mt-6 grid gap-4 sm:mt-8 sm:gap-6 md:grid-cols-2">
            {featuredPoems.map(renderHomePoemCard)}
          </div>

          {/* Classic Editor Picks below */}
          <div className="mt-12 border-t border-hairline pt-10">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <span className="font-mono text-xs font-semibold uppercase tracking-wider text-gold-ink">
                  CURATED ARCHIVE
                </span>
                <h2 className="mt-1 text-xl font-semibold text-ink sm:text-2xl">
                  Six classic couplets to begin with
                </h2>
              </div>
              <Link to="/feed" className="inline-flex items-center gap-1 text-xs font-semibold text-royal hover:underline sm:text-sm">
                View All in Feed <ArrowRight className="size-3.5 sm:size-4" />
              </Link>
            </div>

            <div className="mt-5 grid gap-4 sm:mt-6 sm:gap-6 md:grid-cols-2">
              {curatedPoems.map(renderHomePoemCard)}
            </div>
          </div>
        </div>
      </section>

      {/* Crawlable topic hubs — every high-intent pillar is one click from home. */}
      <section aria-labelledby="home-topics-heading" className="bg-background py-8 sm:py-12 md:py-18">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 md:px-12">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <span className="font-mono text-xs font-semibold uppercase tracking-wider text-crimson">Explore by feeling</span>
              <h2 id="home-topics-heading" className="mt-1 text-2xl font-semibold text-ink sm:text-3xl md:text-4xl">
                Shayari for the exact thing you are feeling
              </h2>
              <p className="mt-1 max-w-2xl text-xs text-muted-foreground sm:text-sm md:text-base">
                Eight curated hubs with original commentary, multi-script couplets, vocabulary, and a one-click AI writing prompt.
              </p>
            </div>
            <Link to="/directory" className="inline-flex items-center gap-1 text-xs font-semibold text-royal hover:underline sm:text-sm">
              Full literary index <ArrowRight className="size-3.5 sm:size-4" />
            </Link>
          </div>
          <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {HOME_TOPIC_LINKS.map(([slug, label, sub]) => (
              <Link
                key={slug}
                to="/topic/$topic"
                params={{ topic: slug }}
                className="group rounded-2xl border border-hairline bg-card p-4 transition hover:border-gold hover:shadow-card sm:p-5"
              >
                <h3 className="text-sm font-semibold text-ink group-hover:text-crimson sm:text-base">{label}</h3>
                <p className="mt-1 text-xs text-muted-foreground">{sub}</p>
              </Link>
            ))}
          </div>
        </div>
      </section>

      {/* Why Ek Khwaab Bento Grid */}
      <section className="bg-background py-8 sm:py-12 md:py-18">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 md:px-12">
          <Pill>WHY EK KHWAAB</Pill>
          <h2 className="mt-3 text-2xl font-semibold text-ink sm:text-3xl md:text-4xl">A quieter, cleaner place for poetry</h2>
          <p className="mt-1 text-xs text-muted-foreground sm:text-sm md:text-base">Built to strip away vanity metrics, social anxiety, and digital noise.</p>
          <div className="mt-6 grid gap-4 sm:mt-8 sm:gap-5 md:grid-cols-2 lg:grid-cols-4">
            {FEATURES.map(({ i: I, t, d }, n) => (
              <div key={t} className={cn(card, "p-4 sm:p-6 md:p-8")}>
                <div className={cn("grid size-9 place-items-center rounded-xl sm:size-11", n % 2 ? "bg-blush text-crimson" : "bg-wash text-royal")}>
                  <I className="size-4 sm:size-5" />
                </div>
                <h3 className="mt-4 text-lg font-semibold text-ink sm:mt-5 sm:text-xl">{t}</h3>
                <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground sm:text-sm">{d}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Creator & Founder Section */}
      <section className="border-t border-hairline bg-secondary/40 py-8 sm:py-12 md:py-18">
        <div className="mx-auto max-w-4xl px-4 text-center sm:px-6 md:px-12">
          <div className="mx-auto mb-4 flex justify-center sm:mb-6">
            <img src="/logo.png" alt="Ek Khwaab Official Monogram" className="h-20 sm:h-28 md:h-32 w-auto object-contain drop-shadow-sm transition-transform duration-300 hover:scale-105" />
          </div>
          <Pill tone="blue">ABOUT THE CREATOR</Pill>
          <h2 className="mt-3 font-serif text-2xl font-semibold text-ink sm:text-3xl md:text-4xl">
            "Every heart holds a poem that never found a voice."
          </h2>
          <p className="mx-auto mt-3 max-w-2xl text-xs leading-relaxed text-muted-foreground sm:text-sm md:text-base">
            <strong>Ek Khwaab</strong> was conceptualized, designed, and built by <strong>Dikshanti Jain</strong> to give poetry lovers an intimate, noise-free sanctuary. A platform where words matter more than follower counts, and every poet is sheltered behind an anonymous pen name.
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3 sm:mt-8 sm:gap-4">
            <a
              href="https://www.linkedin.com/in/dikshanti-jain-9345723a7"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-full border border-hairline bg-card px-4 py-2 text-xs font-medium text-ink shadow-sm transition hover:border-royal hover:text-royal sm:px-5 sm:py-2.5 sm:text-sm"
            >
              <Linkedin className="size-3.5 text-royal sm:size-4" />
              <span>Connect on LinkedIn</span>
            </a>
            <a
              href="mailto:jaindikahanti@gmail.com"
              className="inline-flex items-center gap-1.5 rounded-full border border-hairline bg-card px-4 py-2 text-xs font-medium text-muted-foreground shadow-sm transition hover:text-ink sm:px-5 sm:py-2.5 sm:text-sm"
            >
              <Mail className="size-3.5 sm:size-4" />
              <span>jaindikahanti@gmail.com</span>
            </a>
          </div>
        </div>
      </section>

      {/* Below-the-fold authority matrix and visible AEO answers. */}
      <SeoComparison />
      <SeoFaq />
    </div>
  );
}
