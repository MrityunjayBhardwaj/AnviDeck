import { Hono } from "hono";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { AgentHost, HostError, type HostEvent, type QueryFn } from "../agents/host";
import { loginOnlyEnv, readLogin, resolveClaude, type LoginStatus } from "../agents/login";
import { AUDIT_KEY, sameOriginWrites } from "../guard";
import { answersLine } from "../../shared/permission-requests";
import { replayFromEnv } from "../agents/replay";
import { FromIssue } from "../agents/from-issue";
import { NotesAgent } from "../agents/notes-agent";
import { PushPr } from "../agents/push-pr";
import { AgentTurns } from "../agents/turns";
import { NotesWorktrees } from "../agents/notes-worktree";
import { NotesCommits } from "../agents/notes-commits";
import { CheckpointStore } from "../agents/checkpoints";
import { AgentRegistry } from "../agents/registry";
import { modesOffered } from "../../shared/agent-modes";
import { writeGithubAccess } from "../agents/github-access";
import { readNotify, writeNotify } from "../notify";
import { isNotifyKind, NOTIFY_INFO, NOTIFY_KINDS, notifyKnownProblem, type NotifySettings } from "../../shared/notifications";
import { newestPlanUsage } from "../../shared/agent-usage";
import { GITHUB_ACCESS, githubAccessInfo, isGithubAccess, unavailable } from "../../shared/github-access";

// The write guard (writes only from the desktop app's channel, #241) and the action log are installed
// on the whole app (installGuard in server/guard.ts), so every /api write route is covered.
// This router keeps the origin check so it is never open when mounted on its own.
export { sameOriginWrites };

/** The /api/agents routes over one host. Exported as a factory so tests drive a fake query(). */
/** The action log's line for a request's images (#308): how many and how large, never their bytes. */
function imageAudit(d: Record<string, string>, b: Record<string, unknown>): void {
  if (!Array.isArray(b.images) || !b.images.length) return;
  const sizes = b.images.map((i) => {
    const o = (i ?? {}) as Record<string, unknown>;
    const kb = typeof o.data === "string" ? ((o.data.length * 3) / 4 / 1000).toFixed(1) : "?";
    return `${String(o.mediaType ?? "?").replace("image/", "")} ${kb} kB`;
  });
  d.images = `${b.images.length}: ${sizes.join(", ")}`;
}

export function agentRoutes(
  host: AgentHost,
  login: () => Promise<LoginStatus>,
  fromIssue: FromIssue = new FromIssue(host),
  pushPr: PushPr = new PushPr(host),
  turns: AgentTurns = new AgentTurns(host),
  notesAgent: NotesAgent = new NotesAgent(host),
  notesWorktrees: NotesWorktrees = new NotesWorktrees(host, (a) => turns.busy(a)),
  notesCommits: NotesCommits = new NotesCommits(host),
): Hono {
  const r = new Hono();
  r.use("/*", sameOriginWrites);

  r.onError((e, c) => {
    if (e instanceof HostError) return c.json({ ...e.detail, error: e.message }, e.status);
    console.error("[agents]", e);
    return c.json({ error: (e as Error).message }, 500);
  });

  r.get("/", async (c) => {
    const claude = resolveClaude();
    const snap = host.snapshot();
    return c.json({
      claude,
      login: await login(),
      cap: host.cap,
      // The permission modes a start may ask for on this machine, each saying if the cap allows it (#249).
      modes: { cap: host.modeCap.cap, from: host.modeCap.from, ...(host.modeCap.invalid ? { invalid: host.modeCap.invalid } : {}), offered: modesOffered(host.modeCap) },
      // Agent GitHub access (#147): the setting, and each choice with why it cannot be picked yet.
      githubAccess: { setting: host.githubAccess(), options: GITHUB_ACCESS.map((g) => ({ ...g, unavailable: unavailable(g.access) })) },
      notifications: { setting: readNotify(host.registry.dir), kinds: NOTIFY_KINDS.map((k) => ({ kind: k, ...NOTIFY_INFO[k] })), knownProblem: notifyKnownProblem(process.platform) },
      // The models Claude Code offers on this login, as last read (#305); null: never read yet.
      models: host.models(),
      // The plan's usage windows (#307), the newest any agent's session read; null: none read yet.
      planUsage: newestPlanUsage(snap.agents),
      running: host.running,
      registry: host.registry.dir,
      // This server, as its agents name it; an agent with runsElsewhere is another server's (#104).
      server: { pid: host.owner.pid, port: host.owner.port },
      ...(snap.unread ? { registryUnread: snap.unread } : {}),
      agents: snap.agents,
    });
  });

  // The slash commands a running agent's session offers (#309), read from it live.
  r.get("/:id/commands", (c) => c.json(host.commands(c.req.param("id"))));

  r.get("/:id", (c) => {
    const id = c.req.param("id");
    const agent = host.get(id);
    const { lines, unreadable } = host.transcript(id);
    return c.json({ agent, transcript: lines, unreadableLines: unreadable });
  });

  const body = async (c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> => {
    try {
      const b = await c.req.json();
      return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
    } catch {
      throw new HostError(400, "body must be JSON");
    }
  };

  // Change Agent GitHub access (#147): { access }. Applies from the next start or resume; agents
  // already running keep the environment they started with. A write: only from the desktop app.
  r.post("/settings/github-access", async (c) => {
    const b = await body(c);
    if (!isGithubAccess(b.access)) throw new HostError(400, "access must be one of your-login, none, bot");
    const why = unavailable(b.access);
    if (why) throw new HostError(409, `${githubAccessInfo(b.access).label} is ${why}`);
    try {
      writeGithubAccess(host.registry.dir, b.access);
    } catch (e) {
      throw new HostError(503, (e as Error).message);
    }
    return c.json({ setting: host.githubAccess(), running: host.running });
  });

  // Desktop notifications (#314): { permission?, question?, ended? }, each true or false; a kind
  // left out keeps what it was. A write: only from the desktop app.
  r.post("/settings/notifications", async (c) => {
    const b = await body(c);
    const keys = Object.keys(b);
    if (!keys.length) throw new HostError(400, `say which to change: ${NOTIFY_KINDS.join(", ")}`);
    for (const k of keys) {
      if (!isNotifyKind(k)) throw new HostError(400, `${k} is not one of ${NOTIFY_KINDS.join(", ")}`);
      if (typeof b[k] !== "boolean") throw new HostError(400, `${k} must be true or false`);
    }
    const now = readNotify(host.registry.dir);
    if (now.status !== "ok") throw new HostError(503, `the notification setting could not be read (${now.file}: ${now.reason}); fix or move the file first`);
    const next: NotifySettings = { ...now.settings };
    for (const k of NOTIFY_KINDS) if (typeof b[k] === "boolean") next[k] = b[k] as boolean;
    try {
      writeNotify(host.registry.dir, next);
    } catch (e) {
      throw new HostError(503, (e as Error).message);
    }
    const line = (o: NotifySettings) => NOTIFY_KINDS.map((k) => `${k} ${o[k] ? "on" : "off"}`).join(", ");
    (c.set as (k: string, v: unknown) => void)(AUDIT_KEY, { from: line(now.settings), to: line(next) });
    return c.json({ setting: readNotify(host.registry.dir) });
  });

  // How an agent was asked to run (#305), for the action log: the model, effort and extra folders.
  const runAudit = (c: { set: unknown }, b: Record<string, unknown>) => {
    const d: Record<string, string> = {};
    if (typeof b.model === "string" && b.model) d.model = b.model;
    if (typeof b.effort === "string" && b.effort) d.effort = b.effort;
    if (Array.isArray(b.extraDirs) && b.extraDirs.length) d.extraDirs = b.extraDirs.map(String).join(", ");
    imageAudit(d, b);
    if (Object.keys(d).length) (c.set as (k: string, v: unknown) => void)(AUDIT_KEY, d);
  };

  r.post("/", async (c) => {
    const b = await body(c);
    runAudit(c, b);
    return c.json(host.start({ cwd: b.cwd, prompt: b.prompt, issue: b.issue, mode: b.mode, confirm: b.confirm, githubAccess: b.githubAccess, model: b.model, effort: b.effort, extraDirs: b.extraDirs, images: b.images }), 201);
  });
  // Read models (#305): Claude Code started in { cwd } without a prompt says which models this
  // login offers; kept for the dialogs. A write (it starts Claude Code): only from the desktop app.
  r.post("/models/read", async (c) => c.json(await host.lookupModels((await body(c)).cwd)));
  // Start an agent from an issue, in its own worktree (#78). The GET says what it would do, or
  // why it would refuse, without making anything; the POST does it.
  r.get("/from-issue/plan", async (c) => c.json(await fromIssue.plan(c.req.query())));
  // A Notes agent (Re-check a batch, Promote; #184): the GET says where it would work (its own
  // worktree with .anvi linked, or the project's folder and why) without making anything; the
  // POST starts it there, only where the panel showed.
  r.get("/notes/plan", async (c) => c.json(await notesAgent.plan(c.req.query())));
  r.post("/notes", async (c) => {
    const b = await body(c);
    runAudit(c, b);
    const d = (c.get as (k: string) => unknown)(AUDIT_KEY) as Record<string, string> | undefined;
    (c.set as (k: string, v: unknown) => void)(AUDIT_KEY, { ...d, kind: String(b.kind ?? ""), cwd: String((b.where as { cwd?: unknown } | undefined)?.cwd ?? "") });
    return c.json(await notesAgent.start(b), 201);
  });
  // A finished Notes agent's worktree (#354): the GET says what Remove would do, or why not; the
  // POST removes it with `git worktree remove` (never --force), only the folder the card showed.
  r.get("/:id/notes-worktree", async (c) => c.json(await notesWorktrees.plan(c.req.param("id"))));
  // What was committed, in the repositories a Notes agent could commit into, since it started (#359). Reads only.
  r.get("/:id/notes-commits", async (c) => c.json(await notesCommits.since(c.req.param("id"))));
  r.post("/:id/notes-worktree/remove", async (c) => c.json(await notesWorktrees.remove(c.req.param("id"), await body(c))));
  // Carry on a terminal session as an agent (#311): the GET says what Resume here and Fork here
  // would do, or why each is refused, without starting anything; the POST does one of them.
  r.get("/adopt/plan", (c) => c.json(host.adoptPlan(c.req.query("session"))));
  r.post("/adopt", async (c) => {
    const b = await body(c);
    runAudit(c, b);
    const d: Record<string, string> = { session: String(b.sessionId ?? ""), how: String(b.how ?? "") };
    (c.set as (k: string, v: unknown) => void)(AUDIT_KEY, { ...((c.get as (k: string) => unknown)(AUDIT_KEY) as Record<string, string> | undefined), ...d });
    return c.json(host.adopt({ sessionId: b.sessionId, how: b.how, prompt: b.prompt, mode: b.mode, confirm: b.confirm, githubAccess: b.githubAccess, model: b.model, effort: b.effort, extraDirs: b.extraDirs, images: b.images }), 201);
  });
  // Push and open the PR for an agent (#268): what pressing would do (a read), then the write,
  // which pushes only the branch and commit the card showed.
  r.get("/:id/push-pr", async (c) => c.json(await pushPr.plan(c.req.param("id"))));
  r.post("/:id/push-pr", async (c) => c.json(await pushPr.push(c.req.param("id"), await body(c)), 201));
  r.post("/from-issue", async (c) => {
    const b = await body(c);
    runAudit(c, b);
    return c.json(await fromIssue.start(b), 201);
  });
  r.post("/:id/stop", (c) => c.json(host.stop(c.req.param("id"))));
  r.post("/:id/resume", async (c) => {
    const b = await body(c);
    runAudit(c, b);
    return c.json(host.resume(c.req.param("id"), b.prompt, { model: b.model, effort: b.effort, extraDirs: b.extraDirs, images: b.images }));
  });
  // Talk to a running agent (#79): { text } or { comment: { file, line, lineText, text } }.
  // 202: queued, its delivery follows in the transcript. 409 { resumable }: not running.
  r.post("/:id/message", async (c) => {
    const b = await body(c);
    const d: Record<string, string> = {};
    imageAudit(d, b);
    // A body with images is too large for the log's preview: its text goes in the detail, cut short.
    if (d.images && typeof b.text === "string") d.text = b.text.length > 80 ? `${b.text.slice(0, 80)}… (${b.text.length} chars)` : b.text;
    if (Object.keys(d).length) (c.set as (k: string, v: unknown) => void)(AUDIT_KEY, d);
    return c.json(host.message(c.req.param("id"), b), 202);
  });
  // An image the agent was sent (#308), from AnviDeck's own folder: for its thumbnail in the log.
  r.get("/:id/images/:imageId", (c) => {
    let img: ReturnType<typeof host.images.read> = null;
    try {
      img = host.images.read(c.req.param("id"), c.req.param("imageId"));
    } catch {
      img = null;
    }
    if (!img) {
      // Cleared by hand or with its folder (#325): the log says removed, not unreadable.
      let gone: ReturnType<typeof host.images.cleared> = null;
      try {
        gone = host.images.cleared(c.req.param("id"), c.req.param("imageId"));
      } catch {
        gone = null;
      }
      if (gone) return c.json({ error: `removed ${gone.at}: ${gone.reason}`, removed: gone }, 410);
      return c.json({ error: "no such image for this agent" }, 404);
    }
    // Never kept by the browser (#325): a cleared image must not live on in its cache, and a
    // screenshot can show a secret. The page reads each once and keeps it while it is open.
    return new Response(Buffer.from(img.bytes), { headers: { "content-type": img.mediaType, "x-content-type-options": "nosniff", "cache-control": "no-store" } });
  });
  // Answer a parked permission request (#77): { decision: "allow" } or { decision: "deny", message? }.
  // 200 with the agent; 409 when the request is no longer waiting (answered, or withdrawn).
  // Also { decision: "answer", answers } for the agent's question (#302) and { decision:
  // "approve-plan", mode } for its plan (#303). The answers and the mode go into the action log.
  r.post("/:id/permissions/:requestId", async (c) => {
    const b = await body(c);
    const audit: Record<string, string> = { decision: String(b.decision) };
    if (b.decision === "answer" && b.answers && typeof b.answers === "object") audit.answers = answersLine(b.answers as Record<string, string>);
    if (b.decision === "approve-plan") audit.mode = String(b.mode);
    (c.set as (k: string, v: unknown) => void)(AUDIT_KEY, audit);
    return c.json(host.answer(c.req.param("id"), c.req.param("requestId"), b));
  });
  // Move a running agent to another permission mode (#306): { mode }. The cap and Full access are
  // checked by the server (checkModeChange); the mode it left is in the action log.
  r.post("/:id/mode", async (c) => {
    const b = await body(c);
    const id = c.req.param("id");
    const before = host.get(id).mode ?? "default";
    (c.set as (k: string, v: unknown) => void)(AUDIT_KEY, { from: before, to: String(b.mode) });
    return c.json(host.setMode(id, b));
  });
  // Interrupt (#304): the agent's turn is cut short, its session stays open for your next message.
  r.post("/:id/interrupt", (c) => c.json(host.interrupt(c.req.param("id"))));
  // Its background tasks (#312): stop one, or keep a finished agent's Claude Code running for them.
  r.post("/:id/tasks/keep", (c) => c.json(host.keepRunning(c.req.param("id"))));
  r.post("/:id/tasks/:taskId/stop", async (c) => c.json(await host.stopTask(c.req.param("id"), c.req.param("taskId"))));
  // Reconnect one of its MCP servers (#313).
  r.post("/:id/mcp/:name/reconnect", async (c) => c.json(await host.reconnectMcp(c.req.param("id"), c.req.param("name"))));
  // Change a running agent's model (#305): { model }, one Claude Code offers ("" for its default).
  r.post("/:id/model", async (c) => {
    const b = await body(c);
    const id = c.req.param("id");
    (c.set as (k: string, v: unknown) => void)(AUDIT_KEY, { from: host.get(id).requestedModel ?? "default", to: typeof b.model === "string" && b.model ? b.model : "default" });
    return c.json(host.setModel(id, b));
  });
  // Checkpoints per turn (#248): what each turn changed; Undo's preview (GET) and press (POST,
  // { current }); Clear. The GETs write nothing to the agent's folder or the record.
  r.get("/:id/checkpoints", (c) => c.json(turns.list(c.req.param("id"))));
  r.get("/:id/checkpoints/:n/undo", async (c) => c.json(await turns.plan(c.req.param("id"), c.req.param("n"))));
  r.post("/:id/checkpoints/:n/undo", async (c) => c.json(await turns.undo(c.req.param("id"), c.req.param("n"), await body(c))));
  r.post("/:id/checkpoints/clear", async (c) => c.json(await turns.clear(c.req.param("id"))));
  r.post("/:id/checkpoints/:n/rewind", async (c) => c.json(await turns.rewind(c.req.param("id"), c.req.param("n"), await body(c))));
  r.post("/:id/rewind/cancel", (c) => c.json(turns.cancelRewind(c.req.param("id"))));

  return r;
}

/** The single host this server runs, its routes, and a minimal page to watch it (until #82). */
export function createAgentHost(
  broadcast: (msg: string) => void,
  makeHost: () => AgentHost = () => {
    // The desktop checks (#242) play recorded runs instead of Claude Code; said loudly.
    const replay = replayFromEnv();
    if (replay) console.error(`[agents] REPLAY MODE: agents play recordings (${replay.names.join(", ")}), not Claude Code`);
    const registry = new AgentRegistry();
    return new AgentHost({
      registry,
      query: replay?.query ?? (query as unknown as QueryFn),
      emit: (e: HostEvent) => broadcast(JSON.stringify(e)),
      // Checkpoints per turn (#248), in AnviDeck's own folder beside the registry.
      checkpoints: new CheckpointStore(registry.dir),
    });
  },
) {
  let host: AgentHost;
  try {
    host = makeHost();
  } catch (e) {
    // A registry that cannot be read turns the agent host off, not the whole server: every
    // other screen stays up. Nothing is written, so the damaged file is left as it was.
    const reason = `the agent host is off: its registry could not be read (${(e as Error).message}). AnviDeck has not changed it; fix or move the file and restart.`;
    console.error("[agents]", reason);
    const api = new Hono();
    api.all("/*", (c) => c.json({ error: reason }, 503));
    // The page router is mounted at "/": answer only the agent-host paths, never the rest.
    const page = new Hono();
    page.get("/agent-host", (c) => c.text(reason, 503));
    page.get("/agent-host.js", (c) => c.text(reason, 503));
    return { host: null, api, page, stopAll: (_why: string) => {}, listeningOn: (_port: number) => {} };
  }
  // `claude auth status` takes ~1s; read it once a minute at most.
  let cached: { at: number; value: Promise<LoginStatus> } | null = null;
  const login = () => {
    if (!cached || Date.now() - cached.at > 60_000) {
      cached = { at: Date.now(), value: readLogin(resolveClaude(), loginOnlyEnv().env) };
    }
    return cached.value;
  };

  // Agents another AnviDeck server runs change only on disk; their changes reach this server's
  // pages by this watch (#223).
  host.watchOthers();

  const page = new Hono();
  // Temporary page for #75 only; the Agents screen (#82) replaces it.
  // It carries no token (#241): writes come only through the desktop app's channel.
  page.get("/agent-host", (c) =>
    c.html(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>AnviDeck: agent host</title>
<link rel="stylesheet" href="/styles/deck.css"></head><body><div id="agent-host"></div>
<script type="module" src="/agent-host.js"></script></body></html>`),
  );
  page.get("/agent-host.js", async () => {
    const f = Bun.file(join(import.meta.dir, "..", "..", "dist", "agent-host.js"));
    if (!(await f.exists())) return new Response("Not found — run: bun run build", { status: 404 });
    return new Response(f, { headers: { "content-type": "application/javascript" } });
  });

  return { host, api: agentRoutes(host, login), page, stopAll: (why: string) => { host.stopWatching(); host.stopAll(why); }, listeningOn: (port: number) => host.listeningOn(port) };
}
