/**
 * An agent's background tasks (#312) and its MCP servers (#313), as its Claude Code session
 * reports them, and how the card says them.
 *
 * Tasks: `system/background_tasks_changed` carries the full set of live background tasks (replace,
 * never pair edges); `task_started`, `task_progress`, `task_updated` and `task_notification` add
 * detail and the end (sdk.d.ts, @anthropic-ai/claude-agent-sdk 0.3.318). Seen in a real run
 * (2026-12-04, haiku): a Bash call with run_in_background gives a `local_bash` task; `stopTask`
 * answers only while the agent's prompt stream is open; and when a task ends after the agent's
 * result, Claude Code takes another turn by itself to report it.
 *
 * Output (#323): Claude Code answers a `get_task_output` control request with the end of a shell or
 * Monitor task's output (the last 8 KiB, the tail the terminal's /tasks view reads), for a running
 * task and once more after it ends (SDKControlGetTaskOutputRequest, sdk.d.ts 0.3.318). No message
 * carries it, and the SDK has no public method for it, so the host asks through the query's own
 * request channel and says so on the row when it cannot.
 *
 * MCP: the init message lists each server with its status (most read "pending" that early), and
 * `mcpServerStatus()` answers the current state while the prompt stream is open. Claude Code sends
 * no message when a status changes, so the host asks again. Only name, status, error, scope, source
 * and the tool count are kept: a server's configuration (commands, URLs, headers) never is.
 */

/** A background task of the agent's session. `running` while it is in Claude Code's live set. */
export interface AgentTask {
  id: string;
  /** local_bash, local_agent, … as Claude Code names it. */
  type: string;
  description: string;
  running: boolean;
  /** When this host first heard of it. */
  seenAt: string;
  /** The shell command, for a Bash call that started it in the background. */
  command?: string;
  /** How it ended, from task_updated or task_notification; "ended" if only the live set said so. */
  ended?: { status: string; at: string; summary?: string };
  /** Claude Code's one-line status for it (task_progress), when it sends one. */
  progress?: string;
  /** You asked Claude Code to stop it (when). */
  stopAsked?: string;
  /** The end of what it printed (#323), for a shell or Monitor task, as last read; or why it could not be read. */
  output?: TaskOutput;
}

/** The last lines a task printed, read at `at`, or why they could not be read. */
export type TaskOutput = { at: string; lines: string[]; totalBytes: number; truncated: boolean } | { at: string; unread: string };

/** How many of its last lines a task's row shows, and how long each may be. */
export const OUTPUT_LINES = 8;
const OUTPUT_LINE_CHARS = 240;

/** Whether Claude Code keeps an output for this kind of task: a shell or a Monitor task (#323). */
export function hasOutput(type: string): boolean {
  return type === "local_bash" || /monitor/i.test(type);
}

/**
 * The last lines of a get_task_output answer, as plain text: terminal escape sequences removed, and
 * a line a progress bar rewrote with carriage returns shown as it stands now. Null when the answer
 * has no output string.
 */
export function outputLines(raw: unknown): { lines: string[]; totalBytes: number; truncated: boolean } | null {
  const o = (raw ?? {}) as Record<string, unknown>;
  if (typeof o.output !== "string") return null;
  const plain = o.output
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // OSC (titles, links)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "") // CSI (colours, cursor moves)
    .replace(/\x1b[@-Z\\-_]/g, "");
  const lines = plain
    .split("\n")
    .map((l) => {
      const parts = l.replace(/\r+$/, "").split("\r");
      return parts[parts.length - 1]!.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trimEnd();
    })
    .filter((l, i, all) => l !== "" || (i > 0 && i < all.length - 1));
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const last = lines.slice(-OUTPUT_LINES).map((l) => (l.length > OUTPUT_LINE_CHARS ? l.slice(0, OUTPUT_LINE_CHARS - 1) + "…" : l));
  return {
    lines: last,
    totalBytes: typeof o.total_bytes === "number" ? o.total_bytes : o.output.length,
    truncated: o.truncated === true || lines.length > OUTPUT_LINES,
  };
}

/**
 * The agent's turn is over and background tasks still run (#312): its session stays open, so a
 * task can still be stopped and Claude Code can report one that ends. `endsBy`: when AnviDeck ends
 * Claude Code with its tasks, unless you keep it running (`kept`, when).
 */
export interface TaskHold {
  since: string;
  endsBy?: string;
  kept?: string;
}

export interface McpServer {
  name: string;
  status: string;
  error?: string;
  scope?: string;
  source?: string;
  tools?: number;
}

/** What the session said about its MCP servers, when, and from where (init or mcpServerStatus). */
export type McpReading = { at: string; from: "init" | "status"; servers: McpServer[] } | { at: string; unread: string };

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);

/** The live set from background_tasks_changed, or null if the message has no task list. */
export function liveTaskSet(raw: unknown): { id: string; type: string; description: string; ambient: boolean }[] | null {
  if (!Array.isArray(raw)) return null;
  const out: { id: string; type: string; description: string; ambient: boolean }[] = [];
  for (const t of raw) {
    const o = (t ?? {}) as Record<string, unknown>;
    const id = str(o.task_id);
    if (!id) continue;
    out.push({ id, type: str(o.task_type) ?? "task", description: str(o.description) ?? "", ambient: o.ambient === true });
  }
  return out;
}

/** Each server's name and state, never its configuration; null when the answer is not a list. */
export function mcpServers(raw: unknown): McpServer[] | null {
  if (!Array.isArray(raw)) return null;
  const out: McpServer[] = [];
  for (const s of raw) {
    const o = (s ?? {}) as Record<string, unknown>;
    const name = str(o.name);
    if (!name) continue;
    out.push({
      name,
      status: str(o.status) ?? "unknown",
      ...(str(o.error) ? { error: String(o.error).slice(0, 300) } : {}),
      ...(str(o.scope) ? { scope: String(o.scope) } : {}),
      ...(str(o.source) ? { source: String(o.source) } : {}),
      ...(Array.isArray(o.tools) ? { tools: o.tools.length } : {}),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

const clock = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().slice(11, 19) + " UTC";
};

/** The tasks the card lists: running ones first, then the last few that ended. */
export function shownTasks(tasks: AgentTask[], ended = 5): AgentTask[] {
  const run = tasks.filter((t) => t.running);
  const done = tasks.filter((t) => !t.running).slice(-ended);
  return [...run, ...done];
}

/** One task's line. */
export function taskText(t: AgentTask): string {
  const what = t.command ? `${t.description || t.type}: ${t.command}` : t.description || t.type;
  const kind = t.type === "local_bash" ? "shell" : t.type === "local_agent" ? "subagent" : t.type;
  if (t.running) {
    const stop = t.stopAsked ? `; asked to stop at ${clock(t.stopAsked)}` : "";
    return `${kind} · ${what} · running since ${clock(t.seenAt)}${t.progress ? ` · ${t.progress}` : ""}${stop}`;
  }
  const e = t.ended;
  const how = !e ? "ended" : e.status === "ended" ? "ended (Claude Code has not said how yet)" : e.status;
  return `${kind} · ${what} · ${how}${e ? ` at ${clock(e.at)}` : ""}`;
}

/** The heading over a task's output lines: when it was read and how much there is, or why it could not be read. */
export function outputText(o: TaskOutput | undefined, running: boolean): { tone: "note" | "bad"; text: string } | null {
  if (!o) return null;
  if ("unread" in o) return { tone: "bad", text: `Output: could not read (${o.unread}), ${clock(o.at)}.` };
  if (!o.lines.length) return { tone: "note", text: `Output: nothing printed yet, read ${clock(o.at)}.` };
  const size = o.totalBytes >= 1024 ? `${Math.round(o.totalBytes / 1024)} KB` : `${o.totalBytes} bytes`;
  const shown = o.truncated ? `last ${o.lines.length} lines of ${size}` : o.lines.length === 1 ? "1 line" : `${o.lines.length} lines`;
  return { tone: "note", text: `Output, ${shown}, ${running ? "read" : "as it ended, read"} ${clock(o.at)}:` };
}

/** The note while a finished agent's tasks keep its session open. */
export function holdText(h: TaskHold, running: number, status: string): string {
  const n = running === 1 ? "1 background task still runs" : `${running} background tasks still run`;
  if (h.kept) return `${status}; ${n}. Kept running by you since ${clock(h.kept)}: it holds a run slot until its tasks end and Claude Code has reported them, or you stop it.`;
  if (running === 0) return `${status}; its background tasks have ended. Claude Code may take a turn to report them; AnviDeck ends it by ${h.endsBy ? clock(h.endsBy) : "soon"} if it does not.`;
  return `${status}; ${n}. AnviDeck ends Claude Code with ${running === 1 ? "it" : "them"} at ${h.endsBy ? clock(h.endsBy) : "the limit"} unless you keep it running. When a task ends, Claude Code takes a turn to report it.`;
}

/** The MCP line: each server and its state; what could not be read is said, never left blank. */
export function mcpText(r: McpReading | undefined): { tone: "ok" | "warn" | "bad" | "none"; text: string; servers: McpServer[] } {
  if (!r) return { tone: "none", text: "MCP servers: not read yet (the agent's session says once Claude Code starts).", servers: [] };
  if ("unread" in r) return { tone: "bad", text: `MCP servers: could not read (${r.unread}), ${clock(r.at)}.`, servers: [] };
  const when = `${r.from === "init" ? "as Claude Code started" : "read"} ${clock(r.at)}`;
  if (!r.servers.length) return { tone: "none", text: `MCP servers: none in this session (${when}).`, servers: [] };
  const by = (s: string) => r.servers.filter((x) => x.status === s).length;
  const failed = by("failed") + by("needs-auth");
  const parts = [`${by("connected")} connected`];
  if (by("failed")) parts.push(`${by("failed")} failed`);
  if (by("needs-auth")) parts.push(`${by("needs-auth")} need a login`);
  if (by("pending")) parts.push(`${by("pending")} still connecting`);
  if (by("disabled")) parts.push(`${by("disabled")} disabled`);
  const other = r.servers.length - ["connected", "failed", "needs-auth", "pending", "disabled"].reduce((n, s) => n + by(s), 0);
  if (other) parts.push(`${other} in another state`);
  return { tone: failed ? "warn" : "ok", text: `MCP servers: ${parts.join(", ")} of ${r.servers.length} (${when}).`, servers: r.servers };
}

/** One server's words: its state, and what to do when it can't be used. */
export function mcpServerText(s: McpServer): string {
  const tools = s.tools !== undefined ? `, ${s.tools} tool${s.tools === 1 ? "" : "s"}` : "";
  const from = s.scope ?? s.source;
  const where = from ? ` (${from})` : "";
  if (s.status === "connected") return `${s.name}${where}: connected${tools}`;
  if (s.status === "failed") return `${s.name}${where}: failed${s.error ? `: ${s.error}` : ""}`;
  if (s.status === "needs-auth") return `${s.name}${where}: needs you to log in; run /mcp in a terminal Claude Code session (AnviDeck does not log in to servers)`;
  if (s.status === "pending") return `${s.name}${where}: still connecting`;
  return `${s.name}${where}: ${s.status}`;
}
