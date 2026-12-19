/**
 * What an agent's Claude Code says about its context, its tokens and the plan's usage (#307), and
 * the slash commands its session offers (#309). Every figure is Claude Code's own, read from the
 * pinned Agent SDK, with the time it was read; AnviDeck never estimates one. A read that failed or
 * came back in a shape this code does not know is kept as `unread` with why, never as a zero.
 *
 * Sources (sdk.d.ts, @anthropic-ai/claude-agent-sdk 0.3.318):
 * - context: `Query.getContextUsage({ detail: "summary" })` (SDKControlGetContextUsageResponse). The
 *   summary answers from the last response's usage without token-count calls, so it answers while
 *   the process is exiting; `"full"` was seen to lose that race ("Query closed before response
 *   received", 2026-12-03).
 * - turn tokens: the result message's `usage` (that turn alone; `modelUsage` adds up the session).
 * - compaction: the `compact_boundary` system message's `compact_metadata`.
 * - plan usage: `Query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })`
 *   (SDKControlGetUsageResponse). Marked experimental, so only its documented windows are read.
 * - commands: `Query.supportedCommands()` and the `commands_changed` system message (SlashCommand).
 */

export type ContextReading =
  | { at: string; used: number; max: number; percentage: number; model?: string; reserved?: number }
  | { at: string; unread: string };

export interface TurnTokens {
  at: string;
  /** Tokens the turn sent: new input, plus input written to and read from the prompt cache. */
  input: number;
  output: number;
  /** Of `input`, read from the prompt cache. */
  cacheRead: number;
}

export interface Compaction {
  at: string;
  trigger: "manual" | "auto" | string;
  /** The conversation's tokens before and after, as Claude Code counted them (messages, not the whole context). */
  preTokens?: number;
  postTokens?: number;
}

export interface PlanWindow {
  key: string;
  label: string;
  /** Percent of the window used, 0-100; null when Claude Code gave none. */
  utilization: number | null;
  resetsAt: string | null;
}

export type PlanUsage =
  | { at: string; plan: string | null; windows: PlanWindow[] }
  /** The login has no plan limits (Claude Code said rate_limits_available false). */
  | { at: string; notApplicable: string }
  | { at: string; unread: string };

export interface AgentCommand {
  name: string;
  description: string;
  argumentHint: string;
  aliases?: string[];
  builtin?: boolean;
  /** Where AnviDeck has its own control for it, or why it may not do here what it does in a terminal. */
  note?: string;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const why = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 300) || "no reason given";

/** A reading of getContextUsage(); `unread` when it failed or lacks the totals. */
export function contextReading(raw: unknown, at: string): ContextReading {
  const o = raw as Record<string, unknown> | null;
  const used = num(o?.totalTokens);
  const max = num(o?.maxTokens);
  if (used === undefined || max === undefined || max <= 0) return { at, unread: "Claude Code's answer had no totalTokens / maxTokens" };
  const pct = num(o?.percentage);
  // The compaction reserve: classified by `kind`, never by the English name (sdk.d.ts).
  const cats = Array.isArray(o?.categories) ? (o!.categories as Record<string, unknown>[]) : [];
  const reserved = cats.filter((c) => c?.kind === "buffer").reduce((s, c) => s + (num(c.tokens) ?? 0), 0);
  return { at, used, max, percentage: pct ?? Math.round((used / max) * 100), ...(str(o?.model) ? { model: str(o?.model) } : {}), ...(reserved > 0 ? { reserved } : {}) };
}

export const contextUnread = (e: unknown, at: string): ContextReading => ({ at, unread: why(e) });

/** The turn's tokens from a result message's `usage`; undefined when it carries none. */
export function turnTokens(usage: unknown, at: string): TurnTokens | undefined {
  const u = usage as Record<string, unknown> | null;
  if (!u || typeof u !== "object") return undefined;
  const input = num(u.input_tokens);
  const output = num(u.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = num(u.cache_read_input_tokens) ?? 0;
  return { at, input: input + (num(u.cache_creation_input_tokens) ?? 0) + cacheRead, output, cacheRead };
}

/** A compact_boundary message's metadata. */
export function compaction(meta: unknown, at: string): Compaction {
  const m = (meta ?? {}) as Record<string, unknown>;
  return { at, trigger: str(m.trigger) ?? "unknown", ...(num(m.pre_tokens) !== undefined ? { preTokens: num(m.pre_tokens) } : {}), ...(num(m.post_tokens) !== undefined ? { postTokens: num(m.post_tokens) } : {}) };
}

/** The documented windows of SDKControlGetUsageResponse.rate_limits, in this order. */
const WINDOWS: [key: string, label: string][] = [
  ["five_hour", "5-hour"],
  ["seven_day", "7-day"],
  ["seven_day_opus", "7-day Opus"],
  ["seven_day_sonnet", "7-day Sonnet"],
];

/** The plan's usage windows from the experimental usage call. */
export function planUsage(raw: unknown, at: string): PlanUsage {
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || typeof o.rate_limits_available !== "boolean") return { at, unread: "Claude Code's answer was not in the shape this AnviDeck knows (the call is experimental)" };
  if (!o.rate_limits_available) return { at, notApplicable: "Claude Code says plan limits do not apply to this login" };
  const rl = o.rate_limits as Record<string, unknown> | null;
  if (!rl || typeof rl !== "object") return { at, unread: "Claude Code said plan limits apply but gave none" };
  const win = (key: string, label: string, w: unknown): PlanWindow | null => {
    const x = w as Record<string, unknown> | null;
    if (!x || typeof x !== "object") return null;
    const u = num(x.utilization);
    return { key, label, utilization: u ?? null, resetsAt: str(x.resets_at) ?? null };
  };
  const windows: PlanWindow[] = [];
  for (const [k, label] of WINDOWS) {
    const w = win(k, label, rl[k]);
    if (w) windows.push(w);
  }
  if (Array.isArray(rl.model_scoped)) {
    for (const m of rl.model_scoped as Record<string, unknown>[]) {
      const name = str(m?.display_name);
      const w = name ? win(`model:${name}`, `7-day ${name}`, m) : null;
      if (w) windows.push(w);
    }
  }
  return { at, plan: str(o.subscription_type) ?? null, windows };
}

export const planUnread = (e: unknown, at: string): PlanUsage => ({ at, unread: why(e) });

/** The newest plan reading among agents' records (each agent's session reads the same plan). */
export function newestPlanUsage<T extends { id: string; planUsage?: PlanUsage }>(agents: T[]): { from: string; usage: PlanUsage } | null {
  let best: { from: string; usage: PlanUsage } | null = null;
  for (const a of agents) {
    const u = a.planUsage;
    if (u && typeof u.at === "string" && (!best || u.at > best.usage.at)) best = { from: a.id, usage: u };
  }
  return best;
}

/**
 * Built-in commands that AnviDeck has its own control for, or that do something different here
 * from what they do in a terminal, said beside them. Each still goes to Claude Code unchanged
 * when sent; the note only says what to expect. The terminal ones were each sent to an SDK
 * session on 2026-12-19 (Claude Code 2.1.353; none made a model call): /clear answered with
 * a conversation_reset and a new session id, /focus with "isn't available here yet", /color with
 * "Session color set", /rename with session_title_changed. /heapdump was not sent: what it does
 * is its own description's.
 */
const NOTES: Record<string, string> = {
  compact: "also the card's Compact button",
  context: "the card shows the context use after each turn",
  usage: "the Agents screen shows the plan's usage windows",
  model: "the card's Model control changes it and AnviDeck records it (#305)",
  clear: "starts a new session: the card keeps what came before, and Resume goes on in the new one",
  color: "colours a terminal's prompt bar; AnviDeck has none, so nothing changes here",
  focus: "a terminal view: Claude Code answers that it isn't available here",
  rename: "renames the session in Claude Code's own lists; AnviDeck's tab keeps its name",
  heapdump: "writes a heap dump of the agent's Claude Code to your Desktop",
};

/** The session's commands (SlashCommand[]), named and sorted, without Claude Code's internal ones (names starting "__"). */
export function agentCommands(raw: unknown): AgentCommand[] | null {
  if (!Array.isArray(raw)) return null;
  const out: AgentCommand[] = [];
  const seen = new Set<string>();
  for (const c of raw as Record<string, unknown>[]) {
    const name = str(c?.name);
    if (!name || name.startsWith("__")) continue;
    const key = `${name}\u0000${c.builtin === true}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const aliases = Array.isArray(c.aliases) ? (c.aliases as unknown[]).filter((a): a is string => typeof a === "string") : [];
    const note = c.builtin === true ? NOTES[name] : undefined;
    out.push({ name, description: str(c.description) ?? "", argumentHint: str(c.argumentHint) ?? "", ...(aliases.length ? { aliases } : {}), ...(c.builtin === true ? { builtin: true } : {}), ...(note ? { note } : {}) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The commands whose name or an alias starts with what follows the "/" typed (case ignored). */
export function matchCommands(list: AgentCommand[], typed: string): AgentCommand[] {
  const t = typed.replace(/^\//, "").split(/\s/)[0].toLowerCase();
  return list.filter((c) => c.name.toLowerCase().startsWith(t) || (c.aliases ?? []).some((a) => a.toLowerCase().startsWith(t)));
}

// ── what the screens say ─────────────────────────────────────────────────────────────────────

const n = (x: number) => x.toLocaleString("en-US");
const clock = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** The card's context line (#307). `tone` "bad" when it could not be read, "warn" at 80% or more. */
export function contextText(c: ContextReading | undefined): { text: string; tone: "ok" | "warn" | "bad" | "none"; pct?: number } {
  if (!c) return { text: "Context: not measured yet (Claude Code is asked when a turn ends)", tone: "none" };
  if ("unread" in c) return { text: `Context: could not read (${c.unread}), asked ${clock(c.at)}`, tone: "bad" };
  const reserve = c.reserved ? `; ${n(c.reserved)} of it is kept free for compacting` : "";
  return {
    text: `Context: ${n(c.used)} of ${n(c.max)} tokens (${c.percentage}%)${reserve}. Measured by Claude Code when the turn ended, ${clock(c.at)}`,
    tone: c.percentage >= 80 ? "warn" : "ok",
    pct: Math.max(0, Math.min(100, c.percentage)),
  };
}

/** The card's last-turn line (#307): tokens as the turn's result reported them. */
export function turnText(t: TurnTokens | undefined): string {
  if (!t) return "Last turn: no tokens reported yet";
  // Seen 2026-12-03: the result of a turn that only ran a command (/compact) reports zero tokens,
  // though the compaction itself used some.
  if (t.input === 0 && t.output === 0) return `Last turn: its result reported no tokens (Claude Code reports none for a turn that only ran a command, such as /compact), ${clock(t.at)}`;
  const cached = t.cacheRead ? ` (${n(t.cacheRead)} read from the cache)` : "";
  return `Last turn: ${n(t.input)} tokens in${cached}, ${n(t.output)} out, as its result reported, ${clock(t.at)}`;
}

/** The card's compaction line (#307, #309); empty when it never compacted. */
export function compactText(count: number | undefined, last: Compaction | undefined): string {
  if (!count || !last) return "";
  const how = last.trigger === "manual" ? "by /compact" : last.trigger === "auto" ? "by Claude Code on its own" : `(${last.trigger})`;
  const size = last.preTokens !== undefined ? `: the conversation went from ${n(last.preTokens)} to ${last.postTokens !== undefined ? n(last.postTokens) : "?"} tokens (the context also holds the system prompt, tools and memory)` : "";
  return `Compacted ${count === 1 ? "once" : `${count} times`}; last ${how}${size}, ${clock(last.at)}. Detail from before then is only in Claude Code's summary.`;
}

/** The Agents screen's plan line (#307). */
export function planText(p: { from: string; usage: PlanUsage } | null | undefined): { text: string; tone: "ok" | "warn" | "bad" | "none" } {
  if (!p) return { text: "Plan usage: not read yet. Each agent's session reads it when a turn ends.", tone: "none" };
  const u = p.usage;
  const by = `read ${clock(u.at)} by agent ${p.from}'s session`;
  if ("unread" in u) return { text: `Plan usage: could not read (${u.unread}); ${by}.`, tone: "bad" };
  if ("notApplicable" in u) return { text: `Plan usage: ${u.notApplicable}; ${by}.`, tone: "none" };
  if (!u.windows.length) return { text: `Plan usage: Claude Code gave no window; ${by}.`, tone: "bad" };
  const parts = u.windows.map((w) => `${w.label} ${w.utilization === null ? "?" : `${w.utilization}%`}${w.resetsAt ? ` (resets ${clock(w.resetsAt)})` : ""}`);
  const high = u.windows.some((w) => (w.utilization ?? 0) >= 80);
  return { text: `Plan usage${u.plan ? ` (${u.plan})` : ""}: ${parts.join(" · ")}; ${by}. Every agent counts toward these.`, tone: high ? "warn" : "ok" };
}
