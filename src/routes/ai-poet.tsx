import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useQueryClient } from "@tanstack/react-query";
import { useState, useEffect } from "react";
import {
  Loader2,
  RefreshCw,
  Sparkles,
  X,
  Wand2,
  GitCompare,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Copy,
  Check,
  Palette,
  Sliders,
  Bookmark,
  Send,
  Feather,
  Plus,
  BookOpen,
} from "lucide-react";
import { toast } from "sonner";
import {
  composeShayari,
  requestShayariGeneration,
  STYLES,
  POETRY_TYPES,
  POETRY_MOODS,
  SUGGESTED_TAGS,
  type PoemResult,
  type PoeticStyle,
  type PoetryType,
  type PoetryMood,
} from "@/lib/shayar.functions";
import { POEMS, type Script } from "@/data/poems";
import { useStore, uid } from "@/lib/store";
import { useDocumentSEO } from "@/hooks/useDocumentSEO";
import { createPoem } from "@/lib/poems.service";
import { prependFeedPoem } from "@/lib/feed-cache";
import { copyText } from "@/lib/share";
import { useSignInPrompt } from "@/components/SignInPrompt";
import {
  PageHead,
  ScriptSwitch,
  btnOutline,
  btnPrimary,
  btnRoyal,
  card,
  input,
  label,
} from "@/components/kit";
import { SeoComparison } from "@/components/SeoAuthority";
import { cn } from "@/lib/utils";
import { highlightSeeds } from "@/lib/seeds";

export const Route = createFileRoute("/ai-poet")({
  head: () => ({
    meta: [
      { title: "Shayar-e-Khwaab — Word-Seeded AI Shayari Generator | Ek Khwaab" },
      {
        name: "description",
        content:
          "Generate original shayari from your own seed words in Hinglish, Devanagari Hindi, and Nastaliq Urdu. Shayar-e-Khwaab preserves your situation, mood, meter, and script — first AI-native shayari co-writer.",
      },
      { property: "og:title", content: "Shayar-e-Khwaab — Word-Seeded AI Shayari Generator" },
      {
        property: "og:description",
        content: "Context-aware, personalized poetry co-writer across Hinglish, Hindi, and Urdu.",
      },
      { property: "og:url", content: "https://ekkhwaab.in/ai-poet" },
      { name: "twitter:title", content: "Shayar-e-Khwaab — AI Shayari Generator" },
      {
        name: "twitter:description",
        content: "Give 3–6 seed words, get a metered poem in three scripts.",
      },
    ],
    links: [{ rel: "canonical", href: "https://ekkhwaab.in/ai-poet" }],
  }),
  component: AiPoet,
});

const STYLE_CARDS: Record<PoeticStyle, [string, string]> = {
  "Modern Hinglish": ["Modern Hinglish", "Raw, relatable, everyday imagery"],
  "Jaun Elia": ["Jaun Elia Style", "Deep heartbreak with existential irony"],
  Gulzar: ["Gulzar Style", "Nostalgic metaphors & paused time"],
  "Mirza Ghalib": ["Mirza Ghalib Style", "Classical philosophy & paradox"],
};

const POETRY_TYPE_LABELS: Record<PoetryType, { title: string; desc: string }> = {
  shayari: { title: "Shayari / Sher", desc: "A 2-line memorable couplet" },
  ghazal: { title: "Ghazal", desc: "Multi-couplets with radif & qafiya" },
  nazm: { title: "Nazm", desc: "Thematic descriptive poem" },
  micropoetry: { title: "Micro-Poetry", desc: "Compact, minimalist lines" },
  freeverse: { title: "Free Verse", desc: "Azad Nazm with emotional rhythm" },
  rubai: { title: "Rubai", desc: "4-line quatrain (AABA scheme)" },
  caption: { title: "Poetic Caption", desc: "Short, social-ready quote" },
  continue: { title: "Complete My Thought", desc: "Complete an unfinished line" },
  improve: { title: "Improve My Shayari", desc: "Polish draft meter & rhyme" },
  translate: { title: "Translation", desc: "Adapt across Hindi & Urdu scripts" },
};

export function AiPoet() {
  useDocumentSEO({
    title: "Shayar-e-Khwaab — Word-Seeded AI Shayari Generator | Ek Khwaab",
    description:
      "Generate original shayari from your own seed words in Hinglish, Devanagari Hindi, and Nastaliq Urdu. Shayar-e-Khwaab preserves your situation, mood, meter, and script.",
    canonicalPath: "/ai-poet",
  });
  const compose = useServerFn(composeShayari);
  const { set, poems, user } = useStore();
  const nav = useNavigate();
  const qc = useQueryClient();
  const { promptSignIn } = useSignInPrompt();

  // Core Configuration
  const [poetryType, setPoetryType] = useState<PoetryType>("shayari");
  const [situation, setSituation] = useState(
    "I see her every day in college, but cannot start a conversation. I don't want to make her uncomfortable.",
  );

  // Phrases & Keywords
  const [phrases, setPhrases] = useState<string[]>(["Library", "Silent"]);
  const [phraseDraft, setPhraseDraft] = useState("");
  const [isPhraseMandatory, setIsPhraseMandatory] = useState(false);

  // Semantic Themes / Hashtags
  const [selectedTags, setSelectedTags] = useState<string[]>(["#UnspokenFeelings", "#Intezaar"]);
  const [customTagInput, setCustomTagInput] = useState("");

  // Mood & Intensity
  const [mood, setMood] = useState<PoetryMood>("Quiet longing");
  const [intensity, setIntensity] = useState<"Subtle" | "Moderate" | "Deep">("Moderate");

  // Literary Style & Controls
  const [style, setStyle] = useState<PoeticStyle>("Modern Hinglish");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [length, setLength] = useState<"couplet" | "qata" | "short" | "full">("couplet");
  const [vocabComplexity, setVocabComplexity] = useState<"conversational" | "classical">(
    "conversational",
  );
  const [rhymePreference, setRhymePreference] = useState<"rhymed" | "free">("rhymed");
  const [radif, setRadif] = useState("");
  const [qafiya, setQafiya] = useState("");
  const [metaphorDensity, setMetaphorDensity] = useState<"minimal" | "moderate" | "rich">(
    "moderate",
  );
  const [perspective, setPerspective] = useState<"first_person" | "observational">("first_person");
  const [avoidWords, setAvoidWords] = useState("");

  // Original Draft for Continue or Improve
  const [draftText, setDraftText] = useState("");

  // Output & Interaction State
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<PoemResult | null>(null);
  const [script, setScript] = useState<Script>("hinglish");
  const [showComparison, setShowComparison] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [copied, setCopied] = useState(false);

  // Sync draft couplet from feed if available
  useEffect(() => {
    try {
      const savedDraft =
        localStorage.getItem("ek_khwaab_draft_couplet") ||
        localStorage.getItem("ek_khawaab_draft_couplet");
      if (savedDraft && !draftText) {
        setDraftText(savedDraft);
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  const addPhrase = (w: string) => {
    const trimmed = w.trim();
    if (
      trimmed &&
      phrases.length < 6 &&
      !phrases.some((p) => p.toLowerCase() === trimmed.toLowerCase())
    ) {
      setPhrases([...phrases, trimmed]);
    }
    setPhraseDraft("");
  };

  const removePhrase = (w: string) => {
    setPhrases(phrases.filter((p) => p !== w));
  };

  const toggleTag = (tag: string) => {
    if (selectedTags.includes(tag)) {
      setSelectedTags(selectedTags.filter((t) => t !== tag));
    } else if (selectedTags.length < 6) {
      setSelectedTags([...selectedTags, tag]);
    } else {
      toast.error("You can select up to 6 theme tags.");
    }
  };

  const addCustomTag = (e: React.KeyboardEvent | React.MouseEvent) => {
    const raw = customTagInput.trim();
    if (!raw) return;
    const formatted = raw.startsWith("#") ? raw : `#${raw}`;
    if (!selectedTags.includes(formatted) && selectedTags.length < 6) {
      setSelectedTags([...selectedTags, formatted]);
      setCustomTagInput("");
    }
  };

  const run = async () => {
    if (poetryType === "improve" || poetryType === "continue") {
      if (!draftText.trim()) {
        toast.error("Please enter your draft lines first.");
        return;
      }
    } else if (!situation.trim() && phrases.length === 0) {
      toast.error("Please describe your situation or add important words.");
      return;
    }

    setBusy(true);
    try {
      const payload = {
        // Legacy mode/seed fields are still part of ShayarInputPayload and are
        // used by seed highlighting; map them from the rich UI state.
        mode:
          poetryType === "improve"
            ? ("improve" as const)
            : poetryType === "continue"
              ? ("complete" as const)
              : ("words" as const),
        seeds: phrases,
        situation,
        phrases,
        isPhraseMandatory,
        tags: selectedTags,
        poetryType,
        primaryLanguage: script,
        mood,
        intensity,
        length,
        vocabComplexity,
        rhymePreference,
        radif,
        qafiya,
        metaphorDensity,
        perspective,
        avoidWords,
        draftText: poetryType === "improve" || poetryType === "continue" ? draftText : "",
        style,
        poeticStyleLens: STYLE_CARDS[style][1],
      };

      const r = await requestShayariGeneration(payload);

      if (r.error) {
        toast.error(r.error);
      } else if (r.poem) {
        setRes(r.poem);
        setScript("hinglish");
        setIsEditing(false);
        if (poetryType === "improve") setShowComparison(true);
        toast.success("Shayar-e-Khwaab has crafted your verse!");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "";
      toast.error(msg || "The AI poet could not write right now. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  const handleLineChange = (index: number, newText: string) => {
    if (!res) return;
    const currentScriptLines = [...res[script]];
    currentScriptLines[index] = newText;
    setRes({
      ...res,
      [script]: currentScriptLines,
    });
  };

  const chooseContinuation = (opt: { hinglish: string; hindi: string; urdu: string }) => {
    if (!res) return;
    setRes({
      ...res,
      hinglish: [res.hinglish[0]!, opt.hinglish],
      hindi: [res.hindi[0]!, opt.hindi],
      urdu: [res.urdu[0]!, opt.urdu],
    });
    toast.success("Applied continuation to your verse.");
  };

  const copyToClipboard = async () => {
    if (!res) return;
    const val = res[script];
    const lines = Array.isArray(val) ? val.join("\n") : String(val ?? "");
    const ok = await copyText(lines);
    if (!ok) {
      toast.error("Could not copy. Long-press the verse to select it.");
      return;
    }
    setCopied(true);
    toast.success("✓ Shayari copied to clipboard!");
    setTimeout(() => setCopied(false), 2000);
  };

  const savePoem = () => {
    if (!res) return;
    if (!user || user.guest) {
      promptSignIn("save");
      return;
    }
    const newPoemId = uid();
    set((s) => ({
      saved: s.saved.includes(newPoemId) ? s.saved : [...s.saved, newPoemId],
      poems: [
        {
          ...POEMS[0]!,
          id: newPoemId,
          takhallus: s.user?.penName ?? "Shayar",
          format: poetryType.toUpperCase(),
          mood,
          style,
          hinglish: res.hinglish,
          hindi: res.hindi,
          urdu: res.urdu,
          english: [res.english],
          daad: 0,
          muqarrar: 0,
          hashiya: [],
        },
        ...s.poems,
      ],
    }));
    toast.success("Poem saved to Saved Poems");
  };

  const [publishing, setPublishing] = useState(false);
  const publishToFeed = async () => {
    if (!res) return;
    if (!user || user.guest) {
      promptSignIn("write");
      return;
    }
    setPublishing(true);
    try {
      const created = await createPoem({
        shayarUid: user.poetId,
        takhallus: user.penName,
        lines: res.hinglish,
        hinglish: res.hinglish,
        hindi: res.hindi,
        urdu: res.urdu,
        english: res.english ? [res.english] : [],
        sourceScript: "hinglish",
        moodTag: mood,
        formatType:
          poetryType === "shayari"
            ? "Sher"
            : poetryType === "ghazal"
              ? "Ghazal"
              : poetryType === "rubai"
                ? "Qata"
                : "Nazm",
        ...(phrases.length ? { seedWords: phrases } : {}),
        ...(selectedTags.length ? { tags: selectedTags } : {}),
      });
      if (created.error || !created.poem) {
        toast.error(created.error || "Could not publish your poem.");
        return;
      }
      set((s) => ({ poems: [created.poem!, ...s.poems], myPoemCount: s.myPoemCount + 1 }));
      prependFeedPoem(qc, created.poem);
      toast.success("Your poem is now live on the feed");
      nav({ to: "/feed" });
    } finally {
      setPublishing(false);
    }
  };

  return (
    <div className="mx-auto max-w-7xl px-3.5 py-6 sm:px-6 md:px-12 md:py-14">
      <PageHead
        kicker="AI POET · YOUR WORDS, IN VERSE"
        title="Write a poem from how you feel"
        sub="Describe the moment, choose a mood, and get original verse in Hinglish, Hindi and Urdu — yours to edit before you share."
      />

      {/* Main Grid: Input Studio & Live Output Canvas */}
      <div className="mt-6 sm:mt-10 grid gap-6 lg:grid-cols-[460px_1fr]">
        {/* Left Column: Literary Input Controls */}
        <div className={cn(card, "space-y-5 p-4 sm:p-6 md:p-8")}>
          {/* 1. Poetry Form Selector */}
          <div>
            <label className={label}>Poetic Form / Genre</label>
            <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-2">
              {(Object.keys(POETRY_TYPE_LABELS) as PoetryType[]).map((type) => {
                const info = POETRY_TYPE_LABELS[type];
                const active = poetryType === type;
                return (
                  <button
                    key={type}
                    onClick={() => {
                      setPoetryType(type);
                      setRes(null);
                      setShowComparison(false);
                    }}
                    className={cn(
                      "rounded-xl border p-3 text-left transition",
                      active
                        ? "border-crimson bg-blush/60 text-crimson shadow-sm"
                        : "border-hairline bg-card hover:border-border",
                    )}
                  >
                    <p className="text-xs font-semibold leading-tight text-ink">{info.title}</p>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">{info.desc}</p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 2. Mode-Specific Draft Input (For Improve & Continue) */}
          {(poetryType === "improve" || poetryType === "continue") && (
            <div>
              <label className={label}>
                {poetryType === "improve"
                  ? "Your Draft Lines (To Polish)"
                  : "Your Opening Line / Misra"}
              </label>
              <textarea
                rows={4}
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                placeholder={
                  poetryType === "improve"
                    ? "Tere bina ye raatein kitni veeran hain,\nAankhon mein bas tera hi khwaab rehta hai."
                    : "Main chup raha to usne samjha ke gila nahi hai..."
                }
                className={cn(input, "font-serif text-sm leading-relaxed")}
              />
              <p className="mt-1 text-xs text-muted-foreground">
                {poetryType === "improve"
                  ? "We polish meter (behr), rhyme (qafiya), and vocabulary without altering your intended sentiment."
                  : "We complete the thought seamlessly and offer 3 alternative continuations."}
              </p>
            </div>
          )}

          {/* 3. Your Words / Situation Context */}
          <div>
            <label className={label}>
              Your Situation, Memory, or Feelings
              <span className="ml-1 text-xs font-normal text-muted-foreground">
                (The core context)
              </span>
            </label>
            <textarea
              rows={4}
              value={situation}
              onChange={(e) => setSituation(e.target.value)}
              placeholder="Jo baat keh nahi pa rahe, apne words mein likho. Perfect likhne ki zaroorat nahi..."
              className={cn(input, "text-sm leading-relaxed")}
            />
            <p className="mt-1 text-xs text-muted-foreground">
              Tip: The more genuine and specific your context, the more unique your poetry will be.
            </p>
          </div>

          {/* 4. Important Words / Phrases to Include */}
          <div>
            <div className="flex items-center justify-between">
              <label className={label}>Key Words or Phrases</label>
              <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={isPhraseMandatory}
                  onChange={(e) => setIsPhraseMandatory(e.target.checked)}
                  className="rounded border-border text-crimson focus:ring-crimson"
                />
                Mandatory in poem
              </label>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 rounded-xl border border-border p-2 focus-within:border-royal">
              {phrases.map((p) => (
                <span
                  key={p}
                  className="flex items-center gap-1 rounded-full bg-blush px-2.5 py-1 text-xs font-medium text-crimson"
                >
                  {p}
                  <button aria-label={`Remove ${p}`} onClick={() => removePhrase(p)}>
                    <X className="size-3" />
                  </button>
                </span>
              ))}
              {phrases.length < 6 && (
                <input
                  value={phraseDraft}
                  onChange={(e) => setPhraseDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === ",") {
                      e.preventDefault();
                      addPhrase(phraseDraft);
                    }
                  }}
                  placeholder="Add phrase (press Enter)"
                  className="min-w-28 flex-1 bg-transparent px-2 py-0.5 text-xs outline-none"
                />
              )}
            </div>
          </div>

          {/* 5. Semantic Themes & Hashtags */}
          <div>
            <label className={label}>Semantic Themes (#Tags)</label>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {SUGGESTED_TAGS.map((t) => {
                const selected = selectedTags.includes(t);
                return (
                  <button
                    key={t}
                    onClick={() => toggleTag(t)}
                    className={cn(
                      "rounded-full border px-2.5 py-1 text-xs transition",
                      selected
                        ? "border-crimson bg-blush font-medium text-crimson"
                        : "border-hairline text-muted-foreground hover:border-border",
                    )}
                  >
                    {t}
                  </button>
                );
              })}
            </div>
            {/* Custom Tag Input */}
            <div className="mt-2 flex gap-2">
              <input
                type="text"
                value={customTagInput}
                onChange={(e) => setCustomTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addCustomTag(e);
                  }
                }}
                placeholder="Add custom #tag..."
                className={cn(input, "py-1.5 text-xs")}
              />
              <button onClick={addCustomTag} className={cn(btnOutline, "px-3 py-1.5 text-xs")}>
                <Plus className="size-3.5" />
              </button>
            </div>
          </div>

          {/* 6. Mood & Intensity */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={label}>Emotional Mood</label>
              <select
                value={mood}
                onChange={(e) => setMood(e.target.value as PoetryMood)}
                className={cn(input, "cursor-pointer py-2 text-xs")}
              >
                {POETRY_MOODS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={label}>Emotional Intensity</label>
              <div className="flex rounded-xl border border-hairline p-0.5">
                {(["Subtle", "Moderate", "Deep"] as const).map((lvl) => (
                  <button
                    key={lvl}
                    onClick={() => setIntensity(lvl)}
                    className={cn(
                      "flex-1 rounded-lg py-1.5 text-center text-xs transition",
                      intensity === lvl
                        ? "bg-ink font-semibold text-primary-foreground"
                        : "text-muted-foreground hover:text-ink",
                    )}
                  >
                    {lvl}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* 7. Poetic Style & Lens */}
          <div>
            <label className={label}>Literary Voice & Style Lens</label>
            <div className="grid grid-cols-2 gap-2.5">
              {STYLES.map((s) => (
                <button
                  key={s}
                  onClick={() => setStyle(s)}
                  className={cn(
                    "rounded-xl border p-3 text-left transition",
                    style === s
                      ? "border-crimson bg-blush shadow-sm"
                      : "border-hairline hover:border-border",
                  )}
                >
                  <p className="text-xs font-semibold text-ink">{STYLE_CARDS[s][0]}</p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">{STYLE_CARDS[s][1]}</p>
                </button>
              ))}
            </div>
          </div>

          {/* 8. Progressive Disclosure: Advanced Literary Controls */}
          <div className="border-t border-hairline pt-3">
            <button
              onClick={() => setShowAdvanced(!showAdvanced)}
              className="flex w-full items-center justify-between text-xs font-semibold text-royal hover:underline"
            >
              <span className="flex items-center gap-1.5">
                <Sliders className="size-3.5" /> Advanced Literary Controls
              </span>
              {showAdvanced ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
            </button>

            {showAdvanced && (
              <div className="mt-4 space-y-4 rounded-2xl bg-secondary/60 p-4 text-xs">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className={label}>Length</label>
                    <select
                      value={length}
                      onChange={(e) =>
                        setLength(e.target.value as "couplet" | "qata" | "short" | "full")
                      }
                      className={cn(input, "py-1.5 text-xs")}
                    >
                      <option value="couplet">Couplet (2 lines)</option>
                      <option value="qata">Qata (4 lines)</option>
                      <option value="short">Short (6 lines)</option>
                      <option value="full">Full (8-10 lines)</option>
                    </select>
                  </div>
                  <div>
                    <label className={label}>Diction</label>
                    <select
                      value={vocabComplexity}
                      onChange={(e) =>
                        setVocabComplexity(e.target.value as "conversational" | "classical")
                      }
                      className={cn(input, "py-1.5 text-xs")}
                    >
                      <option value="conversational">Conversational Hindustani</option>
                      <option value="classical">Classical Urdu/Hindi</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className={label}>Radif (Refrain)</label>
                    <input
                      value={radif}
                      onChange={(e) => setRadif(e.target.value)}
                      placeholder="e.g. rehti hai"
                      className={cn(input, "py-1.5 text-xs")}
                    />
                  </div>
                  <div>
                    <label className={label}>Qafiya (Rhyme)</label>
                    <input
                      value={qafiya}
                      onChange={(e) => setQafiya(e.target.value)}
                      placeholder="e.g. teri, meri"
                      className={cn(input, "py-1.5 text-xs")}
                    />
                  </div>
                </div>

                <div>
                  <label className={label}>Words or Clichés to Avoid</label>
                  <input
                    value={avoidWords}
                    onChange={(e) => setAvoidWords(e.target.value)}
                    placeholder="e.g. bewafa, dhokha, maut"
                    className={cn(input, "py-1.5 text-xs")}
                  />
                </div>
              </div>
            )}
          </div>

          {/* 9. Generate Action Button */}
          <button
            onClick={run}
            disabled={busy}
            className={cn(
              btnPrimary,
              "w-full py-3 sm:py-3.5 text-sm sm:text-base font-semibold shadow-md",
            )}
          >
            {busy ? (
              <span className="flex items-center justify-center gap-2">
                <Loader2 className="size-4 animate-spin" /> Composing your verse...
              </span>
            ) : (
              <span className="flex items-center justify-center gap-2">
                <Sparkles className="size-4" /> Generate Contextual Poetry
              </span>
            )}
          </button>
        </div>

        {/* Right Column: Editorial Poetry Output Canvas */}
        <div className={cn(card, "flex min-h-[26rem] sm:min-h-[36rem] flex-col p-4 sm:p-6 md:p-8")}>
          {!res ? (
            busy ? (
              <div
                className="m-auto w-full max-w-md animate-pulse space-y-4 py-10"
                role="status"
                aria-label="Writing your poem"
              >
                <div className="mx-auto h-5 w-2/3 rounded-full bg-slate-100" />
                <div className="mx-auto h-5 w-1/2 rounded-full bg-slate-100" />
                <div className="mx-auto h-5 w-3/5 rounded-full bg-slate-100" />
                <div className="mx-auto h-5 w-2/5 rounded-full bg-slate-100" />
                <span className="sr-only">Writing your poem…</span>
              </div>
            ) : (
              <div className="m-auto max-w-sm text-center">
                <div className="mx-auto grid size-16 place-items-center rounded-full bg-wash text-royal shadow-sm">
                  <Feather className="size-8" />
                </div>
                <p className="mt-5 font-serif text-2xl italic text-ink">
                  Your poem will be born here.
                </p>
                <p className="mt-2 text-sm text-muted-foreground">
                  Enter your situation, pick your poetic form, and receive original verse that
                  respects your true emotions.
                </p>
              </div>
            )
          ) : (
            <>
              {/* Header Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline pb-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full bg-wash px-3 py-1 font-mono text-xs font-semibold text-royal">
                    {(res.poetryType || poetryType).toUpperCase()}
                  </span>
                  {res.tags && res.tags.length > 0 && (
                    <span className="text-xs text-muted-foreground">{res.tags.join(" ")}</span>
                  )}
                  {poetryType === "improve" && (
                    <button
                      onClick={() => setShowComparison(!showComparison)}
                      className={cn(btnOutline, "py-1 text-xs")}
                    >
                      <GitCompare className="size-3.5" />
                      {showComparison ? "Hide Comparison" : "Compare with Original"}
                    </button>
                  )}
                </div>
                <ScriptSwitch value={script} onChange={setScript} />
              </div>

              {/* Side-by-Side Comparison for 'Improve' Mode */}
              {poetryType === "improve" && showComparison && res.originalDraft && (
                <div className="my-6 grid gap-4 rounded-2xl bg-secondary/60 p-5 sm:grid-cols-2">
                  <div>
                    <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Original Draft:
                    </span>
                    <p className="mt-2 whitespace-pre-line font-serif text-base italic text-muted-foreground">
                      {res.originalDraft}
                    </p>
                  </div>
                  <div>
                    <span className="text-xs font-semibold uppercase tracking-wider text-crimson">
                      Polished Verse:
                    </span>
                    <p className="mt-2 whitespace-pre-line font-serif text-base text-ink">
                      {Array.isArray(res[script])
                        ? res[script].join("\n")
                        : String(res[script] ?? "")}
                    </p>
                  </div>
                </div>
              )}

              {/* Editable Verse Canvas */}
              <div
                dir={script === "urdu" ? "rtl" : "ltr"}
                className={cn(
                  "my-auto py-6 sm:py-10 text-center text-ink",
                  script === "urdu"
                    ? "urdu text-xl sm:text-2xl"
                    : script === "hindi"
                      ? "deva text-xl sm:text-2xl"
                      : "font-serif text-xl sm:text-2xl md:text-3xl leading-relaxed sm:leading-loose",
                )}
              >
                {(Array.isArray(res[script]) ? res[script] : [String(res[script] ?? "")]).map(
                  (line: string, i: number) => (
                    <div key={i} className="group relative mx-auto my-2 max-w-2xl">
                      <input
                        type="text"
                        value={line}
                        onChange={(e) => handleLineChange(i, e.target.value)}
                        className={cn(
                          "w-full rounded-lg bg-transparent text-center transition hover:bg-secondary/40 focus:bg-secondary/80 focus:outline-none",
                          script === "urdu" ? "urdu" : script === "hindi" ? "deva" : "font-serif",
                        )}
                      />
                    </div>
                  ),
                )}

                {/* Poetic English Interpretation */}
                <p
                  className="mx-auto mt-6 sm:mt-8 max-w-lg font-sans text-xs sm:text-sm italic text-muted-foreground"
                  dir="ltr"
                >
                  "{res.english}"
                </p>
              </div>

              {/* Mode: Alternative Continuations (For Continue Mode) */}
              {poetryType === "continue" && res.continuations && res.continuations.length > 0 && (
                <div className="my-6 border-t border-hairline pt-5">
                  <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Choose an Alternative Continuation:
                  </span>
                  <div className="mt-3 grid gap-3 sm:grid-cols-3">
                    {res.continuations.map((c, idx) => (
                      <button
                        key={idx}
                        onClick={() => chooseContinuation(c)}
                        className="rounded-2xl border border-hairline bg-card p-3 text-left text-xs transition hover:border-royal hover:shadow-sm"
                      >
                        <p
                          className={cn(
                            "font-serif text-sm font-medium text-ink",
                            script === "urdu" && "urdu",
                          )}
                        >
                          {script === "english"
                            ? c.hinglish
                            : (c[script as "hinglish" | "hindi" | "urdu"] ?? c.hinglish)}
                        </p>
                        <span className="mt-2 flex items-center gap-1 font-sans text-[11px] text-royal">
                          Apply Line <ArrowRight className="size-3" />
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Bottom Action Toolbar */}
              <div className="flex flex-wrap items-center gap-2 border-t border-hairline pt-4 sm:pt-5">
                <button
                  onClick={() => void publishToFeed()}
                  disabled={publishing}
                  className={cn(btnPrimary, "px-4 py-2 text-xs sm:text-sm")}
                >
                  <Send className="size-3.5 sm:size-4" />{" "}
                  {publishing ? "Publishing..." : "Publish Poem"}
                </button>
                <button
                  onClick={() => {
                    set({ studio: { lines: res.hinglish, penName: "" } });
                    nav({ to: "/studio" });
                  }}
                  className={cn(btnRoyal, "px-4 py-2 text-xs sm:text-sm")}
                >
                  <Palette className="size-3.5 sm:size-4" /> Card Studio
                </button>
                <button
                  onClick={savePoem}
                  className={cn(btnOutline, "px-3.5 py-2 text-xs sm:text-sm")}
                >
                  <Bookmark className="size-3.5 sm:size-4" /> Save Poem
                </button>
                <button
                  onClick={() => void copyToClipboard()}
                  className={cn(btnOutline, "px-3.5 py-2 text-xs sm:text-sm")}
                >
                  {copied ? (
                    <Check className="size-3.5 sm:size-4 text-emerald-600" />
                  ) : (
                    <Copy className="size-3.5 sm:size-4" />
                  )}
                  {copied ? "Copied" : "Copy"}
                </button>
                <button
                  onClick={run}
                  disabled={busy}
                  className={cn(btnOutline, "px-3.5 py-2 text-xs sm:text-sm")}
                >
                  <RefreshCw className="size-3.5 sm:size-4" /> Regenerate
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Below-the-Fold People-First Editorial Guide */}
      <section className="mt-20 pt-16 border-t border-hairline max-w-5xl mx-auto px-4 sm:px-6">
        <div className="text-center max-w-2xl mx-auto mb-12">
          <span className="rounded-full bg-wash px-3.5 py-1 text-xs font-semibold tracking-wider text-royal uppercase">
            Poetic Craft &amp; Guide
          </span>
          <h2 className="mt-3 text-2xl sm:text-3xl md:text-4xl font-semibold text-ink">
            How to Write Meaningful Hindi, Urdu &amp; Hinglish Shayari
          </h2>
          <p className="mt-3 text-sm text-muted-foreground leading-relaxed">
            A comprehensive guide to understanding couplet structure, emotional authenticity, and
            how word-seeded AI co-writing helps your feelings take flight.
          </p>
        </div>

        <div className="grid gap-6 md:grid-cols-3">
          {/* Card 1: Sher vs. Ghazal vs. Nazm */}
          <div className={cn(card, "p-6 space-y-3.5")}>
            <div className="inline-flex size-10 items-center justify-center rounded-xl bg-wash text-royal">
              <BookOpen className="size-5" />
            </div>
            <h3 className="text-base font-semibold text-ink">Sher vs. Ghazal vs. Nazm</h3>
            <p className="text-xs text-muted-foreground leading-relaxed">
              A <b>Sher (couplet)</b> consists of two balanced lines: the <i>Misra-e-Ula</i>{" "}
              (opening premise) and the <i>Misra-e-Sani</i> (emotional punchline). A <b>Ghazal</b>{" "}
              strings multiple autonomous couplets bound by a shared rhyme (<i>Kaafiya</i>) and
              refrain (<i>Radif</i>), starting with a <i>Matla</i> and concluding with the poet's
              signature <i>Maqta</i>. A <b>Nazm</b>, in contrast, follows a single continuous theme
              from beginning to end.
            </p>
          </div>

          {/* Card 2: How Word-Seeded AI Poetry Works */}
          <div className={cn(card, "p-6 space-y-3.5")}>
            <div className="inline-flex size-10 items-center justify-center rounded-xl bg-wash text-royal">
              <Sparkles className="size-5" />
            </div>
            <h3 className="text-base font-semibold text-ink">How Word-Seeded Poetry Works</h3>
            <p className="text-xs text-muted-foreground leading-relaxed">
              Instead of generic prompts, Ek Khwaab extracts the emotional gravity of your personal
              seed words (e.g., <i>Chai, Baarish, Khidki, December</i>). The AI analyzes their
              metaphorical resonance, aligns them into classical meter, and renders authentic
              couplets simultaneously across Roman Hinglish, Devanagari Hindi, and Nastaliq Urdu
              without diluting their soulful intimacy.
            </p>
          </div>

          {/* Card 3: Understanding Poetic Meter (Beher) */}
          <div className={cn(card, "p-6 space-y-3.5")}>
            <div className="inline-flex size-10 items-center justify-center rounded-xl bg-wash text-royal">
              <Feather className="size-5" />
            </div>
            <h3 className="text-base font-semibold text-ink">Poetic Meter (Beher) &amp; Styles</h3>
            <p className="text-xs text-muted-foreground leading-relaxed">
              Meter (<i>Beher</i>) dictates the rhythm and syllable weight of each line. Whether
              composing in the melancholic, conversational disillusionment of <b>Jaun Elia</b>, the
              delicate everyday imagery of <b>Gulzar</b>, or the profound philosophical grief of{" "}
              <b>Mirza Ghalib</b>, understanding rhythm ensures your verse lingers in the listener's
              memory long after it is spoken.
            </p>
          </div>
        </div>
      </section>

      <SeoComparison compact />
    </div>
  );
}
