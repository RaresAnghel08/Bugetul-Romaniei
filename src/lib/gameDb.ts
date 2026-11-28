import { supabase } from "./supabase";

/*
 * The game is server-authoritative: the browser never sends a score. Every guess goes through
 * the joc_* RPC functions (see scripts/migrate-joc.mjs), which check the answer, count the score
 * and pick the next pair. The leaderboard can only be written by joc_submit, using the score the
 * server counted for that session.
 */

export interface LeaderboardEntry {
  id: string;
  name: string;
  score: number;
  created_at: string;
}

/** A card whose budget is visible (left side). */
export interface RevealedCard {
  cod: string;
  nume: string;
  valoare: number;
}

/** A card whose budget is hidden until the guess (right side). */
export interface HiddenCard {
  cod: string;
  nume: string;
}

export interface GameStart {
  session_id: string;
  left: RevealedCard;
  right: HiddenCard;
}

export type GuessResult =
  | { correct: true; score: number; right_value: number; left: RevealedCard; right: HiddenCard }
  | { correct: false; score: number; right_value: number };

export type SubmitResult = "updated" | "inserted" | "skipped";

export async function fetchLeaderboard(): Promise<LeaderboardEntry[]> {
  const { data, error } = await supabase
    .from("joc_leaderboard")
    .select("id, name, score, created_at")
    .order("score", { ascending: false })
    .limit(10);

  if (error) throw error;
  return (data ?? []) as LeaderboardEntry[];
}

export async function fetchTotalPlayers(): Promise<number> {
  const { data, error } = await supabase
    .from("joc_stats")
    .select("total_players")
    .eq("id", 1)
    .single();

  if (error) return 0;
  return Number(data?.total_players ?? 0);
}

export async function startGame(): Promise<GameStart> {
  const { data, error } = await supabase.rpc("joc_start");
  if (error) throw error;
  return data as GameStart;
}

export async function submitGuess(
  sessionId: string,
  guess: "higher" | "lower"
): Promise<GuessResult> {
  const { data, error } = await supabase.rpc("joc_guess", {
    p_session: sessionId,
    p_guess: guess,
  });
  if (error) throw error;
  const result = data as GuessResult;
  // numeric columns can arrive as strings; normalise
  result.right_value = Number(result.right_value);
  if (result.correct) result.left.valoare = Number(result.left.valoare);
  return result;
}

/**
 * Saves the score the server counted for a finished session under `name`.
 * - If name already exists: updates only if the new score is higher.
 * - If name is new: inserts only if the score qualifies for TOP 10.
 */
export async function submitScore(sessionId: string, name: string): Promise<SubmitResult> {
  const { data, error } = await supabase.rpc("joc_submit", {
    p_session: sessionId,
    p_name: name,
  });
  if (error) throw error;
  return data as SubmitResult;
}
