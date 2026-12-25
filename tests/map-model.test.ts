// The Map's model (issue #19): layout, edge classes and replay → file matching.
// Pure functions on small fixtures shaped like the real API answers; nothing is read from disk.
import { describe, expect, test } from "bun:test";
import {
  agentAt,
  blockEdges,
  blockRules,
  layerComponents,
  layoutFolders,
  layoutMeasured,
  moduleForPath,
  modulesNamedInCommand,
  stepTouches,
  foldersOf,
  ownedBy,
  placedFindings,
  repoPathOf,
  ruleArrowWords,
  ruleArrows,
  tallyByRule,
  ruleBarRows,
  clearShift,
} from "../ui/components/map-model";
import type { StructureMeasured, StructureNoDesign, StructureEdge, EdgeClass, StructureFinding, StructureRuleLedger } from "../shared/structure-types";
import type { ReplayResponse, ReplayStep } from "../shared/replay-types";

const PKG = "/Users/x/projects/stave/packages/editor";

function edge(from: string, to: string, fc: string | null, tc: string | null, cls: EdgeClass): StructureEdge {
  return { from, to, fromComponent: fc, toComponent: tc, pair: fc && tc && fc !== tc ? `${fc} -> ${tc}` : null, class: cls, cycle: null, reexport: false, typeOnly: false };
}

function finding(key: string, pair: string, standing: StructureFinding["standing"], extra: Partial<StructureFinding> = {}): StructureFinding {
  return { key, pair, detail: `detail of ${key}`, owner: null, component: null, ruled: null, standing, ...extra };
}
function ledger(found: StructureFinding[], examined = 10): StructureRuleLedger {
  const held = found.filter((f) => f.standing === "held").length;
  return { examined, total: found.length, grandfathered: held, new: found.filter((f) => f.standing === "new").map((f) => ({ key: f.key, detail: f.detail ?? "", pair: f.pair })),
    fixed: [], found, proposed: found.filter((f) => f.standing === "proposed").length, notMeasured: null };
}

function measured(): StructureMeasured {
  const modules = [
    { path: "src/index.ts", rel: "index.ts", component: "entry" },
    { path: "src/engine/HapStream.ts", rel: "engine/HapStream.ts", component: "engine" },
    { path: "src/engine/NormalizedHap.ts", rel: "engine/NormalizedHap.ts", component: "engine" },
    { path: "src/codeView/index.ts", rel: "codeView/index.ts", component: "codeView" },
    { path: "src/codeView/notation/noteToMidi.ts", rel: "codeView/notation/noteToMidi.ts", component: "codeView" },
    { path: "src/workspace/editorRegistry.ts", rel: "workspace/editorRegistry.ts", component: "workspace" },
    { path: "src/loose.ts", rel: "loose.ts", component: null },
  ];
  const edges = [
    edge("src/index.ts", "src/engine/HapStream.ts", "entry", "engine", "allowed"),
    edge("src/engine/HapStream.ts", "src/codeView/index.ts", "engine", "codeView", "allowed"),
    edge("src/engine/HapStream.ts", "src/engine/NormalizedHap.ts", "engine", "engine", "internal"),
    edge("src/codeView/index.ts", "src/workspace/editorRegistry.ts", "codeView", "workspace", "grandfathered"),
    edge("src/codeView/notation/noteToMidi.ts", "src/workspace/editorRegistry.ts", "codeView", "workspace", "new"),
    edge("src/loose.ts", "src/index.ts", null, "entry", "unmapped"),
  ];
  return {
    status: "measured",
    project: "stave",
    package: { dir: PKG, design: "d", baseline: "b", designId: "cffdf7d00026", extractor: null, source: "locked", check: null },
    refAsked: null,
    refChosenBy: "test",
    measuredAt: { ref: "origin/main", sha: "6ab62e46", date: null, why: "test", modulesFrom: [] },
    designId: "cffdf7d00026",
    baselineDesignId: "cffdf7d00026",
    packageRel: "packages/editor",
    components: ["entry", "engine", "codeView", "workspace", "theme"].map((name) => ({ name, dirs: [name], files: [], why: name === "engine" ? "sound" : null, purpose: null,
      entrance: name === "codeView" ? { files: ["codeView/index.ts"], ruled: null } : null, modules: 0 })),
    allowedPairs: ["entry -> engine", "engine -> codeView", "entry -> workspace", "workspace -> theme"],
    edgeNotes: { "engine -> codeView": "ARGUED: one path between code and a view." },
    modules,
    edges,
    cycles: [],
    rules: {
      divergence: ledger([
        finding("src/codeView/index.ts -> src/workspace/editorRegistry.ts", "codeView -> workspace", "held"),
        finding("src/codeView/notation/noteToMidi.ts -> src/workspace/editorRegistry.ts", "codeView -> workspace", "new"),
      ], 4),
      cycle: ledger([], 6),
      owner: ledger([finding("src/codeView/index.ts -> @strudel/core", "codeView -> engine", "held", { owner: "engine", ruled: false })]),
      entrance: ledger([finding("src/engine/HapStream.ts -> src/codeView/notation/noteToMidi.ts", "engine -> codeView", "held", { component: "codeView", ruled: false })]),
      door: ledger([
        finding("src/engine/HapStream.ts -> door codeView#note-to-midi: noteToMidi", "engine -> codeView", "held", { owner: "codeView" }),
        finding("src/engine/NormalizedHap.ts -> door codeView#note-to-midi: noteToMidi", "engine -> codeView", "proposed", { owner: "codeView", ruled: false }),
      ]),
      reads: { ...ledger([]), examined: 0, notMeasured: "the type checker was not run over the source" },
    },
    resources: [
      { id: "@strudel/core", kind: "library", owner: "engine", ruled: "2026-12-03", within: null },
      { id: "codeView#note-to-midi", kind: "door", owner: "codeView", ruled: null, within: null },
      { id: "krill-node-fields", kind: "state", owner: "codeView", ruled: null, within: null },
    ],
    couldntTell: [],
    symbolsMs: 12,
    byPair: [],
    unmapped: ["src/loose.ts"],
    absences: [],
    counts: {
      modules: modules.length,
      edges: edges.length,
      examinedBetweenComponents: 4,
      byClass: { internal: 1, allowed: 2, grandfathered: 1, new: 1, unmapped: 1 },
      divergence: { total: 2, grandfathered: 1, new: 1, fixed: 0 },
      cycle: { total: 0, grandfathered: 0, new: 0, fixed: 0 },
      baselineKeys: { divergence: 1, cycle: 0 },
      relativeImports: edges.length,
      unresolvedRelative: 0,
    },
    extractor: "typescript",
    typeOnlyImports: "not counted",
    source: { label: "structure-guard x@sha256:1f1e", guard: { path: "g", sha256: "1f1e", mtime: "t" }, rules: null, graph: null },
    timing: { cache: "miss", ms: 1, guardMs: 1 },
  };
}

describe("layout", () => {
  test("a component sits above what it may use; components in no declared pair get a last row", () => {
    const l = layerComponents(["entry", "engine", "codeView", "gates"], ["entry -> engine", "engine -> codeView"]);
    expect(l.get("entry")).toBe(0);
    expect(l.get("engine")).toBe(1);
    expect(l.get("codeView")).toBe(2);
    expect(l.get("gates")).toBe(3);
  });

  test("a cycle in the declared pairs ends (no endless relaxation)", () => {
    const l = layerComponents(["a", "b"], ["a -> b", "b -> a"]);
    expect(l.size).toBe(2);
    for (const v of l.values()) expect(v).toBeLessThan(2);
  });

  test("every module gets exactly one cell, and blocks do not overlap", () => {
    const m = measured();
    const L = layoutMeasured(m);
    expect(L.cellByPath.size).toBe(m.modules.length);
    expect([...L.cellByPath.keys()].sort()).toEqual(m.modules.map((x) => x.path).sort());
    // modules outside every component get their own block, not a design component
    expect(L.byId.get("(outside every component)")?.kind).toBe("outside");
    for (const a of L.blocks)
      for (const b of L.blocks) {
        if (a === b) continue;
        const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
        expect(apart).toBe(true);
      }
    expect(L.byId.get("entry")!.y).toBeLessThan(L.byId.get("engine")!.y);
  });

  test("a project with no design shows its top folders as folder blocks", () => {
    const nd: StructureNoDesign = {
      status: "no-design",
      project: "anvi",
      path: "/x/anvi",
      label: "nothing blocked",
      refAsked: null,
      refChosenBy: "t",
      measuredAt: null,
      treeFrom: "disk",
      folders: [
        { path: ".", files: 3, total: 10 },
        { path: "hooks", files: 4, total: 4 },
        { path: "scripts", files: 1, total: 3 },
        { path: "scripts/lib", files: 2, total: 2 },
      ],
      files: 10,
      timing: { cache: "miss", ms: 1 },
    };
    const L = layoutFolders(nd);
    expect(L.blocks.every((b) => b.kind === "folder")).toBe(true);
    expect(L.byId.get("scripts")!.count).toBe(3);
    expect(L.byId.get("scripts")!.subfolders).toEqual([{ path: "lib", total: 2 }]);
    expect(L.byId.get("(top level)")!.count).toBe(3);
    expect(L.cellByPath.size).toBe(0);
  });
});

describe("edges and rules", () => {
  test("block arrows carry the guard's class counts; inside-one-component imports are not arrows", () => {
    const m = measured();
    const be = blockEdges(m);
    const cw = be.find((e) => e.from === "codeView" && e.to === "workspace")!;
    expect(cw.byClass.grandfathered).toBe(1);
    expect(cw.byClass.new).toBe(1);
    expect(cw.declared).toBe(false);
    expect(be.some((e) => e.from === "engine" && e.to === "engine")).toBe(false);
    // the counts over arrows add up to every import between blocks
    const sum = be.reduce((s, e) => s + e.total, 0);
    expect(sum).toBe(m.edges.filter((e) => (e.fromComponent ?? "-") !== (e.toComponent ?? "-")).length);
    // a declared pair that no import uses is still drawn (what the design allows)
    const unused = be.find((e) => e.from === "workspace" && e.to === "theme")!;
    expect(unused.total).toBe(0);
    expect(unused.declared).toBe(true);
  });

  test("a block's rules: what it may use, who may use it, and the design's notes", () => {
    const r = blockRules(measured(), "engine");
    expect(r.mayUse).toEqual(["codeView"]);
    expect(r.usedBy).toEqual(["entry"]);
    expect(r.notes.map((n) => n.pair)).toEqual(["engine -> codeView"]);
    expect(r.why).toBe("sound");
    expect(blockRules(measured(), "codeView").breaks.length).toBe(2);
  });
});

describe("replay paths → files on the map", () => {
  const paths = new Set(measured().modules.map((m) => m.path));

  test("a file in another worktree of the same package maps to the module", () => {
    expect(moduleForPath("/Users/x/projects/stave-wt-2264/packages/editor/src/engine/HapStream.ts", paths, "packages/editor")).toBe("src/engine/HapStream.ts");
    expect(moduleForPath("packages/editor/src/index.ts", paths, "packages/editor")).toBe("src/index.ts");
  });

  test("another package's file of the same name does not map", () => {
    expect(moduleForPath("/Users/x/projects/stave/packages/other/src/index.ts", paths, "packages/editor")).toBeNull();
    expect(moduleForPath("/Users/x/projects/stave/packages/editor/dist/index.js", paths, "packages/editor")).toBeNull();
  });

  test("a command names a module by its path inside src, at a word start only", () => {
    const mods = measured().modules;
    const cmd = `cd /w/packages/editor/src && python3 - <<'EOF'\nsub('engine/HapStream.ts', a, b)\nsub('codeView/index.ts', c, d)\nEOF`;
    expect(modulesNamedInCommand(cmd, mods)).toEqual(["src/codeView/index.ts", "src/engine/HapStream.ts"]);
    // "index.ts" inside "codeView/index.ts" is not the root index.ts; a longer name is not a match
    expect(modulesNamedInCommand("cat codeView/index.ts", mods)).toEqual(["src/codeView/index.ts"]);
    expect(modulesNamedInCommand("cat engine/HapStream.tsx", mods)).toEqual([]);
  });

  function replay(steps: Partial<ReplayStep>[], files: ReplayResponse["changes"]["files"] = []): ReplayResponse {
    return {
      timezone: "UTC",
      sessionId: "s",
      window: { from: null, to: null },
      transcript: { status: "ok" },
      sources: { hookMeter: { status: "none" }, hookLog: { status: "none" }, git: { status: "ok" }, github: { status: "ok" } },
      steps: steps.map((s, i) => ({ seq: i, ts: null, placement: "timestamp", placedAt: `2026-10-30T09:0${i}:00.000Z`, kind: "tool", source: "transcript", ...s }) as ReplayStep),
      notes: { status: "none", items: [] },
      changes: { status: files.length ? "ok" : "none", files },
      commits: [
        { sha: "2b25412e00", committedAt: "2026-10-30T11:39:21Z", subject: "move", repoDir: "/w", files: [{ status: "M", path: "packages/editor/src/engine/HapStream.ts" }, { status: "M", path: "packages/editor/dist/index.js" }] },
      ],
      unattributedCommits: [],
      prs: [],
      timingsMs: {},
    };
  }

  test("a shell write is marked, and carries the replay's own design-rules label for its files", () => {
    const r = replay(
      [
        { tool: "Bash", command: "cd /w/packages/editor/src && python3 -c \"open('engine/HapStream.ts','w')\"", mayEditFiles: { source: "guessed", reason: "a script opens a file for writing", scope: "project" } },
        { tool: "Bash", command: "echo > $S/x.txt", mayEditFiles: { source: "guessed", reason: "redirect", scope: "scratch" } },
        { tool: "Bash", command: "sed -i s/a/b/ README.md", mayEditFiles: { source: "guessed", reason: "sed -i", scope: "project" } },
        { tool: "Edit", filePath: "/w/stave-wt/packages/editor/src/codeView/index.ts" },
        { kind: "commit", source: "commit", sha: "2b25412e00" },
      ],
      [
        { path: "/w/stave-wt/packages/editor/src/engine/HapStream.ts", how: ["commit", "pr"], viaShell: true, designRules: "checked at merge, not at edit (PR #2271 merged)", notesGap: "no notes given for these files" },
      ]
    );
    const t = stepTouches(r, measured());
    expect(t[0].shellWrite).toBe(true);
    expect(t[0].modules).toEqual(["src/engine/HapStream.ts"]);
    expect(t[0].how).toBe("shell-guess");
    expect(t[0].designRules).toBe("checked at merge, not at edit (PR #2271 merged)");
    expect(t[0].notesGap).toBe("no notes given for these files");
    // scratch-only writes are not code changes
    expect(t[1].shellWrite).toBe(false);
    // a shell write whose files the replay did not confirm says so
    expect(t[2].shellWrite).toBe(true);
    expect(t[2].designRules).toBe("not confirmed");
    expect(t[3]).toMatchObject({ how: "tool", modules: ["src/codeView/index.ts"], shellWrite: false });
    expect(t[4]).toMatchObject({ how: "commit", modules: ["src/engine/HapStream.ts"] });
    const at = agentAt(t, 3);
    expect(at.last).toBe("src/codeView/index.ts");
  });

  test("a shell edit to a changed file the map does not hold takes the replay's label for it (#42)", () => {
    const r = replay(
      [{ tool: "Bash", command: "cd /w/packages/editor/src && python3 - <<'EOF'\np='engine/StrudelEngine.test.ts'\nopen(p,'w')\nEOF", mayEditFiles: { source: "guessed", reason: "a script opens a file for writing", scope: "project" } }],
      [{ path: "/w/stave-wt-2264/packages/editor/src/engine/StrudelEngine.test.ts", how: ["commit"], viaShell: true, designRules: "checked at merge, not at edit (PR #2271 merged)", notesGap: "no notes given for these files" }]
    );
    const [t] = stepTouches(r, measured());
    expect(t.modules).toEqual([]);
    expect(t.offMap).toEqual(["src/engine/StrudelEngine.test.ts"]);
    expect(t.designRules).toBe("checked at merge, not at edit (PR #2271 merged)");
  });

  test("agentAt keeps the order files were first touched", () => {
    const r = replay([
      { tool: "Edit", filePath: "/w/packages/editor/src/engine/HapStream.ts" },
      { tool: "Edit", filePath: "/w/packages/editor/src/codeView/index.ts" },
    ]);
    const t = stepTouches(r, measured());
    const at = agentAt(t, 1);
    expect(at.last).toBe("src/codeView/index.ts");
    expect(at.trail).toEqual(["src/engine/HapStream.ts", "src/codeView/index.ts"]);
  });
});

describe("architecture: every rule's findings, owners and folders (#363)", () => {
  test("each finding is placed on the file and component it was found in, and the one it reaches", () => {
    const p = placedFindings(measured());
    const door = p.find((x) => x.rule === "door")!;
    expect([door.file, door.from, door.to]).toEqual(["src/engine/HapStream.ts", "engine", "codeView"]);
    const owner = p.find((x) => x.rule === "owner")!;
    expect([owner.from, owner.to]).toEqual(["codeView", "engine"]);
    expect(p.length).toBe(6);
  });

  test("tallies count by standing, and a rule the guard could not look at says so instead of 0", () => {
    const t = tallyByRule(measured());
    const by = Object.fromEntries(t.map((r) => [r.rule, r]));
    expect(by.divergence.counts).toMatchObject({ held: 1, new: 1, total: 2 });
    expect(by.door.counts).toMatchObject({ held: 1, proposed: 1, total: 2 });
    expect(by.reads.notMeasured).toBe("the type checker was not run over the source");
    expect(by.cycle.notMeasured).toBeNull();
    // scoped to one component
    const eng = Object.fromEntries(tallyByRule(measured(), (x) => x.from === "engine").map((r) => [r.rule, r.counts.total]));
    expect(eng).toMatchObject({ divergence: 0, entrance: 1, door: 2, owner: 0 });
  });

  test("the six-rule bars (#377): a rule the guard could not look at is blind, never an empty bar", () => {
    const rows = Object.fromEntries(ruleBarRows(tallyByRule(measured())).map((r) => [r.rule, r]));
    expect(rows.reads.blind).toBe("the type checker was not run over the source");
    expect(rows.cycle.blind).toBeNull();
    expect(rows.cycle.n).toBe(0);
    // scaled to the largest measured bar; held + new, with the new part apart
    expect(rows.divergence).toMatchObject({ n: 2, held: 1, fresh: 1, pct: 100, newPct: 50 });
    expect(rows.door).toMatchObject({ n: 1, held: 1, fresh: 0, proposed: 1, pct: 50 });
  });

  test("a selection under the inspector pans clear of it, and its name stays in view (#375)", () => {
    const view = { w: 1600, h: 1000 };
    const over = { top: 64, bottom: 60, right: 372 };
    // in the free space: no pan
    expect(clearShift({ x0: 300, y0: 200, x1: 600, y1: 300 }, view, over)).toEqual({ dx: 0, dy: 0 });
    // under the inspector: moved left just far enough
    expect(clearShift({ x0: 1305, y0: 586, x1: 1645, y1: 657 }, view, over)).toEqual({ dx: 1645 - (1600 - 372) + 16, dy: 0 });
    // wider than the free space: the left edge (its name) wins
    expect(clearShift({ x0: 100, y0: 200, x1: 1500, y1: 300 }, view, over).dx).toBe(100 - 16);
    // under the header or below the bottom bar
    expect(clearShift({ x0: 300, y0: 20, x1: 600, y1: 120 }, view, over).dy).toBe(20 - 64 - 16);
    expect(clearShift({ x0: 300, y0: 900, x1: 600, y1: 980 }, view, over).dy).toBe(980 - 940 + 16);
  });

  test("rule arrows join components for owner, entrance and door findings, never for divergences", () => {
    const a = ruleArrows(measured());
    expect(a.map((x) => `${x.from} -> ${x.to}`)).toEqual(["engine -> codeView", "codeView -> engine"]);
    expect(ruleArrowWords(a[0])).toBe("1 entrance · 2 door");
    expect(a.some((x) => x.byRule.divergence)).toBe(false);
  });

  test("a component's ledger rows by kind, and how many are ruled", () => {
    const o = ownedBy(measured(), "codeView");
    expect(o.rows.map((r) => r.id)).toEqual(["codeView#note-to-midi", "krill-node-fields"]);
    expect(o.ruled).toBe(0);
    expect(ownedBy(measured(), "engine").ruled).toBe(1);
    expect(ownedBy(measured(), "theme").rows).toEqual([]);
  });

  test("folders of a component, and a module's repository path", () => {
    expect(foldersOf(measured(), "codeView")).toEqual([
      { path: "src/codeView", files: ["src/codeView/index.ts"] },
      { path: "src/codeView/notation", files: ["src/codeView/notation/noteToMidi.ts"] },
    ]);
    expect(repoPathOf(measured(), "src/index.ts")).toBe("packages/editor/src/index.ts");
    expect(repoPathOf({ ...measured(), packageRel: "" }, "src/index.ts")).toBe("src/index.ts");
  });
});
