import { apiFetch } from "@/lib/neon-client";
import type { Letter } from "@/lib/store";

export type CreateKhatPayload = {
  senderUid: string;
  recipientIdentifier: string;
  lines: string[];
  clue1: string;
  clue2: string;
  answer: string;
  seal: "crimson" | "royal";
  from: string;
};

export type CreateKhatResponse = {
  letter: Letter | null;
  error: string | null;
};

export type UnlockKhatResponse = {
  correct: boolean;
  sender?: string | undefined;
  remainingAttempts?: number | undefined;
  error: string | null;
};

export async function createSecretKhat(payload: CreateKhatPayload): Promise<CreateKhatResponse> {
  const poemText = payload.lines.join("\n").trim();
  const cleanAnswer = payload.answer.trim();

  if (!poemText) {
    return { letter: null, error: "Letter poem content cannot be empty." };
  }
  if (!cleanAnswer || cleanAnswer.length < 1 || cleanAnswer.length > 100) {
    return { letter: null, error: "Cipher answer must be between 1 and 100 characters." };
  }
  if (!payload.clue1.trim() || !payload.clue2.trim()) {
    return { letter: null, error: "Please provide both clues for your riddle." };
  }

  const { data, error } = await apiFetch<{ id?: string; from?: string }>("/api/khats", {
    method: "POST",
    auth: "required",
    body: {
      recipientIdentifier: payload.recipientIdentifier.trim() || "anonymous_recipient",
      poemContent: poemText,
      clueOne: payload.clue1.trim(),
      clueTwo: payload.clue2.trim(),
      secretAnswer: cleanAnswer,
      waxSealColor: payload.seal || "crimson",
    },
  });

  if (error || !data?.id) {
    return { letter: null, error: error || "Failed to seal secret letter in database." };
  }

  return {
    letter: {
      id: data.id,
      lines: payload.lines,
      clue1: payload.clue1,
      clue2: payload.clue2,
      seal: payload.seal,
      from: data.from || payload.from,
      isUnlocked: false,
    },
    error: null,
  };
}

export async function fetchSecretKhat(id: string): Promise<Letter | null> {
  if (!id || id === "demo") return null;

  const { data, error } = await apiFetch<{
    khat?: {
      id: string;
      poem_content: string;
      clue_one: string;
      clue_two: string;
      wax_seal_color: string;
      is_unlocked: boolean;
      sender_takhallus?: string | null;
    };
  }>(`/api/khats/${encodeURIComponent(id)}`, { auth: "none" });

  if (error || !data?.khat) return null;
  const row = data.khat;
  return {
    id: row.id,
    lines: (row.poem_content || "").split("\n"),
    clue1: row.clue_one || "",
    clue2: row.clue_two || "",
    seal: (row.wax_seal_color as "crimson" | "royal") || "crimson",
    isUnlocked: Boolean(row.is_unlocked),
    from: row.is_unlocked && row.sender_takhallus ? row.sender_takhallus : "A secret admirer",
  };
}

export async function attemptUnlockKhat(
  khatId: string,
  guess: string,
): Promise<UnlockKhatResponse> {
  const cleanGuess = guess.trim();
  if (!cleanGuess) {
    return { correct: false, error: "Please enter your guess." };
  }

  const { data, error } = await apiFetch<{
    unlocked?: boolean;
    sender?: string | null;
    remainingAttempts?: number;
    error?: string | null;
  }>(`/api/khats/${encodeURIComponent(khatId)}/unlock`, {
    method: "POST",
    auth: "none",
    body: { guess: cleanGuess },
  });

  if (error && !data) {
    return { correct: false, error };
  }

  return {
    correct: Boolean(data?.unlocked),
    sender: data?.sender || undefined,
    remainingAttempts:
      typeof data?.remainingAttempts === "number" ? data.remainingAttempts : undefined,
    error: data?.error || error || null,
  };
}
