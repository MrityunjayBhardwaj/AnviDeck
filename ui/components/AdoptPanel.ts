/**
 * Resume here / Fork here on a terminal session's card (#311): carry the session on as an AnviDeck
 * agent, in the session's own folder and a mode you pick. The panel first reads what each would do
 * (GET /api/agents/adopt/plan), so a refused one says why before you press it; the server asks
 * again when you press, since a terminal may have started the session meanwhile.
 *
 * One panel per session, kept across the screen's redraws so a message being typed is not lost.
 */
import type { AdoptPlan } from "../../shared/agent-adopt";
import { write } from "../write";
import { createModePicker, type ModePicker } from "../shell/mode-picker";
import { createRunOptionsPicker, type RunOptionsPicker } from "../shell/run-options";
import { createImageTray, type ImageTray } from "./image-attach";

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", ...kids: (Node | string | null | undefined | false)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const k of kids) if (k !== null && k !== undefined && k !== false) e.append(k);
  return e;
}

interface Panel {
  element: HTMLElement;
  mode: ModePicker;
  run: RunOptionsPicker;
  tray: ImageTray;
}

const panels = new Map<string, Panel>();

const clock = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
};

/** The panel for terminal session `sid`; `opened(id)` shows the agent it started. */
export function adoptPanel(sid: string, opened: (agentId: string) => void): HTMLElement {
  const had = panels.get(sid);
  if (had) return had.element;
  const state = h("div", "aw-note", "Reading whether this session can be carried on here…");
  const ta = h("textarea");
  ta.rows = 2;
  ta.placeholder = 'Message to go on with (else "Continue.")';
  ta.setAttribute("aria-label", "Message to carry the session on with");
  const mode = createModePicker(`aw-adopt-${sid.slice(0, 8)}`);
  const run = createRunOptionsPicker(`aw-adopt-run-${sid.slice(0, 8)}`, { folders: true });
  const resume = h("button", "aw-btn sm", "Resume here");
  resume.dataset.act = "adopt-resume";
  resume.title = "Continue this session as an AnviDeck agent: its turns go on in this same session";
  const fork = h("button", "aw-btn sm", "Fork here");
  fork.dataset.act = "adopt-fork";
  fork.title = "Start a new session from this one's transcript as it is now; this session is left as it was";
  const out = h("div", "aw-composer-out");
  const box = h("div", "aw-adopt", h("b", "", "Carry it on in AnviDeck"), state, h("div", "aw-composer", ta), mode.element, run.element, h("div", "", resume, " ", fork), out);
  box.dataset.adopt = sid;
  const tray = createImageTray(box, ta);
  box.insertBefore(tray.element, mode.element);
  panels.set(sid, { element: box, mode, run, tray });

  const show = (p: AdoptPlan) => {
    const live = p.live === null ? "not running in a terminal now" : "unknown" in p.live ? `whether a terminal runs it is not known: ${p.live.unknown}` : `running in a terminal now (pid ${p.live.pid}, ${p.live.status})`;
    state.replaceChildren(
      h("div", "", `In ${p.cwd || "(no folder)"} · last written ${clock(p.modifiedAt)} · ${live}.`),
      p.resume.ok ? h("div", "aw-note", "Resume here: its turns go on in this session, as `claude --resume` does.") : h("div", "aw-warn", `Resume here is refused: ${p.resume.why}`),
      p.fork.ok ? h("div", "aw-note", "Fork here: a new session from its transcript as it is now; this one is left as it was.") : h("div", "aw-warn", `Fork here is refused: ${p.fork.why}`),
      h("div", "aw-note", "It runs in the mode you pick below; the terminal session's own mode is not carried over."),
    );
    state.dataset.live = p.live === null ? "no" : "unknown" in p.live ? "unknown" : "yes";
    resume.disabled = !p.resume.ok;
    fork.disabled = !p.fork.ok;
  };
  const read = () =>
    fetch(`/api/agents/adopt/plan?session=${encodeURIComponent(sid)}`)
      .then(async (r) => {
        const j = (await r.json()) as AdoptPlan & { error?: string };
        if (!r.ok) throw new Error(j.error ?? `status ${r.status}`);
        show(j);
      })
      .catch((e: Error) => {
        state.className = "aw-err";
        state.textContent = `Could not read whether it can be carried on: ${e.message}`;
        resume.disabled = fork.disabled = true;
      });

  const go = async (how: "resume" | "fork") => {
    const m = mode.body();
    if (!m.ok) return void ((out.className = "aw-composer-out aw-err"), (out.textContent = `Not started: ${m.why}`));
    const o = run.body();
    if (!o.ok) return void ((out.className = "aw-composer-out aw-err"), (out.textContent = `Not started: ${o.why}`));
    if (tray.busy()) return void ((out.className = "aw-composer-out aw-note"), (out.textContent = "Still reading an image; start once its thumbnail shows."));
    resume.disabled = fork.disabled = true;
    out.className = "aw-composer-out aw-note";
    out.textContent = how === "resume" ? "Resuming it as an agent…" : "Forking it as an agent…";
    try {
      const a = await write<{ id: string; status: string }>("POST", "/api/agents/adopt", { sessionId: sid, how, prompt: ta.value, ...m.body, ...o.body, ...tray.body() });
      out.className = "aw-composer-out aw-ok";
      out.textContent = `Started agent ${a.id} (${a.status}).`;
      ta.value = "";
      tray.clear();
      opened(a.id);
    } catch (e) {
      out.className = "aw-composer-out aw-err";
      out.textContent = (e as Error).message;
    }
    void read();
  };
  resume.onclick = () => void go("resume");
  fork.onclick = () => void go("fork");
  void mode.load();
  void run.load();
  void read();
  return box;
}
