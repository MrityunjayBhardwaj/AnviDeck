import { randomUUID, type UUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { hasOutput, liveTaskSet, mcpServers, outputLines, type AgentTask, type McpReading, type TaskHold, type TaskOutput } from "../../shared/agent-tasks";
import { agentCommands, compaction, contextReading, contextUnread, planUnread, planUsage, turnTokens, type AgentCommand, type ContextReading, type PlanUsage } from "../../shared/agent-usage";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import type {
  Options,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { AgentRegistry, agentFolders, LIVE_STATUSES, ownerProcessAlive, RegistryLockedError, type AgentOwner, type AgentRecord, type AgentStatus, type TranscriptLine } from "./registry";
import { explainStartFailure, loginOnlyEnv, resolveClaude, type AgentEnv, type ClaudeBinary } from "./login";
import { messagesIn, parseMessageRequest, renderForAgent, type SentMessage } from "../../shared/agent-messages";
import { checkImages, imageBlocks, ImageStore, type CheckedImage } from "./images";
import { AdoptRefusal, liveSession, planAdopt, type AdoptDeps } from "./adopt";
import { readLiveSessionsReport } from "../readers/sessions";
import type { LiveSession } from "../../shared/types";
import type { SessionShared } from "../../shared/agent-session-shared";
import type { AdoptPlan } from "../../shared/agent-adopt";
import type { NotesStartedAt } from "../../shared/notes-agent";
import { checkAnswers, parsePermissionAnswer, PLAN_TOOL, QUESTION_TOOL, readQuestions, type PendingPermission } from "../../shared/permission-requests";
import { elsewhereText, type RunsElsewhere } from "../../shared/agent-elsewhere";
import { checkMode, checkModeChange, DEFAULT_MODE, FULL_ACCESS_CONFIRM, fullAccessGithubChanged, isAgentMode, MODE_CAP_ENV, modeCapFrom, modeInfo, rank, type AgentMode, type ModeCap } from "../../shared/agent-modes";
import { githubAccessInfo, unavailable, type GithubAccess, type GithubAccessRead } from "../../shared/github-access";
import { emptyGhConfigDir, readGithubAccess, withGithubAccess } from "./github-access";
import type { CheckpointStore } from "./checkpoints";
import type { PendingRewind } from "../../shared/checkpoint-types";
import { checkRunOptions, EFFORTS, readModels, type ModelList, type RunOptions } from "../../shared/agent-run-options";

export type { PendingPermission };

/**
 * The agent host (#75): the only code in AnviDeck that runs agents. Each agent is a Claude Code
 * session driven through the Agent SDK's query(), on the installed `claude` and its login.
 *
 * Seams left for the issues that build on this:
 *  - permissions (#77): canUseTool parks every request the owner's own rules did not settle in
 *    `pending`; the agent shows "waiting" until answer() settles it. Nothing else settles a
 *    request except the run ending (stop, failure, exit) or Claude Code cancelling the call:
 *    both withdraw it as a deny. There is no timeout (see shared/permission-requests.ts).
 *  - talking to an agent (#79): the prompt is a message stream (MessageQueue); message() adds to
 *    it while the agent runs, each message carrying its own uuid so Claude Code's reports name it
 *    (see deliveryIn). The stream is closed once a turn's result has arrived AND every message
 *    sent has been taken in, so the Claude Code process exits and the agent is resumed for its
 *    next turn. A message to an agent with no open stream is refused (409, resumable), never dropped.
 *  - guarding and logging actions (#76): the routes refuse other pages' writes; the token and the
 *    action log are #76's.
 */

export type QueryFn = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => AsyncIterable<SDKMessage> & { close?: () => void };

export class HostError extends Error {
  /** `detail` is sent beside `error` in the response body (e.g. `resumable` on a refused message). */
  constructor(readonly status: 400 | 403 | 404 | 409 | 429 | 502 | 503, message: string, readonly detail?: Record<string, unknown>) {
    super(message);
  }
}

/**
 * What a frame from Claude Code says about a message AnviDeck sent with `uuid`.
 * Two sources, both read off the frame as Claude Code wrote it:
 *  - `command_lifecycle` frames ({ command_uuid, state }): Claude Code 2.1.318 emits one per
 *    state change of a queued message that carried a uuid; "started" means a turn took it in
 *    (mid-turn, between tool calls, or as the next turn). Not in the SDK's SDKMessage union, so
 *    read loosely; the states are those of the CLI's own schema for the frame.
 *  - `user_message_uuid` / `user_message_uuids` on assistant and result frames (sdk.d.ts: "client
 *    uuids of every user message whose prompt this turn consumed"), the documented fallback.
 */
export function deliveryIn(m: unknown): { delivered: string[]; refused: { uuid: string; state: string }[] } {
  const delivered: string[] = [];
  const refused: { uuid: string; state: string }[] = [];
  if (!m || typeof m !== "object") return { delivered, refused };
  const f = m as Record<string, unknown>;
  if (f.type === "command_lifecycle" && typeof f.command_uuid === "string") {
    if (f.state === "started" || f.state === "completed") delivered.push(f.command_uuid);
    else if (f.state === "cancelled" || f.state === "discarded" || f.state === "refused") refused.push({ uuid: f.command_uuid, state: f.state });
  }
  if (typeof f.user_message_uuid === "string") delivered.push(f.user_message_uuid);
  if (Array.isArray(f.user_message_uuids)) for (const u of f.user_message_uuids) if (typeof u === "string") delivered.push(u);
  return { delivered, refused };
}

/** A prompt stream: user messages pushed in arrive at the agent in order; end() closes it. */
export class MessageQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiting: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
  private ended = false;

  get open(): boolean {
    return !this.ended;
  }

  /** `uuid` lets Claude Code report the message's delivery by name (see deliveryIn). */
  push(content: string | Exclude<SDKUserMessage["message"]["content"], string>, uuid?: UUID): boolean {
    if (this.ended) return false;
    const msg: SDKUserMessage = {
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      ...(uuid ? { uuid } : {}),
    };
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w({ value: msg, done: false });
    } else this.items.push(msg);
    return true;
  }

  end(): void {
    this.ended = true;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiting = resolve));
      },
      return: () => {
        this.end();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

interface Live {
  input: MessageQueue;
  abort: AbortController;
  close?: () => void;
  claude: ClaudeBinary;
  sawInit: boolean;
  sawResult: boolean;
  /** Set when the host itself ends the run: the status and reason the agent ends with. */
  ending?: { status: "stopped" | "failed"; reason: string };
  pending: Map<string, PendingPermission & { resolve: (r: PermissionResult) => void }>;
  stderrTail: string;
  /** Messages sent to this run that Claude Code has not yet taken in (their uuids). */
  undelivered: Set<string>;
  /**
   * The last turn's result, while it waits for undelivered messages: the stream stays open
   * (Claude Code runs a queued message as its next turn) and the status is applied only once
   * nothing is left undelivered.
   */
  turnOver?: { status: "done" | "failed"; reason?: string };
  /** A turn has started and its result has not come yet: a checkpoint is owed when it ends (#248). */
  turnOpen: boolean;
  /** How many turns this run has started; a checkpoint compares it to see if the next began meanwhile. */
  turnsStarted: number;
  /**
   * The uuid of the last message of the agent's own conversation Claude Code sent (an assistant
   * message, or a user message such as a tool result; a subagent's are left out): an entry of the
   * session's transcript, where Rewind to here can resume it from (#310).
   */
  chainAt?: string;
  /** This run was resumed from a rewind (#310); it is cleared from the record once Claude Code starts. */
  rewinding?: PendingRewind;
  /**
   * The subagents this run has started, by id (#267): from each `task_started` message, and from
   * a subagent's own messages (their `agent_id`, `subagent_type`, `task_description`). A request a
   * subagent parks carries only this id; the card names it from here.
   */
  subagents: Map<string, { type?: string; description?: string }>;
  /** Its background tasks (#312), by id: the live set from background_tasks_changed, and the last ones that ended. */
  tasks: Map<string, AgentTask>;
  /** The command of each Bash call made in the background, by tool_use id, to name its task (#312). */
  bashCommands: Map<string, string>;
  /** Tasks whose output was read once more after they ended (#323): no further read is due. */
  outputFinal: Set<string>;
  /** The next read of its tasks' output is scheduled, or one is on its way (#323). */
  outputTimer?: ReturnType<typeof setTimeout>;
  outputReading?: boolean;
  /**
   * The turn is over but background tasks still run (#312): the prompt stream stays open, so a task
   * can be stopped (stopTask is not answered once it closes, seen 2026-12-04) and Claude Code can
   * take the turn it takes to report a task that ends. Ended at `endsBy` unless kept.
   */
  hold?: TaskHold & { timer?: ReturnType<typeof setTimeout> };
  /** How many times this run re-asked its MCP servers' state while some were still connecting (#313). */
  mcpAsks: number;
  /**
   * When the turn's result was applied and the prompt stream closed: the agent is done (or
   * failed) and its Claude Code process is exiting. From here its result stands (#114).
   */
  exitingSince?: string;
  /** AnviDeck ended the process after its result (why): its exit, error or not, changes nothing. */
  cutOff?: string;
  /** A resume waits for this run's process to exit, then launches the next run (#126). */
  handoff?: () => void;
  /**
   * The running query's controls, once Claude Code has started: mode (#306), interrupt (#304),
   * model (#305), and what it says about its context, the plan's usage and its commands (#307, #309).
   */
  query?: {
    setPermissionMode(mode: AgentMode): Promise<void>;
    interrupt?: () => Promise<unknown>;
    setModel?: (model?: string) => Promise<void>;
    supportedModels?: () => Promise<unknown>;
    getContextUsage?: (opts?: { detail?: "summary" | "full" }) => Promise<unknown>;
    usage?: (opts?: { skipBehaviors?: boolean }) => Promise<unknown>;
    supportedCommands?: () => Promise<unknown>;
    stopTask?: (taskId: string) => Promise<void>;
    /** The end of a shell or Monitor task's output (#323): Claude Code's get_task_output, sent on the query's request channel. */
    taskOutput?: (taskId: string) => Promise<unknown>;
    mcpServerStatus?: () => Promise<unknown>;
    reconnectMcpServer?: (name: string) => Promise<void>;
  };
  /** The session's slash commands (#309): from supportedCommands() at each init, replaced by each commands_changed. */
  commands?: { at: string; list: AgentCommand[] } | { at: string; unread: string };
  /** An interrupt was sent (#304) and the turn it cuts short has not ended yet. */
  interrupting?: string;
  /**
   * The turn was cut short by an interrupt (#304): the run stays open and waits for your message,
   * which starts the next turn on the same Claude Code session, as after Esc in the terminal.
   */
  interrupted?: string;
  /** A model change is on its way to Claude Code (#305): another waits until it has landed. */
  modelChanging?: boolean;
  /** The model list was asked of this run once (#305). */
  askedModels?: boolean;
  /** Another process runs its session too (#327), as last found; absent while none does. */
  shared?: SessionShared;
  /** The other processes the last look that could read found (#327): its transcript records each one's arrival and end. */
  sharedPids?: Set<number>;
  /** While a move to another mode is on its way to Claude Code: the mode it is leaving, which still passes the safety check. */
  modeAllowance?: AgentMode;
  /** Timers of this run (exit grace, message wait), cleared when it ends. */
  timers: Set<ReturnType<typeof setTimeout>>;
  messageWait?: ReturnType<typeof setTimeout>;
}

export type HostEvent =
  | { type: "agent"; data: AgentView }
  | { type: "agent-message"; data: { id: string; line: TranscriptLine } }
  /**
   * Whether this server can follow the agents other servers run (#297): `unread` says why it
   * cannot, `since` is its last good read of the registry (absent if it never had one); `unread`
   * null means it follows them again.
   */
  | { type: "agents-watch"; data: { unread: string | null; since?: string } };

/**
 * `running`: a Claude Code process is alive for it in THIS server (a "done" agent can still be
 * exiting). `runsElsewhere`: another AnviDeck server that is still alive runs it (#104); only
 * that server can stop it, answer it or send it a message.
 */
export type AgentView = AgentRecord & {
  running: boolean;
  pendingPermissions: PendingPermission[];
  runsElsewhere?: RunsElsewhere;
  /**
   * Its result is in and its Claude Code process is exiting (#105, #114): nothing to stop, and a
   * resume ends that process first (#126). `endsBy`: when AnviDeck ends it at the latest.
   */
  exiting?: { since: string; endsBy: string };
  /** Interrupted by you (#304), when: its turn was cut short and it waits for your message. */
  interrupted?: string;
  /** An interrupt is on its way to Claude Code (#304), sent when. */
  interrupting?: string;
  /** Its background tasks while its Claude Code runs here (#312): running ones, then the last that ended. */
  tasks?: AgentTask[];
  /** Its turn is over and background tasks keep its session open (#312). */
  hold?: TaskHold;
  /**
   * Another process runs its Claude Code session too (#327), such as `claude --resume` in a
   * terminal: the two can write over each other's turns, and AnviDeck cannot stop the other one.
   * `unread`: Claude Code's live sessions could not all be read, so whether one does is not known.
   */
  sessionShared?: SessionShared;
};

export interface HostDeps {
  registry?: AgentRegistry;
  query?: QueryFn;
  resolveClaude?: () => ClaudeBinary | null;
  env?: () => AgentEnv;
  /** How many agents may run at once. */
  cap?: number;
  emit?: (e: HostEvent) => void;
  /** This server, as its agents name it. Default: this process, PORT (else 4000), a fresh instance id. */
  owner?: Partial<AgentOwner>;
  /** Is the server that owns an agent still alive? Default: see AgentHost.ownerAliveDefault. */
  ownerAlive?: (o: AgentOwner) => boolean;
  /** How soon a write that found the registry locked is retried (tests shorten it). */
  retryMs?: number;
  /** The highest permission mode an agent may start in (#249). Default: from ANVIDECK_AGENT_MODE_CAP. */
  modeCap?: ModeCap;
  /** Agent GitHub access (#147), read at each start and resume. Default: settings.json in the registry's folder. */
  githubAccess?: () => GithubAccessRead;
  /** Where the empty folders "none" points each agent's gh configuration at go (tests use their own). Default: emptyGhConfigDir. */
  ghConfigDir?: (agentId: string) => string;
  /**
   * Checkpoints per turn (#248): a snapshot of the agent's folder before each run and after each
   * turn, kept in AnviDeck's own folder. Off (null) unless given; the real app gives one.
   */
  checkpoints?: CheckpointStore | null;
  /** Finding a terminal session and whether it runs now (#311). Default: ~/.claude/projects and ~/.claude/sessions. */
  adopt?: AdoptDeps;
  /**
   * The parent of a process (#327): a live session on an agent's session whose process this
   * server started is the agent's own. Default: asks `ps`. Undefined when it cannot be read.
   */
  parentPid?: (pid: number) => number | undefined;
  /** EXIT_GRACE_MS, MESSAGE_WAIT_MS, HANDOFF_WAIT_MS, TASK_OUTPUT_MS (tests shorten them). */
  exitGraceMs?: number;
  taskOutputMs?: number;
  messageWaitMs?: number;
  handoffWaitMs?: number;
}

/**
 * How long Claude Code may keep running after the agent's result before AnviDeck ends it (#105).
 * It normally exits within seconds. While background tasks it listed still run, its session is held
 * open for them for this long, unless you keep it running (#312); one that keeps going without a
 * listed task would only hold a run slot.
 */
export const EXIT_GRACE_MS = 30_000;
/** How often a running shell or Monitor task's output is read while the agent's session is open (#323). */
export const TASK_OUTPUT_MS = 3_000;

/** The SDK's plan-usage call (#307): experimental, its name will change when it is stabilised (sdk.d.ts). */
const USAGE_METHOD = "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET";
/**
 * How long a message sent at the end of a turn may wait for Claude Code to take it in as the
 * next turn (#124). After that it is recorded as not delivered and the turn's result applies.
 */
export const MESSAGE_WAIT_MS = 30_000;
/** How long a resume waits for the previous run's process to exit once it is ended (#126). */
export const HANDOFF_WAIT_MS = 10_000;

export const DEFAULT_CAP = 3;

/**
 * How long a status write waits for another server's registry lock. The wait blocks the event
 * loop, so it is short; a write that misses it is retried (see persist), never dropped.
 */
export const PERSIST_WAIT_MS = 500;
/** How soon a missed write, or a start-up sweep that found the registry locked, is tried again. */
export const RETRY_MS = 2000;
/**
 * How often a server reads the registry and transcripts for agents it does not run, to show
 * their changes on its own pages (#223): another server pushes them only to its own pages.
 */
export const WATCH_MS = 1500;

export function capFromEnv(v: string | undefined = process.env.ANVIDECK_AGENT_CAP): number {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_CAP;
}

export class AgentHost {
  readonly registry: AgentRegistry;
  readonly cap: number;
  /** The highest permission mode an agent may start in on this machine, and where that came from (#249). */
  readonly modeCap: ModeCap;
  private readonly queryFn: QueryFn;
  private readonly githubAccessFn: () => GithubAccessRead;
  private readonly ghConfigDir: (agentId: string) => string;
  private readonly resolve: () => ClaudeBinary | null;
  private readonly envFn: () => AgentEnv;
  private emitFn!: (e: HostEvent) => void;
  /** Who else hears every event besides the pages (#314: the desktop notifier). */
  private readonly listeners: ((e: HostEvent) => void)[] = [];
  /** This server, as the agents it runs name it in the registry (#104). */
  readonly owner: AgentOwner;
  private readonly ownerAlive: (o: AgentOwner) => boolean;
  /**
   * Agents this host started or resumed. Every other agent in the registry (another server's,
   * or one from before a restart) is read from the file when asked for, never held here, so
   * this host never writes over a record it does not run.
   */
  private readonly agents = new Map<string, AgentRecord>();
  private readonly live = new Map<string, Live>();
  private readonly seq = new Map<string, number>();
  /** Records whose last write found the registry locked: written again on the next retry. */
  private readonly unsaved = new Set<string>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The start-up sweep found the registry locked and is still to be done. */
  private sweepPending = false;
  private readonly retryMs: number;
  private readonly exitGraceMs: number;
  private readonly taskOutputMs: number;
  private readonly messageWaitMs: number;
  private readonly handoffWaitMs: number;
  /** Checkpoints per turn (#248), or null when this host takes none. */
  readonly checkpoints: CheckpointStore | null;
  /** Images sent to agents (#308), in AnviDeck's own folder beside the registry. */
  readonly images: ImageStore;
  private readonly adoptDeps: AdoptDeps;
  private readonly parentPid: (pid: number) => number | undefined;
  /** Processes found to be this server's own children (#327), kept while they stay in the live sessions. */
  private readonly ownPids = new Set<number>();
  /** Agents an Undo is putting back right now (#248), with what: no resume or start in their folder until it is done. */
  private readonly holds = new Map<string, { cwd: string; what: string }>();
  /** Agents this host does not run, as last pushed to the pages, and how far their transcript was read (#223). */
  private readonly watched = new Map<string, { view: string; size: number }>();
  private watchedOnce = false;
  private watchUnread: string | null = null;
  /** When the watch last read the registry (#297): the pages say they follow nothing since then. */
  private watchGoodAt: string | undefined;
  private watchTimer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: HostDeps & { query: QueryFn }) {
    this.registry = deps.registry ?? new AgentRegistry();
    this.images = new ImageStore(this.registry.dir);
    this.adoptDeps = deps.adopt ?? {};
    this.parentPid = deps.parentPid ?? parentPidOf;
    this.queryFn = deps.query;
    this.resolve = deps.resolveClaude ?? (() => resolveClaude());
    this.envFn = deps.env ?? (() => loginOnlyEnv());
    this.cap = deps.cap ?? capFromEnv();
    this.modeCap = deps.modeCap ?? modeCapFrom(process.env[MODE_CAP_ENV]);
    this.githubAccessFn = deps.githubAccess ?? (() => readGithubAccess(this.registry.dir));
    this.ghConfigDir = deps.ghConfigDir ?? emptyGhConfigDir;
    this.setEmit(deps.emit ?? (() => {}));
    const port = Number.parseInt(process.env.PORT ?? "4000", 10);
    this.owner = {
      pid: process.pid,
      port: Number.isFinite(port) ? port : undefined,
      instance: randomUUID(),
      startedAt: new Date().toISOString(),
      ...deps.owner,
    };
    this.ownerAlive = deps.ownerAlive ?? ((o) => this.ownerAliveDefault(o));
    this.retryMs = deps.retryMs ?? RETRY_MS;
    this.exitGraceMs = deps.exitGraceMs ?? EXIT_GRACE_MS;
    this.taskOutputMs = deps.taskOutputMs ?? TASK_OUTPUT_MS;
    this.messageWaitMs = deps.messageWaitMs ?? MESSAGE_WAIT_MS;
    this.handoffWaitMs = deps.handoffWaitMs ?? HANDOFF_WAIT_MS;
    this.checkpoints = deps.checkpoints ?? null;
    try {
      this.sweep();
    } catch (e) {
      // A lock another server holds a while is not a damaged file: the host stays on and sweeps
      // later. Agents of gone servers read as stopped meanwhile (see view). Anything else throws.
      if (!(e instanceof RegistryLockedError)) throw e;
      console.error(`[agents] start-up sweep postponed: ${e.message}`);
      this.sweepPending = true;
      this.scheduleRetry();
    }
    this.clearGoneFolders();
  }

  /**
   * Snapshots go with the agent's folder (#248), and so do the images sent to it (#325): an agent
   * whose folder no longer exists (its worktree was removed) has both cleared, and the record says
   * why. Its record is kept.
   */
  private clearGoneFolders(): void {
    const store = this.checkpoints;
    if (!store) return;
    let agents: AgentRecord[];
    try {
      agents = this.registry.load();
    } catch {
      return;
    }
    for (const a of agents) {
      if (LIVE_STATUSES.has(a.status) || existsSync(a.cwd)) continue;
      if (!store.kept(a.id) && !this.images.usage(a.id).count) continue;
      const why = `the agent's folder ${a.cwd} no longer exists (its worktree was removed)`;
      let images = 0;
      try {
        images = this.images.clear(a.id, why).count;
      } catch (e) {
        console.error(`[images] ${a.id}: could not clear: ${(e as Error).message}`);
      }
      void store.clear(a.id, why, images).catch((e) =>
        console.error(`[checkpoints] ${a.id}: could not clear: ${(e as Error).message}`),
      );
    }
  }

  /**
   * Hold an agent while an Undo puts its folder back (#248): resume, and a start in the same folder,
   * are refused until `release`. Refused if it is held already.
   */
  hold(id: string, cwd: string, what: string): void {
    const held = this.holds.get(id);
    if (held) throw new HostError(409, `agent ${id} is busy: ${held.what}`, { refusal: "busy" });
    this.holds.set(id, { cwd, what });
  }

  release(id: string): void {
    this.holds.delete(id);
  }

  /** Refused while this agent, or an agent whose folder is one of `folders` (its own or an extra one, #305), is held. */
  private refuseHeld(id: string | null, folders: string[]): void {
    const real = (p: string) => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    };
    const mine = new Set(folders.map(real));
    for (const [hid, h] of this.holds) {
      if (hid === id || mine.has(real(h.cwd))) throw new HostError(409, `${hid === id ? "this agent" : `agent ${hid}, in ${h.cwd},`} is busy: ${h.what}; try again when it is done`, { refusal: "busy" });
    }
  }

  /**
   * Is the server that owns an agent alive? This host is; another host in this same process
   * is a predecessor (a process runs one host), so it is gone; any other pid is asked of the OS,
   * with its start time, so a pid the OS has handed to another process does not count (#224).
   */
  /**
   * The port this server actually listens on, once it is listening. PORT is only a request: the
   * desktop app asks for any free port (0), so the owner record would otherwise name a port
   * nobody serves (#240). Set before any agent can start, since starting one needs a request.
   */
  listeningOn(port: number): void {
    if (Number.isInteger(port) && port > 0) this.owner.port = port;
  }

  private ownerAliveDefault(o: AgentOwner): boolean {
    if (o.instance === this.owner.instance) return true;
    if (o.pid === process.pid) return false;
    return ownerProcessAlive(o);
  }

  /**
   * Another server that is still alive runs this agent, or its Claude Code process is still
   * exiting there after a finished turn: this host must not touch it.
   */
  private elsewhere(a: AgentRecord): { pid: number; port?: number } | undefined {
    if ((!LIVE_STATUSES.has(a.status) && !a.processAlive) || !a.owner || a.owner.instance === this.owner.instance) return undefined;
    return this.ownerAlive(a.owner) ? { pid: a.owner.pid, port: a.owner.port } : undefined;
  }

  /** Try the postponed sweep and the missed writes again, after RETRY_MS. */
  private scheduleRetry(): void {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.sweepPending) {
        try {
          this.sweep();
          this.sweepPending = false;
        } catch (e) {
          if (!(e instanceof RegistryLockedError)) console.error(`[agents] start-up sweep failed: ${(e as Error).message}`);
          else this.scheduleRetry();
        }
      }
      for (const id of [...this.unsaved]) {
        const rec = this.agents.get(id);
        this.unsaved.delete(id);
        if (rec) this.settle(rec, this.persist(rec));
      }
    }, this.retryMs);
    this.retryTimer.unref?.();
  }

  /** Why a live-looking agent whose server is gone is stopped. */
  private goneReason(a: AgentRecord): string {
    const who = a.owner
      ? `its AnviDeck server (${a.owner.port !== undefined ? `port ${a.owner.port}, ` : ""}pid ${a.owner.pid}) stopped or restarted`
      : "AnviDeck restarted (the record names no server; it was written before servers were recorded)";
    return `${who} while this agent was ${a.status}`;
  }

  /**
   * At start: agents whose server is gone are written down as stopped, and a message still
   * queued in one of their transcripts as not delivered. Agents run by another live server are
   * left exactly as they are (#104). Done under the registry's lock, so two servers starting at
   * once do not both record it.
   */
  private sweep(): void {
    this.registry.update((agents) => {
      let changed = false;
      const next = agents.map((a) => {
        if (a.owner && this.ownerAlive(a.owner)) return a;
        const out = { ...a };
        // The transcript is the truth for numbering: messageCount is only saved on status changes.
        const lines = this.registry.readTranscript(a.id).lines;
        let seq = Math.max(a.messageCount, lines.length ? lines[lines.length - 1].seq : 0);
        for (const s of messagesIn(lines)) {
          if (s.state !== "queued") continue;
          seq += 1;
          this.registry.append(a.id, {
            seq,
            at: new Date().toISOString(),
            from: "host",
            message: { event: "message-not-delivered", messageId: s.messageId, reason: "AnviDeck restarted before the agent read it" },
          });
        }
        if (seq !== a.messageCount) {
          out.messageCount = seq;
          changed = true;
        }
        if (LIVE_STATUSES.has(a.status)) {
          out.status = "stopped";
          out.reason = this.goneReason(a);
          out.updatedAt = new Date().toISOString();
          changed = true;
        }
        if (out.processAlive) {
          delete out.processAlive;
          changed = true;
        }
        return out;
      });
      return { agents: changed ? next : undefined, out: undefined };
    }, PERSIST_WAIT_MS);
  }

  onEvent(fn: (e: HostEvent) => void): void {
    this.setEmit(fn);
  }

  /** Hear every event the pages get (#314). A listener that throws is logged and never stops the others or the pages. */
  addListener(fn: (e: HostEvent) => void): void {
    this.listeners.push(fn);
  }

  private setEmit(fn: (e: HostEvent) => void): void {
    this.emitFn = (e) => {
      fn(e);
      for (const l of this.listeners) {
        try {
          l(e);
        } catch (err) {
          console.error(`[agents] an event listener failed: ${(err as Error)?.message ?? String(err)}`);
        }
      }
    };
  }

  /**
   * Agents this host does not run change only on disk: another server writes their status to
   * the registry and their lines to their transcripts, and pushes both only to its own pages.
   * Every `ms` this host reads them and pushes what changed to its pages too (#223), as it does
   * for its own agents. The first read only notes where things stand: the pages read the list
   * themselves when they open.
   */
  watchOthers(ms: number = WATCH_MS): void {
    if (this.watchTimer) return;
    this.pollOthers();
    this.watchTimer = setInterval(() => {
      this.pollOthers();
      this.checkSessions();
    }, ms);
    this.watchTimer.unref?.();
  }

  stopWatching(): void {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
  }

  /**
   * One read of the agents this host does not run: an agent whose view changed (status, owner,
   * its server gone) is pushed as an "agent" event; lines added to its transcript since the last
   * read are pushed as "agent-message" events, read from where the last read ended. Agents this
   * host runs are skipped: it pushes their changes as they happen.
   */
  pollOthers(): void {
    const snap = this.snapshot();
    if (snap.unread) {
      // No agent is pushed. The pages are told the rows they show are no longer followed (#297).
      if (this.watchUnread !== snap.unread) {
        console.error(`[agents] could not read other servers' agents: ${snap.unread}`);
        this.emitFn({ type: "agents-watch", data: { unread: snap.unread, ...(this.watchGoodAt ? { since: this.watchGoodAt } : {}) } });
      }
      this.watchUnread = snap.unread;
      return;
    }
    if (this.watchUnread !== null) this.emitFn({ type: "agents-watch", data: { unread: null } });
    this.watchUnread = null;
    this.watchGoodAt = new Date().toISOString();
    const first = !this.watchedOnce;
    this.watchedOnce = true;
    for (const v of snap.agents) {
      if (this.live.has(v.id)) {
        this.watched.delete(v.id);
        continue;
      }
      const key = JSON.stringify(v);
      const prev = this.watched.get(v.id);
      const size = this.transcriptSize(v.id);
      if (!prev) {
        this.watched.set(v.id, { view: key, size });
        // An agent first seen after the first read is new to the pages too.
        if (!first) {
          this.emitFn({ type: "agent", data: v });
          for (const line of this.transcriptFrom(v.id, 0, size).lines) this.emitFn({ type: "agent-message", data: { id: v.id, line } });
        }
        continue;
      }
      let at = prev.size;
      if (size < at) at = size; // the file was replaced: start again from its end
      else if (size > at) {
        const read = this.transcriptFrom(v.id, at, size);
        for (const line of read.lines) this.emitFn({ type: "agent-message", data: { id: v.id, line } });
        at = read.end;
      }
      if (prev.view !== key) this.emitFn({ type: "agent", data: v });
      this.watched.set(v.id, { view: key, size: at });
    }
  }

  private transcriptSize(id: string): number {
    try {
      return statSync(this.registry.transcriptPath(id)).size;
    } catch {
      return 0;
    }
  }

  /**
   * The whole lines of a transcript between two byte offsets, and where the last whole line
   * ends: a line still being written is read next time. A line that does not parse is skipped.
   */
  private transcriptFrom(id: string, from: number, to: number): { lines: TranscriptLine[]; end: number } {
    if (to <= from) return { lines: [], end: from };
    let text: string;
    try {
      const fd = openSync(this.registry.transcriptPath(id), "r");
      try {
        const buf = Buffer.alloc(to - from);
        const n = readSync(fd, buf, 0, buf.length, from);
        text = buf.subarray(0, n).toString("utf8");
      } finally {
        closeSync(fd);
      }
    } catch (e) {
      console.error(`[agents] could not read the transcript of ${id}: ${(e as Error).message}`);
      return { lines: [], end: from };
    }
    const cut = text.lastIndexOf("\n");
    if (cut < 0) return { lines: [], end: from };
    const lines: TranscriptLine[] = [];
    for (const t of text.slice(0, cut).split("\n")) {
      if (!t.trim()) continue;
      try {
        lines.push(JSON.parse(t));
      } catch {
        /* a damaged line: the transcript read counts it */
      }
    }
    return { lines, end: from + Buffer.byteLength(text.slice(0, cut + 1), "utf8") };
  }

  /** How many Claude Code processes this host is running right now. */
  get running(): number {
    return this.live.size;
  }

  /**
   * Every agent in the registry, as the file says now, with this host's own running agents from
   * memory. `unread` names why the file could not be read; the agents listed are then only this
   * host's, never presented as all there are.
   */
  snapshot(): { agents: AgentView[]; unread?: string } {
    let disk: AgentRecord[] = [];
    let unread: string | undefined;
    try {
      disk = this.registry.load();
    } catch (e) {
      unread = `the agent registry could not be read: ${(e as Error).message}`;
    }
    const byId = new Map(disk.map((a) => [a.id, a]));
    for (const [id, mine] of this.agents) {
      const there = byId.get(id);
      // Ours unless another server has resumed it since (it then names itself the owner).
      if (this.live.has(id) || !there || !there.owner || there.owner.instance === this.owner.instance) byId.set(id, mine);
      else this.agents.delete(id);
    }
    const agents = [...byId.values()].map((a) => this.view(a)).sort((x, y) => y.createdAt.localeCompare(x.createdAt));
    return unread ? { agents, unread } : { agents };
  }

  list(): AgentView[] {
    return this.snapshot().agents;
  }

  private find(id: string): AgentRecord | undefined {
    if (this.live.has(id)) return this.agents.get(id);
    let disk: AgentRecord | undefined;
    try {
      disk = this.registry.load().find((a) => a.id === id);
    } catch (e) {
      const mine = this.agents.get(id);
      if (mine) return mine;
      throw new HostError(503, `the agent registry could not be read: ${(e as Error).message}`);
    }
    const mine = this.agents.get(id);
    if (mine && (!disk || !disk.owner || disk.owner.instance === this.owner.instance)) return mine;
    return disk;
  }

  get(id: string): AgentView {
    const a = this.find(id);
    if (!a) throw new HostError(404, `no agent ${id}`);
    return this.view(a);
  }

  /** 409 for an agent another live server runs: name where it is. */
  private refuseElsewhere(a: AgentRecord, doing: string, detail: Record<string, unknown> = {}): void {
    const where = this.elsewhere(a);
    if (where) throw new HostError(409, `${elsewhereText(where)}; ${doing} there`, { runsElsewhere: where, status: a.status, ...detail });
  }

  /**
   * Mark the rewind an agent's next resume goes on from, or clear it with null (#310). Only while
   * no run of it is alive here or on another server: a session in use is never cut. The mark is
   * written under the registry's lock and recorded in the agent's log.
   */
  setRewind(id: string, rewind: PendingRewind | null): AgentView {
    if (this.live.has(id)) throw new HostError(409, "its Claude Code is still running; stop it first, a session in use cannot be rewound", { refusal: "busy" });
    const found = this.find(id);
    if (!found) throw new HostError(404, `no agent ${id}`);
    const doing = rewind ? "rewind it" : "cancel its rewind";
    this.refuseElsewhere(found, doing);
    if (!rewind && !found.rewind) throw new HostError(409, "no rewind is waiting for its next resume", { refusal: "none" });
    let rec: AgentRecord;
    try {
      rec = this.registry.update((agents) => {
        const i = agents.findIndex((a) => a.id === id);
        if (i < 0) throw new HostError(404, `no agent ${id}`);
        const now = agents[i]!;
        this.refuseElsewhere(now, doing);
        const next: AgentRecord = { ...now, updatedAt: new Date().toISOString() };
        if (rewind) next.rewind = rewind;
        else delete next.rewind;
        const all = [...agents];
        all[i] = next;
        return { agents: all, out: next };
      }, PERSIST_WAIT_MS);
    } catch (e) {
      if (e instanceof HostError) throw e;
      if (e instanceof RegistryLockedError) throw new HostError(503, `${e.message}; nothing was changed, try again in a moment`);
      throw new HostError(503, `the agent registry could not be written, so nothing was changed: ${(e as Error).message}`);
    }
    this.agents.set(id, rec);
    const lines = this.registry.readTranscript(id).lines;
    this.seq.set(id, Math.max(this.seq.get(id) ?? 0, lines.length ? lines[lines.length - 1]!.seq : 0));
    this.record(id, "host", rewind
      ? { event: "rewound", to: rewind.n, sessionId: rewind.sessionId, at: rewind.at, files: rewind.files }
      : { event: "rewind-cancelled", to: found.rewind!.n });
    this.emitFn({ type: "agent", data: this.view(rec) });
    return this.view(rec);
  }

  transcript(id: string) {
    this.get(id);
    return this.registry.readTranscript(id);
  }

  /**
   * The model, effort and extra folders a start or resume asks for (#305), checked against the
   * models Claude Code offers on this login (checkRunOptions), and each extra folder against the
   * disk. Enforced here, on the server; the dialogs only show them.
   */
  checkRunOptions(body: { model?: unknown; effort?: unknown; extraDirs?: unknown }, cwd?: string, kept?: string): RunOptions {
    // A resume keeps the model the agent ran on (`kept`) even if the list has not been read on this
    // server: it was checked when chosen. Any other model needs the list.
    const list = this.models() ?? (kept && body.model === kept ? { models: [{ value: kept, displayName: kept, efforts: [...EFFORTS] }], at: "", from: "the agent's own record" } : null);
    const c = checkRunOptions(body, list, cwd);
    if (!c.ok) throw new HostError(c.status, c.error);
    for (const d of c.options.extraDirs ?? []) {
      let ok = false;
      try {
        ok = statSync(d).isDirectory();
      } catch {
        ok = false;
      }
      if (!ok) throw new HostError(400, `extra folder ${d} does not exist or is not a folder`);
    }
    return c.options;
  }

  private modelList: ModelList | null | undefined;
  private get modelsFile(): string {
    return join(this.registry.dir, "models.json");
  }

  /**
   * The models Claude Code offers on this login, as it last said (#305): kept from each agent's
   * run (`supportedModels()` once it has started) or from Read models, in models.json in
   * AnviDeck's own folder so the dialogs have it after a restart. Null: never read.
   */
  models(): ModelList | null {
    if (this.modelList !== undefined) return this.modelList;
    try {
      const j = JSON.parse(readFileSync(this.modelsFile, "utf8")) as Partial<ModelList>;
      const models = readModels(j.models);
      this.modelList = models.length && typeof j.at === "string" && typeof j.from === "string" ? { models, at: j.at, from: j.from } : null;
    } catch {
      this.modelList = null;
    }
    return this.modelList;
  }

  private keepModels(raw: unknown, from: string): ModelList | null {
    const models = readModels(raw);
    if (!models.length) return null;
    const list: ModelList = { models, at: new Date().toISOString(), from };
    this.modelList = list;
    try {
      const tmp = `${this.modelsFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(list, null, 2));
      renameSync(tmp, this.modelsFile);
    } catch (e) {
      console.error("[agents] the model list could not be saved:", (e as Error).message);
    }
    return list;
  }

  /**
   * Read models (#305): start Claude Code in `cwd` without a prompt, ask it which models this
   * login offers, and end it. No message is sent to the model, so it costs no usage; Claude Code
   * does run its SessionStart hooks, as any start in that folder does. A press in a dialog.
   */
  async lookupModels(cwdIn: unknown): Promise<ModelList> {
    // In your home folder unless a folder is named (a folder's settings can narrow the list).
    const cwd = cwdIn === undefined || cwdIn === null || cwdIn === "" ? homedir() : typeof cwdIn === "string" ? cwdIn.trim() : "";
    if (!cwd || !isAbsolute(cwd)) throw new HostError(400, "folder must be an absolute path: the models are read as Claude Code offers them there");
    let isDir = false;
    try {
      isDir = statSync(cwd).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new HostError(400, `folder ${cwd} does not exist or is not a folder`);
    const claude = this.requireClaude();
    const input = new MessageQueue();
    const abort = new AbortController();
    const q = this.queryFn({ prompt: input, options: { cwd, pathToClaudeCodeExecutable: claude.path, env: this.envFn().env, abortController: abort, permissionMode: "plan" } });
    const ask = (q as { supportedModels?: () => Promise<unknown> }).supportedModels;
    try {
      if (typeof ask !== "function") throw new Error("this Claude Code cannot list its models");
      const timeout = new Promise<never>((_, no) => setTimeout(() => no(new Error("Claude Code did not answer within 30 s")), 30_000).unref?.());
      const raw = await Promise.race([ask.call(q), timeout]);
      const list = this.keepModels(raw, `Read models in ${cwd}`);
      if (!list) throw new Error("Claude Code listed no models");
      return list;
    } catch (e) {
      throw new HostError(502, `the models could not be read: ${(e as Error).message}`);
    } finally {
      input.end();
      abort.abort();
      try {
        q.close?.();
      } catch {
        /* already closed */
      }
    }
  }

  /**
   * The permission mode a start asks for, checked against this machine's cap (#249): 400 for a
   * mode that is not one, or Full access without its confirmation; 403 for one above the cap; 409
   * for Full access confirmed for another Agent GitHub access than the setting now (#270).
   * Enforced here, on the server; the dialogs only show it.
   */
  checkStartMode(mode: unknown, confirm?: unknown, githubConfirmed?: unknown, when: "start" | "resume" = "start"): AgentMode {
    const c = checkMode(mode, this.modeCap, confirm);
    if (!c.ok) throw new HostError(c.status, c.error, { modeCap: this.modeCap.cap });
    // Full access is confirmed for one Agent GitHub access (#270): a run under any other is refused.
    if (c.mode === "bypassPermissions") {
      const now = this.requireGithubAccess();
      const changed = fullAccessGithubChanged(githubConfirmed, now, when);
      if (changed) throw new HostError(409, changed, { githubAccess: now });
    }
    return c.mode;
  }

  /** The Agent GitHub access setting as it reads now (#147). */
  githubAccess(): GithubAccessRead {
    return this.githubAccessFn();
  }

  /**
   * The GitHub access the next run gets. A setting that cannot be read refuses the run (503) rather
   * than guess: guessing "your login" would hand over the login you may have taken away.
   */
  private requireGithubAccess(): GithubAccess {
    const g = this.githubAccessFn();
    if (g.status !== "ok") throw new HostError(503, `the Agent GitHub access setting could not be read (${g.file}: ${g.reason}), so no agent starts until it is fixed or set again`);
    const why = unavailable(g.access);
    if (why) throw new HostError(409, `Agent GitHub access is ${githubAccessInfo(g.access).label}, which is ${why}`);
    return g.access;
  }

  /** Start an agent in `cwd` with `prompt`. Refused, not queued, when the cap is reached. */
  /**
   * `kept` is what AnviDeck's own code records on the agent, never a request body: a Notes agent's
   * repositories at its start (#359).
   */
  start(req: { cwd: unknown; prompt: unknown; issue?: unknown; mode?: unknown; confirm?: unknown; githubAccess?: unknown; model?: unknown; effort?: unknown; extraDirs?: unknown; images?: unknown }, kept: { notesStart?: NotesStartedAt } = {}): AgentView {
    const cwd = typeof req.cwd === "string" ? req.cwd.trim() : "";
    const prompt = typeof req.prompt === "string" ? req.prompt.trim() : "";
    if (!cwd || !isAbsolute(cwd)) throw new HostError(400, "folder must be an absolute path");
    let isDir = false;
    try {
      isDir = statSync(cwd).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new HostError(400, `folder ${cwd} does not exist or is not a folder`);
    if (!prompt) throw new HostError(400, "prompt is empty");
    const images = this.takeImages(req.images, prompt);
    let issue: number | undefined;
    if (req.issue !== undefined && req.issue !== null && req.issue !== "") {
      issue = Number(req.issue);
      if (!Number.isInteger(issue) || issue <= 0) throw new HostError(400, "issue must be a positive whole number");
    }
    const mode = this.checkStartMode(req.mode, req.confirm, req.githubAccess);
    const run = this.checkRunOptions(req, cwd);
    this.refuseHeld(null, [cwd, ...(run.extraDirs ?? [])]);
    const github = this.requireGithubAccess();
    const claude = this.requireClaude();
    const now = new Date().toISOString();
    const rec: AgentRecord = {
      id: `a${Date.now().toString(36)}${randomUUID().slice(0, 6)}`,
      owner: this.owner,
      cwd,
      prompt,
      issue,
      mode,
      ...(run.model ? { requestedModel: run.model } : {}),
      ...(run.effort ? { effort: run.effort } : {}),
      ...(run.extraDirs ? { extraDirs: run.extraDirs } : {}),
      ...(kept.notesStart ? { notesStart: kept.notesStart } : {}),
      status: "starting",
      createdAt: now,
      updatedAt: now,
      runs: 0,
      messageCount: 0,
    };
    // Its images are kept before it is claimed: one that cannot be kept leaves no agent behind (#308).
    this.keepImages(rec.id, images);
    // Written under the registry's lock, after counting every server's running agents against the
    // cap, so two servers cannot both pass it (#225).
    this.claim("started", (agents) => {
      this.checkCap(agents);
      return { agents: [...agents, { ...rec }], out: undefined };
    });
    this.agents.set(rec.id, rec);
    this.seq.set(rec.id, 0);
    this.launch(rec, prompt, claude, undefined, github, images);
    return this.view(rec);
  }

  /** Resume a finished, failed or stopped agent's session with a new prompt. */
  resume(id: string, promptIn: unknown, choices: { model?: unknown; effort?: unknown; extraDirs?: unknown; images?: unknown } = {}): AgentView {
    const found = this.find(id);
    if (!found) throw new HostError(404, `no agent ${id}`);
    // A finished agent whose process is still exiting can be resumed: that process is ended and
    // the resume starts once it has exited (#126). One still in its turn cannot.
    const exiting = this.live.get(id);
    if (exiting && !this.isExiting(exiting)) {
      throw new HostError(409, exiting.handoff ? "agent is already being resumed" : exiting.interrupted ? "the agent is interrupted and still running: send it a message to go on, no resume needed" : "agent is still running");
    }
    this.refuseElsewhere(found, "resume it");
    // A resume keeps the model, effort and extra folders it had, unless the body chooses again (#305).
    const kept = { model: found.requestedModel, effort: found.effort, extraDirs: found.extraDirs };
    const chosen = { model: choices.model, effort: choices.effort, extraDirs: choices.extraDirs };
    const opts = this.checkRunOptions({ ...kept, ...Object.fromEntries(Object.entries(chosen).filter(([, v]) => v !== undefined)) }, found.cwd, found.requestedModel);
    this.refuseHeld(id, [found.cwd, ...(opts.extraDirs ?? [])]);
    if (!found.sessionId) throw new HostError(409, "agent never reached Claude Code, so there is no session to resume; start a new one");
    // Two processes never run one session (#311): not one a terminal is running (`claude --resume`
    // on this agent's session, or the terminal session this agent was carried on from). The old
    // process of this agent, still exiting, is AnviDeck's own and is ended for the resume below:
    // it is listed under the same session and told apart by its parent, this server (#335).
    this.refuseLiveInTerminal(found.sessionId, "resume it", exiting ? (pid) => this.isOwnProcess(pid) : undefined);
    // Images alone are a prompt of their own (#308); with neither, the session is told to go on.
    const typed = typeof promptIn === "string" ? promptIn.trim() : "";
    const images = this.takeImages(choices.images, typed);
    const prompt = typed || (images.length ? "" : "Continue.");
    // A resume keeps the mode it was started in, and is refused if the cap has been lowered since.
    // Its Full access was confirmed when it started, for the GitHub access it started with (#270).
    this.checkStartMode(found.mode ?? DEFAULT_MODE, FULL_ACCESS_CONFIRM, found.githubAccess, "resume");
    // A resume gets the setting as it is now, not as it was when the agent started.
    const github = this.requireGithubAccess();
    const claude = this.requireClaude();
    // Its images are kept before it is claimed, as on a start (#308).
    this.keepImages(id, images);
    // Claim it under the lock: if another server resumed it a moment ago, it now runs there. The
    // cap counts every server's running agents, read under the same lock (#225).
    const rec = this.claim("resumed", (agents) => {
      const i = agents.findIndex((a) => a.id === id);
      const now = i >= 0 ? agents[i]! : found;
      this.refuseElsewhere(now, "resume it");
      this.checkCap(agents, exiting ? id : undefined);
      const claimed: AgentRecord = { ...now, owner: this.owner, status: "starting", reason: undefined, updatedAt: new Date().toISOString(), requestedModel: opts.model, effort: opts.effort, extraDirs: opts.extraDirs };
      const next = [...agents];
      if (i >= 0) next[i] = claimed;
      else next.push(claimed);
      return { agents: next, out: claimed };
    });
    this.agents.set(id, rec);
    // While the old process exits, its run and the new one share one record.
    const run = exiting ? Object.assign(this.agents.get(id) ?? found, rec) : rec;
    this.agents.set(id, run);
    const lines = this.registry.readTranscript(id).lines;
    run.messageCount = Math.max(run.messageCount, lines.length ? lines[lines.length - 1].seq : 0);
    this.seq.set(id, Math.max(run.messageCount, this.seq.get(id) ?? 0));
    if (!exiting) {
      this.launch(run, prompt, claude, run.sessionId, github, images, false, run.rewind);
      return this.view(run);
    }
    // Two Claude Code processes never run one session at once: the old one is ended, and the
    // next run starts when it has exited (finish calls handoff), or not at all if it does not.
    const final = run;
    const old = exiting.turnOver;
    const timer = setTimeout(() => {
      exiting.timers.delete(timer);
      if (!exiting.handoff) return;
      exiting.handoff = undefined;
      final.status = old?.status ?? "done";
      final.reason = old?.reason;
      this.record(id, "host", { event: "resume-not-started", reason: `its previous Claude Code process had not exited ${Math.round(this.handoffWaitMs / 1000)} s after AnviDeck ended it; resume again once it has` });
      this.changed(final);
    }, this.handoffWaitMs);
    timer.unref?.();
    exiting.timers.add(timer);
    exiting.handoff = () => {
      clearTimeout(timer);
      this.launch(final, prompt, claude, final.sessionId, github, images, false, final.rewind);
    };
    this.cutOff(id, exiting, "resumed while its Claude Code was still exiting after its result; AnviDeck ended it so the resume can start");
    this.changed(final);
    return this.view(final);
  }

  /** The turn's result is applied and the process is only exiting: nothing is left to stop (#114). */
  private isExiting(live: Live): boolean {
    return live.exitingSince !== undefined && !live.ending && !live.handoff;
  }

  /**
   * End a run's process after its result (#105, #114, #126): recorded with why, and its exit,
   * with an error or not, leaves the result as it is.
   */
  private cutOff(id: string, live: Live, why: string): void {
    if (live.cutOff) return;
    live.cutOff = why;
    this.record(id, "host", { event: "process-ended", reason: why });
    live.abort.abort();
    try {
      live.close?.();
    } catch {
      /* already closed */
    }
  }

  /** Stop a running agent at once. */
  stop(id: string, reason = "stopped by you"): AgentView {
    const live = this.live.get(id);
    const rec = live ? this.agents.get(id) : this.find(id);
    if (!rec) throw new HostError(404, `no agent ${id}`);
    if (!live) {
      this.refuseElsewhere(rec, "stop it");
      throw new HostError(409, `agent is not running (${this.view(rec).status})`);
    }
    if (live.handoff) throw new HostError(409, "the agent is being resumed; stop it once it has started", { status: rec.status });
    // Interrupted, waiting for your message (#304): Stop ends the run, as at any other time it runs.
    if (live.interrupted) {
      for (const u of live.undelivered) this.record(id, "host", { event: "message-not-delivered", messageId: u, reason: `${reason} before Claude Code took it in` });
      live.undelivered.clear();
      this.endRun(id, live, { status: "stopped", reason });
      return this.view(rec);
    }
    // Its result is in: Stop would only relabel it (#114). Its process is ended for it (#105).
    if (this.isExiting(live)) {
      throw new HostError(409, `agent is already ${rec.status}: its result stands, and its Claude Code process is exiting (AnviDeck ends it within ${Math.round(this.exitGraceMs / 1000)} s of the result)`, {
        status: rec.status,
        exiting: true,
      });
    }
    if (live.turnOver && !live.ending) {
      // The result is in, and the run waits only for a message sent at the end of the turn: that
      // message is not delivered, the result stands, and the process is ended now.
      for (const u of live.undelivered) this.record(id, "host", { event: "message-not-delivered", messageId: u, reason: `${reason} before Claude Code took it in` });
      live.undelivered.clear();
      this.maybeEndTurn(rec, live, true);
      this.cutOff(id, live, `${reason} after its result; the result stands`);
      return this.view(rec);
    }
    this.endRun(id, live, { status: "stopped", reason });
    return this.view(rec);
  }

  /**
   * Send a message or a line comment to a running agent (#79). It is queued on the agent's
   * prompt stream and arrives on its next turn (or mid-turn, between tool calls); the transcript
   * records it as sent, then delivered or not delivered. An agent with no open stream (finished,
   * failed, stopped, or ending) refuses with 409 and says whether it can be resumed instead.
   */
  message(id: string, body: Record<string, unknown>): { agent: AgentView; message: SentMessage } {
    const live = this.live.get(id);
    const rec = live ? this.agents.get(id) : this.find(id);
    if (!rec) throw new HostError(404, `no agent ${id}`);
    // A message may be images alone (#308); a line comment carries none.
    const hasImages = Array.isArray(body.images) && body.images.length > 0;
    if (hasImages && body.comment !== undefined) throw new HostError(400, "a line comment carries no images; send them in a message");
    const req = hasImages && body.comment === undefined && (typeof body.text !== "string" || !body.text.trim()) ? ({ kind: "text", text: "" } as const) : parseMessageRequest(body);
    if ("error" in req) throw new HostError(400, req.error);
    const images = this.takeImages(body.images, req.kind === "text" ? req.text : "");
    if (!live) this.refuseElsewhere(rec, "the message was not sent; send it", { resumable: false });
    if (!live || live.ending || !live.input.open) {
      // A live-looking agent whose server is gone reads as stopped (see view).
      const shown = this.view(rec);
      const why = live?.ending
        ? `the agent is being ${live.ending.status === "stopped" ? "stopped" : "ended"} (${live.ending.reason})`
        : live
          ? `the agent has finished its turn (${rec.status}) and is exiting`
          : `the agent is not running (${shown.status}${shown.reason ? `: ${shown.reason}` : ""})`;
      const resumable = rec.sessionId !== undefined;
      throw new HostError(409, `${why}; the message was not sent${resumable ? ". Resume the agent with it instead" : ", and the agent never reached Claude Code, so it cannot be resumed"}`, {
        resumable,
        status: shown.status,
      });
    }
    const messageId = randomUUID();
    const text = renderForAgent(req);
    const said = req.kind === "text" ? req.text : req.comment.text;
    const comment = req.kind === "comment" ? { file: req.comment.file, line: req.comment.line, lineText: req.comment.lineText } : undefined;
    // Recorded before it is pushed: a fake (or very fast) Claude Code may report it at once.
    this.keepImages(id, images);
    const refs = images.length ? { images: images.map((i) => i.ref) } : {};
    const line = this.record(id, "host", { event: "message-sent", messageId, said, comment, text, ...refs });
    live.undelivered.add(messageId);
    live.input.push(userContent(text, images), messageId);
    // Sent after the result, while the run waits: it gets the whole wait from now (#124).
    if (live.turnOver) this.waitForMessages(rec, live);
    this.changed(rec);
    return { agent: this.view(rec), message: { messageId, said, comment, text, ...refs, sentAt: line.at, state: "queued" } };
  }

  /**
   * Answer a parked permission request from the owner (#77): `{ decision: "allow" }` lets the
   * call run as asked; `{ decision: "deny", message? }` refuses it and the agent reads the message
   * (it is not interrupted, so it can reply to it). 409 when the request is no longer waiting.
   */
  answer(id: string, requestId: string, body: Record<string, unknown>): AgentView {
    const live = this.live.get(id);
    const rec = live ? this.agents.get(id) : this.find(id);
    if (!rec) throw new HostError(404, `no agent ${id}`);
    const a = parsePermissionAnswer(body);
    if ("error" in a) throw new HostError(400, a.error);
    if (!live) this.refuseElsewhere(rec, "answer it");
    const p = live?.pending.get(requestId);
    if (!p) {
      const status = this.view(rec).status;
      throw new HostError(409, `request ${requestId} is no longer waiting: it was answered already, or withdrawn because the agent stopped (${status})`, {
        status,
      });
    }
    if (a.decision === "deny") {
      this.answerPermission(id, requestId, { behavior: "deny", message: a.message });
      return this.view(rec);
    }
    // A question is answered, and a plan approved with the mode to go on in: a bare Allow would
    // send no answer (#302), or leave the agent in Plan only, unable to carry the plan out (#303).
    if (a.decision === "allow") {
      if (p.toolName === QUESTION_TOOL && readQuestions(p.input)) throw new HostError(400, "this is the agent's question: answer it (decision \"answer\" with answers), or deny it");
      if (p.toolName === PLAN_TOOL) throw new HostError(400, "this is the agent's plan: approve it with the mode it goes on in (decision \"approve-plan\" with mode), or deny it with feedback to keep planning");
      this.answerPermission(id, requestId, { behavior: "allow", updatedInput: p.input });
      return this.view(rec);
    }
    if (a.decision === "answer") {
      const questions = p.toolName === QUESTION_TOOL ? readQuestions(p.input) : null;
      if (!questions) throw new HostError(400, `request ${requestId} is not a question the card can read (${p.toolName}); allow or deny it`);
      const wrong = checkAnswers(questions, a.answers);
      if (wrong) throw new HostError(400, wrong);
      const answers = Object.fromEntries(questions.map((q) => [q.question, a.answers[q.question]!.trim()]));
      this.answerPermission(id, requestId, { behavior: "allow", updatedInput: { ...p.input, answers } }, { answers });
      return this.view(rec);
    }
    if (p.toolName !== PLAN_TOOL) throw new HostError(400, `request ${requestId} is not a plan (${p.toolName}); allow or deny it`);
    const from = rec.mode ?? DEFAULT_MODE;
    const c = checkModeChange(from, a.mode, this.modeCap);
    if (!c.ok) throw new HostError(c.status, `the plan was not approved: ${c.error}`, { modeCap: this.modeCap.cap, mode: from });
    // The mode goes with the answer itself (a session setMode), so Claude Code leaves plan mode
    // straight into the chosen one; recorded first, so the next init is checked against it.
    this.switchMode(rec, live!, c.mode, "plan approved");
    this.answerPermission(id, requestId, { behavior: "allow", updatedInput: p.input, updatedPermissions: [{ type: "setMode", mode: c.mode, destination: "session" }] }, { mode: c.mode });
    return this.view(rec);
  }

  /**
   * Move a running agent to another permission mode (#306), as Shift+Tab does in the terminal:
   * checked by checkModeChange (the cap; never into or out of Full access), recorded on the agent
   * so its card, its tab and a resume use it, then sent to Claude Code (`setPermissionMode`).
   * Until Claude Code confirms, the mode it ran in before still passes the safety check, so a
   * move to a narrower mode does not stop the agent on a report sent before the move landed.
   */
  setMode(id: string, body: Record<string, unknown>): AgentView {
    const live = this.live.get(id);
    const rec = live ? this.agents.get(id) : this.find(id);
    if (!rec) throw new HostError(404, `no agent ${id}`);
    if (!live) this.refuseElsewhere(rec, "change its mode");
    if (!live || live.ending || this.isExiting(live)) {
      const shown = this.view(rec);
      throw new HostError(409, `the agent is not running (${shown.status}); its mode can be changed only while it runs`, { status: shown.status });
    }
    if (!live.query) throw new HostError(409, "Claude Code has not started yet; change the mode once it runs");
    if (live.modeAllowance !== undefined) throw new HostError(409, "a mode change is still on its way to Claude Code; try again in a moment");
    const from = rec.mode ?? DEFAULT_MODE;
    const c = checkModeChange(from, body.mode, this.modeCap);
    if (!c.ok) throw new HostError(c.status, c.error, { modeCap: this.modeCap.cap, mode: from });
    if (c.mode === from) return this.view(rec);
    this.switchMode(rec, live, c.mode, "changed on its card");
    live.modeAllowance = from;
    this.changed(rec);
    const q = live.query;
    void q.setPermissionMode(c.mode).then(
      () => {
        if (live.modeAllowance === from) live.modeAllowance = undefined;
        this.record(id, "host", { event: "mode-confirmed", mode: c.mode });
      },
      (e: unknown) => {
        // Not taken: the agent stays in the mode it had, and the card says so.
        live.modeAllowance = undefined;
        if (live.ending || this.live.get(id) !== live) return;
        rec.mode = from;
        this.record(id, "host", { event: "mode-change-failed", from, to: c.mode, reason: (e as Error)?.message ?? String(e) });
        this.changed(rec);
      },
    );
    return this.view(rec);
  }

  /** A running agent, for a control sent while it runs; 409 saying why when it is not running here. */
  private running409(id: string, doing: string): { rec: AgentRecord; live: Live } {
    const live = this.live.get(id);
    const rec = live ? this.agents.get(id) : this.find(id);
    if (!rec) throw new HostError(404, `no agent ${id}`);
    if (!live) this.refuseElsewhere(rec, doing);
    if (!live || live.ending || live.handoff || this.isExiting(live)) {
      const shown = this.view(rec);
      throw new HostError(409, `the agent is not running (${shown.status}); you can ${doing} only while it runs`, { status: shown.status });
    }
    if (!live.query) throw new HostError(409, `Claude Code has not started yet; ${doing} once it runs`);
    return { rec, live };
  }

  /**
   * Interrupt (#304), as Esc in the terminal: Claude Code stops what it is doing now and its turn
   * ends, but the session stays open; your next message starts the next turn, no resume needed.
   * Only while a turn is under way. Requests it had parked are withdrawn first, with the reason.
   */
  interrupt(id: string): AgentView {
    const { rec, live } = this.running409(id, "interrupt it");
    if (!live.query!.interrupt) throw new HostError(409, "this Claude Code cannot be interrupted; stop it instead");
    if (live.interrupted) throw new HostError(409, "the agent is already interrupted and waits for your message");
    if (live.interrupting) throw new HostError(409, "an interrupt is already on its way to Claude Code");
    if (live.turnOver) throw new HostError(409, "the agent's turn is already over: there is nothing to interrupt");
    const at = new Date().toISOString();
    live.interrupting = at;
    const withdrawn = live.pending.size;
    this.withdrawAll(id, live, "interrupted by you");
    this.record(id, "host", { event: "interrupt-sent", ...(withdrawn ? { withdrawn } : {}) });
    if (rec.status === "waiting") rec.status = "working";
    this.changed(rec);
    void live.query!.interrupt().then(
      (receipt) => {
        const still = (receipt as { still_queued?: unknown } | undefined)?.still_queued;
        if (Array.isArray(still) && still.length) this.record(id, "host", { event: "interrupt-receipt", stillQueued: still });
      },
      (e: unknown) => {
        if (live.interrupting !== at || this.live.get(id) !== live) return;
        live.interrupting = undefined;
        this.record(id, "host", { event: "interrupt-failed", reason: (e as Error)?.message ?? String(e) });
        this.changed(rec);
      },
    );
    return this.view(rec);
  }

  /**
   * Change a running agent's model (#305), as /model in the terminal: checked against the models
   * Claude Code offers, recorded on the agent (a resume keeps it), then sent (`setModel`). It
   * applies from the next turn; the card shows the model Claude Code reports, not the one asked.
   */
  setModel(id: string, body: Record<string, unknown>): AgentView {
    const { rec, live } = this.running409(id, "change its model");
    if (!live.query!.setModel) throw new HostError(409, "this Claude Code cannot change its model while it runs");
    if (live.modelChanging) throw new HostError(409, "a model change is still on its way to Claude Code; try again in a moment");
    const c = checkRunOptions({ model: body.model, effort: undefined }, this.models());
    if (!c.ok) throw new HostError(c.status, c.error);
    const from = rec.requestedModel;
    const to = c.options.model;
    if (from === to) return this.view(rec);
    rec.requestedModel = to;
    live.modelChanging = true;
    this.record(id, "host", { event: "model-changed", from: from ?? "default", to: to ?? "default" });
    this.changed(rec);
    void live.query!.setModel(to).then(
      () => {
        live.modelChanging = false;
        this.record(id, "host", { event: "model-confirmed", model: to ?? "default" });
      },
      (e: unknown) => {
        live.modelChanging = false;
        if (live.ending || this.live.get(id) !== live) return;
        rec.requestedModel = from;
        this.record(id, "host", { event: "model-change-failed", from: from ?? "default", to: to ?? "default", reason: (e as Error)?.message ?? String(e) });
        this.changed(rec);
      },
    );
    return this.view(rec);
  }

  /** The one place a running agent's mode changes (#303, #306): recorded on it and in its transcript. */
  private switchMode(rec: AgentRecord, live: Live, to: AgentMode, via: string): void {
    const from = rec.mode ?? DEFAULT_MODE;
    rec.mode = to;
    this.record(rec.id, "host", { event: "mode-changed", from, to, via });
  }

  /** Why a mode Claude Code reports may not run, or null when it may. */
  private modeTooWide(rec: AgentRecord, live: Live, reported: unknown): string | null {
    const allowed = this.allowedMode(rec, live);
    if (reported === undefined) return `Stopped at once: Claude Code did not report its permission mode, so it could not be checked against the ${modeInfo(allowed).label} it was given`;
    if (!isAgentMode(reported) || rank(reported) > rank(allowed)) return `Stopped at once: Claude Code reported permission mode "${String(reported)}", wider than the ${modeInfo(allowed).label} it was given`;
    return null;
  }

  /** The widest mode Claude Code may report now: the agent's, or the one it is leaving while a change lands. */
  private allowedMode(rec: AgentRecord, live: Live): AgentMode {
    const mode = rec.mode ?? DEFAULT_MODE;
    return live.modeAllowance !== undefined && rank(live.modeAllowance) > rank(mode) ? live.modeAllowance : mode;
  }

  /** Settle a parked permission request. `extra` (answers given, mode approved) goes into the transcript with it. */
  answerPermission(id: string, requestId: string, result: PermissionResult, extra: { answers?: Record<string, string>; mode?: AgentMode } = {}): boolean {
    const live = this.live.get(id);
    const p = live?.pending.get(requestId);
    if (!live || !p) return false;
    live.pending.delete(requestId);
    this.record(id, "host", {
      event: "permission-answered",
      requestId,
      behavior: result.behavior,
      ...(result.behavior === "deny" ? { message: result.message } : {}),
      ...extra,
    });
    p.resolve(result);
    const rec = this.agents.get(id)!;
    if (live.pending.size === 0 && rec.status === "waiting") this.setStatus(rec, "working");
    else this.changed(rec);
    return true;
  }

  /** Stop every running agent (server shutdown). */
  stopAll(reason: string): void {
    for (const [id, live] of [...this.live]) this.endRun(id, live, { status: "stopped", reason });
  }

  // ---------------------------------------------------------------------------------------

  /**
   * Agents running now, as counted against the cap (#225): this server's own, and those another
   * AnviDeck server that is still alive runs on the same registry (`agents`, as on disk).
   */
  private runningEverywhere(agents: AgentRecord[], replacing?: string): { here: number; elsewhere: AgentRecord[] } {
    // The resume of an exiting agent replaces its process: it needs no slot of its own (#126).
    const here = this.live.size - (replacing !== undefined && this.live.has(replacing) ? 1 : 0);
    return { here, elsewhere: agents.filter((a) => !this.live.has(a.id) && this.elsewhere(a) !== undefined) };
  }

  /** 429 when the agents running in every server on this registry reach this server's cap. */
  private checkCap(agents: AgentRecord[], replacing?: string): void {
    const { here, elsewhere } = this.runningEverywhere(agents, replacing);
    const total = here + elsewhere.length;
    if (total < this.cap) return;
    const servers = [...new Set(elsewhere.map((a) => (a.owner!.port !== undefined ? `port ${a.owner!.port}` : `pid ${a.owner!.pid}`)))];
    // Agents whose result is in still hold a slot while their process exits, and offer no Stop
    // (#300): name them, and do not tell the owner to stop them.
    const exiting = [...this.live].filter(([id, l]) => id !== replacing && this.isExiting(l)).length;
    const parts = [
      ...(elsewhere.length ? [`${here} here, ${elsewhere.length} in another AnviDeck server: ${servers.join(", ")}`] : []),
      ...(exiting ? [`${exiting} finished and exiting, ended within ${Math.round(this.exitGraceMs / 1000)} s`] : []),
    ];
    const split = parts.length ? ` (${parts.join("; ")})` : "";
    const advice = exiting === 0 ? "stop one first" : exiting === total ? "try again in a moment" : "stop one of the others, or try again in a moment";
    throw new HostError(429, `${total} agent${total === 1 ? " is" : "s are"} running${split}, the most allowed at once is ${this.cap}; ${advice}`, {
      running: { here, elsewhere: elsewhere.length, exiting },
      cap: this.cap,
    });
  }

  /**
   * The cap checked before anything is made (from-issue makes a worktree first), on the registry
   * as it reads now. The start checks again under the lock. A registry that cannot be read is
   * refused, never counted as empty.
   */
  precheckCap(): void {
    let agents: AgentRecord[];
    try {
      agents = this.registry.load();
    } catch (e) {
      throw new HostError(503, `the agent registry could not be read, so the agents running in other AnviDeck servers could not be counted against the cap: ${(e as Error).message}`);
    }
    this.checkCap(agents);
  }

  /** A read-modify-write of the registry under its lock for a start or resume; refusals thrown in `fn` pass through. */
  private claim<T>(doing: "started" | "resumed", fn: (agents: AgentRecord[]) => { agents?: AgentRecord[]; out: T }): T {
    try {
      return this.registry.update(fn, PERSIST_WAIT_MS);
    } catch (e) {
      if (e instanceof HostError) throw e;
      if (e instanceof RegistryLockedError) throw new HostError(503, `${e.message}; the agent was not ${doing}, try again in a moment`);
      throw new HostError(503, `the agent registry could not be read, so the agent was not ${doing}: ${(e as Error).message}`);
    }
  }

  private requireClaude(): ClaudeBinary {
    const c = this.resolve();
    if (!c) throw new HostError(503, "Claude Code (claude) is not on PATH, so no agent can start. If Claude Code is updating itself, try again in a minute");
    return c;
  }

  private view(a: AgentRecord): AgentView {
    const live = this.live.get(a.id);
    const pendingPermissions = live
      ? [...live.pending.values()].map(({ resolve: _r, ...p }) => (p.subagent ? { ...p, subagent: { ...live.subagents.get(p.subagent.id), id: p.subagent.id } } : p))
      : [];
    if (!live) {
      const where = this.elsewhere(a);
      if (where) return { ...a, running: false, pendingPermissions, runsElsewhere: where };
      // No process of it runs anywhere that is still alive (a gone server's flag is stale).
      const { processAlive: _p, ...rest } = a;
      if (LIVE_STATUSES.has(a.status)) {
        // Its server is gone since this host started: shown as stopped (the next write records it).
        return { ...rest, status: "stopped", reason: this.goneReason(a), running: false, pendingPermissions };
      }
      return { ...rest, running: false, pendingPermissions };
    }
    const tasks = shownTasksOf(live);
    if (this.isExiting(live)) {
      const endsBy = new Date(Date.parse(live.exitingSince!) + this.exitGraceMs).toISOString();
      return { ...a, running: true, pendingPermissions, exiting: { since: live.exitingSince!, endsBy }, ...tasks };
    }
    const shared = live.shared ? { sessionShared: live.shared } : {};
    const hold = live.hold ? { hold: { since: live.hold.since, ...(live.hold.endsBy ? { endsBy: live.hold.endsBy } : {}), ...(live.hold.kept ? { kept: live.hold.kept } : {}) } } : {};
    return { ...a, running: true, pendingPermissions, ...(live.interrupted ? { interrupted: live.interrupted } : {}), ...(live.interrupting ? { interrupting: live.interrupting } : {}), ...tasks, ...hold, ...shared };
  }

  private launch(rec: AgentRecord, prompt: string, claude: ClaudeBinary, resumeId: string | undefined, github: GithubAccess, images: CheckedImage[] = [], fork = false, rewind?: PendingRewind): void {
    const login = this.envFn();
    const stripped = login.stripped;
    const { env, removed } = withGithubAccess(login.env, github, this.ghConfigDir(rec.id));
    const input = new MessageQueue();
    input.push(userContent(prompt, images));
    const abort = new AbortController();
    const live: Live = {
      input,
      abort,
      claude,
      sawInit: false,
      sawResult: false,
      pending: new Map(),
      stderrTail: "",
      undelivered: new Set(),
      turnOpen: true,
      turnsStarted: 1,
      ...(rewind ? { rewinding: rewind } : {}),
      subagents: new Map(),
      tasks: new Map(),
      bashCommands: new Map(),
      outputFinal: new Set(),
      mcpAsks: 0,
      timers: new Set(),
    };
    // Registered before any await, so two starts in one tick cannot both pass the cap.
    this.live.set(rec.id, live);
    rec.processAlive = true;
    rec.runs += 1;
    rec.status = "starting";
    rec.reason = undefined;
    rec.apiKeySource = undefined;
    rec.permissionMode = undefined;
    const mode = rec.mode ?? DEFAULT_MODE;
    rec.claudePath = claude.path;
    rec.claudeRealPath = claude.realPath;
    rec.strippedEnv = stripped;
    rec.githubAccess = github;
    rec.githubRemoved = removed;
    this.record(rec.id, "host", {
      // An agent carried on from a terminal session starts here, naming that session (#311).
      event: resumeId && !(rec.from && rec.runs === 1) ? "resumed" : "started",
      ...(rec.from && rec.runs === 1 ? { from: rec.from } : {}),
      // Resumed from a rewind (#310): where the conversation was cut, so the log shows it.
      ...(rewind ? { rewoundTo: { n: rewind.n, sessionId: rewind.sessionId, at: rewind.at, files: rewind.files } } : {}),
      prompt,
      ...(images.length ? { images: images.map((i) => i.ref) } : {}),
      mode,
      ...(rec.requestedModel ? { model: rec.requestedModel } : {}),
      ...(rec.effort ? { effort: rec.effort } : {}),
      ...(rec.extraDirs?.length ? { extraDirs: rec.extraDirs } : {}),
      githubAccess: github,
      githubRemoved: removed,
      claudePath: claude.path,
      claudeRealPath: claude.realPath,
      strippedEnv: stripped,
    });
    this.setStatus(rec, "starting");

    const options: Options = {
      cwd: rec.cwd,
      pathToClaudeCodeExecutable: claude.path,
      env,
      abortController: abort,
      // A rewind (#310) resumes the session it names, up to the end of its turn, as a new session.
      resume: rewind ? rewind.sessionId : resumeId,
      ...(rewind ? { resumeSessionAt: rewind.at } : {}),
      // Fork here (#311): a new session from the terminal session's transcript; that one is left as it was.
      // A rewind forks too, so the session the agent had is kept whole.
      ...(fork || rewind ? { forkSession: true } : {}),
      // Always said, never left to the folder's settings, so the agent runs in the mode shown (#249).
      permissionMode: mode,
      // Only what was asked for (#305): absent, Claude Code uses its own default.
      ...(rec.requestedModel ? { model: rec.requestedModel } : {}),
      ...(rec.effort ? { effort: rec.effort } : {}),
      ...(rec.extraDirs?.length ? { additionalDirectories: rec.extraDirs } : {}),
      // Under Full access Claude Code approves every call before any callback is asked (only deny
      // rules still stop one), so no permission callback is given: the SDK warns that it would never
      // be called (sdk.mjs, CLAUDE_SDK_CAN_USE_TOOL_SHADOWED), and nothing can come to you to answer.
      ...(mode === "bypassPermissions"
        ? { allowDangerouslySkipPermissions: true }
        : { canUseTool: (toolName: string, toolInput: Record<string, unknown>, opts: Parameters<NonNullable<Options["canUseTool"]>>[2]) => this.park(rec.id, live, toolName, toolInput, opts) }),
      stderr: (d) => {
        live.stderrTail = (live.stderrTail + d).slice(-2000);
      },
    };
    const go = () => {
      let q: ReturnType<QueryFn>;
      try {
        q = this.queryFn({ prompt: input, options });
      } catch (e) {
        this.finish(rec, live, e);
        return;
      }
      live.close = q.close?.bind(q);
      const o = q as unknown as Record<string, unknown>;
      const fn = <T extends unknown[], R>(name: string) => (typeof o[name] === "function" ? (...a: T) => (o[name] as (...a: T) => Promise<R>).apply(q, a) : undefined);
      const set = fn<[AgentMode], void>("setPermissionMode");
      // get_task_output has no public method in the SDK (0.3.318 to 0.3.352): it is sent as stopTask is, on the query's request channel (#323).
      const request = fn<[{ subtype: string; task_id: string }], unknown>("request");
      if (set) {
        live.query = {
          setPermissionMode: set,
          interrupt: fn<[], unknown>("interrupt"),
          setModel: fn<[string?], void>("setModel"),
          supportedModels: fn<[], unknown>("supportedModels"),
          getContextUsage: fn<[{ detail?: "summary" | "full" }?], unknown>("getContextUsage"),
          usage: fn<[{ skipBehaviors?: boolean }?], unknown>(USAGE_METHOD),
          supportedCommands: fn<[], unknown>("supportedCommands"),
          stopTask: fn<[string], void>("stopTask"),
          taskOutput: request ? (taskId: string) => request({ subtype: "get_task_output", task_id: taskId }).then((r) => (r as { response?: unknown } | undefined)?.response) : undefined,
          mcpServerStatus: fn<[], unknown>("mcpServerStatus"),
          reconnectMcpServer: fn<[string], void>("reconnectMcpServer"),
        };
      }
      void this.consume(rec, live, q);
    };
    const store = this.checkpoints;
    if (!store) return go();
    // The checkpoint before the run is taken before Claude Code starts, so nothing the agent does
    // is in it (#248). A snapshot that fails is recorded as failed and the run starts anyway.
    void store.capture(rec.id, rec.cwd, { when: "before-run", run: rec.runs }).then(() => {
      // Stopped while the snapshot was taken: the run never starts.
      if (live.ending) this.finish(rec, live, undefined);
      else go();
    });
  }

  /**
   * Ask Claude Code for the agent's context use and the plan's usage (#307). Each answer is kept on
   * the record with the time it was asked; a failure is kept as `unread` with why, never a zero.
   * An answer is dropped if the record is no longer this host's or already has a newer reading.
   */
  private readUsage(rec: AgentRecord, live: Live): void {
    const at = new Date().toISOString();
    const mine = () => this.agents.get(rec.id) === rec;
    const ctx = live.query?.getContextUsage;
    const keepCtx = (r: ContextReading) => {
      if (!mine() || (rec.context && rec.context.at > at)) return;
      rec.context = r;
      this.changed(rec);
    };
    if (!ctx) keepCtx({ at, unread: "this Claude Code does not offer getContextUsage" });
    else void ctx({ detail: "summary" }).then((raw) => keepCtx(contextReading(raw, at)), (e: unknown) => keepCtx(contextUnread(e, at)));
    const use = live.query?.usage;
    const keepUse = (u: PlanUsage) => {
      if (!mine() || (rec.planUsage && rec.planUsage.at > at)) return;
      rec.planUsage = u;
      this.changed(rec);
    };
    if (!use) keepUse({ at, unread: `this Claude Code does not offer ${USAGE_METHOD}` });
    else void use({ skipBehaviors: true }).then((raw) => keepUse(planUsage(raw, at)), (e: unknown) => keepUse(planUnread(e, at)));
  }

  /** Ask the session for its slash commands (#309); a later commands_changed replaces the list. */
  private askCommands(rec: AgentRecord, live: Live): void {
    const ask = live.query?.supportedCommands;
    const at = new Date().toISOString();
    if (!ask) {
      live.commands = { at, unread: "this Claude Code does not offer supportedCommands" };
      return;
    }
    void ask().then(
      (raw) => {
        if (live.commands && live.commands.at > at) return;
        const list = agentCommands(raw);
        live.commands = list ? { at, list } : { at, unread: "Claude Code's answer was not a command list" };
      },
      (e: unknown) => {
        if (!live.commands || live.commands.at <= at) live.commands = { at, unread: String((e as Error)?.message ?? e).slice(0, 300) };
      },
    );
  }

  /**
   * The slash commands a running agent's session offers (#309), as last read from it. 409 when it
   * is not running here (only a live session can say), with why.
   */
  commands(id: string): { at: string; commands: AgentCommand[] } | { at?: string; commands: null; unread: string } {
    const live = this.live.get(id);
    const rec = live ? this.agents.get(id) : this.find(id);
    if (!rec) throw new HostError(404, `no agent ${id}`);
    if (!live) this.refuseElsewhere(rec, "list its commands");
    if (!live || live.ending || this.isExiting(live)) throw new HostError(409, "the agent is not running, so its session cannot list its commands; resume it to use one");
    const c = live.commands;
    if (!c) return { commands: null, unread: "Claude Code has not started yet, so its commands are not known" };
    if ("unread" in c) return { at: c.at, commands: null, unread: c.unread };
    return { at: c.at, commands: c.list };
  }

  /** A turn ended: take its checkpoint (#248), noting if the next turn began before it was done. */
  private checkpointTurn(rec: AgentRecord, live: Live, when: "after-turn" | "run-ended", clean = false): void {
    const store = this.checkpoints;
    if (!store || !live.turnOpen) return;
    live.turnOpen = false;
    const started = live.turnsStarted;
    // Where the conversation stands now (#310): only a turn that ended with a successful result. One
    // cut off mid-run, interrupted or failed may end on a tool call with no result, and is no place to resume from.
    const conversation = clean && rec.sessionId && live.chainAt ? { conversation: { sessionId: rec.sessionId, at: live.chainAt } } : {};
    void store.capture(rec.id, rec.cwd, { when, run: rec.runs, ...(when === "run-ended" && rec.reason ? { reason: rec.reason } : {}), ...conversation }, () =>
      live.turnsStarted !== started ? { mayIncludeNext: true } : {},
    );
  }

  private async consume(rec: AgentRecord, live: Live, q: AsyncIterable<SDKMessage>): Promise<void> {
    let error: unknown;
    try {
      for await (const m of q) {
        if (live.ending) break;
        this.record(rec.id, "sdk", m);
        this.ingest(rec, live, m);
      }
    } catch (e) {
      error = e;
    }
    this.finish(rec, live, error);
  }

  /** What each SDK message means for the agent's status. */
  private ingest(rec: AgentRecord, live: Live, m: SDKMessage): void {
    if ((m.type === "assistant" || m.type === "user") && !m.parent_tool_use_id && typeof m.uuid === "string") live.chainAt = m.uuid;
    if (live.undelivered.size) this.noteDelivery(rec, live, m);
    if (this.noteSubagent(live, m) && live.pending.size) this.changed(rec);
    // A finished agent's background task ended and Claude Code takes a turn to report it (#312):
    // seen as a new init, then its reply. The agent works again.
    if (live.hold && ((m.type === "system" && m.subtype === "init") || (m.type === "assistant" && !m.parent_tool_use_id))) this.taskTurn(rec, live);
    if (this.noteTask(rec, live, m)) return;
    if (m.type === "system" && m.subtype === "init") {
      live.sawInit = true;
      rec.sessionId = m.session_id;
      // The rewind has been taken (#310): this run goes on from it, in its own session.
      if (live.rewinding && rec.rewind?.setAt === live.rewinding.setAt) rec.rewind = undefined;
      rec.apiKeySource = m.apiKeySource;
      rec.claudeCodeVersion = m.claude_code_version;
      rec.model = m.model;
      rec.permissionMode = m.permissionMode;
      // A mode wider than the one chosen, or one this host does not know, never runs (#249). A
      // narrower one runs, and the card shows both (e.g. Full access that your settings turn off).
      const wide = this.modeTooWide(rec, live, m.permissionMode);
      if (wide) {
        this.endRun(rec.id, live, { status: "failed", reason: wide });
        return;
      }
      if (m.apiKeySource !== "none") {
        this.endRun(rec.id, live, {
          status: "failed",
          reason: `Stopped at once: Claude Code reported credential source "${m.apiKeySource}", not the claude.ai login (apiKeySource must be "none")`,
        });
        return;
      }
      // The models this login offers (#305), asked once per run, kept for the start dialogs.
      const ask = live.query?.supportedModels;
      if (ask && !live.askedModels) {
        live.askedModels = true;
        void ask().then(
          (raw) => this.keepModels(raw, `agent ${rec.id}'s Claude Code`),
          (e: unknown) => console.error(`[agents] ${rec.id}: the model list could not be read:`, (e as Error)?.message ?? e),
        );
      }
      // Its slash commands (#309), asked at each init: Claude Code starts a new one after /compact.
      this.askCommands(rec, live);
      // Its MCP servers (#313): as init lists them (most still connecting), then as it answers.
      const servers = mcpServers((m as { mcp_servers?: unknown }).mcp_servers);
      if (servers) this.keepMcp(rec, { at: new Date().toISOString(), from: "init", servers });
      this.askMcp(rec, live);
      if (rec.status === "starting") this.setStatus(rec, "working");
      else this.changed(rec);
      return;
    }
    if (m.type === "system" && m.subtype === "commands_changed") {
      const list = agentCommands((m as { commands?: unknown }).commands);
      live.commands = list ? { at: new Date().toISOString(), list } : { at: new Date().toISOString(), unread: "Claude Code's commands_changed message had no command list" };
      return;
    }
    // Claude Code compacted the conversation (#307, #309): by /compact or on its own.
    if (m.type === "system" && m.subtype === "compact_boundary") {
      rec.compactions = (rec.compactions ?? 0) + 1;
      rec.lastCompact = compaction((m as { compact_metadata?: unknown }).compact_metadata, new Date().toISOString());
      this.changed(rec);
      return;
    }
    // Claude Code says when its mode changes mid-session (system/status, sdk.d.ts SDKStatusMessage):
    // after a change from AnviDeck (#303, #306), or one the agent made itself. Held to the same
    // check as init, against the mode the agent has now.
    if (m.type === "system" && m.subtype === "status" && m.permissionMode !== undefined) {
      rec.permissionMode = m.permissionMode;
      if (live.modeAllowance !== undefined && m.permissionMode === rec.mode) live.modeAllowance = undefined;
      const wide = this.modeTooWide(rec, live, m.permissionMode);
      if (wide) this.endRun(rec.id, live, { status: "failed", reason: wide });
      else this.changed(rec);
      return;
    }
    if (m.type === "result") {
      live.sawResult = true;
      rec.costEstimateUsd = m.total_cost_usd;
      // The turn's tokens, and its context and the plan's usage as Claude Code measures them now,
      // asked before the prompt stream closes (#307): the process exits soon after.
      const tokens = turnTokens((m as { usage?: unknown }).usage, new Date().toISOString());
      if (tokens) rec.lastTurn = tokens;
      this.readUsage(rec, live);
      this.askMcp(rec, live);
      // The turn an interrupt cut short (#304): Claude Code ends it with an error result (seen:
      // error_during_execution, terminal_reason aborted_streaming) and its session stays open. The
      // run waits for your message instead of ending. A turn that finished before the interrupt
      // landed ends as usual.
      if (live.interrupting) {
        const at = live.interrupting;
        live.interrupting = undefined;
        if (m.subtype !== "success" || m.is_error || String((m as { terminal_reason?: unknown }).terminal_reason ?? "").startsWith("aborted")) {
          live.interrupted = at;
          live.turnOver = { status: "done", reason: "interrupted by you; its turn was cut short" };
          this.record(rec.id, "host", { event: "interrupted", requested: at, result: m.subtype, terminalReason: (m as { terminal_reason?: unknown }).terminal_reason });
          this.checkpointTurn(rec, live, "after-turn");
          rec.reason = undefined;
          this.setStatus(rec, "waiting");
          if (live.undelivered.size) this.waitForMessages(rec, live);
          return;
        }
        this.record(rec.id, "host", { event: "interrupt-too-late", requested: at, reason: "the turn had finished before the interrupt reached Claude Code" });
      }
      if (!live.sawInit) {
        live.turnOver = { status: "failed", reason: "Claude Code ended before it said which login it was using" };
      } else if (m.subtype === "success" && !m.is_error) {
        live.turnOver = { status: "done" };
      } else {
        const detail = m.subtype === "success" ? m.result : (m.errors ?? []).join("; ");
        live.turnOver = { status: "failed", reason: `Claude Code reported ${m.subtype}${detail ? `: ${String(detail).slice(0, 300)}` : ""}` };
      }
      this.checkpointTurn(rec, live, "after-turn", live.turnOver.status === "done");
      if (!this.maybeEndTurn(rec, live)) {
        if (live.undelivered.size) this.waitForMessages(rec, live);
        this.changed(rec);
      }
    }
  }

  /**
   * The turn's result is in and a message sent to the agent waits to run as its next turn. If
   * Claude Code neither takes it in nor turns it away within MESSAGE_WAIT_MS, it is recorded
   * as not delivered and the result applies (#124): the agent never stays working on it forever.
   */
  private waitForMessages(rec: AgentRecord, live: Live): void {
    if (live.messageWait) {
      clearTimeout(live.messageWait);
      live.timers.delete(live.messageWait);
    }
    const t = setTimeout(() => {
      live.timers.delete(t);
      live.messageWait = undefined;
      if (this.live.get(rec.id) !== live || live.ending || !live.turnOver || !live.undelivered.size) return;
      const s = Math.round(this.messageWaitMs / 1000);
      for (const u of live.undelivered) {
        this.record(rec.id, "host", { event: "message-not-delivered", messageId: u, reason: `Claude Code did not take it in within ${s} s after the agent's turn ended; resume the agent with it` });
      }
      live.undelivered.clear();
      if (!this.maybeEndTurn(rec, live)) this.changed(rec);
    }, this.messageWaitMs);
    t.unref?.();
    live.messageWait = t;
    live.timers.add(t);
  }

  /**
   * Learn a subagent's type and description (#267). True when something new was learnt. The
   * `task_started` message is the authority; a subagent's own message fills in only what is missing.
   */
  private noteSubagent(live: Live, m: SDKMessage): boolean {
    const o = m as unknown as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);
    let id: string | undefined;
    let got: { type?: string; description?: string };
    if (o.type === "system" && o.subtype === "task_started") {
      id = text(o.task_id);
      got = { type: text(o.subagent_type), description: text(o.description) };
    } else if (o.type === "assistant" || o.type === "user") {
      id = text(o.agent_id);
      got = { type: text(o.subagent_type), description: text(o.task_description) };
    } else return false;
    if (!id || (!got.type && !got.description)) return false;
    const had = live.subagents.get(id) ?? {};
    const next = o.type === "system" ? { type: got.type ?? had.type, description: got.description ?? had.description } : { type: had.type ?? got.type, description: had.description ?? got.description };
    if (next.type === had.type && next.description === had.description) return false;
    live.subagents.set(id, next);
    return true;
  }

  /**
   * The turn is over and nothing sent is still waiting: close the prompt stream so the process
   * exits (see header), and take the turn's status. True when it did.
   */
  private maybeEndTurn(rec: AgentRecord, live: Live, force = false): boolean {
    // Interrupted (#304): the session stays open for your next message, however long that takes.
    if (!live.turnOver || live.undelivered.size || !live.input.open || live.ending || live.interrupted) return false;
    // Background tasks still run (#312): the session stays open for them, within the limit.
    if (!force && runningTasks(live).length) {
      this.holdForTasks(rec, live);
      return true;
    }
    this.endHold(live);
    live.input.end();
    rec.status = live.turnOver.status;
    rec.reason = live.turnOver.reason;
    live.exitingSince = new Date().toISOString();
    // Claude Code exits within seconds; listed background tasks hold it open above (#312). Past the
    // grace it is ended anyway, so a finished agent never holds a run slot for long (#105).
    const t = setTimeout(() => {
      live.timers.delete(t);
      if (this.live.get(rec.id) !== live || !this.isExiting(live)) return;
      this.cutOff(rec.id, live, `Claude Code was still running ${Math.round(this.exitGraceMs / 1000)} s after the agent's result and its input had closed (no background task it listed was running); AnviDeck ended it so it no longer holds a run slot. The result stands`);
      this.changed(rec);
    }, this.exitGraceMs);
    t.unref?.();
    live.timers.add(t);
    this.changed(rec);
    return true;
  }

  /**
   * Keep what Claude Code says about its background tasks (#312). True when the message was a task
   * message (nothing else in it concerns the run). The live set is the authority on what runs;
   * task_started, task_progress, task_updated and task_notification add detail and how one ended.
   */
  private noteTask(rec: AgentRecord, live: Live, m: SDKMessage): boolean {
    const o = m as unknown as Record<string, unknown>;
    const now = new Date().toISOString();
    if (o.type === "assistant") {
      // A Bash call made in the background: its command names the task it starts.
      const content = (o.message as { content?: unknown } | undefined)?.content;
      if (Array.isArray(content)) {
        for (const b of content as Record<string, unknown>[]) {
          const inp = (b.input ?? {}) as Record<string, unknown>;
          if (b.type === "tool_use" && b.name === "Bash" && inp.run_in_background === true && typeof b.id === "string" && typeof inp.command === "string") {
            live.bashCommands.set(b.id, inp.command.slice(0, 300));
            if (live.bashCommands.size > 200) live.bashCommands.delete(live.bashCommands.keys().next().value!);
          }
        }
      }
      return false;
    }
    if (o.type !== "system" || typeof o.subtype !== "string") return false;
    const id = typeof o.task_id === "string" ? o.task_id : undefined;
    const ended = (t: AgentTask, status: string, summary?: string) => {
      t.running = false;
      if (!t.ended || t.ended.status === "ended" || status !== "ended") t.ended = { status, at: now, ...(summary ? { summary: summary.slice(0, 300) } : t.ended?.summary ? { summary: t.ended.summary } : {}) };
    };
    switch (o.subtype) {
      case "background_tasks_changed": {
        const set = liveTaskSet(o.tasks);
        if (!set) return true;
        const ids = new Set<string>();
        for (const x of set) {
          if (x.ambient) continue;
          ids.add(x.id);
          const t = live.tasks.get(x.id);
          if (t) {
            t.running = true;
            t.ended = undefined;
            if (x.description) t.description = x.description;
          } else live.tasks.set(x.id, { id: x.id, type: x.type, description: x.description, running: true, seenAt: now });
        }
        let gone = false;
        for (const t of live.tasks.values()) {
          if (t.running && !ids.has(t.id)) {
            ended(t, "ended");
            gone = true;
          }
        }
        this.pruneTasks(live);
        this.tasksMoved(rec, live);
        if (gone) this.scheduleOutputs(rec, live, true);
        return true;
      }
      case "task_started": {
        const t = id ? live.tasks.get(id) : undefined;
        const cmd = typeof o.tool_use_id === "string" ? live.bashCommands.get(o.tool_use_id) : undefined;
        if (t && cmd) t.command = cmd;
        else if (id && cmd && o.is_backgrounded === true) live.tasks.set(id, { id, type: String(o.task_type ?? "task"), description: String(o.description ?? ""), running: true, seenAt: now, command: cmd });
        if (t || cmd) this.changed(rec);
        this.scheduleOutputs(rec, live);
        // A subagent's task_started also names it (#267): noteSubagent has read it already.
        return true;
      }
      case "task_progress": {
        const t = id ? live.tasks.get(id) : undefined;
        if (t && typeof o.summary === "string" && o.summary.trim()) {
          t.progress = o.summary.slice(0, 200);
          this.changed(rec);
        }
        return true;
      }
      case "task_updated": {
        const t = id ? live.tasks.get(id) : undefined;
        const st = (o.patch as { status?: unknown } | undefined)?.status;
        if (t && typeof st === "string" && st !== "running" && st !== "pending" && st !== "paused") {
          ended(t, st);
          this.changed(rec);
          this.scheduleOutputs(rec, live, true);
        }
        return true;
      }
      case "task_notification": {
        const t = id ? live.tasks.get(id) : undefined;
        if (t) {
          ended(t, String(o.status ?? "ended"), typeof o.summary === "string" ? o.summary : undefined);
          this.changed(rec);
          this.scheduleOutputs(rec, live, true);
        }
        return true;
      }
      default:
        return false;
    }
  }

  /** Keep the last few ended tasks only. */
  private pruneTasks(live: Live): void {
    const done = [...live.tasks.values()].filter((t) => !t.running);
    for (const t of done.slice(0, Math.max(0, done.length - 5))) live.tasks.delete(t.id);
  }

  /** The live set changed: a held agent whose tasks have all ended gets a fresh window to report them. */
  private tasksMoved(rec: AgentRecord, live: Live): void {
    if (live.hold && runningTasks(live).length === 0) {
      this.record(rec.id, "host", { event: "tasks-ended-after-result" });
      live.hold.kept = undefined;
      this.armHold(rec, live);
    }
    this.changed(rec);
    this.scheduleOutputs(rec, live);
  }

  /** The shell and Monitor tasks whose output is due a read (#323): running ones, and ended ones not read since they ended. */
  private outputDue(live: Live): AgentTask[] {
    return [...live.tasks.values()].filter((t) => hasOutput(t.type) && (t.running || !live.outputFinal.has(t.id)));
  }

  /**
   * Read its tasks' output in TASK_OUTPUT_MS, unless a read is already due or nothing is (#323).
   * `now`: a task has just ended. Read at once: Claude Code then takes a turn to report it, and once
   * that turn closes the session's input it no longer answers.
   */
  private scheduleOutputs(rec: AgentRecord, live: Live, now = false): void {
    if (live.outputReading || this.live.get(rec.id) !== live || !this.outputDue(live).length) return;
    if (now) {
      if (live.outputTimer) {
        clearTimeout(live.outputTimer);
        live.timers.delete(live.outputTimer);
        live.outputTimer = undefined;
      }
      this.readOutputs(rec, live);
      return;
    }
    if (live.outputTimer) return;
    const t = setTimeout(() => {
      live.timers.delete(t);
      live.outputTimer = undefined;
      this.readOutputs(rec, live);
    }, this.taskOutputMs);
    t.unref?.();
    live.timers.add(t);
    live.outputTimer = t;
  }

  /**
   * Read the end of each due task's output (#323), as the terminal's /tasks view does, and keep its
   * last lines on the task. What cannot be read is said on the task, never left blank: no way to
   * ask in this SDK, a refusal, or no answer. Once the session's input has closed Claude Code no
   * longer answers, so the last read stands.
   */
  private readOutputs(rec: AgentRecord, live: Live): void {
    if (this.live.get(rec.id) !== live) return;
    const due = this.outputDue(live);
    if (!due.length) return;
    const at = new Date().toISOString();
    const read = live.query?.taskOutput;
    if (!read || !live.input.open) {
      let moved = false;
      for (const t of due) {
        if (!t.running) live.outputFinal.add(t.id);
        if (!read && !(t.output && "unread" in t.output)) {
          t.output = { at, unread: live.query ? "this Claude Code SDK offers no way to read a task's output" : "Claude Code has not started yet" };
          moved = true;
        } else if (read && !t.output) {
          // Never read before its session's input closed: say so. A read already shown stands.
          t.output = { at, unread: "the agent's session is closing, and Claude Code no longer answers" };
          moved = true;
        }
      }
      if (moved) this.changed(rec);
      return;
    }
    live.outputReading = true;
    const same = (a: TaskOutput | undefined, b: TaskOutput) => !!a && JSON.stringify({ ...a, at: "" }) === JSON.stringify({ ...b, at: "" });
    void Promise.all(
      due.map((t) => {
        const ended = !t.running;
        return withTimeout(read(t.id), 10_000, "Claude Code did not answer within 10 s")
          .then(
            (raw): TaskOutput => {
              const r = outputLines(raw);
              return r ? { at, ...r } : { at, unread: "Claude Code's answer held no output" };
            },
            (e): TaskOutput => ({ at, unread: String((e as Error)?.message ?? e).slice(0, 200) }),
          )
          .then((out) => {
            if (ended) live.outputFinal.add(t.id);
            const moved = !same(t.output, out);
            t.output = out;
            return moved;
          });
      }),
    ).then((moved) => {
      live.outputReading = false;
      if (this.live.get(rec.id) !== live) return;
      if (moved.some(Boolean)) this.changed(rec);
      this.scheduleOutputs(rec, live);
    });
  }

  /**
   * The turn is over and background tasks run (#312): the turn's status applies, the prompt stream
   * stays open, and AnviDeck ends Claude Code at the limit unless you keep it running.
   */
  private holdForTasks(rec: AgentRecord, live: Live): void {
    rec.status = live.turnOver!.status;
    rec.reason = live.turnOver!.reason;
    if (!live.hold) {
      live.hold = { since: new Date().toISOString() };
      this.record(rec.id, "host", { event: "held-for-tasks", tasks: runningTasks(live).map((t) => ({ id: t.id, description: t.description })) });
      this.armHold(rec, live);
    }
    this.changed(rec);
  }

  /** (Re)start the hold's limit from now. */
  private armHold(rec: AgentRecord, live: Live): void {
    const h = live.hold;
    if (!h) return;
    if (h.timer) {
      clearTimeout(h.timer);
      live.timers.delete(h.timer);
    }
    h.endsBy = new Date(Date.now() + this.exitGraceMs).toISOString();
    const t = setTimeout(() => {
      live.timers.delete(t);
      // Keep running clears this timer; a later arm (its tasks ended) starts a fresh one.
      if (this.live.get(rec.id) !== live || live.hold !== h || live.ending) return;
      const still = runningTasks(live);
      if (!this.maybeEndTurn(rec, live, true)) return;
      if (still.length) {
        const names = still.map((x) => x.command ?? (x.description || x.id)).join("; ");
        this.cutOff(rec.id, live, `Claude Code still ran ${still.length === 1 ? "a background task" : `${still.length} background tasks`} (${names}) ${Math.round(this.exitGraceMs / 1000)} s after the agent's result, and you did not keep it running; AnviDeck ended it with ${still.length === 1 ? "that task" : "them"} so it no longer holds a run slot. The result stands`);
        this.changed(rec);
      }
    }, this.exitGraceMs);
    t.unref?.();
    live.timers.add(t);
    h.timer = t;
  }

  private endHold(live: Live): void {
    if (live.hold?.timer) {
      clearTimeout(live.hold.timer);
      live.timers.delete(live.hold.timer);
    }
    live.hold = undefined;
  }

  /** Claude Code took a turn by itself to report a task that ended (#312): the agent works again. */
  private taskTurn(rec: AgentRecord, live: Live): void {
    this.endHold(live);
    live.turnOver = undefined;
    live.turnOpen = true;
    live.turnsStarted += 1;
    rec.status = live.pending.size ? "waiting" : "working";
    rec.reason = undefined;
    this.record(rec.id, "host", { event: "turn-started-by-claude-code", reason: "a background task ended and Claude Code reports it" });
    this.changed(rec);
  }

  /**
   * Keep a finished agent's Claude Code running past the limit while its background tasks run
   * (#312). It holds a run slot until its tasks end and Claude Code has reported them, or you stop it.
   */
  keepRunning(id: string): AgentView {
    const { rec, live } = this.running409(id, "keep it running");
    if (!live.hold) throw new HostError(409, "the agent is not held open for background tasks: there is nothing to keep running");
    if (live.hold.kept) return this.view(rec);
    if (live.hold.timer) {
      clearTimeout(live.hold.timer);
      live.timers.delete(live.hold.timer);
      live.hold.timer = undefined;
    }
    live.hold.kept = new Date().toISOString();
    live.hold.endsBy = undefined;
    this.record(id, "host", { event: "kept-running", tasks: runningTasks(live).map((t) => t.id) });
    this.changed(rec);
    return this.view(rec);
  }

  /** Stop one background task (#312), as in the terminal's /tasks. Claude Code reports how it ended. */
  async stopTask(id: string, taskId: string): Promise<AgentView> {
    const { rec, live } = this.running409(id, "stop one of its tasks");
    if (!live.input.open) throw new HostError(409, "the agent's session is closing, so it can no longer stop one task; its tasks end with it");
    const t = live.tasks.get(taskId);
    if (!t || !t.running) throw new HostError(409, `no background task ${taskId} is running in this agent's session`);
    const stop = live.query!.stopTask;
    if (!stop) throw new HostError(409, "this Claude Code cannot stop a single task; stop the agent instead");
    const at = new Date().toISOString();
    try {
      await withTimeout(stop(taskId), 15_000, "Claude Code did not answer within 15 s");
    } catch (e) {
      this.record(id, "host", { event: "task-stop-failed", taskId, reason: (e as Error)?.message ?? String(e) });
      throw new HostError(502, `Claude Code did not stop the task: ${(e as Error)?.message ?? e}`);
    }
    t.stopAsked = at;
    this.record(id, "host", { event: "task-stop-asked", taskId, ...(t.command ? { command: t.command } : {}) });
    this.changed(rec);
    return this.view(rec);
  }

  /** Keep an MCP reading unless a newer one is already kept (#313). */
  private keepMcp(rec: AgentRecord, r: McpReading): void {
    if (this.agents.get(rec.id) !== rec || (rec.mcp && rec.mcp.at > r.at)) return;
    rec.mcp = r;
    this.changed(rec);
  }

  /**
   * Ask the session for its MCP servers' state (#313), while its prompt stream is open (once it
   * closes, Claude Code does not answer). While some are still connecting it asks again, a few times.
   */
  private askMcp(rec: AgentRecord, live: Live): void {
    const ask = live.query?.mcpServerStatus;
    const at = new Date().toISOString();
    if (!ask) {
      if (live.query) this.keepMcp(rec, { at, unread: "this Claude Code does not offer mcpServerStatus" });
      return;
    }
    if (!live.input.open) return;
    void withTimeout(ask(), 15_000, "Claude Code did not answer within 15 s").then(
      (raw) => {
        const servers = mcpServers(raw);
        this.keepMcp(rec, servers ? { at, from: "status", servers } : { at, unread: "Claude Code's answer was not a server list" });
        if (servers?.some((x) => x.status === "pending") && live.mcpAsks < 6 && this.live.get(rec.id) === live) {
          live.mcpAsks += 1;
          const t = setTimeout(() => {
            live.timers.delete(t);
            if (this.live.get(rec.id) === live && !live.ending) this.askMcp(rec, live);
          }, 5_000);
          t.unref?.();
          live.timers.add(t);
        }
      },
      (e: unknown) => {
        // A run that closed meanwhile keeps what it had: that is not a failed read of the servers.
        if (this.live.get(rec.id) === live && live.input.open) this.keepMcp(rec, { at, unread: String((e as Error)?.message ?? e).slice(0, 300) });
      },
    );
  }

  /** Reconnect one of the agent's MCP servers (#313), as /mcp in the terminal; then read their state again. */
  async reconnectMcp(id: string, name: string): Promise<AgentView> {
    const { rec, live } = this.running409(id, "reconnect its MCP servers");
    if (!live.input.open) throw new HostError(409, "the agent's session is closing, so Claude Code no longer answers; resume it first");
    const r = rec.mcp;
    if (!r || "unread" in r || !r.servers.some((x) => x.name === name)) throw new HostError(404, `the agent's session has not reported an MCP server named ${JSON.stringify(name)}`);
    const go = live.query!.reconnectMcpServer;
    if (!go) throw new HostError(409, "this Claude Code cannot reconnect an MCP server");
    this.record(id, "host", { event: "mcp-reconnect-asked", server: name });
    try {
      await withTimeout(go(name), 30_000, "Claude Code did not answer within 30 s");
    } catch (e) {
      this.record(id, "host", { event: "mcp-reconnect-failed", server: name, reason: (e as Error)?.message ?? String(e) });
      live.mcpAsks = 0;
      this.askMcp(rec, live);
      throw new HostError(502, `Claude Code could not reconnect ${name}: ${(e as Error)?.message ?? e}`);
    }
    this.record(id, "host", { event: "mcp-reconnected", server: name });
    live.mcpAsks = 0;
    this.askMcp(rec, live);
    return this.view(rec);
  }

  /** Mark messages Claude Code reports as taken in (or turned away) by this frame. */
  private noteDelivery(rec: AgentRecord, live: Live, m: unknown): void {
    const { delivered, refused } = deliveryIn(m);
    let any = false;
    for (const u of delivered) {
      if (!live.undelivered.delete(u)) continue;
      any = true;
      const by = (m as { type?: string }).type === "command_lifecycle" ? "started" : String((m as { type?: string }).type);
      this.record(rec.id, "host", { event: "message-delivered", messageId: u, by });
      // A message that starts its own turn after the last result reopens the run.
      if (live.turnOver) {
        live.turnOpen = true;
        live.turnsStarted += 1;
      }
      live.turnOver = undefined;
      // A finished agent held open for its tasks (#312): your message starts its next turn.
      if (live.hold) {
        this.endHold(live);
        if (live.pending.size === 0) rec.status = "working";
        rec.reason = undefined;
      }
      // After an interrupt (#304) the message starts the next turn: the agent works again.
      if (live.interrupted) {
        live.interrupted = undefined;
        if (rec.status === "waiting" && live.pending.size === 0) rec.status = "working";
      }
    }
    for (const r of refused) {
      if (!live.undelivered.delete(r.uuid)) continue;
      any = true;
      this.record(rec.id, "host", { event: "message-not-delivered", messageId: r.uuid, reason: `Claude Code ${r.state} it before the agent read it` });
    }
    if (any && !this.maybeEndTurn(rec, live)) this.changed(rec);
  }

  private park(
    id: string,
    live: Live,
    toolName: string,
    input: Record<string, unknown>,
    opts: { signal: AbortSignal; decisionReason?: string; blockedPath?: string; toolUseID?: string; agentID?: string },
  ): Promise<PermissionResult> {
    if (live.ending) return Promise.resolve({ behavior: "deny", message: live.ending.reason, interrupt: true });
    return new Promise((resolve) => {
      const requestId = randomUUID();
      const p = {
        requestId,
        toolName,
        input,
        decisionReason: opts.decisionReason,
        blockedPath: opts.blockedPath,
        askedAt: new Date().toISOString(),
        ...(opts.toolUseID ? { toolUseId: opts.toolUseID } : {}),
        // A subagent's ask (#267): its id now; its name is looked up each time the card is drawn.
        ...(opts.agentID ? { subagent: { id: opts.agentID } } : {}),
        resolve,
      };
      live.pending.set(requestId, p);
      opts.signal.addEventListener("abort", () => {
        if (live.pending.delete(requestId)) {
          this.record(id, "host", { event: "permission-withdrawn", requestId, reason: "Claude Code cancelled the call" });
          resolve({ behavior: "deny", message: "request cancelled" });
          const rec = this.agents.get(id)!;
          if (live.pending.size === 0 && rec.status === "waiting") this.setStatus(rec, "working");
          else this.changed(rec);
        }
      });
      const sub = opts.agentID ? { id: opts.agentID, ...live.subagents.get(opts.agentID) } : undefined;
      this.record(id, "host", {
        event: "permission-asked", requestId, toolName, input, decisionReason: opts.decisionReason,
        ...(opts.toolUseID ? { toolUseId: opts.toolUseID } : {}),
        ...(sub ? { subagent: sub } : {}),
      });
      this.setStatus(this.agents.get(id)!, "waiting");
    });
  }

  /** The host ends a run itself (stop, wrong credential, shutdown). Status is set now, not when the process exits. */
  private endRun(id: string, live: Live, ending: { status: "stopped" | "failed"; reason: string }): void {
    if (live.ending) return;
    // After its result (server shutdown, say): the process is ended, the result stands (#114).
    if (live.exitingSince) {
      this.cutOff(id, live, `${ending.reason}; the result stands`);
      return;
    }
    live.ending = ending;
    this.withdrawAll(id, live, ending.reason);
    live.input.end();
    const rec = this.agents.get(id)!;
    rec.status = ending.status;
    rec.reason = ending.reason;
    this.record(id, "host", { event: ending.status, reason: ending.reason });
    this.changed(rec);
    live.abort.abort();
    try {
      live.close?.();
    } catch {
      /* already closed */
    }
  }

  private finish(rec: AgentRecord, live: Live, error: unknown): void {
    if (this.live.get(rec.id) !== live) return;
    this.live.delete(rec.id);
    for (const t of live.timers) clearTimeout(t);
    live.timers.clear();
    // A resume was waiting for this process to exit (#126): its run starts now, on the same
    // record; this run's result was recorded when it came.
    if (live.handoff) {
      const next = live.handoff;
      live.handoff = undefined;
      next();
      return;
    }
    delete rec.processAlive;
    this.withdrawAll(rec.id, live, "agent ended");
    live.input.end();
    const why = live.ending ? live.ending.reason : "the agent's run ended before it read the message";
    for (const u of live.undelivered) this.record(rec.id, "host", { event: "message-not-delivered", messageId: u, reason: why });
    live.undelivered.clear();
    if (live.ending) {
      rec.status = live.ending.status;
      rec.reason = live.ending.reason;
    } else if (live.turnOver) {
      // A result was reported: it stands, however the process then exits (#114). An error after
      // it is recorded, unless AnviDeck ended the process itself.
      if (error !== undefined && !live.cutOff) {
        const msg = error instanceof Error ? error.message : String(error);
        this.record(rec.id, "host", { event: "exited-with-error-after-result", reason: `Claude Code exited with an error after the agent's result; the result stands: ${msg}`.slice(0, 600) });
      }
      rec.status = live.turnOver.status;
      rec.reason = live.turnOver.reason;
    } else if (error !== undefined || !live.sawResult) {
      const msg = error instanceof Error ? error.message : error !== undefined ? String(error) : "Claude Code exited without a result";
      const detail = live.stderrTail.trim() ? `${msg} | ${live.stderrTail.trim().slice(-300)}` : msg;
      rec.status = "failed";
      rec.reason = live.sawInit
        ? `Claude Code stopped with an error: ${detail}`
        : explainStartFailure(live.claude, this.resolve(), detail);
      this.record(rec.id, "host", { event: "failed", reason: rec.reason });
    }
    // A run that ended while still "starting"/"working"/"waiting" must not stay live-looking.
    if (LIVE_STATUSES.has(rec.status)) {
      rec.status = "failed";
      rec.reason = rec.reason ?? "Claude Code exited without a result";
    }
    // A run that ended mid-turn (stopped, failed) still gets the turn's checkpoint, if Claude Code
    // ever started on it: before init the agent has done nothing in the folder.
    if (live.sawInit) this.checkpointTurn(rec, live, "run-ended");
    this.changed(rec);
  }

  /** The run is ending: every request still parked is withdrawn (denied, never allowed) and recorded. */
  private withdrawAll(id: string, live: Live, reason: string): void {
    for (const p of live.pending.values()) {
      this.record(id, "host", { event: "permission-withdrawn", requestId: p.requestId, reason });
      p.resolve({ behavior: "deny", message: reason, interrupt: true });
    }
    live.pending.clear();
  }

  private setStatus(rec: AgentRecord, s: AgentStatus): void {
    rec.status = s;
    this.changed(rec);
  }

  private changed(rec: AgentRecord): void {
    rec.updatedAt = new Date().toISOString();
    this.settle(rec, this.persist(rec));
  }

  /**
   * After a write: tell the pages. A record another server has claimed since is no longer this
   * host's (its run here has ended): it is dropped from memory and the pages get the file's version.
   */
  private settle(rec: AgentRecord, kept: boolean): void {
    if (!kept && !this.live.has(rec.id)) {
      this.agents.delete(rec.id);
      try {
        this.emitFn({ type: "agent", data: this.get(rec.id) });
      } catch {
        /* the file cannot be read now; the next list says so */
      }
      return;
    }
    this.emitFn({ type: "agent", data: this.view(rec) });
  }

  /**
   * Write this one record over its own entry, only while this host still owns it on disk: a
   * server that has claimed the agent since (resumed it) keeps its claim, and a late write from
   * here (a process exiting after its turn) never puts back a stale owner and status (#104).
   * Every other record stays as it is on disk. False when another server owns it now.
   * A write that finds the registry locked is retried after RETRY_MS, never dropped.
   */
  private persist(rec: AgentRecord): boolean {
    try {
      const kept = this.registry.update((agents) => {
        const i = agents.findIndex((a) => a.id === rec.id);
        const there = i >= 0 ? agents[i] : undefined;
        if (there?.owner && there.owner.instance !== this.owner.instance) return { out: false };
        const next = [...agents];
        if (i >= 0) next[i] = rec;
        else next.push(rec);
        return { agents: next, out: true };
      }, PERSIST_WAIT_MS);
      this.unsaved.delete(rec.id);
      return kept;
    } catch (e) {
      console.error(`[agents] could not write the registry: ${(e as Error).message}`);
      if (e instanceof RegistryLockedError) {
        this.unsaved.add(rec.id);
        this.scheduleRetry();
      }
      return true;
    }
  }

  /** The AnviDeck agent whose Claude Code session this is, if any, on any server (#311). */
  private agentOfSession(sid: string): string | undefined {
    let all: AgentRecord[];
    try {
      all = this.registry.load();
    } catch (e) {
      throw new HostError(503, `the agent registry could not be read, so whether this session is an agent's is not known: ${(e as Error).message}`);
    }
    return all.find((a) => a.sessionId === sid)?.id;
  }

  /**
   * One look at Claude Code's live sessions for the agents this host runs (#327): a process on an
   * agent's session that this server did not start (a terminal's `claude --resume`, or another
   * program's) is put on its card, and its arrival and end are recorded in the agent's transcript.
   * The agent's own Claude Code registers there too, under the same session: it is told apart by
   * its parent, this server. A process whose parent cannot be read is counted as another's, so a
   * look that cannot tell warns rather than stays quiet. Runs on the watch timer.
   */
  checkSessions(): void {
    const runs = [...this.live.entries()].filter(([id]) => this.agents.get(id)?.sessionId);
    if (!runs.length) {
      this.ownPids.clear();
      return;
    }
    const at = new Date().toISOString();
    let found: SessionShared | undefined;
    let sessions: LiveSession[] = [];
    try {
      const r = (this.adoptDeps.liveSessions ?? (() => readLiveSessionsReport({ branches: false })))();
      if (r.report.status === "unreadable" || r.report.status === "partial") found = { at, unread: `Claude Code's live sessions could not all be read (${r.report.errors.join("; ")})` };
      else sessions = r.sessions;
    } catch (e) {
      found = { at, unread: `Claude Code's live sessions could not be read (${(e as Error).message})` };
    }
    const seen = new Set(sessions.map((t) => t.pid));
    for (const pid of this.ownPids) if (!seen.has(pid)) this.ownPids.delete(pid);
    for (const [id, live] of runs) {
      const rec = this.agents.get(id)!;
      let next: SessionShared | undefined = found;
      if (!next) {
        const others = sessions
          .filter((t) => t.sessionId === rec.sessionId && !this.isOwnProcess(t.pid))
          .map((t) => ({ pid: t.pid, status: t.status, since: t.startedAt ? new Date(t.startedAt).toISOString() : at }))
          .sort((a, b) => a.pid - b.pid);
        next = others.length ? { at, others } : undefined;
      }
      // The transcript records arrivals and ends only from looks that could read: one that could not
      // claims no process ended, and the next good look compares with the last good one.
      if (!next || "others" in next) {
        const now = new Set(next ? next.others.map((o) => o.pid) : []);
        for (const o of next?.others ?? []) if (!live.sharedPids?.has(o.pid)) this.record(id, "host", { event: "session-shared", pid: o.pid, status: o.status, sessionId: rec.sessionId });
        for (const pid of live.sharedPids ?? []) if (!now.has(pid)) this.record(id, "host", { event: "session-shared-ended", pid, sessionId: rec.sessionId });
        live.sharedPids = now;
      }
      const key = (v: SessionShared | undefined) => (!v ? "" : "unread" in v ? `?${v.unread}` : v.others.map((o) => `${o.pid}:${o.status}`).join(","));
      const changedNow = key(live.shared) !== key(next);
      live.shared = next;
      if (changedNow) this.emitFn({ type: "agent", data: this.view(rec) });
    }
  }

  /** Is `pid` a process this server started (an agent's own Claude Code)? */
  private isOwnProcess(pid: number): boolean {
    if (this.ownPids.has(pid)) return true;
    if (this.parentPid(pid) !== process.pid) return false;
    this.ownPids.add(pid);
    return true;
  }

  /** 409 while a terminal runs `sid`; 503 when that cannot be known (#311). */
  private refuseLiveInTerminal(sid: string, doing: string, skip?: (pid: number) => boolean): void {
    const live = liveSession(sid, this.adoptDeps.liveSessions, skip);
    if (live && "unknown" in live) throw new HostError(503, `${live.unknown}, so whether a terminal runs this session is not known; did not ${doing}`);
    if (live) throw new HostError(409, `its session is running in a terminal now (pid ${live.pid}, ${live.status}); two processes must never run one session, so AnviDeck did not ${doing}. End it there first`, { live });
  }

  /** What Resume here and Fork here would do with a terminal session (#311). Reads only. */
  adoptPlan(sessionId: unknown): AdoptPlan {
    try {
      return planAdopt(sessionId, (sid) => this.agentOfSession(sid), this.adoptDeps);
    } catch (e) {
      if (e instanceof AdoptRefusal) throw new HostError(e.status, e.message);
      throw e;
    }
  }

  /**
   * Carry on a terminal session as an AnviDeck agent (#311): `how` "resume" continues it (refused
   * while a terminal runs it), "fork" starts a new session from it. In the session's own folder, in
   * the mode chosen here (capped as on a start), with a message (else "Continue.") and images.
   */
  adopt(req: { sessionId: unknown; how: unknown; prompt?: unknown; mode?: unknown; confirm?: unknown; githubAccess?: unknown; model?: unknown; effort?: unknown; extraDirs?: unknown; images?: unknown }): AgentView {
    if (req.how !== "resume" && req.how !== "fork") throw new HostError(400, 'how must be "resume" or "fork"');
    const how = req.how;
    // Asked again now, not trusted from the plan the page showed: the terminal may have started it since.
    const plan = this.adoptPlan(req.sessionId);
    const verdict = plan[how];
    if (!verdict.ok) throw new HostError(plan.live && "unknown" in plan.live && how === "resume" ? 503 : 409, `${how === "resume" ? "Resume here" : "Fork here"} was refused: ${verdict.why}`, { plan });
    const cwd = plan.cwd;
    const typed = typeof req.prompt === "string" ? req.prompt.trim() : "";
    const images = this.takeImages(req.images, typed);
    const prompt = typed || (images.length ? "" : "Continue.");
    const mode = this.checkStartMode(req.mode, req.confirm, req.githubAccess);
    const run = this.checkRunOptions(req, cwd);
    this.refuseHeld(null, [cwd, ...(run.extraDirs ?? [])]);
    const github = this.requireGithubAccess();
    const claude = this.requireClaude();
    const now = new Date().toISOString();
    const rec: AgentRecord = {
      id: `a${Date.now().toString(36)}${randomUUID().slice(0, 6)}`,
      owner: this.owner,
      cwd,
      prompt,
      mode,
      from: { sessionId: plan.sessionId, how, transcript: plan.transcript, at: now },
      // Resumed, it is that session from the start (so it can be resumed again even if Claude Code
      // never says so); forked, Claude Code names the new session at init.
      ...(how === "resume" ? { sessionId: plan.sessionId } : {}),
      ...(run.model ? { requestedModel: run.model } : {}),
      ...(run.effort ? { effort: run.effort } : {}),
      ...(run.extraDirs ? { extraDirs: run.extraDirs } : {}),
      status: "starting",
      createdAt: now,
      updatedAt: now,
      runs: 0,
      messageCount: 0,
    };
    this.keepImages(rec.id, images);
    this.claim("started", (agents) => {
      // Under the lock: another server may have carried the same session on a moment ago.
      const dup = how === "resume" ? agents.find((a) => a.sessionId === plan.sessionId) : undefined;
      if (dup) throw new HostError(409, `Resume here was refused: AnviDeck agent ${dup.id} already runs this session`);
      this.checkCap(agents);
      return { agents: [...agents, { ...rec }], out: undefined };
    });
    this.agents.set(rec.id, rec);
    this.seq.set(rec.id, 0);
    this.launch(rec, prompt, claude, plan.sessionId, github, images, how === "fork");
    return this.view(rec);
  }

  /**
   * A request's images (#308), checked (shared/agent-images.ts): 400 with why, never sent in part.
   * A slash command goes to Claude Code as a command only when it is the message's whole text, so
   * one with images is refused rather than sent as plain words.
   */
  private takeImages(raw: unknown, text: string): CheckedImage[] {
    const images = checkImages(raw);
    if ("error" in images) throw new HostError(400, `the images were not sent: ${images.error}`);
    if (images.length && text.startsWith("/")) throw new HostError(400, "a slash command carries no images: send the command alone, then the images in a message");
    return images;
  }

  /** Keep a request's images in AnviDeck's folder before they are sent; 503 if they cannot be kept. */
  private keepImages(id: string, images: CheckedImage[]): void {
    try {
      this.images.save(id, images);
    } catch (e) {
      throw new HostError(503, `the images could not be kept in AnviDeck's folder (${(e as Error).message}), so nothing was sent`);
    }
  }

  private record(id: string, from: "sdk" | "host", message: unknown): TranscriptLine {
    const seq = (this.seq.get(id) ?? 0) + 1;
    this.seq.set(id, seq);
    const rec = this.agents.get(id);
    if (rec) rec.messageCount = seq;
    const line: TranscriptLine = { seq, at: new Date().toISOString(), from, message };
    try {
      this.registry.append(id, line);
    } catch (e) {
      console.error(`[agents] could not write transcript for ${id}: ${(e as Error).message}`);
    }
    this.emitFn({ type: "agent-message", data: { id, line } });
    return line;
  }
}

/** A user message's content: its images first, as the vision docs advise, then its text (#308). */
function userContent(text: string, images: CheckedImage[]): string | Exclude<SDKUserMessage["message"]["content"], string> {
  if (!images.length) return text;
  return [...imageBlocks(images), ...(text ? [{ type: "text" as const, text }] : [])];
}

/** The background tasks still running in a run, ambient ones left out (#312). */
/** The parent of `pid`, from `ps`; undefined when it cannot be read (the process has ended). */
export function parentPidOf(pid: number): number | undefined {
  const r = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
  const n = Number.parseInt((r.stdout ?? "").trim(), 10);
  return r.status === 0 && Number.isFinite(n) ? n : undefined;
}

function runningTasks(live: Live): AgentTask[] {
  return [...live.tasks.values()].filter((t) => t.running);
}

/** The tasks a view shows (#312): running ones, then the last that ended; none, nothing. */
function shownTasksOf(live: Live): { tasks?: AgentTask[] } {
  if (!live.tasks.size) return {};
  const all = [...live.tasks.values()];
  return { tasks: [...all.filter((t) => t.running), ...all.filter((t) => !t.running)].map((t) => ({ ...t })) };
}

function withTimeout<T>(p: Promise<T>, ms: number, why: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, no) => {
    timer = setTimeout(() => no(new Error(why)), ms);
    timer.unref?.();
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}
