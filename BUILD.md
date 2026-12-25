# AnviDeck: Agent Workspace for the Ānvīkṣikī Framework

## What This Is

A local desktop app (Tauri) where you run and steer Claude Code agents on projects that use the Ānvīkṣikī (anvi) framework: start an agent on an issue, watch what it does and what anvi told it at each step, answer it when it waits on you, review its PR with the context it had, and merge when you are satisfied. Alongside the agents sit the project's design, its notes (catalogues, memory, Ground Truth) and its history.

**Status, 2026-11-14.** AnviDeck began as an observability dashboard that only read the framework's files (phases 1–10, below). On 2026-11-05 the owner decided it becomes a full agent workspace in this repo, matching the prototype at https://claude.ai/artifact/RucrgeLUJLfb8HaCTUGViF (tracking issue #93), and on 2026-11-06 that it runs as a desktop app (#239–#244): the window shows the screens, the server runs inside it as a sidecar, and every action goes over the app's private channel, never HTTP (#241). The same server in a browser (`bun run dev`) is read-only. The workspace's actions are on `main`. Each section below says whether it describes what exists or what is planned; "planned" items link the issue that builds them. An item becomes "exists" only when its PR is merged on `main`.

## Why

The anvi framework accumulates state: catalogues grow, dharana entries multiply, memory evolves, sessions produce observations. A system that accumulates state needs a place to see it, or that state rots undetected. That is why the dashboard was built.

The work that state serves is done by agents: Claude Code sessions that edit code, get context from anvi's hooks, get blocked by its guards, and open PRs. Watching them from one tool and acting on them from a terminal splits one loop in two. The workspace joins them: the screen that shows what anvi told an agent is the screen where you answer it.

---

## The workspace (planned, #93)

### Shell (#80)

The prototype's frame replaces today's sidebar:
- **Rail:** Home (with its badge), Map, Agents, Changes, Notes, Project (tabs: Code, Design, History, Work). Help is the **? Help** menu in the top bar (and ⌘K), not a rail item.
- **Project switcher** and a **"Guards on"** indicator.
- **Activity strip** at the bottom ("4 agents · 1 working · 3 waiting on you").
- **⌘K palette:** screens, agents, issues, and commands such as starting `/anvi:debug` in a new agent.
- Every screen reachable from the rail, by URL hash and from the palette. Selective re-rendering stays. Old views stay reachable until they are retired (#92).

### Screens

| Screen | What it shows and does | Built on | Issue |
|---|---|---|---|
| **Home** | One queue, soonest first; each item has one action done in place: review a PR (with its deadline), answer a waiting agent, merge a PR that's ready. A health line ("Healthy · 1 thing to watch …") that opens to guards, allowed rule breaks, out-of-date notes and notes backed by source. The list of agents. | Today's Home readers + the agent host | #81 (takes over #47) |
| **Map** | Projects, design blocks, files and imports, with agents replayed on them. **Exists** (#52); its Chat tab shows the agent's own words from the transcript (#48), and older sessions, agents on a project with no design and withdrawn guard runs are handled (#49). The architecture map (#363): a breadcrumb from the system to a component, its folders, a file and its code; all six guard rules with every finding (#372); an Owners overlay. Visual first (#377): a floating header with the breadcrumb, lenses and one held-breaks ring that opens what was measured; counts as badges on the blocks; an inspector card with figure tiles and the six rules as bars, its lists behind a details button; the replay bar a click away. | Structure reader, replay reader | #48, #49 |
| **Agents** | A tab per agent and a 2×2 grid; its plan with progress; its tool calls with which anvi hooks ran and what context they gave; a refusal card (layer path and rule) when the design guard blocks an edit; a message box. Terminal-started sessions still open, labelled as view only. | Agent host live stream; replay reader for terminal sessions; Claude Code's transcript, anvi's hook meter and the live hook log per session (`GET /api/agents-screen/session/:sid`) | #82 (on main; `/agent-host` stays until the owner retires it) |
| **Changes** | A PR's files, the layers and boundaries it touches, the diff with the anvi context the agent received for each file (per hunk once the hook log names lines, #153), line comments that go back to the agent, the evidence, a guided tour, the self-review gaps. | `gh` diff, hook log joined per hunk, the evidence format | #84 (needs #79, #83). **Partly built** (PR #145, part of #84): `GET /api/changes/prs`, `GET /api/changes/pr/:n` (`server/readers/changes.ts`); every file of the PR (GitHub's files API paged past gh's 100); the agent's session is found by Claude Code's pr-link record, the PR's branch, or the registry agent for an issue it closes; the context is shown **per file, not per hunk** (the hook log names files, not lines; #153); comments go through `POST /api/agents/:id/message`; the turns of the PR's AnviDeck agents (#275, `ui/components/changes-turns.ts`): a Turns card with each turn on the PR's branch and the files it changed, and on each file's diff the turns that changed it, each linked to that checkpoint on the agent's Turns card on Agents (`#agents?agent=…&turn=N`), where Undo stays; an agent with no checkpoints, a record that could not be read or a server that takes none says so, never "no changes". **Not yet**: the per-hunk join (#153); the agent's reply under a comment and the currency of delivered entries, as in the prototype; a tour of claims rather than files in commit order (#173); checked on a real AnviDeck-agent PR in a project with a dharana.md |
| **Notes** | Catalogues by kind with search; which catalogue is used when, per activity; freshness (drifted entries, oldest drifted entries still in use, **Re-check a batch** by subsystem); grounding (Ground Truth docs, their age, the entries citing them); project memory with **Promote**. Re-check and Promote start an agent. | Catalogue, currency, memory, grounding readers | #89. **Built** (on main): `NotesScreen.ts`; `GET /api/notes/currency` runs anvi's `currency-report.js --json` in the background (counts shown as it prints them) with the `health-<date>.json` series; `GET /api/notes/grounding` runs anvi's `gt-citation-check.js --json`; `GET /api/notes/usage` counts the injector's deliveries per entry for the project's sessions (`server/readers/notes.ts`). Re-check (at most 25 entries per agent) and Promote show where the agent will work and the full prompt, then start it with `POST /api/agents/notes` (#184; `server/agents/notes-agent.ts`): in a git project, in a worktree of its own under `.claude/worktrees/notes-<kind>-<time>`, detached at the main checkout's HEAD, with `.anvi` and `ref` linked where the main checkout's resolve, so its catalogue edits reach the project's catalogues and nothing else of your checkout is its working folder; refused if `.anvi` is tracked in the repository or cannot be linked. A project that is not a git checkout (or a folder inside a repository) keeps the project's folder, and the panel says so and why. Either way the prompt says where it works (the commit, on no branch, or the owner's folder on whatever branch is checked out) and that it leaves its changes uncommitted for you to review: no commit, push, merge or branch (#197); Re-check's prompt also names anvi's currency workflow's commit step as one to skip (#359). Only the prompt says so, so the agent's card says what was committed since it started in each repository it could commit into: its folder, the main checkout, and the repository its catalogues live in (in the store, which every project's sessions commit to, only commits touching this project's catalogues), each read from git, and says so when nothing was (#359; `server/agents/notes-commits.ts`, `GET /api/agents/:id/notes-commits`). When the catalogues are in the store and anvi's checkpoint hook (`anvideck-checkpoint.js`) is a Stop hook in your settings, that hook commits and pushes the agent's edits when any Claude Code turn ends, so they are not left for review: the panel says so before the agent starts, and the card names the hook's commits as the hook's (#361). Once the agent has finished, **Remove its worktree** on its card (#354; `server/agents/notes-worktree.ts`, `GET /api/agents/:id/notes-worktree`, `POST /api/agents/:id/notes-worktree/remove`) shows what it would remove, then runs `git worktree remove` without `--force`; refused while anything may work there (the same check as Undo), and when the worktree has changed, untracked or ignored files (the links aside) or commits no branch holds, each named; the catalogues its `.anvi` linked to stay and are read back |
| **Project · Code** | File tree coloured by layer, with markers for refused edits, imports that break the design, and files agents touched; a file view with blame and known-trap lines. Editing is off while agents work, behind an **Enable editing** switch. | Structure reader, refusal log, agents' edits, `git blame` | #88 (on main): `GET /api/code/:project` (files at the design reader's commit, catalogue citations placed), `/file` (one file with blame), `/working`, `POST /api/code/:project/edit` (`server/code-edit.ts`). Agent-touched is per file, not per line; known traps are `file:line` citations in the catalogues, placed only when exactly one file matches. A file over 1,000 lines is painted as you scroll, and says so (#251) |
| **Project · Design** | Five lenses: Armed (enforcement mode, allowed rule breaks, trial record), Placed (placement in review, "ask before writing"), Consolidated (where problems cluster, the cost curve of fixes, shown only where files per fix can be measured), Path to target (moves to the declared design, each linked to an issue), System flows. | Structure readers; your recorded calls | #87, #86. **Built** (on main): `DesignScreen.ts`. Armed from the registry and the guard's verdict at the measured commit, and the trial record from `GET /api/refusals` with Right / Wrong on each row; Placed says no source records a placement, and Ask before writing sends only a question you typed and shows the full prompt, then `POST /api/agents`; Consolidated lists the guard's held breaks by pair and the boundaries whose dharana.md heading says the fatality test tripped (the prototype's table of the three fatality signals is not shown, and the screen says so: #210), and draws files per fix from git history (`GET /api/design/cost`); Path to target says no source lists moves and shows the held breaks; System flows puts measured figures on a fixed description, with the edit hooks (started in parallel, not in sequence) read from your settings, the project's two settings files and the managed settings; plugin hooks are not read, so a guard hook not found reads "not found", never "not running" (`GET /api/design/hooks?project=`; `server/readers/design.ts`) |
| **Project · History** | One timeline of agent turns, edits, refusals, rulings, commits and catalogue changes, each event naming its source; a moment's details; compare two points (code, design, knowledge); replay a session. | Timeline, hook log, replay reader, action log | #90 |
| **Project · Work** | The board (Todo / In Progress / Done from the GitHub project's Status field; a list if the project has no board), **Start agent**, **New issue**; for each PR your workflow as steps (Friction → Issue → Branch → Fix → Test → Observe → PR → Self-review → Merge, by you) with merge checks (CI green, closing reference parsed, no conflict with other open PRs). **Merge** is a button only you press; its confirmation names every red check and unfinished step and, with any red, needs a tick (#148). Opened from Home, it is not offered for a head other than the one Home judged ready (#160). | `gh`, `gh project`, `git merge-tree` | #85, on main: `GET /api/work/board`, `GET /api/work/prs`, `POST /api/issues`, `POST /api/prs/:n/merge { project, head, base, acknowledged }` (readers `server/readers/work.ts`, `work-conflicts.ts`, `boards.ts`, `repo.ts`; actions `server/work/act.ts`; routes `server/routes/work.ts` (GET) and `work-actions.ts` (POST)); conflicts are checked in a scratch bare repo under `ANVIDECK_WORK_TMP`, one per server process (#350), that borrows the main checkout's objects and holds no ref, made again once when git reports a missing object (#166), never in the project |
| **Help** | Six guided flows played over the real screens: start a task, a blocked edit and your call, review a change, notes go out of date, place new code, fix a boundary. A step whose data isn't there is skipped, and the tour says so. | All screens | #91. **Built** (on main): `HelpScreen.ts` (`#flows`, from Help in the top bar and ⌘K), the flows in `ui/shell/tour-model.ts`, the runner in `tour-runner.ts` and the card in `tour.ts`. Steps point at elements marked `data-tour` on each screen; a skip says which of four it is: no such data, the screen's own reason (could not read, no source records it), still reading at the limit, or not shown in time. The tour opens screens and highlights; it never presses a button. No step uses Code yet |

---

## Architecture

### Readers and the agent host

```
                     ┌──────────────────────── AnviDeck server (Bun + Hono) ────────────────────────┐
 browser (this       │                                                                              │
 machine only) ──────┤  GET  /api/...  ──► READERS (server/readers/*)      read-only: files, git, gh │
                     │                                                                              │
                     │  writes: app window ─► stdin ─► guard ─► AGENT HOST ─► Claude Agent SDK      │
                     │  (#241; none on HTTP)    │                  (planned, #75)  query() ──► installed
                     │                          └─► action log (AnviDeck's own store folder)  `claude`
                     │  WebSocket /ws  ◄── hook-log watcher (exists); agent message stream (planned)│
                     └──────────────────────────────────────────────────────────────────────────────┘
```

- **Readers are read-only.** They read files, spawn `git`/`gh`/`node` to ask questions, the structure reader keeps a scratch folder under `ANVIDECK_STRUCTURE_TMP` for anvi's structure guard, and Work's conflict reader keeps a scratch bare repo under `ANVIDECK_WORK_TMP` that it fetches PR heads into and runs `git merge-tree --write-tree` in. They never write into a project, a catalogue, memory or the store. A test will enforce that no reader imports the agent host or writes a file (#76).
- **The agent host is the only module that acts** (#75). Everything AnviDeck does beyond reading goes through it or the action log.
- **Catalogues, memory and Ground Truth docs are changed only by agents**, never by AnviDeck directly (#89, #93).

### Agent host (#75, planned)

- Starts an agent with a folder, a prompt and your normal settings: user, project and local settings load, so anvi's hooks and CLAUDE.md apply.
- Streams every SDK message to the page over the existing WebSocket and keeps it per agent. An agent another AnviDeck server runs follows on this server's pages too, without a reload (#223): every 1.5 s the server reads the registry and those agents' transcripts and pushes what changed (status, owner, its server gone, new transcript lines) over its own WebSocket (`AgentHost.watchOthers`, `tests/agents-elsewhere-live.test.ts`). When it cannot read the registry it says so once, and again when it can (#297): the strip, the Agents screen's host line and each agent card it no longer follows say "not followed since" its last good read, and so do `/agent-host`'s header and each of its rows this server does not run (#315); a list read meanwhile keeps those rows rather than dropping them, on both pages.
- Keeps a registry of AnviDeck-started agents on disk (id, session id, folder, issue, status, and the server that runs it: pid and port). Several servers may share it (#104): each write changes only its own records, under a lock file, and a server lists every agent but acts only on its own; another live server's agent shows where it runs and is refused (409) here. An agent whose server is gone (its pid is not alive, or now belongs to a process that started after that server, #224) shows as stopped, with its transcript, and can be resumed by any server.
- Stops an agent, and caps how many run at once (`ANVIDECK_AGENT_CAP`, default 3). The cap counts every agent running on this machine's registry: this server's, and those another AnviDeck server that is still alive runs (#225). A start or resume counts them under the registry's lock in the same write that claims the agent, so two servers cannot both pass it; a refusal (429) says how many run here and in which other server, and how many are finished agents whose process is still exiting, which offer no Stop, so it tells you to try again in a moment rather than to stop them (#300); and a registry that cannot be read refuses the start rather than count it as empty.
- Takes a checkpoint of the agent's folder before each run (before Claude Code starts) and after each turn's result, or when a run ends mid-turn (#248). Each one records what changed since the one before: the turn's own changes, or, before a resume, what changed outside the agent. The Agents screen lists them and offers **Undo** to any checkpoint: a preview of what it would discard (refused if the folder changes before you press), then `read-tree -m -u` from the folder as it is to the checkpoint, with a checkpoint before and after so an Undo can itself be undone. Refused (409) while the agent runs anywhere, while another AnviDeck agent or a terminal Claude Code session works in the same folder or one inside it, or when those cannot be read or a live session names no folder (#286) (one working in a folder above it is shown as a warning in the preview, not a refusal: a session at the project root would otherwise turn Undo off for every issue worktree). A session working in any other folder, above it included, refuses too once its transcripts (or its subagents') hold an edit call on a file in the agent's folder, for as long as that session lives, or when what it edited could not be read (#288; the same reader as Code's check, `server/readers/session-edits.ts`; a change made through Bash names no file and is not seen); a resume or a start in the folder is refused while an Undo runs. Snapshots live in `checkpoints/` (ignored by the store, never backed up); the record in `turns/` is backed up. Limits (#276): before `git add`, the snapshot adds up the files it would copy in (untracked or changed, as the folder's checkout sees them); over `ANVIDECK_CHECKPOINT_MAX_MB` (default 200) it is not taken and the record says why, so the run starts at once (measured: 2.8 GB of untracked media took 47 s and 2.1 GB to snapshot, and is now refused in under 0.1 s). All of a snapshot's git steps share one time limit (60 s). The Turns card shows the disk the agent's snapshots use. Changes shows the turns of a PR's agents and which turns changed each file (#275; the folder's place in its git checkout, recorded with each checkpoint and given as the answer's `prefix`, puts each turn's paths in the PR's terms, also once the folder is gone). **Rewind to here** (#310): each turn's checkpoint also records where the conversation stood (the session, and the uuid of the turn's last message of the agent's own conversation; a subagent's are left out, and a run cut off mid-turn marks no point). Rewind marks the agent so its next resume goes on from that point as a new session (`resume` the session that turn was in, `resumeSessionAt` that message, `forkSession`), leaving the session it had as it was; the files can go back to the same checkpoint in the same press, through Undo with all its refusals, or stay. Refused while the agent runs; the mark is on the agent's record until that resume reaches Claude Code, can be cancelled, and the rewind and the resume from it are in the agent's log. Claude Code's own file rewind is not used: AnviDeck's checkpoints stay the one record of the files. `GET /api/agents/:id/checkpoints`, `GET|POST /api/agents/:id/checkpoints/:n/undo`, `POST /api/agents/:id/checkpoints/:n/rewind`, `POST /api/agents/:id/rewind/cancel`, `POST /api/agents/:id/checkpoints/clear`.
- Statuses: starting, working, waiting on you, done, failed, stopped. "Could not start" never shows as "done". Once an agent reports its result, that status stands: Stop answers 409 "already done", and neither a later process error nor a shutdown changes it (#114). While its Claude Code process exits, the card says so instead of offering Stop. A process still running 30 s after the result (a background task it started) is ended, and the transcript records it, so a finished agent never holds a run slot for long (#105). A message sent at the end of a turn waits 30 s for Claude Code to take it in. If it hasn't by then, it is recorded as not delivered and the result applies (#124). Resume on an agent whose process is still exiting ends that process and starts once it has gone, never running two processes on one session (#126). Tests: `tests/agent-done-lifecycle.test.ts`.
- Feeds each agent through a stream of user messages, so a message or a diff comment (file, line, the line's text) arrives on its next turn, with delivery shown (#79, on main: `POST /api/agents/:id/message`; a stopped agent answers 409 with `resumable`).
- Permission callback: a call your rules don't cover is parked on Home's queue and the agent's card with **Allow** / **Deny** (Deny takes an optional message). It survives a page reload, never times out to Allow, and is withdrawn if the agent stops (#77, on main: `POST /api/agents/:id/permissions/:requestId` with `{ decision: "allow" }` or `{ decision: "deny", message? }`; 409 once the request is no longer waiting). A subagent's request comes to the same callback carrying only the subagent's id; the host names it from that subagent's `task_started` message ("Explore (subagent) asks to …") on the parent's card, Home and `/agent-host`, and the transcript records the subagent and the call's id (#267).
- **Runs on your Claude Code login, never an API key:** `pathToClaudeCodeExecutable` is the installed `claude` (found on PATH, shown on screen); `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` and the Bedrock/Vertex switches are removed from each agent's environment; an agent whose init message reports an `apiKeySource` other than `none` is stopped at once and never shown as running; the screen shows the login method and plan from `claude auth status` (not the email). A start that fails while Claude Code is replacing its binary says "Claude Code was updating, try again".
- Spike 2026-11-05 (recorded in #75): SDK 0.3.318 with CLI 2.1.318 under Bun ran on the existing login with `apiKeySource: none`; both SessionStart hooks fired; the permission callback received a Write request and a deny stopped it.

### Starting an agent from an issue (#78, on main)

**Start agent** on an issue (⌘K "Start an agent on an issue", and a box on `/agent-host`; Work's Start agent on each Todo issue (#85); Home's button comes with #81): `POST /api/agents/from-issue { project | repo, issue, note? }`, previewed without writing by `GET /api/agents/from-issue/plan` (`server/agents/from-issue.ts`, `worktree.ts`, `issue-prompt.ts`, `board.ts`).
- Creates the worktree `<main checkout>/.claude/worktrees/issue-<n>` (beside Claude Code's own) on a new branch `feat|fix|chore/<n>-<slug>` (fix for a `bug` label, chore for `chore` or `documentation`, else feat), from the local default branch, or from origin's when the local one is only behind it as last fetched (no fetch is made); the plan, the dialog and the agent's prompt say "N commits behind origin/main as of the last fetch (T)" (#136), T read from the newest FETCH_HEAD of any of the repository's worktrees that names origin's main at the commit origin/main holds (a fetch that finds nothing new still writes it); without one, "as of origin/main's last update in this checkout (T, by a push)" from its reflog, naming a push as a push (#233). Uncommitted changes to tracked files while the main checkout is on main are refused, naming the commit the worktree would start from, origin/main's when the local main is behind (#234).
- Links `.anvi` and `ref` into it, each to where the main checkout's resolves (what anvi's `worktreeLinkGap` says a linked worktree needs). A tracked `ref` stays the branch's own copy. A link the repo does not already ignore is added to its `info/exclude`, and so is `/.claude/worktrees/` when git does not already ignore the worktree, so the main checkout's `git status` never lists it and `git add -A` there cannot add it as an embedded repository (#353; Notes agents' worktrees too). The project's `.gitignore` is never changed. Each link is read back, and anvi's own `worktreeLinkGap` is asked what is still missing.
- Starts the agent with a prompt built from the issue (repo, number, title, body) plus the workflow (issue → branch → fix → test and observe → PR → self-review; agents never merge) and `PR_SECTIONS_INSTRUCTIONS`. An optional note comes last and wins where it differs. The issue's title and text sit in one block whose tag is named from a hash of that text, so nothing in it can close the block and read as the workflow; the prompt calls it a report to check, not orders, and says who filed it. Who filed it is judged against your own GitHub login, read in one GitHub query with the issue's last edit (`viewer`, `authorAssociation`, `lastEditedAt`, `editor`) and its title's last change (the last `RenamedTitleEvent`, #347; `lastEditedAt` covers the body only), not against the `owner` of `owner/name`, which on an organisation's repository is the organisation (#141, #291). An issue is marked, in the prompt and in the dialog's Check, unless you filed it and nobody else has since edited its text or changed its title; the prompt and dialog name the last edit and title change and GitHub's relation of the author to the repository. A login that could not be read is said as such and never counts as yours; a missing author is not yours.
- Refuses, saying why (409/404 with `refusal`): unknown project or repo, no GitHub origin, no such issue, issue closed, worktree or branch (local or origin's) already exists, or the main checkout is on the base branch with uncommitted changes to tracked files, or the local base branch and origin's have diverged (`diverged`); and, before anything is made, the agent cap. If the agent cannot start, the fresh worktree and branch are removed.
- Moves the issue to In Progress on the one board linked to the repository (ids derived each time). Says "no board" when none is linked, and does not guess between several.

### Evidence and self-review (#83, planned)

Agents AnviDeck starts write two PR-body sections with a fixed shape: **Evidence** (tests with the runner's own exit code / observed / not checked) and **Self-review** (severity, gap, issue). AnviDeck parses them; a PR without them shows "not recorded", never an empty list.

### Safety model

| Guard | Status |
|---|---|
| Listens on `127.0.0.1` unless `HOST` is set; refuses a request whose Host is not a loopback name or whose Origin is another page, and one the browser marks as sent by another site's page (`Sec-Fetch-Site` cross-site or same-site; a navigation to a page, not `/api` or `/ws`, is let through) (`server/access.ts`, tested in `tests/access.test.ts`) | **Exists** (#66; #195) |
| Nothing sent over HTTP can act: writes come only from the desktop app's window, over its private channel; no token in the page | On `main` (#241; replaced #76's token check) |
| Every action (what, target, result, time) appended to an action log in AnviDeck's own store folder and shown in History | Logged (#76); History shows the lines that name a project (#90) |
| Readers can't act: a test fails if a reader imports the agent host or writes a file | Planned (#76) |
| Agents on the Claude Code login only (see Agent host) | Planned (#75) |
| Your permission rules apply as in the terminal; only uncovered calls reach AnviDeck; no timeout allows a call | **Exists** (#77) |
| The agent's multiple-choice question is answered on its card, and its finished plan approved into a mode you pick, kept planning with feedback, or stopped; a bare Allow is refused for both, since it would send no answer or leave the agent in Plan only | **Exists** (#302, #303; `shared/permission-requests.ts`, `tests/agent-steer.test.ts`) |
| A running agent's mode can be changed (its card, or approving its plan) only within the cap, never into or out of Full access; the safety check follows the mode it has now, in init and status messages alike | **Exists** (#303, #306; `checkModeChange` in `shared/agent-modes.ts`) |
| Interrupt cuts the agent's turn short and leaves it running; its parked requests are withdrawn with the reason, its next message goes on in the same session, and the cut turn gets its checkpoint | **Exists** (#304; `tests/agent-run-control.test.ts`) |
| Model, effort and extra folders are chosen at start and resume and kept; the model can change while it runs; every choice is checked by the server against the models Claude Code lists for this login (`checkRunOptions` in `shared/agent-run-options.ts`), and an extra folder counts as the agent's in Undo and Code-edit refusals | **Exists** (#305; `tests/agent-run-control.test.ts`) |
| Each agent's card shows its context use (Claude Code's own count when each turn ends), its last turn's tokens and its compactions; Agents shows the plan's usage windows as the newest agent session read them. A read that failed says "could not read" with why, never a zero; no dollar figure is shown as a cost | **Exists** (#307; `shared/agent-usage.ts`, `tests/agent-usage.test.ts`). The plan windows come from an SDK call marked experimental, so only its documented windows are read |
| Typing `/` in an agent's message box lists its session's commands, read live, with their descriptions; a chosen one is sent unchanged as the message. Compact on the card sends `/compact`, which Claude Code runs once the turn is over; on a finished agent it offers to resume with it. Claude Code lists only the commands an SDK session accepts; those that do something else here than in a terminal say so beside them (`/clear` starts a new session, which the agent follows and its card marks; `/color`, `/focus`, `/rename`, `/heapdump`) | **Exists** (#309; `GET /api/agents/:id/commands`, `NOTES` in `shared/agent-usage.ts`, `tests/agent-usage.test.ts`). `/clear`, `/color`, `/focus` and `/rename` were sent to a real SDK session (Claude Code 2.1.353, no model call); commands that change settings (`/config`, `/model`, `/effort`, `/output-style`, `/autocompact`) were not sent, so whether they save for your terminal sessions too is not known |
| Each agent's card lists its background tasks (a shell command run in the background, a backgrounded subagent) while its Claude Code runs, each with Stop, as the terminal's `/tasks`. When its turn ends with tasks still running, its session stays open for them: the card says until when AnviDeck ends Claude Code with them, unless you press Keep running, which holds a run slot until they end. A task that ends gets the turn Claude Code takes to report it. A shell or Monitor task's row shows the last lines it printed, read-only, as the terminal's `/tasks` view reads them: asked of Claude Code every few seconds while it runs and once more when it ends, with when it was read; a task whose output cannot be read says why | **Exists** (#312, #323; `shared/agent-tasks.ts`, `POST /api/agents/:id/tasks/:taskId/stop`, `POST /api/agents/:id/tasks/keep`, `tests/agent-tasks.test.ts`). The output comes from Claude Code's `get_task_output` request, which the SDK has no public method for (0.3.318 to 0.3.352): AnviDeck sends it on the query's own request channel, and a Claude Code or SDK without it shows "could not read" on the row |
| A terminal session's card offers Resume here and Fork here: an AnviDeck agent carries the session on in its own folder, in a mode you pick (capped as on a start; the terminal session's mode is not carried over), with a message and images. Resume continues the same session and is refused while a terminal runs it (read from Claude Code's live sessions, and refused when those cannot be read); Fork starts a new session from the transcript and leaves the terminal one as it was. The card and the log name the session the agent came from. Any agent's Resume is refused while a terminal runs its session | **Exists** (#311; `shared/agent-adopt.ts`, `server/agents/adopt.ts`, `ui/components/AdoptPanel.ts`, `GET /api/agents/adopt/plan`, `POST /api/agents/adopt`, `tests/agent-adopt.test.ts`). A Resume refused while a session was live was seen only as the plan on a real live session, not as a press: pressing it would have taken over one of your sessions if the check were wrong |
| Images to an agent: pasted, dropped or attached in its message box, its Resume, and Start agent on an issue, shown as thumbnails before sending, and sent to Claude Code as image blocks before the text. PNG, JPEG, GIF or WebP, read from the image's own bytes; at most 10 a message, 7.5 MB each and 3000 px a side, so a session holding more than 20 images still takes them; one longer than 2576 px (more than any model reads) is scaled down in the window first, and its thumbnail says so. The bytes are kept in AnviDeck's own folder (`images/`, never committed, and sent to the window with `no-store` so its browser keeps no copy), the transcript records only references, and the log shows each image under its message. The Turns card shows their disk use; Clear removes them with the snapshots, as does the agent's folder going (#325), and the log then reads "removed" with when and why. Claude Code's own session transcript keeps its copy of each image; the card says so | **Exists** (#308; `shared/agent-images.ts`, `server/agents/images.ts`, `ui/components/image-attach.ts`, `GET /api/agents/:id/images/:imageId`, `tests/agent-images.test.ts`, `tests/desktop-pipe.test.ts`; clearing #325, `tests/checkpoints.test.ts`). The older `/agent-host` page takes text only. A large image through the desktop window's own channel (Tauri) was not tried: the sidecar's half was, with a 15 MB line |
| Each agent's card has an MCP line: how many of its servers connected, and each one that failed or needs a login, with its error; Reconnect on a failed one. Read from the live session when it starts, while servers still connect, and when each turn ends; a server's configuration is never read into AnviDeck, and logging in to a server stays in a terminal (`/mcp`) | **Exists** (#313; `POST /api/agents/:id/mcp/:name/reconnect`, `tests/agent-tasks.test.ts`). Reconnect was not tried on a real failed server |
| A desktop notification when an agent of this server asks permission, asks a question or for a plan approval, or ends other than by your Stop or quitting the app; shown by the app only while its window is not in front, each kind on or off on Agents, never from the browser view; it names the tool, never its input. A click is meant to open the agent's card | **Partly.** The server side and the setting exist (#314; `shared/notifications.ts`, `server/notify.ts`, `tests/notifications.test.ts`). **On macOS nothing appears on screen:** macOS records each notification as presented but shows none, so there is nothing to click (#320, parked; the Agents screen says so beside the boxes) |
| Merge only the reviewed head, into the base the page showed; refused (409 with the current head or base) if either changed | **Exists** (#85) |
| Merge over a red check only when the confirmation named it: CI, the closing reference and GitHub's conflict answer are read again before merging, and a red one not named is refused (409 `unnamed-red`); conflicts with other open PRs are named on the page but not read again | **Exists** (#148; `shared/merge-checks.ts`) |
| Merge only by you: no agent can cause a merge | **Partial**: AnviDeck's Merge exists only behind the desktop app's channel (#241), so no other process can call it. By default an agent's shell still runs on your `gh` login and can merge on GitHub directly. The Agent GitHub access setting (#147) can take GitHub and git credentials out of agents' environments (None); that is not airtight until agents are sandboxed, and a separate bot account is not set up yet |
| Undo of an agent's turn never runs while something works in the folder, and never sends a snapshot off this machine | #248: 409 while the agent runs here or on another server, while another AnviDeck agent or a live terminal session works in the folder or one inside it (or the sessions can't all be read; one in a folder above is a warning), or if the folder changed since the preview; the branch and its commits are never moved; `checkpoints/` ignores itself, tested by running the store's own commit hook over a snapshot holding a known untracked file (`tests/checkpoints.test.ts`) |
| Code-screen edits only to files no running agent is touching, each through the action log | #88 (on main): 409 while a running AnviDeck agent works in the file's folder or edited the same file in any checkout, or a live terminal session works in its folder, edited the same file from another folder (its and its subagents' transcripts, #206; changes made through Bash are not seen), or names no folder (#222); also when a session's transcript cannot be read whole (an AnviDeck agent's own live session is named once, as the agent, #252; Home's terminal sessions leave it out the same way); 409 if the file changed since it was shown (sha256), checked again just before the new text replaces it (#207); no `..`, symlink or `.git`; never a catalogue (`.anvi/`), a Ground Truth doc (`ref/`) or Claude Code's configuration (`.claude/`, `.mcp.json`); each edit's action-log line names the file, its path on disk and the sha256 before and after (`detail`), whatever the body's size. The edit runs only through the desktop app's channel (#241, #244): over HTTP it is refused like every other write, so no other process can call it. An agent's own tools can still change files as its permission rules allow; that needs the agent sandbox (#147) |

### Stack

**Hono on Bun** (server): lightweight, TypeScript-native, zero-config.

**Plain TypeScript UI**: DOM functions, no React/Vue/Svelte. The UI is information-dense; a framework adds build complexity without proportional benefit.

**One esbuild pass**: `bun run build.ts` bundles `ui/app.ts` into `dist/app.js`. No webpack, no vite.

**No Electron**: a browser tab is enough for a local tool.

**Claude Agent SDK** (planned, #75): the only new dependency the workspace needs to run agents. Not yet in `package.json`.

### Data sources (readers)

| Data | Location |
|------|----------|
| Framework principles, routing table | `~/.claude/CLAUDE.md` |
| Global and project memory | `~/.claude/memory/*.md`, `~/.claude/projects/<encoded-path>/memory/*.md` |
| Projects | `~/.claude/projects/<encoded-path>/`, decoded from the transcripts' `cwd` |
| Catalogues, Ground Truth docs | first existing of `{project}/.anvi`, `{project}/artifacts/.anvi`, `~/.anvideck/projects/{name}/.anvi` (same for `ref`), via `shared/anvi-paths.ts` |
| Session transcripts | `~/.claude/projects/<encoded-cwd>/<session>.jsonl` |
| Live sessions | `~/.claude/sessions/*.json` |
| Hook and routing activity | `/tmp/anvi-hook-*.log`, `/tmp/anvi-route-*.log` (written by `catalogue-context-injector.js` and `anvi-route-logger.js`) |
| Framework history | the `~/.claude` git repo |
| Design structure | anvi's structure guard `~/.claude/anvi/scripts/structure-guard.js` and its registries |
| Refusals by the design guard | anvi's `~/.claude/anvi/scripts/structure-refusals.js`, run on the project's registered package (`server/readers/refusals.ts`, `GET /api/refusals`) |
| Your calls on blocked edits | `calls.jsonl` in AnviDeck's own store folder, beside `actions.jsonl` (`server/readers/calls.ts`, `GET /api/calls`; written by `POST /api/refusals/:key/call`, #86) |
| Notes currency | `~/.anvideck/projects/anvi/instances`; anvi's `currency-report.js --json` and `gt-citation-check.js --json` (Notes, #89) |
| GitHub | `gh`: PR state, your open PRs, issues and PRs |

AnviDeck's own store folder holds the agent registry, the action log and your calls on blocked edits (#75, #76, #86; calls are recorded from the Agents screen's refusal card, Design's trial record and History, and Design and History show them). The Work screen reads the board via `gh project` (#85).

---

## Build order (#93)

Each item goes issue → branch → PR → owner's merge. All are open as of 2026-11-05.

| Step | Issues |
|---|---|
| **0. Foundation** | #72 level-2 update headings listed as separate entries · #73 entries matched by ID alone across catalogues · #34 slow first entry-dates read · #74 these docs |
| **1. Agent host** | #75 run agents · #76 every action guarded and logged · #77 permission requests (needs #75) · #79 talk to a running agent (needs #75) · #78 start from an issue in its own worktree (needs #75, #83) · #83 evidence and self-review format |
| **2. Shell** | #80 navigation, project switcher, activity strip, ⌘K |
| **3. Screens** (independent once 1 and 2 are in) | #81 Home · #82 Agents · #84 Changes · #85 Work · #86 your calls → #87 Design · #88 Code · #89 Notes · #90 History · #48, #49 Map gaps |
| **4. Finish** | #91 Help and the six flows · #92 retire the old views |

## What gets retired (#92)

Live Sessions, Live Trace, Brain, System Lens, Cross-Project and Routing are outside the prototype. Once Notes, History and Agents carry what's useful from them, the views, their routes and any readers nothing else uses are removed, with a list of what each view showed and where it went. Deleting needs the owner's go on the PR. #92 does not name the Project view, GitHub Trace or the timeline strip; their future is open.

---

## What exists today (`main` at `dd71c3e`, 2026-11-05)

Every HTTP route is a GET; the WebSocket only pushes hook and routing log lines to the page.

```
server/
  index.ts                Hono app: access guard, routes, static files, file + hook-log watchers
  access.ts               this-machine-only guard (#66)
  routes/
    api.ts                projects, project, catalogues, memory, sessions, timeline, state-at, diff,
                          routing-architecture, cross-project, hook-logs, entry-dates, github-trace
    home.ts               /api/home
    replay.ts             /api/replay/sessions, /api/replay/session/:sid
    structure.ts          /api/structure, /api/structure/:project
    ws.ts                 /ws push channel
  readers/                catalogue, memory, projects, sessions, git-history, ground-truth, routing,
                          home, replay, structure (+ structure-driver.cjs, structure-lock), read-status
  watchers/               file-watcher (global memory changes, logged to the console), hook-logger (/tmp anvi logs)
shared/                   types, parser, anvi-paths (artifact resolver), home/replay/structure types
ui/
  app.ts                  shell (#80): rail, URL hash per screen, selective re-render, Nav, timeline strip, WebSocket
  shell/                  routes (every screen and its hash), frame (top bar, rail, placeholders, strip), ⌘K palette
  api.ts, home-count.ts   API client; Home badge count
  components/             HomeScreen (+ home-model), CommandCenter (old Home), ProjectView, CatalogueTree, Timeline, DiffViewer,
                          LiveSessions, AgentsView, MapView (+ map-model), CognitiveTrace,
                          ContextBudget, BrainView, SystemLens, CrossProject, RoutingView, GitHubTrace
  styles/deck.css
tests/                    access, git-history, home, map-model, parser, replay, shared-stores, structure
hooks/                    symlinks to ~/.claude/hooks (injector, route logger, settings.json)
ref/                      ANVI_THESIS.md, DATA_EXAMPLES.md
```

### Views today

| View | Shows | Fate |
|---|---|---|
| Old Home (`CommandCenter.ts`) | one queue of PRs and agents, a one-line status, project list; each row's action is a link | replaced by the workspace Home (`HomeScreen.ts`, #81); the file is left in place, no longer rendered |
| Project (`ProjectView.ts`, `CatalogueTree.ts`) | catalogues with REF and an "ungrounded only" filter, memory, grounding, read status | not named in #92 |
| Timeline strip (`Timeline.ts`, `DiffViewer.ts`) | `~/.claude` commits; diff between two | not named in #92 |
| Live Sessions | active Claude Code sessions | retire (#92) |
| Agents replay (`AgentsView.ts`, now `#agents?view=replay`) | one project's terminal-started sessions, replayed: session, changes, notes used | kept behind the workspace Agents (#82, `AgentsScreen.ts`), which links to it |
| Map (`MapView.ts`) | projects, design blocks, files, imports; agents replayed on them | kept; first gaps closed (#48, #49) |
| Live Trace (`CognitiveTrace.ts`, `ContextBudget.ts`) | live hook activity, routing decisions, context budget | retire (#92) |
| Brain (`BrainView.ts`) | a project's boundaries and entries by stratum, with hook and routing activity and entry dates | retire (#92) |
| System Lens | contribution matrix, pruning candidates with WHY | retire (#92) |
| Cross-Project | recurring patterns, shared invariants, memory network | retire (#92) |
| Routing | three-tier context diagram, routing table, coverage | retire (#92) |
| GitHub Trace (`GitHubTrace.ts`) | catalogue entries linked to issues, PRs and commits | not named in #92 |

### How we got here: the dashboard phases

| Phase | What shipped |
|---|---|
| 1. Data layer + API | parser, catalogue/memory/git readers, file watcher, REST API (`4cc09bd`) |
| 2. Command Center + Project view | (`423aeb8`) |
| 3. Timeline slider with diff mode | (`c62368b`) |
| 4. Real-time session trace | hook logger, route logger, WebSocket, Live Trace, Context Budget (`df25189`) |
| 5. System Lens | contribution matrix, pruning candidates (`0e7932c`); the planned Prune/Retire button was never built |
| 6. Cross-project intelligence | (`4acdc93`) |
| 7. Context routing visualization | (`58d4345`) |
| 8. Brain view | (`b1fd8ed`) |
| 9. GitHub Trace | (`bdb71f3`) |
| 10. Ground Truth visualization | grounding status, REF display, ungrounded filter, opaque boundaries in Brain (#4, #5); the three-panel provenance drill-down was not built |
| Since | Live Sessions (#11), replay reader (#24), structure data (#20), Agents view (#44), Home (#50), Map (#52), this-machine-only guard (#66), and fixes (#53–#71) |

---

## Design Principles

**Visual first, details on demand** (2026-12-25, #377). It reads like a premium design tool: as little text on screen as possible, numbers drawn as shapes, and every detail one click away, never removed. This replaces "information density over visual flair". The Map follows it first; the other screens move to it one at a time.

**Readers read; one module acts.** Every action goes through the agent host or the action log, reaches AnviDeck only through the desktop app's private channel (never HTTP), and is recorded.

**You decide; agents do.** Agents propose and change; you answer permission requests, review and merge. Agents never merge. How much an agent may do without asking is the permission mode you pick when it starts, capped per machine (#249), and you can change it while it runs, within the same cap (#306). You can interrupt a turn and redirect it with a message, as Esc does in the terminal (#304), and pick the model and effort it runs on (#305).

**Every figure says where it came from.** A reader that could not look says so (`unreadable`, `partial`), never "nothing found". Nothing illustrative is shown as measured (#87).

**Zero config.** Point it at `~/.claude/` and `~/.anvideck/` and it works. Overrides are environment variables (`PORT`, `HOST`, `ANVIDECK_HEALTH_DIR`, `ANVIDECK_STRUCTURE_TMP`, `ANVIDECK_STRUCTURE_GUARD`, `ANVIDECK_WORK_TMP`, `ANVIDECK_AGENT_MODE_CAP`).

**Local by default.** This machine only; no cloud service of AnviDeck's own and no telemetry. Network use is GitHub through `gh` and the agents' own Claude Code sessions on your login.

**Fast startup.** Lazy file reads; the UI renders immediately; slow reads say what they are still reading.

**Dark theme; monospace for code only.** Words in Inter; monospace for code, paths and hashes. The screens not yet restyled still use monospace throughout.

---

## Open Questions

1. **Where AnviDeck's own store folder lives** (action log, calls, agent registry): to be settled in #75 / #76.
2. **Large git histories:** `/api/timeline` pages (`limit`, `offset`, default 100), but the UI asks once for 200 commits and does not page further.
3. **GitHub Trace confidence scoring:** correlations between catalogue entries and GitHub artifacts were never calibrated. Open while the view's future is open.

## Success Criteria (the workspace)

1. An agent started from AnviDeck runs on the Claude Code login (`apiKeySource: none` shown), streams to the page, survives a page reload, and is listed as stopped after a server restart and resumes (#75).
2. Any write sent over HTTP is refused, whatever it carries; actions come only from the desktop app's window; every action appears in the log with its result (#76, #241).
3. A permission request appears on Home and the agent's card within a second; Allow lets the call run; Deny stops it with the message (#77).
4. Starting from a real issue creates the worktree with both links resolving, and the agent's first edit shows the anvi context it was given (#78).
5. Every prototype screen is reachable from the rail, by URL and from ⌘K (#80), and each shows real figures with their source and date.
6. All six Help flows play to the end on a real project (#91).
7. The old views are retired with each one's useful content named in its new home, and the build, tests and remaining screens are unaffected (#92).
