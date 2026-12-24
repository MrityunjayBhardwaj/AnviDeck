/**
 * The Agents screen (#82): a tab per agent and a 2×2 grid.
 *
 * Agents AnviDeck started come from the agent host (GET /api/agents, GET /api/agents/:id, live
 * over the WebSocket); each card carries its parked permission requests with Allow and Deny (the
 * same cards as Home, ui/components/PermissionRequests.ts), a message box (#79), Stop and Resume.
 * Sessions started in a terminal are listed after them, labelled view only: AnviDeck shows what
 * they did but cannot act on them.
 *
 * For every agent: its plan with progress (from its own TodoWrite / TaskCreate calls), its tool
 * calls with which anvi hooks ran and what context they gave, and a refusal card when the design
 * guard blocked an edit. How each piece was found is in ui/components/agents-model.ts; where
 * each comes from is printed under the agent (Sources), "not present" kept apart from
 * "could not read".
 *
 * Writes go through ui/write.ts only. All text from agents is set as text, never as HTML.
 */
import { compactText, contextText, matchCommands, planText, turnText, type AgentCommand, type PlanUsage } from "../../shared/agent-usage";
import { holdText, mcpServerText, mcpText, outputText, shownTasks, taskText } from "../../shared/agent-tasks";
import { modeLine } from "../../shared/agent-modes";
import { inDesktop, write, WriteError } from "../write";
import { createImageTray, forgetImages, imageThumbs, type ImageTray } from "./image-attach";
import { adoptPanel } from "./AdoptPanel";
import { adoptedText } from "../../shared/agent-adopt";
import { type NotifyKind, type NotifyRead } from "../../shared/notifications";
import type { PushAnswer, PushPlanAnswer } from "../../shared/push-pr-types";
import { NOTES_WORKTREE, notesCommitsLines, type NotesCommitsAnswer, type NotesWorktreePlan, type NotesWorktreeRemoved } from "../../shared/notes-agent";
import { agentRequests, keepCardsOf } from "./PermissionRequests";
import { keepModeControlsOf, modeControl } from "./ModeControl";
import { keepModelControlsOf, modelControl } from "./ModelControl";
import { createRunOptionsPicker, type RunOptionsPicker } from "../shell/run-options";
import { runOptionsLine } from "../../shared/agent-run-options";
import { refusalCall } from "./RefusalCall";
import { elsewhereText, elsewhereUrl } from "../../shared/agent-elsewhere";
import { sessionSharedText } from "../../shared/agent-session-shared";
import { githubAccessInfo, githubAccessLine, type GithubAccess, type GithubAccessInfo, type GithubAccessRead } from "../../shared/github-access";
import { unfollowedText, type AgentsRead } from "../shell/activity";
import type { AgentSessionResponse } from "../../shared/agents-screen-types";
import type { ReplaySessionsResponse } from "../../shared/replay-types";
import type { AskingAgent } from "../../shared/permission-requests";
import type { CheckpointEntry, CheckpointsAnswer, FileChange, RewindAnswer, TurnRecordLine, UndoAnswer, UndoPlan } from "../../shared/checkpoint-types";
import { clearedText, clearOffer, keptText } from "../../shared/checkpoint-types";
import {
  agentLabel,
  agentTabs,
  buildTimeline,
  gridAgents,
  hookWindow,
  hostLineArrived,
  hostReadDone,
  hostReadFailed,
  hostSourceLine,
  hostTone,
  mayBeStale,
  missingAgentText,
  noAgentsText,
  planProgress,
  restoreFocus,
  sortHostAgents,
  sourceLine,
  type AgentsScreenRoute,
  type HostAgent,
  type HostLoad,
  type Item,
  type Refusal,
  refusalCallTarget,
  type SavedFocus,
  type Timeline,
  type ToolCall,
  type TwoPress,
  ARM_MS,
  isArmed,
  pressTwice,
  InFlight,
} from "./agents-model";

export interface AgentsScreenDeps {
  project: string | null;
  route: AgentsScreenRoute;
  hostAgents: AgentsRead;
  /** Set the URL hash (the screen's state lives in it). */
  go: (hash: string) => void;
  /** Open "Start an agent on an issue". */
  newAgent: () => void;
}

type Load<T> = { state: "loading" } | { state: "ok"; data: T; readAt: string } | { state: "error"; error: string };

interface Overview {
  claude: { path: string; realPath: string } | null;
  login: { ok: boolean; authMethod?: string; plan?: string; loggedIn?: boolean; error?: string };
  cap: number;
  running: number;
  registry: string;
  /** Set when the registry file could not be read: the agents listed are only this server's (#104). */
  registryUnread?: string;
  /** Agent GitHub access (#147): the setting, and each choice with why it cannot be picked yet. Absent from older servers. */
  githubAccess?: { setting: GithubAccessRead; options: (GithubAccessInfo & { unavailable: string | null })[] };
  /** Desktop notifications (#314): the setting and what each kind means. Absent from older servers. */
  notifications?: { setting: NotifyRead; kinds: { kind: NotifyKind; label: string; means: string }[]; knownProblem?: { issue: number; text: string } | null };
  /** The plan's usage windows (#307), the newest any agent's session read. Absent from older servers. */
  planUsage?: { from: string; usage: PlanUsage } | null;
}

// ── state kept across renders (the screen is rebuilt on every navigation) ───────────────────

const S = {
  deps: null as AgentsScreenDeps | null,
  root: null as HTMLElement | null,
  overview: { state: "loading" } as Load<Overview>,
  /** Host transcripts by agent id; lines that arrive while one is read are merged in (agents-model). */
  host: new Map<string, HostLoad>(),
  /** Claude Code's own view of a session (transcript, hook meter, hook log), by session id. */
  sessions: new Map<string, Load<AgentSessionResponse>>(),
  /** Terminal sessions by project. */
  terminals: new Map<string, Load<ReplaySessionsResponse>>(),
  /** Message boxes by agent id: built once, so what you type survives every repaint. */
  composers: new Map<string, HTMLElement>(),
  /** Each message box's images (#308), kept with the box across redraws. */
  trays: new Map<string, ImageTray>(),
  /** Open tool-call bodies, by tool id, kept open across repaints. */
  open: new Set<string>(),
  refetch: new Map<string, ReturnType<typeof setTimeout>>(),
  /** Sessions read whole (Read all): how many records to ask for. */
  tails: new Map<string, number>(),
  /** The field the owner was typing in, and where the cursor was: given back after a repaint. */
  focus: null as SavedFocus | null,
  /** Checkpoints per turn (#248) by agent id, with the agent state they were read at. */
  turns: new Map<string, { key: string; load: Load<CheckpointsAnswer> }>(),
  /** A Notes agent's commits since it started (#359), by agent id, with the state they were read at. */
  notesCommits: new Map<string, { key: string; load: Load<NotesCommitsAnswer> }>(),
  /** The linked checkpoint already brought into view (agent#n), so a repaint does not scroll again. */
  shownTurn: null as string | null,
  /** An open Undo preview by agent id: the checkpoint, what it would discard, and what came of pressing. */
  undo: new Map<string, { n: number; plan: Load<UndoPlan>; said?: { ok: boolean; text: string }; rewind?: boolean }>(),
  /** A running agent's slash commands (#309), read when "/" is typed in its message box. */
  commands: new Map<string, Load<CommandsAnswer>>(),
  /** Clear on the Turns card, by agent id: armed, sending, or what it answered (#329). */
  clear: new Map<string, TwoPress>(),
  /** Each agent card's answer line (what Stop, Resume, Compact, Push… said), built once per agent so a redraw keeps it (#331). */
  outs: new Map<string, HTMLElement>(),
  /** Writes in flight, by agent and action: their buttons are drawn disabled until the answer (#331). */
  busy: new InFlight(),
};

/** Draw a button disabled while its write is out (#331). */
function held<B extends HTMLButtonElement | HTMLInputElement>(b: B, key: string): B {
  if (S.busy.has(key)) b.disabled = true;
  return b;
}

type CommandsAnswer = { at: string; commands: AgentCommand[] } | { at?: string; commands: null; unread: string };

const TAB_ROW_TERMINALS = 6;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", ...kids: (Node | string | null | undefined | false)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const k of kids) if (k !== null && k !== undefined && k !== false) e.append(typeof k === "string" ? document.createTextNode(k) : k);
  return e;
}

const hhmm = (iso: string | null | undefined) => (iso ? `${iso.slice(11, 19)}` : "");
function stamp(iso: string | null | undefined): HTMLElement {
  const s = el("span", "aw-note", hhmm(iso));
  if (iso) s.title = `${iso} (UTC)`;
  return s;
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const j = (await res.json().catch(() => null)) as T & { error?: string };
  if (!res.ok) throw new Error(`${res.status} ${(j && (j as { error?: string }).error) || res.statusText}`);
  return j;
}

// ── loading ─────────────────────────────────────────────────────────────────────────────────

function hostAgents(): HostAgent[] {
  const r = S.deps?.hostAgents;
  return r && r.state === "ok" ? (r.agents as unknown as HostAgent[]) : [];
}

function loadOverview(): Promise<void> {
  return getJson<Overview>("/api/agents").then(
    (o) => void (S.overview = { state: "ok", data: o, readAt: new Date().toISOString() }),
    (e: Error) => void (S.overview = { state: "error", error: e.message }),
  ).finally(paint);
}

/**
 * Read an agent's host transcript. Lines that arrive over the WebSocket meanwhile are merged into
 * the answer (hostReadDone), and a re-read (after the socket reconnects) merges with what is shown.
 */
function loadHost(id: string): void {
  if (!S.host.has(id)) S.host.set(id, { state: "loading", early: [] });
  getJson<{ transcript: { seq: number; at: string; from: "sdk" | "host"; message: Record<string, unknown> }[]; unreadableLines?: number }>(`/api/agents/${encodeURIComponent(id)}`).then(
    (r) => {
      const fetched = r.transcript.map((l) => ({ seq: l.seq, at: l.at, from: l.from, message: l.message ?? {} }));
      S.host.set(id, hostReadDone(S.host.get(id), fetched, r.unreadableLines ?? 0, new Date().toISOString()));
    },
    (e: Error) => {
      const had = S.host.get(id);
      if (had?.state === "ok") console.warn(`[agents] re-read of agent ${id} failed: ${e.message}`);
      S.host.set(id, hostReadFailed(had, e.message));
    },
  ).finally(paint);
}

function loadSession(sid: string): void {
  if (!S.sessions.has(sid)) S.sessions.set(sid, { state: "loading" });
  const tail = S.tails.get(sid);
  getJson<AgentSessionResponse>(`/api/agents-screen/session/${encodeURIComponent(sid)}${tail ? `?tail=${tail}` : ""}`).then(
    (r) => S.sessions.set(sid, { state: "ok", data: r, readAt: r.readAt }),
    (e: Error) => {
      // A later re-read that fails keeps the earlier answer, and says the re-read failed.
      const had = S.sessions.get(sid);
      if (had?.state !== "ok") S.sessions.set(sid, { state: "error", error: e.message });
      else console.warn(`[agents] re-read of ${sid} failed: ${e.message}`);
    },
  ).finally(paint);
}

/** Re-read a live agent's Claude Code transcript (hook context) a little after its tool calls. */
function refetchSoon(sid: string): void {
  if (S.refetch.has(sid)) return;
  S.refetch.set(sid, setTimeout(() => {
    S.refetch.delete(sid);
    loadSession(sid);
  }, 3000));
}

function loadTerminals(project: string): void {
  if (S.terminals.get(project)?.state === "ok") return;
  S.terminals.set(project, { state: "loading" });
  getJson<ReplaySessionsResponse>(`/api/replay/sessions?project=${encodeURIComponent(project)}`).then(
    (r) => S.terminals.set(project, { state: "ok", data: r, readAt: new Date().toISOString() }),
    (e: Error) => S.terminals.set(project, { state: "error", error: e.message }),
  ).finally(paint);
}

// ── live updates from app.ts ────────────────────────────────────────────────────────────────

/** A host transcript line arrived over the WebSocket. */
export function agentsScreenLine(id: string, line: { seq: number; at: string; from: "sdk" | "host"; message: Record<string, unknown> }): void {
  const h = S.host.get(id);
  const next = hostLineArrived(h, { seq: line.seq, at: line.at, from: line.from, message: line.message ?? {} });
  if (!next || next === h) return;
  S.host.set(id, next);
  const sid = hostAgents().find((a) => a.id === id)?.sessionId;
  if (sid && line.from === "sdk" && (line.message?.type === "user" || line.message?.type === "result")) refetchSoon(sid);
  paintSoon();
}

/**
 * The WebSocket (re)connected: lines sent while it was down never arrive, so every host
 * transcript the screen holds is read again and merged; the Claude Code side too, for hook context.
 */
export function agentsScreenReconnected(): void {
  for (const id of S.host.keys()) loadHost(id);
  for (const a of hostAgents()) if (a.sessionId && S.sessions.has(a.sessionId)) refetchSoon(a.sessionId);
}

/** The host's agent list changed (status, a parked request): repaint if the screen is open. */
export function agentsScreenAgents(read: AgentsRead): void {
  if (S.deps) S.deps.hostAgents = read;
  paintSoon();
}

let paintQueued = false;
function paintSoon(): void {
  if (paintQueued) return;
  paintQueued = true;
  requestAnimationFrame(() => {
    paintQueued = false;
    paint();
  });
}

// ── the screen ──────────────────────────────────────────────────────────────────────────────

export function AgentsScreen(deps: AgentsScreenDeps): HTMLElement {
  S.deps = deps;
  S.root = el("section", "aw");
  S.root.id = "s-agents";
  watchFocus(S.root);
  loadOverview();
  if (deps.project) loadTerminals(deps.project);
  paint();
  return S.root;
}

function selected(): { kind: "host"; agent: HostAgent } | { kind: "terminal"; sid: string } | null {
  const d = S.deps!;
  const agents = sortHostAgents(hostAgents());
  if (d.route.agent) {
    const a = agents.find((x) => x.id === d.route.agent);
    return a ? { kind: "host", agent: a } : null;
  }
  if (d.route.session) return { kind: "terminal", sid: d.route.session };
  return agents[0] ? { kind: "host", agent: agents[0] } : null;
}

function hashFor(p: Record<string, string | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v) q.set(k, v);
  const s = q.toString();
  return `#agents${s ? `?${s}` : ""}`;
}

function paint(): void {
  const root = S.root;
  const d = S.deps;
  if (!root || !d || !root.isConnected && root.childElementCount > 0) return;
  const agents = hostAgents();
  keepCardsOf(agents as unknown as AskingAgent[]);
  const runningHere = new Set(agents.filter((x) => x.running && !x.exiting && !x.runsElsewhere).map((x) => x.id));
  keepModeControlsOf(runningHere);
  keepModelControlsOf(runningHere);
  for (const id of [...resumePickers.keys()]) if (runningHere.has(id) || !agents.some((x) => x.id === id)) resumePickers.delete(id);
  const sel = selected();

  const gridBtn = el("button", `aw-btn${d.route.grid ? " on" : ""}`, d.route.grid ? "Tabs" : "2×2 grid");
  gridBtn.id = "aw-grid-toggle";
  gridBtn.type = "button";
  gridBtn.onclick = () => d.go(hashFor({ grid: d.route.grid ? undefined : "1", agent: d.route.agent, session: d.route.session }));
  const newBtn = el("button", "aw-btn", "+ New agent");
  newBtn.id = "aw-new";
  newBtn.type = "button";
  newBtn.onclick = () => d.newAgent();

  const head = el("div", "aw-head",
    el("h1", "", "Agents"),
    el("span", "aw-sub", "agents AnviDeck started, live · sessions started in a terminal, view only"),
    el("div", "aw-acts", gridBtn, newBtn));

  const kids: HTMLElement[] = [head, hostLine(d.hostAgents), githubLine(), notifyLine(), planUsageLine(), tabsRow(agents, sel)];
  if (d.route.grid) kids.push(grid(agents));
  else if (sel?.kind === "host") kids.push(hostDetail(sel.agent));
  else if (sel?.kind === "terminal") kids.push(terminalDetail(sel.sid));
  else if (d.route.agent) kids.push(el("div", d.hostAgents.state === "loading" ? "aw-empty" : "aw-empty aw-err", missingAgentText(d.route.agent, d.hostAgents.state)));
  else kids.push(el("div", "aw-empty", noAgentsText(d.hostAgents.state)));
  root.replaceChildren(...kids);
  // Replacing the children detaches the message box and permission cards for a moment, which
  // blurs them; give the cursor back to where the owner was typing.
  restoreFocus(S.focus, document.activeElement, document.body);
}

/** Remember the field the owner types in (and the cursor in it); forget it once they move on. */
let focusDocWatched = false;
function watchFocus(root: HTMLElement): void {
  const isField = (t: EventTarget | null): t is HTMLInputElement | HTMLTextAreaElement =>
    t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && !["button", "submit", "checkbox", "radio"].includes(t.type));
  const save = (e: Event) => {
    if (isField(e.target)) S.focus = { el: e.target, start: e.target.selectionStart, end: e.target.selectionEnd };
  };
  for (const ev of ["focusin", "input", "keyup", "select", "mouseup"]) root.addEventListener(ev, save);
  if (focusDocWatched) return;
  focusDocWatched = true;
  // Pressing elsewhere, or focus going to another element, is the owner moving on.
  document.addEventListener("pointerdown", (e) => {
    if (S.focus && (e.target as unknown) !== S.focus.el) S.focus = null;
  }, true);
  // (A field inside the screen is saved again by the root's own listener, which runs after this.)
  document.addEventListener("focusin", (e) => {
    if (S.focus && (e.target as unknown) !== S.focus.el) S.focus = null;
  }, true);
}

/** One line: how many agents, the cap, and the login they run on. Unread is never zero. */
function hostLine(read: AgentsRead): HTMLElement {
  const line = el("div", "aw-note");
  line.id = "aw-host-line";
  if (read.state === "loading") line.append("Agent host: checking…");
  else if (read.state === "off") line.append(el("span", "aw-err", `Agent host off: ${read.reason}`));
  else if (read.state === "failed") line.append(el("span", "aw-err", `Could not read the agent host: ${read.reason}`));
  else {
    const hosted = read.agents as unknown as HostAgent[];
    const running = hosted.filter((a) => a.running).length;
    const elsewhere = hosted.filter((a) => a.runsElsewhere).length;
    line.append(`Agent host: ${read.agents.length} agent${read.agents.length === 1 ? "" : "s"}, ${running} running here`);
    // Another AnviDeck server sharing the registry runs these (#104). The cap counts them too (#225).
    if (elsewhere) line.append(` and ${elsewhere} in another AnviDeck server`);
    if (read.unfollowed) {
      const u = el("span", "aw-err", ` · ${unfollowedText(read.unfollowed)}`);
      u.dataset.unfollowed = "";
      line.append(u);
    }
    const o = S.overview;
    if (o.state === "ok") {
      const l = o.data.login;
      line.append(` (${running + elsewhere} of at most ${o.data.cap}, counted across every AnviDeck server) · login `,
        l.error ? el("span", "aw-err", `could not read (${l.error})`) : el("span", l.ok ? "aw-ok" : "aw-err", `${l.authMethod ?? "?"} · plan ${l.plan ?? "?"}${l.loggedIn ? "" : " · NOT logged in"}`),
        ` · registry ${o.data.registry} (GET /api/agents)`);
      if (o.data.registryUnread && !read.unfollowed) line.append(" · ", el("span", "aw-err", `${o.data.registryUnread}; only this server's own agents are listed`));
    } else if (o.state === "error") line.append(el("span", "aw-err", ` · login and cap could not be read (${o.error})`));
  }
  return line;
}

/** A pick made but not saved yet, kept across repaints; and what the last save said. */
const G = { pick: null as GithubAccess | null, said: null as { ok: boolean; text: string } | null };

/**
 * Agent GitHub access (#147): what the agents may do on GitHub, said plainly, with a choice and Save.
 * Saving is a write, so it works only in the desktop app's window; it applies from the next start or resume.
 */
function githubLine(): HTMLElement {
  const line = el("div", "aw-note");
  line.id = "aw-github";
  const o = S.overview;
  if (o.state !== "ok") return line;
  const g = o.data.githubAccess;
  if (!g) return (line.append("Agent GitHub access: this server does not report it"), line);
  const s = g.setting;
  if (s.status !== "ok") {
    line.append(el("span", "aw-err", `Agent GitHub access could not be read (${s.file}: ${s.reason}); no agent starts until it is fixed or set again. `));
  } else {
    const info = githubAccessInfo(s.access);
    line.append("Agent GitHub access: ", el("b", s.access === "your-login" ? "aw-warn" : "aw-ok", info.label), ` (${s.source === "set" ? `set ${s.setAt?.slice(0, 16).replace("T", " ") ?? ""} UTC` : "the default; nothing set"}): ${info.means}. `);
  }
  const current = s.status === "ok" ? s.access : null;
  const pick = el("select", "aw-select") as HTMLSelectElement;
  pick.id = "aw-github-pick";
  pick.setAttribute("aria-label", "Agent GitHub access");
  for (const opt of g.options) {
    const op = el("option", "", opt.unavailable ? `${opt.label} (${opt.unavailable.split(":")[0]})` : opt.label) as HTMLOptionElement;
    op.value = opt.access;
    if (opt.unavailable) op.disabled = true;
    pick.append(op);
  }
  pick.value = G.pick ?? current ?? "your-login";
  pick.onchange = () => {
    G.pick = pick.value as GithubAccess;
    G.said = null;
    paint();
  };
  const save = el("button", "aw-btn sm", "Save") as HTMLButtonElement;
  save.id = "aw-github-save";
  save.disabled = pick.value === current;
  held(save, "settings|github");
  pick.disabled = S.busy.has("settings|github");
  save.onclick = () => void S.busy.once("settings|github", async () => {
    const access = pick.value as GithubAccess;
    try {
      await write("POST", "/api/agents/settings/github-access", { access });
      G.said = { ok: true, text: `Saved. Agents started or resumed from now on get ${githubAccessInfo(access).label}; running ones keep what they started with.` };
      G.pick = null;
      loadOverview();
    } catch (e) {
      G.said = { ok: false, text: `Not saved: ${e instanceof WriteError ? e.message : (e as Error).message}` };
    }
  }, paint);
  line.append(pick, " ", save);
  if (G.said) {
    const said = el("span", G.said.ok ? "aw-ok" : "aw-err", ` ${G.said.text}`);
    said.id = "aw-github-said";
    line.append(said);
  }
  return line;
}

/** What the last notification save said, kept across repaints. */
const N = {
  said: null as { ok: boolean; text: string } | null,
  /** The box being saved and the value it was ticked to, drawn so until the answer (#331). */
  saving: null as { kind: string; on: boolean } | null,
};

/**
 * Desktop notifications (#314): a box per kind, saved when ticked. Only the desktop app notifies,
 * and never while its window is in front; in a browser the boxes are shown but cannot be changed.
 */
/** The plan's usage windows (#307), as the newest agent session read them; every agent counts toward them. */
function planUsageLine(): HTMLElement {
  const o = S.overview;
  const line = el("div", "aw-note");
  line.id = "aw-plan-usage";
  if (o.state !== "ok" || o.data.planUsage === undefined) return line;
  const t = planText(o.data.planUsage);
  line.className = `aw-note${t.tone === "bad" ? " aw-err" : t.tone === "warn" ? " aw-warn" : ""}`;
  line.textContent = t.text;
  return line;
}

/**
 * The agent's context use, its last turn's tokens and its compactions (#307), each as Claude Code
 * reported them, with Compact (#309): /compact sent as its next message, run once its turn is over.
 */
function usageBlock(a: HostAgent, out: HTMLElement): HTMLElement {
  const box = el("div", "aw-usage");
  box.dataset.usage = a.id;
  const c = contextText(a.context);
  const bar = el("div", `aw-ctxbar${c.tone === "warn" ? " warn" : ""}`);
  const fill = el("span", "");
  fill.style.width = `${c.pct ?? 0}%`;
  bar.append(fill);
  if (c.pct === undefined) bar.classList.add("none");
  const ctx = el("span", c.tone === "bad" ? "aw-err" : c.tone === "warn" ? "aw-warn" : "aw-note", c.text);
  ctx.dataset.context = "";
  const row = el("div", "aw-usage-row", bar, ctx);
  if (!a.runsElsewhere && ((a.running && !a.exiting) || a.sessionId)) {
    const b = held(el("button", "aw-btn sm", "Compact"), `${a.id}|compact`);
    b.dataset.act = "compact";
    b.title = "Send /compact: Claude Code summarises the conversation so far to free context. A running agent does it once its turn is over.";
    b.onclick = () => void S.busy.once(`${a.id}|compact`, () => compactAgent(a, out), paint);
    row.append(" ", b);
  }
  box.append(row, el("div", "aw-note", turnText(a.lastTurn)));
  const comp = compactText(a.compactions, a.lastCompact);
  if (comp) box.append(el("div", "aw-note", comp));
  return box;
}

/** Run one write from a card's button, saying what happened in the card's line. */
async function cardWrite(out: HTMLElement, key: string, label: string, url: string, done: string): Promise<void> {
  await S.busy.once(key, async () => {
    out.className = "aw-composer-out aw-note";
    out.textContent = `${label}…`;
    try {
      await write("POST", url);
      out.className = "aw-composer-out aw-ok";
      out.textContent = done;
    } catch (e) {
      out.className = "aw-composer-out aw-err";
      out.textContent = `${label} refused: ${(e as Error).message}`;
    }
  }, paint);
}

/**
 * Its background tasks (#312), while its Claude Code runs here: each with Stop while the session
 * can still stop one, and, once its turn is over, how long AnviDeck keeps it open for them.
 */
function tasksBlock(a: HostAgent, out: HTMLElement): HTMLElement | null {
  const list = shownTasks(a.tasks ?? []);
  if (!list.length && !a.hold) return null;
  const box = el("div", "aw-tasks");
  box.dataset.tasks = a.id;
  const base = `/api/agents/${encodeURIComponent(a.id)}`;
  const running = list.filter((t) => t.running).length;
  if (a.hold) {
    const note = el("div", a.hold.kept ? "aw-note" : "aw-warn", holdText(a.hold, running, a.status));
    note.dataset.hold = a.hold.kept ? "kept" : (a.hold.endsBy ?? "");
    if (!a.hold.kept && running) {
      const k = held(el("button", "aw-btn sm", "Keep running"), `${a.id}|keep`);
      k.dataset.act = "keep-running";
      k.title = "Don't end its Claude Code at the limit: it keeps a run slot until its tasks end and Claude Code has reported them, or you stop it.";
      k.onclick = () => void cardWrite(out, `${a.id}|keep`, "Keep running", `${base}/tasks/keep`, "Kept running: AnviDeck no longer ends it at the limit.");
      note.append(" ", k);
    }
    box.append(note);
  } else if (a.exiting && running) {
    box.append(el("div", "aw-warn", `Its session is closing: ${running === 1 ? "this task ends" : "these tasks end"} with it.`));
  }
  const canStop = a.running && !a.exiting && !a.runsElsewhere;
  for (const t of list) {
    const row = el("div", `aw-task${t.running ? "" : " ended"}`, el("span", "", taskText(t)));
    row.dataset.task = t.id;
    if (t.running && canStop && !t.stopAsked) {
      const b = held(el("button", "aw-btn sm", "Stop"), `${a.id}|task|${t.id}`);
      b.dataset.act = "stop-task";
      b.title = "Stop only this task, as in the terminal's /tasks; the agent keeps running";
      b.onclick = () => void cardWrite(out, `${a.id}|task|${t.id}`, "Stop task", `${base}/tasks/${encodeURIComponent(t.id)}/stop`, "Asked Claude Code to stop the task; the card shows when it has ended.");
      row.append(" ", b);
    }
    box.append(row);
    // What it printed last (#323), read-only, as the terminal's /tasks view shows it.
    const ot = outputText(t.output, t.running);
    if (ot && t.output) {
      const o = el("div", `aw-task-out${t.running ? "" : " ended"}`, el("div", ot.tone === "bad" ? "aw-err" : "aw-note", ot.text));
      o.dataset.output = t.id;
      if ("lines" in t.output && t.output.lines.length) o.append(el("pre", "aw-out", t.output.lines.join("\n")));
      box.append(o);
    }
  }
  return box;
}

/** Its MCP servers and their state (#313), each failed one with Reconnect while its session answers. */
function mcpBlock(a: HostAgent, out: HTMLElement): HTMLElement {
  const m = mcpText(a.mcp);
  const box = el("div", "aw-mcp");
  box.dataset.mcp = a.id;
  const head = el("div", m.tone === "bad" ? "aw-err" : m.tone === "warn" ? "aw-warn" : "aw-note", m.text);
  box.append(head);
  const canAct = a.running && !a.exiting && !a.runsElsewhere;
  // Connected ones are counted in the line; the others are listed, with what to do.
  for (const s of m.servers.filter((x) => x.status !== "connected")) {
    const row = el("div", `aw-mcp-row ${s.status}`, el("span", "", mcpServerText(s)));
    row.dataset.server = s.name;
    if (canAct && s.status === "failed") {
      const b = held(el("button", "aw-btn sm", "Reconnect"), `${a.id}|mcp|${s.name}`);
      b.dataset.act = "mcp-reconnect";
      b.onclick = () => void cardWrite(out, `${a.id}|mcp|${s.name}`, `Reconnect ${s.name}`, `/api/agents/${encodeURIComponent(a.id)}/mcp/${encodeURIComponent(s.name)}/reconnect`, `${s.name}: Claude Code reconnected it; the line shows its state as read again.`);
      row.append(" ", b);
    }
    box.append(row);
  }
  if (m.servers.some((x) => x.status === "connected")) {
    const names = m.servers.filter((x) => x.status === "connected").map(mcpServerText);
    const d = el("details", "aw-mcp-ok", el("summary", "aw-note", "connected"), ...names.map((n) => el("div", "aw-note", n)));
    box.append(d);
  }
  return box;
}

/** Compact (#309): /compact as a message; a finished agent offers to resume with it instead. */
async function compactAgent(a: HostAgent, out: HTMLElement): Promise<void> {
  out.className = "aw-composer-out aw-note";
  out.textContent = "Compact…";
  try {
    await write("POST", `/api/agents/${encodeURIComponent(a.id)}/message`, { text: "/compact" });
    out.className = "aw-composer-out aw-ok";
    out.textContent = "/compact sent. Claude Code runs it once the agent's turn is over; the card says when it has compacted.";
  } catch (e) {
    out.className = "aw-composer-out aw-err";
    out.replaceChildren(`Compact not sent: ${(e as Error).message}`);
    if (e instanceof WriteError && e.status === 409 && e.body.resumable === true) {
      const r = el("button", "aw-btn sm", "Resume to compact");
      r.dataset.act = "resume-compact";
      // The line it sits in is kept across redraws; the run key also holds Resume beside it.
      r.onclick = () => void S.busy.once(`${a.id}|run`, async () => {
        r.disabled = true;
        try {
          await write("POST", `/api/agents/${encodeURIComponent(a.id)}/resume`, { prompt: "/compact" });
          out.className = "aw-composer-out aw-ok";
          out.textContent = "Resumed with /compact.";
        } catch (e2) {
          out.className = "aw-composer-out aw-err";
          out.textContent = (e2 as Error).message;
        }
      }, paint);
      out.append(" ", r);
    }
  }
}

function notifyLine(): HTMLElement {
  const line = el("div", "aw-note");
  line.id = "aw-notify";
  const o = S.overview;
  if (o.state !== "ok" || !o.data.notifications) return line;
  const { setting: s, kinds } = o.data.notifications;
  line.append("Notify me, when the app's window is not in front, of: ");
  if (s.status !== "ok") {
    line.append(el("span", "aw-err", `the setting could not be read (${s.file}: ${s.reason}); every kind is notified until it is fixed. `));
    return line;
  }
  const desktop = inDesktop();
  for (const k of kinds) {
    const box = el("input") as HTMLInputElement;
    box.type = "checkbox";
    box.id = `aw-notify-${k.kind}`;
    box.checked = N.saving?.kind === k.kind ? N.saving.on : s.settings[k.kind];
    box.disabled = !desktop;
    held(box, "settings|notify");
    box.onchange = () => {
      const on = box.checked;
      void S.busy.once("settings|notify", async () => {
        N.saving = { kind: k.kind, on };
        try {
          await write("POST", "/api/agents/settings/notifications", { [k.kind]: on });
          N.said = { ok: true, text: `Saved: ${k.label.toLowerCase()} ${on ? "on" : "off"}.` };
          await loadOverview();
        } catch (e) {
          N.said = { ok: false, text: `Not saved: ${e instanceof WriteError ? e.message : (e as Error).message}` };
        } finally {
          N.saving = null;
        }
      }, paint);
    };
    const lab = el("label", "");
    lab.title = k.means;
    lab.append(box, ` ${k.label} `);
    line.append(lab);
  }
  if (!desktop) line.append(el("span", "aw-note", "(set in the desktop app; this browser page never notifies)"));
  const kp = o.data.notifications.knownProblem;
  if (kp) {
    const warn = el("span", "aw-err", ` ${kp.text}`);
    warn.id = "aw-notify-known";
    line.append(warn);
  }
  if (N.said) {
    const said = el("span", N.said.ok ? "aw-ok" : "aw-err", ` ${N.said.text}`);
    said.id = "aw-notify-said";
    line.append(said);
  }
  return line;
}

function tabsRow(agents: HostAgent[], sel: ReturnType<typeof selected>): HTMLElement {
  const d = S.deps!;
  const row = el("div", "aw-tabs");
  row.id = "aw-tabs";
  row.dataset.tour = "agent-tabs";
  const t = d.project ? S.terminals.get(d.project) : undefined;
  const terms = t?.state === "ok"
    ? [...t.data.sessions].sort((a, b) => (b.lastTs ?? b.modifiedAt).localeCompare(a.lastTs ?? a.modifiedAt)).slice(0, TAB_ROW_TERMINALS)
    : [];
  const tabs = agentTabs(agents, terms.map((s) => ({ sessionId: s.sessionId, project: s.project, cwd: s.cwd, lastTs: s.lastTs, modifiedAt: s.modifiedAt })));
  row.append(el("span", "aw-tabs-k", "AnviDeck"));
  if (!agents.length) {
    const h = d.hostAgents;
    const note = el("span", "aw-note", h.state === "ok" ? "no agents yet" : "list not read");
    // For Help's tour (#91): unread and still reading are told apart from "no agents yet".
    if (h.state === "loading") note.dataset.read = "reading";
    else if (h.state !== "ok") {
      note.dataset.read = "unread";
      note.title = `the agent host's list was not read: ${h.state === "off" ? `agent host off: ${h.reason}` : h.reason}`;
    }
    row.append(note);
  }
  let termHead = false;
  for (const tab of tabs) {
    if (tab.kind === "terminal" && !termHead) {
      termHead = true;
      row.append(el("span", "aw-tabs-k", `· ${d.project} terminal sessions`));
    }
    const on = !d.route.grid && sel !== null && (sel.kind === "host" ? tab.kind === "host" && sel.agent.id === tab.id : tab.kind === "terminal" && sel.sid === tab.id);
    const b = el("button", `aw-tab${on ? " on" : ""}`, el("span", `aw-dot ${tab.tone}`), el("span", "l", tab.label),
      ...(tab.fullAccess ? [el("span", "aw-chip bad aw-tab-mode", "⚠ Full access")] : []), el("span", "st", tab.status));
    b.type = "button";
    b.dataset.tab = tab.key;
    b.title = tab.kind === "terminal" ? `${tab.id} · started in a terminal: view only` : tab.id;
    b.onclick = () => d.go(hashFor(tab.kind === "host" ? { agent: tab.id } : { session: tab.id }));
    row.append(b);
  }
  if (d.project && !termHead) {
    // Absent and unread are said differently from "none".
    if (!t || t.state === "loading") {
      const reading = el("span", "aw-note", `· ${d.project} terminal sessions: reading…`);
      reading.dataset.read = "reading";
      row.append(reading);
    }
    else if (t.state === "error") row.append(el("span", "aw-note aw-err", `· ${d.project} terminal sessions: could not read (${t.error})`));
    else if (t.data.status !== "ok" && t.data.status !== "none") row.append(el("span", "aw-note aw-err", `· ${d.project} terminal sessions: could not read (${t.data.status}${t.data.detail ? `: ${t.data.detail}` : ""})`));
    else row.append(el("span", "aw-note", `· ${d.project}: no terminal sessions in its transcripts`));
  } else if (t?.state === "ok" && t.data.sessions.length > terms.length) {
    const more = el("a", "aw-note", `${t.data.sessions.length - terms.length} older in the replay view`);
    (more as HTMLAnchorElement).href = hashFor({ view: "replay", project: d.project ?? undefined });
    row.append(more);
  }
  return row;
}

// ── one AnviDeck agent ──────────────────────────────────────────────────────────────────────

function timelineFor(a: HostAgent): { tl: Timeline | null; lines: HostLoad; session: Load<AgentSessionResponse> | null } {
  if (!S.host.has(a.id)) loadHost(a.id);
  if (a.sessionId && !S.sessions.has(a.sessionId)) loadSession(a.sessionId);
  const lines = S.host.get(a.id)!;
  const session = a.sessionId ? S.sessions.get(a.sessionId)! : null;
  if (lines.state !== "ok") return { tl: null, lines, session };
  const cli = session?.state === "ok" ? session.data : null;
  const tl = buildTimeline({
    lines: lines.lines,
    attachments: cli?.transcript.records.filter((r) => r.type === "attachment"),
    meter: cli?.meter.rows,
    hookLog: cli?.hookLog.rows,
    cwd: a.cwd,
    live: a.running,
    // Only the newest Claude Code records were read: calls before them have no hook data read.
    hooksFrom: cli ? hookWindow(cli.transcript)?.from ?? null : null,
  });
  return { tl, lines, session };
}

/** The agent's permission mode on its card (#249); Full access in red. */
function modeChip(a: HostAgent): HTMLElement {
  const m = modeLine(a.mode, a.permissionMode);
  const chip = el("span", `aw-chip aw-mode ${m.wide ? "bad" : ""}`, m.wide ? `⚠ ${m.text}` : m.text);
  chip.dataset.mode = a.mode ?? "default";
  return chip;
}

function statusChip(a: HostAgent): HTMLElement {
  // Interrupted (#304): its turn was cut short and it waits for your message.
  if (a.interrupted && a.running) {
    const chip = el("span", "aw-chip warn", "interrupted · send it a message");
    chip.dataset.interrupted = a.interrupted;
    return chip;
  }
  const waiting = a.pendingPermissions.length;
  const cls = waiting ? "warn" : a.status === "failed" ? "bad" : a.status === "done" ? "ok" : "";
  return el("span", `aw-chip ${cls}`, waiting ? `waiting on you · ${waiting}` : a.status);
}

/** The model and effort beside each Resume (#305), kept across redraws so a choice is not reset. */
const resumePickers = new Map<string, RunOptionsPicker>();

function controls(a: HostAgent, out: HTMLElement): HTMLElement {
  const box = el("span", "r");
  // Stop, Interrupt and Resume share one key: while one is out, none of them is sent again.
  const key = `${a.id}|run`;
  const act = (label: string, url: string, body?: unknown) =>
    S.busy.once(key, async () => {
      out.className = "aw-composer-out aw-note";
      out.textContent = `${label}…`;
      try {
        await write("POST", url, body);
        out.className = "aw-composer-out aw-ok";
        out.textContent = `${label}: done.`;
      } catch (e) {
        out.className = "aw-composer-out aw-err";
        out.textContent = `${label} refused: ${(e as Error).message}`;
      }
    }, paint);
  if (a.runsElsewhere) {
    // Another server runs it (#104): no Stop or Resume here, say where it is instead.
    const note = el("span", "aw-note", `${elsewhereText(a.runsElsewhere)}; act on it there `);
    note.dataset.elsewhere = String(a.runsElsewhere.port ?? "");
    const url = elsewhereUrl(a.runsElsewhere, location, `#agents?agent=${encodeURIComponent(a.id)}`);
    if (url) {
      const link = el("a", "", "open");
      link.setAttribute("href", url);
      note.append(link);
    }
    box.append(note);
  } else if (a.running && !a.exiting) {
    const stop = held(el("button", "aw-btn sm bad", "Stop"), key);
    stop.dataset.act = "stop";
    stop.onclick = () => void act("Stop", `/api/agents/${encodeURIComponent(a.id)}/stop`);
    // Its mode can be changed while it runs (#306); Full access is set when an agent starts.
    if (a.mode !== "bypassPermissions") box.append(modeControl(a), " ");
    // Its model too, from its next turn (#305).
    box.append(modelControl(a), " ");
    // Interrupt (#304), as Esc in the terminal: its turn stops, the session stays for your message.
    if (a.hold) {
      // Its turn is over and background tasks keep it open (#312): nothing to interrupt.
    } else if (a.interrupted) {
      const note = el("span", "aw-note aw-warn", "interrupted: your next message goes on from here ");
      note.dataset.interrupted = a.interrupted;
      box.append(note);
    } else if (a.interrupting) {
      box.append(el("span", "aw-note", "interrupting… "));
    } else {
      const intr = held(el("button", "aw-btn sm", "Interrupt"), key);
      intr.dataset.act = "interrupt";
      intr.title = "Stop what it is doing now; it stays running and waits for your message (no resume needed). Requests it asked are withdrawn.";
      intr.onclick = () =>
        void act("Interrupt", `/api/agents/${encodeURIComponent(a.id)}/interrupt`).then((sent) => {
          if (sent && out.classList.contains("aw-ok")) S.composers.get(a.id)?.querySelector("textarea")?.focus();
        });
      box.append(intr, " ");
    }
    box.append(stop);
  } else if (a.sessionId) {
    // Its result is in and its process is exiting (#105): no Stop; a resume ends it first (#126).
    if (a.exiting) {
      const note = el("span", "aw-note", `${a.status}; its Claude Code is exiting (ended by ${new Date(a.exiting.endsBy).toLocaleTimeString()} at the latest) `);
      note.dataset.exiting = a.exiting.endsBy;
      box.append(note);
    }
    const resume = held(el("button", "aw-btn sm", "Resume"), key);
    resume.dataset.act = "resume";
    resume.title = a.rewind
      ? `Resume from the rewind to checkpoint #${a.rewind.n}, as a new session; the message box's text, if any, is the prompt (else "Continue.")`
      : "Resume its session; the message box's text, if any, is the prompt (else \"Continue.\")";
    // The model and effort it resumes on (#305): what it had, unless chosen again here.
    let picker = resumePickers.get(a.id);
    if (!picker) {
      picker = createRunOptionsPicker(`aw-resume-${a.id}`, { folders: false, kept: { model: a.requestedModel, effort: a.effort } });
      resumePickers.set(a.id, picker);
      void picker.load();
    }
    const p = picker;
    resume.onclick = () => {
      const ta = S.composers.get(a.id)?.querySelector("textarea");
      const o = p.body();
      if (!o.ok) {
        out.className = "aw-composer-out aw-err";
        out.textContent = `Resume refused: ${o.why}`;
        return;
      }
      const tray = S.trays.get(a.id);
      if (tray?.busy()) {
        out.className = "aw-composer-out aw-note";
        out.textContent = "Still reading an image; resume once its thumbnail shows.";
        return;
      }
      void act("Resume", `/api/agents/${encodeURIComponent(a.id)}/resume`, { prompt: ta?.value ?? "", ...o.body, ...tray?.body() }).then((sent) => {
        if (sent && out.classList.contains("aw-ok")) {
          if (ta) ta.value = "";
          tray?.clear();
        }
      });
    };
    box.append(p.element, " ", resume);
  }
  // An agent under Agent GitHub access None commits but cannot push (#147): you do it, here (#268).
  if (!a.runsElsewhere && !a.running && a.githubAccess === "none") {
    const push = held(el("button", "aw-btn sm", "Push and open the PR…"), `${a.id}|push`);
    push.dataset.act = "push-pr";
    push.title = "Show what would be pushed and the PR it would open, then push on your login when you confirm";
    push.onclick = () => void pushPanel(a, out);
    box.append(push);
  }
  // A finished Notes agent's worktree holds nothing its edits need (they went through .anvi): remove it (#354).
  if (!a.runsElsewhere && !a.running && NOTES_WORKTREE.test(a.cwd)) {
    const rm = held(el("button", "aw-btn sm", "Remove its worktree…"), `${a.id}|notes-wt`);
    rm.dataset.act = "notes-worktree";
    rm.title = "Show what would be removed, then remove the worktree with git (never forced) when you confirm";
    rm.onclick = () => void notesWorktreePanel(a, out);
    box.append(rm);
  }
  return box;
}

/**
 * A Notes agent was told to commit nothing (#197), but only its prompt says so (#359): its card
 * says what was committed since it started in each repository it could commit into, read from git.
 * Read again when its run or status changes, and every half minute while it is drawn. The grid
 * shows only what needs a look; its own page shows every line, the all-clear included.
 */
function notesCommitsBlock(a: HostAgent, compact: boolean): HTMLElement | null {
  if (!a.notesStart) return null;
  const key = `${a.status}|${a.runs}|${a.running}|${Math.floor(Date.now() / 30000)}`;
  const had = S.notesCommits.get(a.id);
  if (!had || had.key !== key) {
    S.notesCommits.set(a.id, { key, load: had?.load.state === "ok" ? had.load : { state: "loading" } });
    void getJson<NotesCommitsAnswer>(`/api/agents/${encodeURIComponent(a.id)}/notes-commits`).then(
      (r) => void S.notesCommits.set(a.id, { key, load: { state: "ok", data: r, readAt: new Date().toISOString() } }),
      (e: Error) => void S.notesCommits.set(a.id, { key, load: { state: "error", error: e.message } }),
    ).finally(paint);
  }
  const load = S.notesCommits.get(a.id)!.load;
  const box = el("div", "aw-notes-commits");
  box.dataset.notesCommits = load.state;
  if (load.state === "loading") {
    if (compact) return null;
    box.append(el("div", "aw-note", "Commits since it started: reading…"));
    return box;
  }
  if (load.state === "error") {
    box.append(el("div", "aw-note aw-warn", `Could not read what was committed since it started: ${load.error}`));
    return box;
  }
  const lines = (notesCommitsLines(load.data) ?? []).filter((l) => !compact || l.tone !== "ok");
  if (!lines.length) return null;
  for (const l of lines) {
    const d = el("div", l.tone === "err" ? "aw-err" : l.tone === "warn" ? "aw-note aw-warn" : "aw-note", l.text);
    if (l.state) d.dataset.state = l.state;
    box.append(d);
  }
  return box;
}

/**
 * Remove a Notes agent's worktree (#354): read what pressing would do, show it, and remove only on
 * the second press, sending the folder shown. Refusals name the changes or commits that stop it.
 */
async function notesWorktreePanel(a: HostAgent, out: HTMLElement): Promise<void> {
  out.className = "aw-composer-out aw-note";
  out.textContent = "Reading the worktree…";
  let p: NotesWorktreePlan;
  try {
    const res = await fetch(`/api/agents/${encodeURIComponent(a.id)}/notes-worktree`);
    p = (await res.json()) as NotesWorktreePlan;
    if (!res.ok) throw new Error((p as unknown as { error?: string }).error ?? `status ${res.status}`);
  } catch (e) {
    out.className = "aw-composer-out aw-err";
    out.textContent = `Could not read the worktree: ${(e as Error).message}`;
    return;
  }
  if (!p.ok) {
    out.className = "aw-composer-out aw-err";
    out.textContent = `Not removed: ${p.why}`;
    return;
  }
  const plan = p;
  const go = el("button", "aw-btn sm", "Remove the worktree");
  go.dataset.act = "notes-worktree-confirm";
  const said = el("div", "aw-note");
  const panel = el(
    "div",
    "aw-push",
    el("div", "", `Removes ${plan.worktree}, detached at ${plan.head.slice(0, 7)}, from ${plan.project} with git worktree remove (not forced). It has no changed or untracked files and no commits of its own.`),
    el("div", "aw-note", plan.catalogues ? `Its .anvi is a link: the project's catalogues at ${plan.catalogues} stay as they are.` : "It has no .anvi link."),
    ...plan.warnings.map((w) => el("div", "aw-note", w)),
    el("div", "", go, " ", said),
  );
  panel.dataset.worktree = plan.worktree;
  out.className = "aw-composer-out";
  out.replaceChildren(panel);
  go.onclick = () => void S.busy.once(`${a.id}|notes-wt`, async () => {
    go.disabled = true;
    said.className = "aw-note";
    said.textContent = "Removing…";
    try {
      const r = await write<NotesWorktreeRemoved>("POST", `/api/agents/${encodeURIComponent(a.id)}/notes-worktree/remove`, { worktree: plan.worktree });
      said.className = r.cataloguesKept ? "aw-ok" : "aw-err";
      said.textContent = `Removed ${r.worktree}. ${r.catalogues ? (r.cataloguesKept ? `The catalogues at ${r.catalogues} are still there.` : `${r.catalogues} cannot be found now: look at it before anything else.`) : ""}`;
    } catch (e) {
      go.disabled = false;
      said.className = "aw-err";
      said.textContent = `Refused: ${(e as Error).message}`;
    }
  }, paint);
}

/**
 * Push and open the PR (#268): read what pressing would do, show it, and push only on the second
 * press, sending the branch and commit shown so the server refuses if either has moved.
 */
async function pushPanel(a: HostAgent, out: HTMLElement): Promise<void> {
  out.className = "aw-composer-out aw-note";
  out.textContent = "Reading what would be pushed…";
  let ans: PushPlanAnswer;
  try {
    const res = await fetch(`/api/agents/${encodeURIComponent(a.id)}/push-pr`);
    ans = (await res.json()) as PushPlanAnswer;
    if (!res.ok) throw new Error((ans as unknown as { error?: string }).error ?? `status ${res.status}`);
  } catch (e) {
    out.className = "aw-composer-out aw-err";
    out.textContent = `Could not read what would be pushed: ${(e as Error).message}`;
    return;
  }
  if (!ans.ok) {
    out.className = "aw-composer-out aw-err";
    out.textContent = `Not offered: ${ans.why}`;
    return;
  }
  const p = ans.plan;
  const remote = p.remote.state === "new" ? "a new branch on origin" : p.remote.state === "at" ? `origin's ${p.branch} is at ${p.remote.sha.slice(0, 7)}; this must contain it (never a force push)` : `what origin has for it could not be read (${p.remote.reason})`;
  const title = el("input", "aw-input");
  title.value = p.title;
  title.setAttribute("aria-label", "PR title");
  title.id = "aw-push-title";
  const body = el("textarea", "aw-input");
  body.rows = 6;
  body.value = p.body;
  body.setAttribute("aria-label", "PR body");
  body.id = "aw-push-body";
  const go = el("button", "aw-btn sm", p.openPr ? `Push ${p.branch} to PR #${p.openPr.number}` : `Push ${p.branch} and open the PR`);
  go.dataset.act = "push-pr-confirm";
  const said = el("div", "aw-note");
  const panel = el(
    "div",
    "aw-push",
    el("div", "", `Pushes ${p.head.slice(0, 7)} to ${p.branch} on ${p.repo} (${remote}), on your login. `, p.openPr ? `PR #${p.openPr.number} is already open from it: no new PR.` : `Then opens a PR into ${p.base}.`),
    el("div", "aw-note", `${p.commitCount} commit${p.commitCount === 1 ? "" : "s"} not on origin/${p.base} (as of the last fetch)${p.commitCount > p.commits.length ? `, newest ${p.commits.length} shown` : ""}:`),
    el("ul", "aw-push-commits", ...p.commits.map((c) => el("li", "", el("code", "", c.sha.slice(0, 7)), ` ${c.subject}`))),
    p.uncommitted ? el("div", "aw-err", `${p.uncommitted} file${p.uncommitted === 1 ? " is" : "s are"} changed but not committed in ${p.cwd}: not pushed.`) : null,
    p.openPr ? null : el("label", "", "Title ", title),
    p.openPr ? null : el("div", "aw-note", `Body (from the ${p.bodyFrom}):`),
    p.openPr ? null : body,
    el("div", "", go, " ", said),
  );
  panel.dataset.head = p.head;
  panel.dataset.branch = p.branch;
  out.className = "aw-composer-out";
  out.replaceChildren(panel);
  go.onclick = () => void S.busy.once(`${a.id}|push`, async () => {
    go.disabled = true;
    said.className = "aw-note";
    said.textContent = "Pushing…";
    try {
      const r = await write<PushAnswer>("POST", `/api/agents/${encodeURIComponent(a.id)}/push-pr`, { branch: p.branch, head: p.head, title: title.value, body: body.value });
      said.className = "aw-ok";
      const link = el("a", "", r.pr.url);
      link.setAttribute("href", r.pr.url);
      link.setAttribute("target", "_blank");
      said.replaceChildren(`Pushed ${r.head.slice(0, 7)} to ${r.branch}. ${r.pr.state === "created" ? "Opened" : "Already open:"} `, link);
    } catch (e) {
      go.disabled = false;
      said.className = "aw-err";
      said.textContent = `Refused: ${(e as Error).message}`;
    }
  }, paint);
}

/** The message box (#79), built once per agent. A refused message offers to resume with it. */
function composer(a: HostAgent): HTMLElement {
  let box = S.composers.get(a.id);
  if (box) return box;
  const ta = el("textarea");
  ta.rows = 2;
  ta.placeholder = "Message this agent… (arrives on its next turn)";
  ta.setAttribute("aria-label", "Message the agent");
  const send = el("button", "aw-btn", "Send");
  send.dataset.act = "send";
  const out = el("div", "aw-composer-out");
  const cmds = el("div", "aw-cmds");
  cmds.dataset.commands = a.id;
  box = el("div", "", el("div", "aw-composer", ta, send), cmds, out);
  box.dataset.composer = a.id;
  // Images (#308): pasted into the box, dropped on it, or attached; sent before the text.
  const tray = createImageTray(box, ta);
  box.insertBefore(tray.element, cmds);
  S.trays.set(a.id, tray);
  // Typing "/" lists the session's commands (#309); choosing one puts it in the box, sent unchanged.
  let was = false;
  ta.addEventListener("input", () => {
    const slash = ta.value.startsWith("/") && !ta.value.includes("\n");
    if (slash && !was) loadCommands(a.id, () => showCommands(a.id, ta, cmds));
    was = slash;
    showCommands(a.id, ta, cmds);
  });
  send.onclick = async () => {
    if (tray.busy()) {
      out.className = "aw-composer-out aw-note";
      out.textContent = "Still reading an image; send once its thumbnail shows.";
      return;
    }
    out.className = "aw-composer-out aw-note";
    out.textContent = "sending…";
    try {
      await write("POST", `/api/agents/${encodeURIComponent(a.id)}/message`, { text: ta.value, ...tray.body() });
      ta.value = "";
      tray.clear();
      out.className = "aw-composer-out aw-ok";
      out.textContent = "Queued. It arrives on the agent's next turn; its delivery shows in the log.";
    } catch (e) {
      out.className = "aw-composer-out aw-err";
      out.replaceChildren((e as Error).message);
      if (e instanceof WriteError && e.status === 409 && e.body.resumable === true) {
        const b = el("button", "aw-btn sm", "Resume with this message");
        b.onclick = async () => {
          try {
            await write("POST", `/api/agents/${encodeURIComponent(a.id)}/resume`, { prompt: ta.value, ...tray.body() });
            ta.value = "";
            tray.clear();
            out.className = "aw-composer-out aw-ok";
            out.textContent = "Resumed with your message.";
          } catch (e2) {
            out.className = "aw-composer-out aw-err";
            out.textContent = (e2 as Error).message;
          }
        };
        out.append(" ", b);
      }
    }
  };
  S.composers.set(a.id, box);
  return box;
}

function loadCommands(id: string, then: () => void): void {
  S.commands.set(id, { state: "loading" });
  getJson<CommandsAnswer>(`/api/agents/${encodeURIComponent(id)}/commands`).then(
    (r) => S.commands.set(id, { state: "ok", data: r, readAt: new Date().toISOString() }),
    (e: Error) => S.commands.set(id, { state: "error", error: e.message }),
  ).finally(then);
}

const COMMANDS_SHOWN = 12;

/** The commands matching what follows "/" in the box, each with its description; a click fills the box. */
function showCommands(id: string, ta: HTMLTextAreaElement, box: HTMLElement): void {
  if (!ta.value.startsWith("/") || ta.value.includes("\n")) {
    box.replaceChildren();
    return;
  }
  const l = S.commands.get(id);
  if (!l || l.state === "loading") {
    box.replaceChildren(el("div", "aw-note", "reading the agent's commands…"));
    return;
  }
  if (l.state === "error") {
    box.replaceChildren(el("div", "aw-err", `Its commands could not be listed: ${l.error}. What you type is still sent as written.`));
    return;
  }
  const d = l.data;
  if (d.commands === null) {
    box.replaceChildren(el("div", "aw-err", `Its commands could not be listed: ${d.unread}. What you type is still sent as written.`));
    return;
  }
  const typed = ta.value.split(/\s/)[0];
  if (ta.value.length > typed.length) {
    // The command is chosen and its arguments are being typed: show just that one.
    const c = d.commands.find((x) => `/${x.name}` === typed);
    box.replaceChildren(...(c ? [commandRow(c, null)] : []));
    return;
  }
  const hits = matchCommands(d.commands, typed);
  const rows = hits.slice(0, COMMANDS_SHOWN).map((c) =>
    commandRow(c, () => {
      ta.value = `/${c.name}${c.argumentHint ? " " : ""}`;
      ta.focus();
      showCommands(id, ta, box);
    }),
  );
  const more = hits.length > COMMANDS_SHOWN ? `${hits.length - COMMANDS_SHOWN} more: keep typing. ` : "";
  box.replaceChildren(...rows, el("div", "aw-note", hits.length ? "" : "No command of this session starts so. It is sent as written. ", `${more}${d.commands.length} commands, as the agent's session listed them at ${hhmm(d.at)}.`));
}

function commandRow(c: AgentCommand, pick: (() => void) | null): HTMLElement {
  const row = el(pick ? "button" : "div", pick ? "aw-cmd pick" : "aw-cmd", el("code", "", `/${c.name}`), c.argumentHint ? el("span", "aw-note", ` ${c.argumentHint}`) : null,
    el("span", "", ` ${c.description}`), c.note ? el("span", "aw-note", ` (${c.note})`) : null);
  row.dataset.command = c.name;
  if (pick) {
    (row as HTMLButtonElement).type = "button";
    row.onclick = pick;
  }
  return row;
}

function hostCard(a: HostAgent, compact: boolean): HTMLElement {
  const { tl, lines, session } = timelineFor(a);
  const card = el("div", "aw-card");
  card.dataset.agent = a.id;
  let out = S.outs.get(a.id);
  if (!out) S.outs.set(a.id, (out = el("div", "aw-composer-out")));
  const title = el("b", "", agentLabel(a));
  title.title = a.prompt;
  const head = el("div", "aw-card-head", el("span", `aw-dot ${hostTone(a)}`), title,
    el("span", "aw-note", `${a.id} · ${a.cwd}`), modeChip(a), statusChip(a), controls(a, out));
  if (compact) {
    title.style.cursor = "pointer";
    title.onclick = () => S.deps!.go(hashFor({ agent: a.id }));
  }
  card.append(head);
  // This server cannot read the registry (#297): the row may have changed since without a word.
  const read = S.deps?.hostAgents;
  const unfollowed = read?.state === "ok" ? read.unfollowed : undefined;
  if (unfollowed && mayBeStale(a)) {
    const note = el("div", "aw-err", `This row may be out of date: ${unfollowedText(unfollowed)}.`);
    note.dataset.unfollowed = "";
    card.append(note);
  }
  if (a.reason && !a.running) card.append(el("div", `aw-note ${a.status === "failed" ? "aw-err" : ""}`, a.reason));
  // Another process on its session (#327): shown while it runs here, from the host's last look.
  if (a.running && a.sessionShared) {
    const note = el("div", "unread" in a.sessionShared ? "aw-note aw-warn" : "aw-err", sessionSharedText(a.sessionShared));
    note.dataset.sessionShared = "unread" in a.sessionShared ? "unknown" : a.sessionShared.others.map((o) => o.pid).join(",");
    card.append(note);
  }
  // Rewind to here (#310): what its next resume goes on from, until that resume starts.
  if (a.rewind && !a.running) {
    const note = el("div", "aw-note aw-warn", rewindWaitingText(a.rewind));
    note.dataset.rewind = String(a.rewind.n);
    card.append(note);
  }
  const commits = notesCommitsBlock(a, compact);
  if (commits) card.append(commits);
  card.append(usageBlock(a, out));
  const tasks = tasksBlock(a, out);
  if (tasks) card.append(tasks);
  if (a.running || a.mcp) card.append(mcpBlock(a, out));
  if (compact && tl?.plan) card.append(planBlock(tl, true));
  // Its parked permission requests, each with Allow and Deny: the same cards as Home's.
  const perms = agentRequests(a as unknown as AskingAgent);
  if (perms.length) card.append(...perms);
  if (lines.state === "loading") card.append(el("div", "aw-note", "reading its transcript…"));
  else if (lines.state === "error") card.append(el("div", "aw-err", `Could not read its transcript: ${lines.error}`));
  else if (tl) {
    if (!compact && tl.hooksUnread && a.sessionId && session?.state === "ok") card.append(hooksWindowNote(a.sessionId, session.data, tl.hooksUnread));
    card.append(log(tl, compact ? 6 : undefined, a.cwd, a.id));
  }
  card.append(composer(a), out);
  if (!compact && session?.state === "error") card.append(el("div", "aw-note aw-err", `Claude Code's transcript for hook context could not be read: ${session.error}`));
  return card;
}

/**
 * Its tool calls come from the whole host transcript, but hook context and the meter only from
 * the newest Claude Code records: say so on the card, and offer to read the rest.
 */
function hooksWindowNote(sid: string, cli: AgentSessionResponse, unread: number): HTMLElement {
  const t = cli.transcript;
  const all = el("button", "aw-btn sm", `Read all ${t.total}`);
  all.id = "aw-read-all";
  all.onclick = () => {
    S.tails.set(sid, t.total!);
    all.disabled = true;
    all.textContent = "reading…";
    loadSession(sid);
  };
  const note = el("div", "aw-note aw-warn",
    `Hooks and context were read from Claude Code's newest ${t.count} of ${t.total} records: ${unread} earlier call${unread === 1 ? "" : "s"} show${unread === 1 ? "s" : ""} "hooks not read", not "none". `, all);
  note.id = "aw-hooks-window";
  return note;
}

function hostDetail(a: HostAgent): HTMLElement {
  const { tl, session } = timelineFor(a);
  const side = el("div", "aw-side",
    el("div", "aw-card",
      el("h3", "", "Session"),
      kv([
        ["agent", a.id],
        ["status", a.status + (a.reason ? ` (${a.reason})` : "")],
        ["issue", a.issue ? `#${a.issue}` : "none given"],
        ["folder", a.cwd],
        ["session", a.sessionId ?? "not reported yet"],
        // Where it came from (#311): a terminal session it resumed or forked.
        ...(a.from ? ([["came from", adoptedText(a.from)]] as [string, string][]) : []),
        ["model", a.model ?? "not reported yet"],
        // What was asked for (#305): the model, the effort and the extra folders it may work in.
        ["asked for", runOptionsLine(a)],
        ["permission mode", modeLine(a.mode, a.permissionMode).text],
        ["GitHub", githubAccessLine(a.githubAccess).text],
        ["login source", a.apiKeySource === undefined ? "not reported yet" : a.apiKeySource === "none" ? "claude.ai login (apiKeySource none)" : `NOT the login: ${a.apiKeySource}`],
        ["started", a.createdAt.replace("T", " ").slice(0, 19) + " UTC"],
        ["usage estimate", a.costEstimateUsd !== undefined ? `$${a.costEstimateUsd.toFixed(2)} (Claude Code's estimate, not a bill)` : "not reported yet"],
      ])),
    turnsCard(a),
    tl ? planCard(tl) : el("div", "aw-card aw-note", "Plan: reading…"),
    tl ? hooksCard(tl) : el("div", ""),
    sourcesCard([
      ["Agent host transcript", hostSourceLine(S.host.get(a.id), a.id)],
      ...sessionSources(a.sessionId, session),
    ]),
  );
  return el("div", "aw-split", hostCard(a, false), side);
}

function grid(agents: HostAgent[]): HTMLElement {
  const g = el("div", "aw-grid");
  g.id = "aw-grid";
  const shown = gridAgents(agents);
  if (!shown.length) g.append(el("div", "aw-empty", "No agent AnviDeck started to show. The grid shows up to four, running ones first; terminal sessions open one at a time from the tabs."));
  for (const a of shown) g.append(hostCard(a, true));
  if (agents.length > shown.length) g.append(el("div", "aw-note", `${agents.length - shown.length} more in the tabs above (the grid shows four).`));
  return g;
}

// ── a terminal session (view only) ──────────────────────────────────────────────────────────

function terminalDetail(sid: string): HTMLElement {
  if (!S.sessions.has(sid)) loadSession(sid);
  const s = S.sessions.get(sid)!;
  const d = S.deps!;
  const card = el("div", "aw-card");
  card.dataset.session = sid;
  const replay = el("a", "aw-note", "Open the replay (changes, notes used)") as HTMLAnchorElement;
  replay.href = hashFor({ view: "replay", project: d.project ?? undefined, sid });
  card.append(el("div", "aw-card-head", el("span", "aw-dot view"), el("b", "", sid.slice(0, 8)), el("span", "aw-viewonly", "view only"),
    el("span", "aw-note", "started in a terminal: AnviDeck cannot message, stop or answer it, but can carry it on as an agent (below)"), el("span", "r", replay)));
  // Resume here / Fork here (#311): only in the desktop window, where AnviDeck can act.
  if (inDesktop()) card.append(adoptPanel(sid, (id) => (location.hash = hashFor({ project: d.project ?? undefined, agent: id }))));
  let tl: Timeline | null = null;
  if (s.state === "loading") card.append(el("div", "aw-note", "reading its transcript…"));
  else if (s.state === "error") card.append(el("div", "aw-err", `Could not read the session: ${s.error}`));
  else {
    const t = s.data.transcript;
    if (t.status === "not-found" || t.status === "unreadable") card.append(el("div", "aw-err", `Could not read its transcript: ${t.detail ?? t.status}`));
    else {
      if (t.cwd) card.append(el("div", "aw-note", t.cwd));
      tl = buildTimeline({
        lines: t.records.map((r) => ({ at: r.at, from: "cli" as const, message: r as unknown as Record<string, unknown> })),
        meter: s.data.meter.rows,
        hookLog: s.data.hookLog.rows,
        cwd: t.cwd,
        live: false,
      });
      if (t.total !== undefined && t.total > t.count) {
        const all = el("button", "aw-btn sm", `Read all ${t.total}`);
        all.id = "aw-read-all";
        all.onclick = () => {
          S.tails.set(sid, t.total!);
          all.disabled = true;
          all.textContent = "reading…";
          loadSession(sid);
        };
        card.append(el("div", "aw-note", `Showing its newest ${t.count} of ${t.total} records: earlier tool calls, refusals and plan changes are not counted until read. `, all));
      }
      card.append(log(tl, undefined, t.cwd));
    }
  }
  const side = el("div", "aw-side",
    tl ? planCard(tl) : el("div", ""),
    tl ? hooksCard(tl) : el("div", ""),
    sourcesCard(sessionSources(sid, s)));
  return el("div", "aw-split", card, side);
}

// ── shared parts ────────────────────────────────────────────────────────────────────────────

function kv(rows: [string, string][]): HTMLElement {
  const dl = el("dl", "aw-kv");
  for (const [k, v] of rows) dl.append(el("dt", "", k), el("dd", "", v));
  return dl;
}

function sessionSources(sid: string | undefined, s: Load<AgentSessionResponse> | null | undefined): [string, { text: string; tone: string }][] {
  if (!sid) return [["Claude Code transcript", { text: "no session id yet (the agent has not reached Claude Code)", tone: "neutral" }]];
  if (!s || s.state === "loading") return [["Claude Code transcript", { text: "reading…", tone: "neutral" }]];
  if (s.state === "error") return [["Claude Code transcript, hook meter, hook log", { text: `could not read: ${s.error}`, tone: "bad" }]];
  return [
    [`Claude Code transcript ${s.data.transcript.path}`, sourceLine("transcript", s.data.transcript)],
    [`Hook meter ${s.data.meter.path}`, sourceLine("meter", s.data.meter)],
    [`Hook log ${s.data.hookLog.path}`, sourceLine("hookLog", s.data.hookLog)],
    ["Read at", { text: `${s.data.readAt.replace("T", " ").slice(0, 19)} UTC`, tone: "neutral" }],
  ];
}

function sourcesCard(rows: [string, { text: string; tone: string }][]): HTMLElement {
  const box = el("div", "aw-card aw-sources");
  box.id = "aw-sources";
  box.append(el("h3", "", "Sources"));
  for (const [k, v] of rows) {
    const line = el("div", "", `${k}: `, el("span", v.tone === "bad" ? "aw-err" : v.tone === "warn" ? "aw-warn" : v.tone === "ok" ? "" : "aw-note", v.text));
    line.dataset.tone = v.tone;
    box.append(line);
  }
  return box;
}

function planBlock(tl: Timeline, compact: boolean): HTMLElement {
  const p = tl.plan!;
  const box = el("div", "");
  box.dataset.plan = `${p.done}/${p.total}`;
  const bar = el("div", "aw-bar", el("i"));
  (bar.firstChild as HTMLElement).style.width = `${p.total ? Math.round((100 * p.done) / p.total) : 0}%`;
  box.append(el("div", "aw-note", `Plan: ${planProgress(p)} · from its ${p.source} calls, last changed ${hhmm(p.at)} UTC`), bar);
  if (!compact) {
    const ol = el("ol", "aw-plan");
    for (const it of p.items) ol.append(el("li", it.status === "completed" ? "done" : it.status === "in_progress" ? "now" : "", it.text));
    box.append(ol);
  }
  return box;
}

// ── checkpoints per turn (#248) ─────────────────────────────────────────────────────────────

function loadTurns(id: string, key: string): Promise<void> {
  const had = S.turns.get(id);
  S.turns.set(id, { key, load: had?.load.state === "ok" ? had.load : { state: "loading" } });
  return getJson<CheckpointsAnswer>(`/api/agents/${encodeURIComponent(id)}/checkpoints`).then(
    (r) => void S.turns.set(id, { key, load: { state: "ok", data: r, readAt: new Date().toISOString() } }),
    (e: Error) => void S.turns.set(id, { key, load: { state: "error", error: e.message } }),
  ).finally(paint);
}

/** Read again when the agent's run or status changes, and once more a moment later: a turn's checkpoint is taken after its result. */
function turnsFor(a: HostAgent): Load<CheckpointsAnswer> {
  const key = `${a.status}|${a.runs}|${a.running}`;
  const t = S.turns.get(a.id);
  if (!t || t.key !== key) {
    loadTurns(a.id, key);
    setTimeout(() => loadTurns(a.id, key), 3000);
  }
  return S.turns.get(a.id)!.load;
}

const WHEN: Record<CheckpointEntry["when"], string> = {
  "before-run": "before the run",
  "after-turn": "turn ended",
  "run-ended": "run ended mid-turn",
  "before-undo": "before an Undo",
  "after-undo": "Undo",
};

function changeLine(f: FileChange): HTMLElement {
  const counts = f.added === null ? "binary" : `+${f.added} −${f.removed}`;
  const row = el("div", "aw-turn-file", el("span", `aw-turn-st ${f.status}`, f.status), el("span", "", f.path), el("span", "aw-note", counts));
  return row;
}

function changesBlock(changes: FileChange[], count: number, what: string): HTMLElement {
  const sum = changes.reduce((n, f) => ({ a: n.a + (f.added ?? 0), r: n.r + (f.removed ?? 0) }), { a: 0, r: 0 });
  const box = el("details", "aw-turn-files");
  box.append(el("summary", "", `${count} file${count === 1 ? "" : "s"} ${what} (+${sum.a} −${sum.r}${count > changes.length ? `, lines of the first ${changes.length}` : ""})`));
  for (const f of changes) box.append(changeLine(f));
  if (count > changes.length) box.append(el("div", "aw-note", `${count - changes.length} more not kept in the record (it keeps ${changes.length}).`));
  return box;
}

/**
 * The Undo button on a checkpoint's row undoes that row's changes: it puts the folder back to the
 * checkpoint before it (so "Undo this turn" on a turn, "Undo these changes" on changes made outside
 * the agent). Every checkpoint but the newest is reachable that way, and the newest is the folder now.
 */
function undoLabel(r: CheckpointEntry, latest: boolean): string {
  const after = latest ? "" : " and everything after";
  if (r.when === "after-turn" || r.when === "run-ended") return `Undo this turn${after}…`;
  if (r.when === "after-undo") return `Undo this Undo${after}…`;
  return `Undo these changes${after}…`;
}

/** What one checkpoint says: when it was taken and what changed since the one before. */
function turnRow(a: HostAgent, r: TurnRecordLine, undoable: Set<number>, canUndo: boolean, latest: number, canRewind: boolean): HTMLElement {
  if (r.kind === "cleared") return el("div", "aw-turn aw-note", `${hhmm(r.at)} · ${clearedText(r)}`);
  if (r.kind === "checkpoint-failed") return el("div", "aw-turn aw-err", `${hhmm(r.at)} · no checkpoint (${WHEN[r.when]}, run ${r.run}): ${r.reason}`);
  const row = el("div", "aw-turn");
  row.dataset.checkpoint = String(r.n);
  const head = el("div", "aw-turn-head", el("b", "", `#${r.n}`), stamp(r.at),
    el("span", "", r.when === "after-undo" ? `Undo to #${r.undoTo}` : r.when === "before-run" ? `before run ${r.run}` : WHEN[r.when]),
    r.head ? el("span", "aw-note", `${r.head.branch ?? "detached"} @ ${r.head.sha.slice(0, 7)}`) : el("span", "aw-note", "not a git checkout"));
  if (canUndo && r.changeCount && undoable.has(r.n) && undoable.has(r.n - 1)) {
    const b = el("button", "aw-btn sm", undoLabel(r, r.n === latest));
    b.dataset.act = "undo-preview";
    b.dataset.to = String(r.n - 1);
    b.title = `Puts the folder back to checkpoint #${r.n - 1}. Shows what would be discarded first; nothing changes until you press again`;
    b.onclick = () => openUndo(a.id, r.n - 1);
    head.append(el("span", "r", b));
  }
  // The end of a turn marks a point in the conversation (#310): its next resume can go on from here.
  if (canRewind && r.when === "after-turn" && r.conversation) {
    const b = el("button", "aw-btn sm", a.rewind?.n === r.n ? "Rewound here" : "Rewind to here…");
    b.dataset.act = "rewind-preview";
    b.dataset.to = String(r.n);
    b.disabled = a.rewind?.n === r.n;
    b.title = "Its next resume goes on from the end of this turn, as a new session; you choose whether the files go back too. Nothing changes until you press again";
    b.onclick = () => openUndo(a.id, r.n, true);
    head.append(el("span", "r", b));
  }
  row.append(head);
  const what =
    r.when === "after-turn" ? "changed in this turn"
    : r.when === "run-ended" ? "changed before the run ended"
    : r.when === "after-undo" ? "changed by the Undo"
    : r.n === 1 ? ""
    : "changed outside the agent since the checkpoint before";
  if (r.n > 1 || r.changeCount) {
    if (r.changeCount) row.append(changesBlock(r.changes, r.changeCount, what));
    else if (what) row.append(el("div", "aw-note", `nothing ${what}`));
  } else row.append(el("div", "aw-note", "the first checkpoint: the folder as it was before the agent started"));
  if (r.mayIncludeNext) row.append(el("div", "aw-note aw-warn", "A message started the next turn before this snapshot was done, so it may include the start of that turn."));
  if (r.reason) row.append(el("div", "aw-note", r.reason));
  return row;
}

function openUndo(id: string, n: number, rewind = false): void {
  S.undo.set(id, { n, plan: { state: "loading" }, ...(rewind ? { rewind } : {}) });
  paint();
  getJson<UndoPlan>(`/api/agents/${encodeURIComponent(id)}/checkpoints/${n}/undo`).then(
    (p) => {
      const u = S.undo.get(id);
      if (u?.n === n) u.plan = { state: "ok", data: p, readAt: new Date().toISOString() };
    },
    (e: Error) => {
      const u = S.undo.get(id);
      if (u?.n === n) u.plan = { state: "error", error: e.message };
    },
  ).finally(paint);
}

function undoPanel(a: HostAgent): HTMLElement | null {
  const u = S.undo.get(a.id);
  if (!u) return null;
  if (u.rewind) return rewindPanel(a, u);
  const box = el("div", "aw-undo");
  box.id = "aw-undo";
  const close = el("button", "aw-btn sm", "Close");
  close.onclick = () => {
    S.undo.delete(a.id);
    paint();
  };
  box.append(el("div", "aw-turn-head", el("b", "", `Put the folder back to checkpoint #${u.n}`), el("span", "r", close)));
  if (u.said) box.append(el("div", u.said.ok ? "aw-ok" : "aw-err", u.said.text));
  if (u.plan.state === "loading") box.append(el("div", "aw-note", "reading the folder as it is now…"));
  else if (u.plan.state === "error") box.append(el("div", "aw-err", `Undo is not offered: ${u.plan.error}`));
  else if (!u.said?.ok) {
    const p = u.plan.data;
    box.append(el("div", "aw-note", `${a.cwd}`));
    if (!p.discardedCount) box.append(el("div", "aw-note", "The folder is already as it was at this checkpoint: nothing would change."));
    else box.append(changesBlock(p.discarded, p.discardedCount, `changed since checkpoint #${p.to}, by the agent or anyone else: Undo discards these changes`));
    box.append(el("div", "aw-note", "Files your .gitignore leaves out were never captured and stay as they are."));
    for (const w of p.warnings ?? []) box.append(el("div", "aw-warn", w));
    const then = p.head.then, now = p.head.now;
    if (then && now && then.sha !== now.sha)
      box.append(el("div", "aw-warn", `The branch has moved since (${then.sha.slice(0, 7)} → ${now.sha.slice(0, 7)}${now.branch ? ` on ${now.branch}` : ""}). Undo puts files back only, never the branch: its commits stay, and the files will show as changes against them.`));
    const go = el("button", "aw-btn bad", p.discardedCount ? `Discard ${p.discardedCount} change${p.discardedCount === 1 ? "" : "s"} and put the folder back` : "Put the folder back");
    go.dataset.act = "undo-confirm";
    go.onclick = async () => {
      go.disabled = true;
      try {
        const r = await write<UndoAnswer>("POST", `/api/agents/${encodeURIComponent(a.id)}/checkpoints/${u.n}/undo`, { current: p.current });
        u.said = { ok: true, text: `Done: the folder is as it was at #${r.to}. Checkpoint #${r.before} keeps what it was just before, so this Undo can be undone too.` };
      } catch (e) {
        u.said = { ok: false, text: `Undo refused: ${(e as Error).message}` };
        go.disabled = false;
      }
      loadTurns(a.id, S.turns.get(a.id)?.key ?? "");
    };
    box.append(el("div", "", go));
  }
  return box;
}

/** What Cancel the rewind answered when refused, by agent: kept across redraws (#331). */
const rewindSaid = new Map<string, string>();

/** What the card says while a rewind waits for the next resume (#310). */
function rewindWaitingText(r: NonNullable<HostAgent["rewind"]>): string {
  return `Rewound to checkpoint #${r.n}${r.files ? ", with its files put back" : "; its files were left as they are"}. Resume goes on from the end of that turn, as a new session: what it said and did after that turn is not in its conversation (its current session keeps it).`;
}

/**
 * Rewind to here (#310): the conversation goes back to the end of turn `n` for the next resume.
 * The files can go back to the same checkpoint in the same press, through Undo's preview and
 * refusals; when Undo is not offered, the conversation alone can still be rewound.
 */
function rewindPanel(a: HostAgent, u: NonNullable<ReturnType<typeof S.undo.get>>): HTMLElement {
  const box = el("div", "aw-undo");
  box.id = "aw-undo";
  box.dataset.rewind = String(u.n);
  const close = el("button", "aw-btn sm", "Close");
  close.onclick = () => {
    S.undo.delete(a.id);
    paint();
  };
  box.append(el("div", "aw-turn-head", el("b", "", `Rewind to the end of turn #${u.n}`), el("span", "r", close)));
  if (u.said) box.append(el("div", u.said.ok ? "aw-ok" : "aw-err", u.said.text));
  if (u.said?.ok) return box;
  box.append(el("div", "aw-note", "Its next resume goes on from the end of this turn, as a new session forked from that point: what it said and did after it is not in its conversation. The session it has now is kept as it was. Nothing runs until you resume it."));
  const t = S.turns.get(a.id)?.load;
  const cp = t?.state === "ok" ? t.data.records.find((r): r is CheckpointEntry => r.kind === "checkpoint" && r.n === u.n) : undefined;
  if (cp?.mayIncludeNext) box.append(el("div", "aw-warn", "This turn's snapshot may include the start of the next turn (a message started it before the snapshot was done): putting the files back may keep some of that turn's changes, while the conversation goes back to before it."));
  const send = async (b: HTMLButtonElement, body: Record<string, unknown>) => {
    b.disabled = true;
    try {
      const r = await write<RewindAnswer>("POST", `/api/agents/${encodeURIComponent(a.id)}/checkpoints/${u.n}/rewind`, body);
      u.said = { ok: true, text: r.undo
        ? `Done: rewound to #${r.rewind.n}, and the folder is as it was then. Checkpoint #${r.undo.before} keeps what it was just before, so the files can be undone back. Resume to go on from there.`
        : `Done: rewound to #${r.rewind.n}; the files are as they were. Resume to go on from there.` };
    } catch (e) {
      u.said = { ok: false, text: `Rewind refused: ${(e as Error).message}` };
      b.disabled = false;
    }
    loadTurns(a.id, S.turns.get(a.id)?.key ?? "");
  };
  const only = el("button", "aw-btn", "Rewind the conversation only");
  only.dataset.act = "rewind-conversation";
  only.title = "The files stay as they are now";
  only.onclick = () => void send(only, { files: false });
  if (u.plan.state === "loading") {
    box.append(el("div", "aw-note", "reading the folder as it is now…"), el("div", "", only));
    return box;
  }
  if (u.plan.state === "error") {
    box.append(el("div", "aw-note", `Putting the files back too is not offered: ${u.plan.error}`), el("div", "", only));
    return box;
  }
  const p = u.plan.data;
  if (!p.discardedCount) box.append(el("div", "aw-note", "The folder is already as it was at the end of this turn: the files need nothing."));
  else box.append(changesBlock(p.discarded, p.discardedCount, `changed since checkpoint #${p.to}, by the agent or anyone else: putting the files back discards these changes`));
  for (const w of p.warnings ?? []) box.append(el("div", "aw-warn", w));
  const then = p.head.then, now = p.head.now;
  if (then && now && then.sha !== now.sha)
    box.append(el("div", "aw-warn", `The branch has moved since (${then.sha.slice(0, 7)} → ${now.sha.slice(0, 7)}${now.branch ? ` on ${now.branch}` : ""}). Files go back, never the branch: its commits stay.`));
  const both = el("button", "aw-btn bad", p.discardedCount ? `Rewind and discard ${p.discardedCount} change${p.discardedCount === 1 ? "" : "s"}` : "Rewind (files already match)");
  both.dataset.act = "rewind-files";
  both.onclick = () => void send(both, { files: true, current: p.current });
  box.append(el("div", "", both, " ", only));
  return box;
}

function turnsCard(a: HostAgent): HTMLElement {
  const c = el("div", "aw-card");
  c.id = "aw-turns";
  c.append(el("h3", "", "Turns · checkpoints"));
  const t = turnsFor(a);
  if (t.state === "loading") {
    c.append(el("div", "aw-note", "reading its checkpoints…"));
    return c;
  }
  if (t.state === "error") {
    c.append(el("div", "aw-err", `Could not read its checkpoints: ${t.error}`));
    return c;
  }
  const d = t.data;
  if (!d.records.length) c.append(el("div", "aw-note", "No checkpoints yet. One is taken before each run and after each turn (since checkpoints were added)."));
  if (d.unreadable) c.append(el("div", "aw-err", `${d.unreadable} line${d.unreadable === 1 ? "" : "s"} of its record could not be read.`));
  if (d.records.length) {
    c.append(el("div", "aw-note",
      !d.undoable.length ? "No snapshot is kept on this machine, so nothing can be undone; what each turn changed is still listed."
      : d.undo.ok ? "Undo puts the whole folder back to a checkpoint; it shows what it would discard first."
      : `Undo is not offered now: ${d.undo.why}`));
  }
  if (a.rewind && !a.running) {
    const key = `${a.id}:rewind-cancel`;
    const cancel = el("button", "aw-btn sm", S.busy.has(key) ? "Cancelling…" : "Cancel the rewind");
    cancel.dataset.act = "rewind-cancel";
    cancel.disabled = S.busy.has(key);
    cancel.onclick = () =>
      void S.busy.once(key, async () => {
        try {
          await write("POST", `/api/agents/${encodeURIComponent(a.id)}/rewind/cancel`);
          rewindSaid.delete(a.id);
        } catch (e) {
          rewindSaid.set(a.id, `Cancel refused: ${(e as Error).message}`);
        }
      }, paint);
    const said = rewindSaid.get(a.id);
    c.append(el("div", "aw-warn", rewindWaitingText(a.rewind)), el("div", "", cancel, said ? el("span", "aw-err", ` ${said}`) : ""));
  }
  const panel = undoPanel(a);
  if (panel) c.append(panel);
  const undoable = new Set(d.undoable);
  const list = el("div", "aw-turns");
  const latest = Math.max(0, ...d.records.map((r) => (r.kind === "checkpoint" ? r.n : 0)));
  const canRewind = !a.running && !a.runsElsewhere && !!a.sessionId;
  for (const r of [...d.records].reverse()) list.append(turnRow(a, r, undoable, d.undo.ok, latest, canRewind));
  c.append(list);
  // A link to one checkpoint (#275, from Changes): mark its row, and bring it into view once.
  const want = S.deps?.route.agent === a.id ? S.deps.route.turn : undefined;
  const row = want ? list.querySelector<HTMLElement>(`[data-checkpoint="${want}"]`) : null;
  if (row) {
    row.classList.add("on");
    const key = `${a.id}#${want}`;
    if (S.shownTurn !== key) {
      S.shownTurn = key;
      requestAnimationFrame(() => document.querySelector(`#aw-turns [data-checkpoint="${want}"]`)?.scrollIntoView({ block: "center" }));
    }
  } else if (want && !d.records.some((r) => r.kind === "checkpoint" && r.n === want)) {
    c.append(el("div", "aw-err", `Checkpoint #${want} is not in this agent's record.`));
  }
  const offer = clearOffer(d);
  if (offer) {
    const st = S.clear.get(a.id);
    const armed = isArmed(st, offer.label, Date.now());
    const clear = el("button", "aw-btn sm", st?.busy ? "Clearing…" : armed ? offer.armed : offer.label);
    clear.dataset.act = "checkpoints-clear";
    if (armed) clear.dataset.armed = "1";
    clear.disabled = !!st?.busy;
    clear.title = offer.title;
    const out = el("span", st?.said ? "aw-err" : "aw-note", st?.said ? ` ${st.said}` : "");
    clear.onclick = async () => {
      const p = pressTwice(S.clear.get(a.id), offer.label, Date.now());
      S.clear.set(a.id, p.next);
      if (p.act === "arm") {
        // Draw it unarmed again once the press no longer counts.
        setTimeout(paint, ARM_MS + 50);
        paint();
        return;
      }
      if (p.act === "wait") return;
      paint();
      try {
        await write("POST", `/api/agents/${encodeURIComponent(a.id)}/checkpoints/clear`);
        S.undo.delete(a.id);
        forgetImages(a.id);
        // Stay "Clearing…" until the card is read again, so the old offer is not drawn live meanwhile.
        await loadTurns(a.id, S.turns.get(a.id)?.key ?? "");
        S.clear.delete(a.id);
      } catch (e) {
        S.clear.set(a.id, { label: offer.label, said: `Clear refused: ${(e as Error).message}` });
        loadTurns(a.id, S.turns.get(a.id)?.key ?? "");
      }
      paint();
    };
    c.append(el("div", "", clear, out));
  }
  c.append(el("div", "aw-note", keptText(d)));
  return c;
}

function planCard(tl: Timeline): HTMLElement {
  const c = el("div", "aw-card");
  c.id = "aw-plan";
  c.append(el("h3", "", "Plan"));
  if (tl.plan) c.append(planBlock(tl, false));
  else c.append(el("div", "aw-note", "No plan: the agent made no TodoWrite or TaskCreate call in what was read."));
  return c;
}

function hooksCard(tl: Timeline): HTMLElement {
  const c = el("div", "aw-card");
  c.id = "aw-hooks";
  const h = tl.hookTotals;
  const ctx = tl.tools.filter((t) => t.context.length).length;
  c.append(el("h3", "", "anvi at its tool calls"),
    kv([
      ["tool calls", String(tl.tools.length)],
      ["hook runs placed", `${h.runs} (hook meter) · ${h.informed} gave context · ${h.bytes} bytes${h.blocked ? ` · ${h.blocked} blocked` : ""}`],
      ["calls given context", `${ctx} (Claude Code's transcript, joined by tool-call id)`],
      ...(tl.hooksUnread ? [["hooks not read", `${tl.hooksUnread} of the ${tl.tools.length} calls started before the records read (Read all on the card)`] as [string, string]] : []),
      ["edits refused", `${tl.refusals.length} (in the records read, see Sources)`],
      ["context outside calls", `${tl.sessionContext.length} (session start, prompts)`],
    ]));
  const u = tl.unplaced;
  if (u.meter || u.hookLog || u.context) {
    c.append(el("div", "aw-note", `Not placed on one of its calls: ${u.meter} hook-meter rows, ${u.hookLog} hook-log rows, ${u.context} context records (subagents' calls, calls that overlapped, or outside the records read).`));
  }
  return c;
}

const STATE_ICON: Record<ToolCall["state"], [string, string, string]> = {
  running: ["…", "aw-note", "running"],
  ok: ["✓", "aw-ok", "ok"],
  error: ["!", "aw-err", "error"],
  refused: ["✕", "aw-err", "refused by the design guard"],
  blocked: ["✕", "aw-err", "blocked by a hook"],
  denied: ["✕", "aw-warn", "denied"],
  "no-result": ["?", "aw-warn", "no result recorded"],
  interrupted: ["■", "aw-warn", "cut short by your interrupt"],
};

/** `agent`: a host agent's id, whose sent images the log can show (#308). */
function log(tl: Timeline, last: number | undefined, cwd: string | undefined, agent?: string): HTMLElement {
  const box = el("div", "aw-log");
  const items = last ? tl.items.slice(-last) : tl.items;
  if (last && tl.items.length > last) box.append(el("div", "aw-event", `${tl.items.length - last} earlier steps · open the tab to see all`));
  if (!items.length) box.append(el("div", "aw-event", "nothing in its transcript yet"));
  for (const it of items) box.append(item(it, cwd, agent));
  requestAnimationFrame(() => (box.scrollTop = box.scrollHeight));
  return box;
}

function item(it: Item, cwd: string | undefined, agent?: string): HTMLElement {
  if (it.kind === "you") {
    const m = el("div", "aw-msg you", el("div", "aw-who", "You", it.comment ? ` · on ${it.comment}` : "", " · ", stamp(it.at),
      it.state ? el("span", it.state === "delivered" ? "aw-ok" : it.state === "queued" ? "aw-warn" : "aw-err", ` · ${it.state === "not-delivered" ? `not delivered${it.reason ? `: ${it.reason}` : ""}` : it.state}`) : ""), it.text);
    if (it.messageId) m.dataset.message = it.messageId;
    if (it.images?.length) m.append(agent ? imageThumbs(agent, it.images) : el("div", "aw-note", `${it.images.length} image${it.images.length === 1 ? "" : "s"} sent`));
    return m;
  }
  if (it.kind === "agent") return el("div", "aw-msg", el("div", "aw-who", "Agent · ", stamp(it.at)), it.text);
  if (it.kind === "event") return el("div", `aw-event ${it.tone}`, `${hhmm(it.at)} ${it.text}`);
  return tool(it, cwd);
}

function tool(t: ToolCall, _cwd: string | undefined): HTMLElement {
  const wrap = el("div", "");
  const [icon, cls, word] = STATE_ICON[t.state];
  const det = el("details", "aw-tool");
  det.dataset.tool = t.id;
  det.dataset.state = t.state;
  det.open = S.open.has(t.id);
  det.addEventListener("toggle", () => (det.open ? S.open.add(t.id) : S.open.delete(t.id)));
  const informed = t.hooks.filter((h) => h.outcome === "informed").length + t.context.length;
  const sum = el("summary", "",
    el("span", cls, icon), el("span", "t", `${t.name} · ${t.target}`),
    el("span", "r",
      t.context.length || t.hooks.length ? el("span", informed ? "aw-o-informed" : "", `${t.hooks.length} hook${t.hooks.length === 1 ? "" : "s"}${t.context.length ? ` · ${t.context.length} gave context` : ""}`) : t.hooksUnread ? el("span", "aw-warn", "hooks not read") : "",
      t.hookLog.length ? el("span", "aw-o-informed", `${t.hookLog.length} hook-log`) : "",
      t.permission ? el("span", "aw-warn", t.permission.answer ? `permission: ${t.permission.answer}` : "asked permission") : "",
      el("span", cls, word), stamp(t.at)));
  det.append(sum);
  const body = el("div", "body");
  if (t.hooks.length) {
    const table = el("table", "aw-hooks", el("tr", "", el("th", "", "check"), el("th", "", "outcome"), el("th", "", "bytes"), el("th", "", "source")));
    for (const h of t.hooks) {
      table.append(el("tr", "", el("td", "", `${h.name}${h.event ? ` (${h.event})` : ""}`), el("td", `aw-o-${h.outcome}`, h.outcome + (h.why ? ` · ${h.why}` : "")),
        el("td", "num", h.bytes !== undefined ? String(h.bytes) : "—"), el("td", "", h.source === "meter" ? "hook meter, by time" : "transcript, by call id")));
    }
    body.append(table);
  } else if (t.hooksUnread) body.append(el("div", "aw-note aw-warn", "Hooks not read for this call: it started before the newest Claude Code records that were read (Read all on the card fetches the rest)."));
  else body.append(el("div", "aw-note", "No hook run placed on this call (see Sources and the not-placed count)."));
  for (const c of t.context) body.append(el("div", "aw-note", `Context from ${c.hook} (${c.chars} characters, as the agent received it):`), el("pre", "", c.text));
  for (const r of t.hookLog) {
    body.append(el("div", "aw-note",
      `Hook log ${hhmm(r.ts)}: ${r.file} · boundaries ${r.boundaries.join(", ") || "none"} · ${r.patterns.length} error patterns · ${r.invariants.length} invariants${r.fatality ? " · organisational warning" : ""}`));
  }
  if (t.permission) body.append(el("div", "aw-note", `Permission request ${t.permission.requestId}: ${t.permission.answer ?? "waiting"}${t.permission.message ? ` · "${t.permission.message}"` : ""}${t.permission.reason ? ` (${t.permission.reason})` : ""}`));
  body.append(el("div", "aw-note", "Input"), el("pre", "", JSON.stringify(t.input, null, 2)));
  if (t.result) body.append(el("div", "aw-note", `Result${t.result.isError ? " (error)" : ""} · ${hhmm(t.result.at)}`), el("pre", "", t.result.text));
  det.append(body);
  wrap.append(det);
  if (t.refusal) wrap.append(refusalCard(t.refusal, t, _cwd));
  return wrap;
}

/** A blocked edit: the layer path, the rule, and the guard's first remedy. Whole text one click away. */
function refusalCard(r: Refusal, t: ToolCall, cwd: string | undefined): HTMLElement {
  const card = el("div", "aw-refusal");
  card.dataset.refusal = r.file;
  card.dataset.tour = "refusal-card";
  card.append(el("div", "aw-card-head", el("b", "", `Blocked edit · ${r.file}`), el("span", "r", el("span", "aw-chip bad", `design guard · ${r.pkg}`), stamp(t.result?.at ?? t.at))));
  for (const v of r.violations) {
    const layer = (name: string | undefined, file: string) => el("span", "layer", name ? el("i", "", name) : "", file);
    card.append(el("div", "path", layer(v.fromLayer, v.fromFile), el("span", "arrow", "── imports ──▶"), layer(v.toLayer, v.toFile)));
    card.append(el("div", "aw-note", `Rule (${v.rule}): ${v.detail}`));
  }
  if (!r.violations.length) card.append(el("div", "aw-note", "The guard's text names no import line this screen can read; its whole text is below."));
  if (r.remedy) card.append(el("div", "", `Remedy it gave: ${r.remedy}`));
  card.append(el("div", "aw-note", `${r.designId ? `Judged under design ${r.designId}. ` : ""}The edit did not land; the agent read this refusal.`));
  const whole = el("details", "", el("summary", "aw-note", "The refusal as the agent read it"), el("pre", "", r.text));
  card.append(whole);
  // Your call on it (#86), keyed by the refused call's tool_use id; the project is the screen's, else
  // the server finds it from the key's measured answer, the edited file's package or the agent's folder (#179).
  card.append(refusalCall(refusalCallTarget(t, r, S.deps?.project, cwd)));
  return card;
}
