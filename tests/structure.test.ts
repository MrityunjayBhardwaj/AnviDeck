// Controls for the structure map (issue #16): the reader's numbers must be the guard's numbers.
//
// Each control runs the guard CLI itself (the reference answer) and the reader on the same inputs
// and compares. They read stave and the root-owned lock, so they skip — saying why — on a machine
// that has neither. Nothing here writes into stave: the guard measures a commit through a
// temporary `git archive` under TMP_ROOT and removes it.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  GUARD_PATH,
  LOCKED_REGISTRY,
  TMP_ROOT,
  readRegistry,
  readStructure,
  safeRef,
  listStructure,
  discoverProjects,
  guardRunStats,
  resetGuardRunStats,
  clearStructureCache,
  GUARD_CONCURRENCY,
  normalizeRules,
} from "../server/readers/structure";
import { RULE_NAMES } from "../shared/structure-types";
import type { StructureMeasured } from "../shared/structure-types";
import { typescriptMissing } from "./support/stave-typescript";

const STAVE = "/Users/mrityunjaybhardwaj/Documents/projects/stave";
const STAVE_PKG = `${STAVE}/packages/editor`;
const PR_2271_HEAD = "2b25412e329d548de9188e2c7903c583df3908ad";
const PITCH_KEY = "src/codeView/notation/pitch.ts -> src/engine/noteToMidi.ts";
// The baseline in force before the pitch.ts repair was locked in (18 keys, pitch.ts among them).
const OCT14_BASELINE = `${process.env.HOME}/.anvideck/projects/anvi/instances/stave-structure-baseline-graph-2026-10-14.json`;
// The design that baseline was measured under (design cffdf7d00026). Stave's lock moves on to newer
// designs, and the guard gives no verdict across two designs, so the 2026-10-14 control reads this
// saved copy rather than the lock's design (#264).
const OCT14_DESIGN = `${process.env.HOME}/.anvideck/projects/anvi/instances/stave-design-graph-2026-10-14.json`;
const OCT14_DESIGN_ID = "cffdf7d00026";

const missing: string[] = [];
if (!existsSync(STAVE_PKG)) missing.push(`stave package ${STAVE_PKG}`);
if (!existsSync(LOCKED_REGISTRY)) missing.push(`the lock ${LOCKED_REGISTRY}`);
if (!existsSync(GUARD_PATH)) missing.push(`the guard ${GUARD_PATH}`);
const why = missing.length ? `SKIPPED — not on this machine: ${missing.join(", ")}` : "";
if (why) console.log(`structure controls: ${why}`);
const control = missing.length ? test.skip : test;
// The controls that run the guard on stave also need TypeScript resolvable from its package (#281).
const noTs = missing.length ? null : typescriptMissing(STAVE_PKG);
if (noTs) console.log(`structure controls that run the guard: SKIPPED — not on this machine: ${noTs}`);
const measures = missing.length || noTs ? test.skip : test;

const hasCommit = (sha: string) =>
  spawnSync("git", ["-C", STAVE, "cat-file", "-t", sha], { encoding: "utf8" }).stdout.trim() === "commit";

/** The guard CLI's own verdict: the reference answer, read off the lines it prints. */
function guardCli(baseline: string, ref: string, design?: string) {
  const entry = readRegistry().packages.find((e) => e.dir === STAVE_PKG)!;
  mkdirSync(TMP_ROOT, { recursive: true });
  const r = spawnSync(
    "node",
    [GUARD_PATH, "--package", STAVE_PKG, "--design", design ?? entry.design, "--baseline", baseline, "--ref", ref],
    { encoding: "utf8", env: { ...process.env, TMPDIR: TMP_ROOT } },
  );
  const out = r.stdout;
  const g = out.match(/examined (\d+) modules · (\d+) edges · design (\w+)/);
  const d = out.match(/divergence: (\d+) of (\d+) examined — (\d+) grandfathered, (\d+) NEW, (\d+) fixed/);
  const at = out.match(/measured \S+ at ([0-9a-f]{8})/);
  const fixedKeys = [...out.matchAll(/^\s+divergence (\S+ -> \S+)$/gm)].map((m) => m[1]);
  if (!g || !d) throw new Error(`the guard gave no verdict (exit ${r.status}):\n${out}\n${r.stderr}`);
  return {
    exit: r.status,
    modules: +g[1], edges: +g[2], designId: g[3],
    total: +d[1], examined: +d[2], grandfathered: +d[3], fresh: +d[4], fixed: +d[5],
    fixedKeys, sha8: at?.[1],
  };
}

async function measured(ref: string, entry?: { baseline: string; design?: string; designId?: string }): Promise<StructureMeasured> {
  const r = await readStructure("stave", { ref, entry });
  if (r.status !== "measured") throw new Error(`not measured: ${JSON.stringify(r)}`);
  return r;
}

describe("structure map controls (stave/packages/editor)", () => {
  measures("the lock's baseline: the reader counts the keys the file holds", async () => {
    const entry = readRegistry().packages.find((e) => e.dir === STAVE_PKG)!;
    expect(entry.source).toBe("locked");
    const keys = JSON.parse(readFileSync(entry.baseline, "utf8")).rules.divergence.length;
    const r = await measured("origin/main");
    console.log(`  locked baseline ${entry.baseline} under design ${entry.designId}: ${keys} divergence keys (issue claimed 18)`);
    // The lock's design moves as stave's work goes on (#264); what must hold is that the reader
    // measured under the design the lock names, and counts the keys the lock's baseline holds.
    expect(r.designId).toBe(entry.designId!);
    expect(r.counts.baselineKeys.divergence).toBe(keys);
  }, 180_000);

  control("the 18 rule breaks the issue names are the 2026-10-14 baseline's", () => {
    if (!existsSync(OCT14_BASELINE)) return console.log(`  SKIPPED — ${OCT14_BASELINE} not present`);
    const b = JSON.parse(readFileSync(OCT14_BASELINE, "utf8"));
    expect(b.designId).toBe(OCT14_DESIGN_ID);
    expect(b.rules.divergence.length).toBe(18);
    expect(b.rules.divergence).toContain(PITCH_KEY);
  });

  measures("origin/main: modules, edges and verdicts equal the guard CLI's", async () => {
    const entry = readRegistry().packages.find((e) => e.dir === STAVE_PKG)!;
    const r = await measured("origin/main");
    const cli = guardCli(entry.baseline, r.measuredAt.sha);
    console.log(`  origin/main ${r.measuredAt.sha.slice(0, 8)}: reader ${r.counts.modules} modules / ${r.counts.edges} edges; ` +
      `guard ${cli.modules} / ${cli.edges} (issue claimed 364 / 935 on an earlier commit)`);
    expect(r.measuredAt.sha.startsWith(cli.sha8!)).toBe(true);
    // The reader hands the guard a hash; that plumbing is not the user's choice of ref.
    expect(r.measuredAt.why).not.toContain("--ref");
    expect(r.measuredAt.why.startsWith(r.refChosenBy)).toBe(true);
    expect([r.counts.modules, r.counts.edges, r.designId]).toEqual([cli.modules, cli.edges, cli.designId]);
    expect([r.counts.divergence.total, r.counts.examinedBetweenComponents, r.counts.divergence.grandfathered, r.counts.divergence.new, r.counts.divergence.fixed])
      .toEqual([cli.total, cli.examined, cli.grandfathered, cli.fresh, cli.fixed]);
    // Every edge has exactly one class, and the classes add up to the graph.
    const c = r.counts.byClass;
    expect(c.internal + c.allowed + c.grandfathered + c.new + c.unmapped).toBe(r.counts.edges);
  }, 180_000);

  measures("origin/main: all six rules' counts equal the guard CLI's, and each lists every finding (#372)", async () => {
    const entry = readRegistry().packages.find((e) => e.dir === STAVE_PKG)!;
    const r = await measured("origin/main");
    mkdirSync(TMP_ROOT, { recursive: true });
    const cli = spawnSync("node", [GUARD_PATH, "--package", STAVE_PKG, "--design", entry.design, "--baseline", entry.baseline, "--ref", r.measuredAt.sha],
      { encoding: "utf8", env: { ...process.env, TMPDIR: TMP_ROOT } }).stdout;
    for (const rule of RULE_NAMES) {
      const m = cli.match(new RegExp(`^\\s+${rule}\\s*: (\\d+) of (\\d+) examined — (\\d+) grandfathered, (\\d+) NEW, (\\d+) fixed`, "m"));
      if (!m) throw new Error(`the guard printed no ${rule} line:\n${cli}`);
      const got = r.rules[rule];
      console.log(`  ${rule}: guard ${m[1]} of ${m[2]} (${m[3]} held, ${m[4]} new); reader ${got.total} of ${got.examined} (${got.grandfathered} held, ${got.new.length} new), ${got.found.length} listed`);
      expect([got.total, got.examined, got.grandfathered, got.new.length, got.fixed.length]).toEqual([+m[1], +m[2], +m[3], +m[4], +m[5]]);
      expect(got.notMeasured).toBeNull();
      expect(got.found.length).toBe(got.total);
      expect(got.found.filter((f) => f.standing === "held").length).toBe(got.grandfathered);
    }
    // The door and reads rules need the type checker; the guard examines files for them.
    expect(r.rules.door.examined).toBeGreaterThan(0);
    expect(r.rules.reads.examined).toBeGreaterThan(0);
    expect(r.packageRel).toBe("packages/editor");
    expect(r.resources.length).toBeGreaterThan(0);
  }, 180_000);

  measures("PR #2271's head against the 2026-10-14 baseline: 17 grandfathered, 0 NEW, 1 fixed (pitch.ts), as the guard says", async () => {
    if (!hasCommit(PR_2271_HEAD)) return console.log(`  SKIPPED — ${PR_2271_HEAD} is not in ${STAVE}; this test never fetches`);
    if (!existsSync(OCT14_BASELINE)) return console.log(`  SKIPPED — ${OCT14_BASELINE} not present`);
    if (!existsSync(OCT14_DESIGN)) return console.log(`  SKIPPED — ${OCT14_DESIGN} not present`);
    const cli = guardCli(OCT14_BASELINE, PR_2271_HEAD, OCT14_DESIGN);
    expect(cli.designId).toBe(OCT14_DESIGN_ID);
    const r = await measured(PR_2271_HEAD, { baseline: OCT14_BASELINE, design: OCT14_DESIGN, designId: OCT14_DESIGN_ID });
    console.log(`  guard: ${cli.grandfathered} grandfathered, ${cli.fresh} NEW, ${cli.fixed} fixed ${JSON.stringify(cli.fixedKeys)}; ` +
      `reader: ${r.counts.divergence.grandfathered} / ${r.counts.divergence.new} / ${r.counts.divergence.fixed} ${JSON.stringify(r.rules.divergence.fixed)}`);
    expect([cli.grandfathered, cli.fresh, cli.fixed]).toEqual([17, 0, 1]);
    expect(cli.fixedKeys).toEqual([PITCH_KEY]);
    expect([r.counts.divergence.grandfathered, r.counts.divergence.new, r.counts.divergence.fixed]).toEqual([17, 0, 1]);
    expect(r.rules.divergence.fixed).toEqual([PITCH_KEY]);
    expect(r.counts.byClass.grandfathered).toBe(17);
  }, 180_000);

  measures("PR #2271's head against the lock in force: the repair is already locked in (0 fixed)", async () => {
    if (!hasCommit(PR_2271_HEAD)) return console.log(`  SKIPPED — ${PR_2271_HEAD} is not in ${STAVE}`);
    const entry = readRegistry().packages.find((e) => e.dir === STAVE_PKG)!;
    const cli = guardCli(entry.baseline, PR_2271_HEAD);
    const r = await measured(PR_2271_HEAD);
    expect([r.counts.divergence.grandfathered, r.counts.divergence.new, r.counts.divergence.fixed])
      .toEqual([cli.grandfathered, cli.fresh, cli.fixed]);
  }, 180_000);

  measures("a second read of the same commit, design and baseline is served from the cache", async () => {
    const a = await readStructure("stave", { ref: "origin/main" });
    const b = await readStructure("stave", { ref: "origin/main" });
    expect(b.status).toBe("measured");
    expect((b as StructureMeasured).timing.cache).toBe("hit");
    expect((b as StructureMeasured).counts).toEqual((a as StructureMeasured).counts);
  }, 180_000);

  control("a ref that is not a commit is NOT MEASURED, never an empty graph", async () => {
    const r = await readStructure("stave", { ref: "no-such-branch-anvideck-16" });
    expect(r.status).toBe("not-measured");
  });
});

describe("structure map without a design", () => {
  const ANVI = "/Users/mrityunjaybhardwaj/Documents/projects/anvi";
  (existsSync(ANVI) ? test : test.skip)("anvi has no design: its folders, labelled nothing blocked", async () => {
    const r = await readStructure("anvi");
    expect(r.status).toBe("no-design");
    if (r.status !== "no-design") return;
    expect(r.label).toBe("nothing blocked");
    expect(r.files).toBeGreaterThan(0);
    expect(r.folders.find((f) => f.path === ".")!.total).toBe(r.files);
  });
});

describe("a project with several registered packages", () => {
  const dir = `${TMP_ROOT}-test-registry`;
  const user = `${dir}/structure-guard.json`;
  const registry = { locked: `${dir}/no-lock.json`, user };
  const OTHER = `${STAVE}/packages/other-for-test`;
  measures("names none: NOT MEASURED, listing the packages — never the first one silently", async () => {
    const entry = readRegistry().packages.find((e) => e.dir === STAVE_PKG)!;
    mkdirSync(dir, { recursive: true });
    writeFileSync(user, JSON.stringify({ packages: [
      { dir: STAVE_PKG, design: entry.design, baseline: entry.baseline, designId: entry.designId },
      { dir: OTHER, design: entry.design, baseline: entry.baseline, designId: entry.designId },
    ] }));
    try {
      const r = await readStructure("stave", { ref: "origin/main", registry } as any);
      expect(r.status).toBe("not-measured");
      if (r.status !== "not-measured") return;
      expect(r.reason).toContain(STAVE_PKG);
      expect(r.reason).toContain(OTHER);
      const chosen = await readStructure("stave", { ref: "origin/main", registry, package: STAVE_PKG } as any);
      expect(chosen.status).toBe("measured");
      expect((chosen as StructureMeasured).package.dir).toBe(STAVE_PKG);
      expect((chosen as StructureMeasured).package.source).toBe("user");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180_000);
});

describe("refs handed to git", () => {
  test("option-shaped and range refs are refused", () => {
    expect(safeRef("--output=/tmp/x")).toBe(false);
    expect(safeRef("main..evil")).toBe(false);
    expect(safeRef("origin/main")).toBe(true);
    expect(safeRef(PR_2271_HEAD)).toBe(true);
  });
});

// #23: two projects with the same folder name must both be reachable, and asking by name alone
// must say it is ambiguous rather than pick one. Fixture: two empty git repos both named "proj".
describe("projects that share a folder name", () => {
  const F = `${TMP_ROOT}-test-samename`;
  const reg = { locked: `${F}/no-lock.json`, user: `${F}/user.json` };
  const setup = () => {
    rmSync(F, { recursive: true, force: true });
    for (const x of ["a", "b"]) {
      mkdirSync(`${F}/${x}/proj/pkg`, { recursive: true });
      spawnSync("git", ["-C", `${F}/${x}/proj`, "init", "-q"]);
    }
    writeFileSync(`${F}/design.json`, "{}");
    writeFileSync(`${F}/baseline.json`, "{}");
    writeFileSync(reg.user, JSON.stringify({ packages: ["a", "b"].map((x) => ({ dir: `${F}/${x}/proj/pkg`, design: `${F}/design.json`, baseline: `${F}/baseline.json` })) }));
  };
  test("both are listed, each naming the other", () => {
    setup();
    try {
      expect(discoverProjects(readRegistry(reg)).filter((p) => p.name === "proj").map((p) => p.path)).toEqual([`${F}/a/proj`, `${F}/b/proj`]);
      const l = listStructure({ registry: reg }).projects.filter((p) => p.name === "proj");
      expect(l.map((p) => p.sameNameAs)).toEqual([[`${F}/b/proj`], [`${F}/a/proj`]]);
    } finally { rmSync(F, { recursive: true, force: true }); }
  });
  test("by name alone: NOT MEASURED, naming both paths; with ?path the named one is used", async () => {
    setup();
    try {
      const r = await readStructure("proj", { registry: reg, ref: "HEAD" });
      expect(r.status).toBe("not-measured");
      expect((r as any).reason).toContain(`${F}/a/proj`);
      expect((r as any).reason).toContain(`${F}/b/proj`);
      const b = await readStructure("proj", { registry: reg, ref: "HEAD", path: `${F}/b/proj` });
      expect((b as any).reason ?? "").not.toContain("are named proj");
      expect((b as any).reason ?? "").toContain(`${F}/b/proj`); // empty repo: "HEAD is not a commit in …/b/proj"
    } finally { rmSync(F, { recursive: true, force: true }); }
  });
  test("must-not-match: a unique name needs no ?path", () => {
    expect(listStructure().projects.find((p) => p.name === "stave")?.sameNameAs).toBeUndefined();
  });
});

// #23: guard runs queue at GUARD_CONCURRENCY; requests for several refs at once must not all start.
describe("guard runs are limited", () => {
  measures(`three refs at once: at most ${GUARD_CONCURRENCY} run together, the rest wait and say so`, async () => {
    clearStructureCache();
    resetGuardRunStats();
    const rs = await Promise.all(["origin/main", "origin/main~1", "origin/main~2"].map((ref) => readStructure("stave", { ref })));
    for (const r of rs) expect(r.status).toBe("measured");
    expect(guardRunStats().peak).toBeLessThanOrEqual(GUARD_CONCURRENCY);
    expect(guardRunStats().queued).toBe(3 - GUARD_CONCURRENCY);
    expect(rs.some((r: any) => r.timing.queuedMs > 0)).toBe(true);
  }, 300_000);
});

describe("the pre-check for the guard's TypeScript (#281)", () => {
  test("resolves where TypeScript is installed, and names what is missing where it is not", () => {
    // This repository has TypeScript installed; an empty folder outside any checkout has none.
    expect(typescriptMissing(join(import.meta.dir, ".."))).toBeNull();
    const empty = mkdtempSync(join(tmpdir(), "no-ts-"));
    try {
      expect(typescriptMissing(empty)).toBe(`TypeScript, which the guard resolves from ${empty} (its installed packages are not there)`);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("every rule reports whether it was measured (#372)", () => {
  test("a rule the guard does not name, or whose findings it does not list, is not measured, never zero", () => {
    const r = normalizeRules({
      divergence: { examined: 4, total: 1, grandfathered: 1, new: [], fixed: [], found: [{ key: "a -> b", standing: "held" }], proposed: 0, notMeasured: null },
      cycle: { examined: 6, total: 0, grandfathered: 0, new: [], fixed: [] },
      door: { examined: 0, total: 0, grandfathered: 0, new: [], fixed: [], found: [], notMeasured: "the type checker was not run over the source" },
    });
    expect(r.divergence.notMeasured).toBeNull();
    expect(r.divergence.found.length).toBe(1);
    expect(r.cycle.notMeasured).toContain("did not list");
    expect(r.door.notMeasured).toBe("the type checker was not run over the source");
    expect(r.owner.notMeasured).toContain("no answer");
    expect(Object.keys(r)).toEqual([...RULE_NAMES]);
  });
  test("must-not-fire: a measured rule with no findings is measured, with an empty list", () => {
    const r = normalizeRules({ cycle: { examined: 6, total: 0, grandfathered: 0, new: [], fixed: [], found: [], notMeasured: null } });
    expect(r.cycle.notMeasured).toBeNull();
    expect(r.cycle.found).toEqual([]);
  });
});
