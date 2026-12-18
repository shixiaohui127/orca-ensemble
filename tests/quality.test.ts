import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { addTasks, claimTask, completeTask, createRun, nextStep, normalizeRun, runFinished, upsertMember, type Brief, type Run } from "../src/shared/collab";
import { logEvents, traceRun } from "../src/shared/flow";
import {
  activeGateRuns, applyGateResult, auditDelivery, byArrival, classifyPath, covers, dispatchableGates, forbiddenOf, gateApplies, gatesOn,
  DEFAULT_TIMEOUT_MS, MAX_REPAIRS, MAX_TIMEOUT_MS, matchPath, maxRepairsOf, normalizeQuality, pendingGates, pickReviewer, qualityBlocksFinish,
  requestRepair, resolveGates, scopeOf, staleRuns, traceQuality, verificationOf, qualityStatus,
  type GateResultInput, type GateRun, type GateSpec, type RunQuality, type TaskVerification,
} from "../src/shared/quality";

const T0 = "2026-11-14T10:00:00.000Z";
const at = (seconds: number) => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const brief: Brief = { title: "Login", goal: "Users sign in", requirements: ["Form"], acceptance: ["Sign-in works", "Session persists"], constraints: [], outOfScope: ["docs/"], userConfirmation: "yes, go" };

const TYPECHECK: GateSpec = { id: "typecheck", kind: "command", command: "npm run -s typecheck", title: "Typecheck", required: true, applies: { files: ["src/"] }, source: "team" };
const TEST: GateSpec = { id: "test", kind: "command", command: "npm test", title: "Tests", required: true, applies: { files: ["src/"] }, source: "team" };
const REVIEW: GateSpec = { id: "review", kind: "review", title: "Review", required: true, applies: { files: ["src/"] }, source: "lead" };

/** A plain ungated run with two tasks: T1 (src/api.ts) and T2 (docs/guide.md). */
const plain = (done = false) => {
  const created = createRun({ id: "R1", leadAgentId: "lead1", workspaceId: "w", mode: "team", title: "Login", brief, planApproval: false, now: T0 });
  const run = addTasks(created, [
    { title: "Endpoint", role: "api", files: ["src/api.ts"] },
    { title: "Guide", role: "writer", files: ["docs/guide.md"] },
  ], "lead", T0).run;
  if (!done) return run;
  const staffed = upsertMember(run, { role: "api", agentId: "m1", title: "api#1", task: "" }, T0);
  const claimed = claimTask(staffed, "m1", "T1", T0).run;
  return completeTask(claimed, "m1", "T1", "added POST /login", T0).run;
};

const worked = (run: Run, agentId: string, taskId: string) => completeTask(claimTask(run, agentId, taskId, T0).run, agentId, taskId, "did it", T0).run;

/** Both tasks done by two members, both idle — round-complete, so nextStep reaches the gates branch (which now sits after roundComplete, §3.5). */
const allDone = () => {
  let run = upsertMember(plain(), { role: "writer", agentId: "m2", title: "writer#1", task: "" }, T0);
  run = upsertMember(run, { role: "api", agentId: "m1", title: "api#1", task: "" }, T0);
  run = worked(run, "m1", "T1");
  run = worked(run, "m2", "T2");
  return { ...run, members: run.members.map((member) => ({ ...member, state: "done" as const })) };
};

/** A delegation run whose single task is done (and idle) — delegation goes through gates too (H1). */
const delegated = () => {
  const created = createRun({ id: "D1", leadAgentId: "lead1", workspaceId: "w", mode: "delegation", title: "Login", brief, planApproval: false, now: T0 });
  const run = addTasks(created, [{ title: "Endpoint", role: "api", files: ["src/api.ts"] }], "lead", T0).run;
  const staffed = upsertMember(run, { role: "api", agentId: "m1", title: "api#1", task: "" }, T0);
  const done = worked(staffed, "m1", "T1");
  return { ...done, members: done.members.map((member) => ({ ...member, state: "done" as const })) };
};

/** Turns a run into a gated one: the team's command gates plus the brief's acceptance lines. */
const gated = (run: Run, overrides: Partial<RunQuality> = {}, gates: GateSpec[] = [TYPECHECK, TEST]): Run => ({
  ...run,
  quality: { ...normalizeQuality({})!, gates: resolveGates({ gates }, run.brief ?? null), ...overrides },
});

/** A terminal gate record (§3.2 shape). */
const record = (over: Partial<GateRun> = {}): GateRun => ({
  id: "G1", seq: 1, gateId: "typecheck", kind: "command", taskId: "T1", taskRevision: 0, digest: "",
  state: "passed", by: "plugin", startedAt: T0, finishedAt: T0, summary: "", evidence: [], findings: [], ...over,
});

/** Marks a task's verification by hand (what repairs and older versions may have left on disk). */
const withVerification = (run: Run, taskId: string, verification: Partial<TaskVerification>): Run => ({
  ...run,
  tasks: run.tasks.map((task) => (task.id === taskId ? { ...task, verification: { state: "pending", revision: 0, gateRuns: [], at: T0, ...verification } } : task)),
});

/** A terminal gate result for T1 at revision 0 (no id: the record is created fresh). */
const result = (over: Partial<GateResultInput> = {}): GateResultInput => ({
  gateId: "typecheck", taskId: "T1", taskRevision: 0, state: "passed", summary: "ok", seq: 1, ...over,
});

/** Evidence the plugin collected: one change set. */
const changed = (paths: string[], id = "E1"): RunQuality["evidence"] => [{ id, kind: "changed-paths", gateRunId: "G1", taskId: "T1", taskRevision: 0, content: JSON.stringify(paths), capturedAt: T0, capturedBy: "plugin" }];

/** Marks every task done and gate-verified, and both acceptance lines passed — a clean delivery to poke holes in. */
const clean = (run: Run): Run => ({
  ...run,
  tasks: run.tasks.map((task) => ({ ...task, state: "done", verification: { state: "passed", revision: 0, gateRuns: ["G1", "G2"], at: T0 } })),
  quality: {
    ...run.quality!,
    runs: [
      record({ id: "G1", seq: 1 }),
      record({ id: "G2", seq: 2, gateId: "test" }),
      record({ id: "G3", seq: 3, gateId: "acceptance:1", kind: "acceptance", taskId: null }),
      record({ id: "G4", seq: 4, gateId: "acceptance:2", kind: "acceptance", taskId: null }),
    ],
  },
});

/** Adds a passing review of T1 by m3 over the given changed paths. */
const reviewed = (run: Run, paths: string[], over: Partial<GateRun> = {}): Run => ({
  ...run,
  quality: {
    ...run.quality!,
    gates: [...run.quality!.gates, REVIEW],
    evidence: [...run.quality!.evidence, ...changed(paths, "ER1").map((entry) => ({ ...entry, gateRunId: "GR1" }))],
    runs: [...run.quality!.runs, record({ id: "GR1", seq: 90, gateId: "review", kind: "review", evidence: ["ER1"], by: "m3", summary: "lgtm", independence: "ok", ...over })],
  },
});

describe("resolveGates", () => {
  it("merges the team's gates, the brief's acceptance lines, and the lead's additions, deduped by id", () => {
    const gates = resolveGates(
      { gates: [TYPECHECK, TYPECHECK, TEST] },
      brief,
      [{ id: "typecheck", kind: "command", command: "npm run -s typecheck", title: "Typecheck", required: true, applies: { files: ["src/"] }, source: "team" }, { id: "lint", kind: "command", command: "npm run lint", title: "Lint", required: false, source: "lead" }],
    );
    expect(gates.map((gate) => gate.id)).toEqual(["typecheck", "test", "acceptance:1", "acceptance:2", "lint"]);
    expect(gates[0]?.kind === "command" && gates[0].command).toBe("npm run -s typecheck");
    expect(gates.find((gate) => gate.id === "acceptance:1")).toMatchObject({ kind: "acceptance", required: true, source: "brief", title: "Sign-in works", commandGateId: "typecheck" });
    expect(gates.find((gate) => gate.id === "lint")).toMatchObject({ required: false, source: "lead" });
  });

  it("drops a command gate with no command, fills title and required, and clamps the timeout", () => {
    const gates = resolveGates({ gates: [
      { id: "broken", kind: "command", required: true, source: "team" } as GateSpec,
      { id: "clamped", kind: "command", command: "x", title: "Clamped", timeoutMs: 999_999_999, required: true, source: "team" },
      { id: "floored", kind: "command", command: "x", title: "Floored", timeoutMs: 0.4, required: true, source: "team" },
    ] }, null);
    expect(gates.map((gate) => gate.id)).toEqual(["clamped", "floored"]);
    expect(gates[0]?.timeoutMs).toBe(MAX_TIMEOUT_MS);
    expect(gates[1]?.timeoutMs).toBe(1);
    expect(gates.every((gate) => typeof gate.required === "boolean" && gate.title.length > 0)).toBe(true);
  });

  it("throws on acceptance gates that cannot bind to a command gate of the same run, regardless of order (§3.4, B4)", () => {
    expect(() => resolveGates(undefined, brief)).toThrow(/no command gate/);
    expect(() => resolveGates({ gates: [{ id: "acc", kind: "acceptance", title: "orphan", commandGateId: "nope", required: true, source: "team" }] }, null)).toThrow(/not a command gate/);
    expect(() => resolveGates({ gates: [{ id: "acc", kind: "acceptance", title: "self", commandGateId: "acc", required: true, source: "team" }] }, null)).toThrow(/not a command gate/);
    // Order-independence: an acceptance listed before its command still resolves.
    const gates = resolveGates(undefined, null, [
      { id: "acc", kind: "acceptance", title: "bound", commandGateId: "typecheck", required: true, source: "lead" },
      { id: "typecheck", kind: "command", command: "npm run -s typecheck", title: "Typecheck", required: true, source: "lead" },
    ]);
    expect(gates.find((gate) => gate.id === "acc")).toMatchObject({ commandGateId: "typecheck", kind: "acceptance" });
  });

  it("defaults the repair budget to MAX_REPAIRS and lets the team override it (M2)", () => {
    expect(maxRepairsOf()).toBe(MAX_REPAIRS);
    expect(maxRepairsOf({ maxRepairs: 1 })).toBe(1);
    expect(maxRepairsOf({ maxRepairs: 0 })).toBe(0);
    expect(maxRepairsOf({ maxRepairs: -2 })).toBe(0);
  });
});

describe("path matching and classification", () => {
  const scope = { inScope: ["src/api.ts"], outOfScope: ["docs/"], forbidden: ["dist/", ".env*", "*.key", "*.pem"] };

  it("matches patterns at any depth, so config/.env and config/server.key are caught (M4)", () => {
    expect(matchPath(".env*", ".env")).toBe(true);
    expect(matchPath(".env*", "config/.env")).toBe(true);
    expect(matchPath(".env*", "a/b/.env.production")).toBe(true);
    expect(matchPath("*.key", "config/server.key")).toBe(true);
    expect(matchPath("*.pem", "config/server.pem")).toBe(true);
    expect(matchPath(".git/", ".git/config")).toBe(true);
    expect(matchPath(".git/", "x/.git/config")).toBe(true);
    expect(matchPath("docs/", "docs/a.md")).toBe(true);
    expect(matchPath("docs/", "n/docs/a.md")).toBe(true);
    expect(matchPath("docs/", "docs.md")).toBe(false);
    expect(matchPath("src/api.ts", "src/api.ts")).toBe(true);
    expect(matchPath("src/api.ts", "src/other/api.ts")).toBe(false);
  });

  it("sorts each changed path into in-scope, out-of-scope, forbidden, or illegal", () => {
    expect(classifyPath("src/api.ts", scope)).toBe("in-scope");
    expect(classifyPath("src/deep/nested.ts", scope)).toBe("out-of-scope");
    expect(classifyPath("docs/guide.md", scope)).toBe("out-of-scope");
    expect(classifyPath("dist/report.js", scope)).toBe("forbidden");
    expect(classifyPath("config/.env", scope)).toBe("forbidden");
    expect(classifyPath("config/server.key", scope)).toBe("forbidden");
    expect(classifyPath("../outside.ts", scope)).toBe("illegal");
    expect(classifyPath("/etc/passwd", scope)).toBe("illegal");
    expect(classifyPath("C:\\temp\\x", scope)).toBe("illegal");
    expect(classifyPath("src/../.env", scope)).toBe("illegal");
    expect(classifyPath("", scope)).toBe("illegal");
  });

  it("prefers illegal over forbidden, and forbidden over out-of-scope", () => {
    expect(classifyPath("../dist/x", scope)).toBe("illegal");
    expect(classifyPath("../docs/x", scope)).toBe("illegal");
  });

  it("keeps every zone gated off except what allowedArtifacts releases, and never releases protected zones", () => {
    const run = gated(plain(), { allowedArtifacts: ["dist/", "coverage/", ".env", ".git/config"] });
    const forbidden = forbiddenOf(run);
    expect(forbidden).toContain("node_modules/");
    expect(forbidden).toContain("build/");
    expect(forbidden).toContain("out/");
    expect(forbidden).not.toContain("dist/");
    expect(forbidden).not.toContain("coverage/");
    for (const kept of [".env*", ".git/", ".orca/", ".agents/runs/", "secrets/", "*.key", "*.pem"]) expect(forbidden).toContain(kept);
    expect(forbiddenOf(gated(plain()))).toEqual([".git/", ".orca/", ".agents/runs/", ".env*", "secrets/", "*.key", "*.pem", "node_modules/", "dist/", "build/", "out/", "coverage/"]);
  });
});

describe("scopeOf derives a task's scope fresh on every call", () => {
  it("unions the brief's and the run's out-of-scope lists without copying them (S1-c)", () => {
    let run = gated(plain(true), { outOfScope: ["scratch/"] });
    expect(scopeOf(run, run.tasks[0]!)).toEqual({ inScope: ["src/api.ts"], outOfScope: ["docs/", "scratch/"], forbidden: forbiddenOf(run) });
    // A repair that grows the brief's out-of-scope list is picked up on the next call, with no state to update.
    run = { ...run, brief: { ...brief, outOfScope: ["docs/", "scratch/", "vendor/"] } };
    expect(scopeOf(run, run.tasks[0]!).outOfScope).toEqual(["docs/", "scratch/", "vendor/"]);
  });

  it("treats a task with no files as covering the workspace, and other paths as out of scope", () => {
    const run = gated(plain());
    expect(classifyPath("src/other.ts", scopeOf(run, run.tasks[0]!))).toBe("out-of-scope");
    const bare = { ...run, tasks: run.tasks.map((task) => ({ ...task, files: [] })) };
    expect(classifyPath("anything/at/all.ts", scopeOf(bare, bare.tasks[0]!))).toBe("in-scope");
  });
});

describe("covers requires the changed paths to be a superset", () => {
  it("covers a required file through a folder prefix, but never the reverse direction (S1-e, B5)", () => {
    expect(covers(["src/"], ["src/api.ts", "src/other.ts"])).toBe(true);
    expect(covers(["src/api.ts"], ["src/api.ts"])).toBe(true);
    expect(covers(["src/b.ts"], ["src/a.ts"])).toBe(false);
    // B5: a single file does not cover its parent folder — the changed paths
    // must be the superset, not the requirement.
    expect(covers(["src/api.ts"], ["src/"])).toBe(false);
    expect(covers([], [])).toBe(true);
    expect(covers(["src/"], [])).toBe(true);
  });

  it("asks a later revision's review to cover the union of both revisions' files", () => {
    const revision1 = ["src/a.ts"];
    const revision2 = ["src/a.ts", "src/b.ts"];
    expect(covers(["src/b.ts"], [...revision1, ...revision2])).toBe(false);
    expect(covers(["src/"], [...revision1, ...revision2])).toBe(true);
  });
});

describe("gate applicability and pending gates", () => {
  it("matches a gate's role and file scope, and never applies acceptance gates to a task", () => {
    const run = gated(plain());
    const task = run.tasks[0]!;
    expect(gateApplies(TYPECHECK, task)).toBe(true);
    expect(gateApplies(TYPECHECK, { ...task, files: ["web/x.ts"] })).toBe(false);
    expect(gateApplies({ ...TYPECHECK, applies: { roles: ["writer"] } }, task)).toBe(false);
    expect(gateApplies({ ...TYPECHECK, applies: { roles: ["api"] } }, { ...task, role: null })).toBe(false);
    // B1: a gate with no applies is a run-level gate — its records carry
    // taskId null and it never applies to a task.
    expect(gateApplies({ ...REVIEW, applies: undefined }, task)).toBe(false);
  });

  it("lists done tasks that are not gate-verified — pending, failed, needs-human, or stale (M1)", () => {
    const run = gated(plain(true));
    expect(pendingGates(run).map((task) => task.id)).toEqual(["T1"]);
    // A brief with acceptance lines but no command gate cannot build gates at all (B4) —
    // resolveGates throws for it, so a no-gate run needs an acceptance-free brief.
    expect(pendingGates(gated({ ...plain(true), brief: { ...brief, acceptance: [] } }, {}, []))).toEqual([]);
    expect(pendingGates(gated(plain(false)))).toEqual([]);
    expect(pendingGates(plain(true))).toEqual([]);
    expect(gatesOn(plain(true))).toBe(false);
    expect(gatesOn(gated(plain(true), { status: "off" }))).toBe(false);
    const failed = applyGateResult(gated(plain(true)), result({ state: "failed", summary: "2 tests failed" }), at(1)).run;
    expect(verificationOf(failed, failed.tasks[0]!)).toBe("failed");
    expect(pendingGates(failed).map((task) => task.id)).toEqual(["T1"]);
    const human = applyGateResult(gated(plain(true)), result({ state: "infra-error", summary: "npm missing" }), at(1)).run;
    expect(verificationOf(human, human.tasks[0]!)).toBe("needs-human");
    expect(pendingGates(human).map((task) => task.id)).toEqual(["T1"]);
    const stale = withVerification(gated(plain(true)), "T1", { state: "passed", gateRuns: ["GX"] });
    expect(verificationOf(stale, stale.tasks[0]!)).toBe("stale");
    expect(pendingGates(stale).map((task) => task.id)).toEqual(["T1"]);
  });

  it("reports a task's gate results as stale once a repair moved its revision or digest (fencing)", () => {
    const run = withVerification(gated(plain(true)), "T1", { revision: 2 });
    const history = { ...run.quality!, runs: [record({ id: "G0", seq: 0, taskRevision: 1 })] };
    expect(staleRuns({ ...run, quality: history }, "T1").map((entry) => entry.id)).toEqual(["G0"]);
    const digested = withVerification(gated(plain(true)), "T1", { revision: 1, digest: "abc" });
    const old = { ...digested.quality!, runs: [record({ id: "G0", seq: 0, taskRevision: 1, digest: "zzz" })] };
    expect(staleRuns({ ...digested, quality: old }, "T1").map((entry) => entry.id)).toEqual(["G0"]);
    // B2: an empty or omitted digest is not a wildcard — the record is stale.
    const empty = { ...digested.quality!, runs: [record({ id: "G0", seq: 0, taskRevision: 1, digest: "" })] };
    expect(staleRuns({ ...digested, quality: empty }, "T1")).toHaveLength(1);
    expect(staleRuns(gated(plain(true)), "T2")).toEqual([]);
    expect(staleRuns(plain(true), "T1")).toEqual([]);
  });

  it("recomputes verification from the records at the fence: missing records are pending, broken references are stale (B1)", () => {
    const selfReported = withVerification(gated(plain(true)), "T1", { state: "passed" });
    expect(verificationOf(selfReported, selfReported.tasks[0]!)).toBe("pending");
    const digested = withVerification(gated(plain(true)), "T1", { revision: 1, digest: "new" });
    const old = { ...digested.quality!, runs: [record({ id: "G0", seq: 0, taskRevision: 1, digest: "old" })] };
    expect(verificationOf({ ...digested, quality: old }, digested.tasks[0]!)).toBe("pending");
    // B1: an open (queued/running) run re-forms the verdict — even after a pass.
    const running = gated(plain(true), { runs: [record({ id: "G1", seq: 1, state: "running", finishedAt: undefined })] }, [TYPECHECK]);
    expect(verificationOf(running, running.tasks[0]!)).toBe("pending");
    const passedThenRunning = gated(plain(true), { runs: [record({}), record({ id: "G2", seq: 2, state: "running", finishedAt: undefined })] }, [TYPECHECK]);
    expect(verificationOf(passedThenRunning, passedThenRunning.tasks[0]!)).toBe("pending");
    // B2: waived without its waiver object proves nothing.
    const bare = gated(plain(true), { runs: [record({ state: "waived", by: "user", summary: "trust me" })] }, [TYPECHECK]);
    expect(verificationOf(bare, bare.tasks[0]!)).toBe("failed");
    expect(verificationOf(stale0(), stale0().tasks[0]!)).toBe("stale");
    function stale0(): Run {
      const run = withVerification(gated(plain(true)), "T1", { state: "passed", gateRuns: ["GX"] });
      return run;
    }
  });

  it("orders records by seq only — wall time never decides (B3, L3)", () => {
    const laterButLower = record({ id: "A", seq: 1, state: "passed", startedAt: at(90), finishedAt: at(90) });
    const earlierButHigher = record({ id: "B", seq: 2, state: "failed", startedAt: T0, finishedAt: T0 });
    expect([...[earlierButHigher, laterButLower]].sort(byArrival)).toEqual([laterButLower, earlierButHigher]);
    expect(byArrival(laterButLower, { ...earlierButHigher, seq: 1 })).toBe(0);
  });
});

describe("applyGateResult fences, dedupes, and recomputes verification", () => {
  it("records the result, recomputes the task's verification to passed, and stamps gateRuns", () => {
    const { run, rejected } = applyGateResult(gated(plain(true), {}, [TYPECHECK]), result(), at(1));
    expect(rejected).toBeUndefined();
    const task = run.tasks.find((entry) => entry.id === "T1")!;
    expect(task.verification).toMatchObject({ state: "passed", revision: 0 });
    expect(task.verification?.gateRuns).toEqual(["G1"]);
    expect(run.quality?.runs).toHaveLength(1);
    expect(run.quality?.runs[0]).toMatchObject({ gateId: "typecheck", state: "passed", by: "plugin", kind: "command" });
    expect(run.updatedAt).toBe(at(1));
  });

  it("completes the queued record the plugin opened, by id", () => {
    const open = gated(plain(true), { runs: [record({ id: "G7", seq: 7, state: "running", finishedAt: undefined, by: "plugin" })] }, [TYPECHECK]);
    const { run, rejected } = applyGateResult(open, result({ id: "G7", seq: 9 }), at(1));
    expect(rejected).toBeUndefined();
    expect(run.quality?.runs).toEqual([expect.objectContaining({ id: "G7", state: "passed", seq: 7 })]);
    expect(run.tasks.find((entry) => entry.id === "T1")?.verification?.state).toBe("passed");
  });

  it("rejects an unknown gate, a result naming no open record, and a mismatched id, leaving the run alone", () => {
    const run = gated(plain(true));
    expect(applyGateResult(run, result({ gateId: "nope" }), at(1))).toMatchObject({ rejected: "unknown", run });
    expect(applyGateResult(run, result({ id: "G404" }), at(1)).rejected).toBe("not-running");
    expect(applyGateResult(run, result({ id: "G404" }), at(1)).run).toBe(run);
    expect(applyGateResult(plain(true), result(), at(1)).rejected).toBe("unknown");
    const queued = gated(plain(true), { runs: [record({ id: "G7", seq: 7, gateId: "test", state: "running", finishedAt: undefined })] }, [TYPECHECK]);
    expect(applyGateResult(queued, result({ id: "G7" }), at(1)).rejected).toBe("not-running");
  });

  it("rejects results for an older revision or a mismatched digest (fencing)", () => {
    const repaired = withVerification(gated(plain(true)), "T1", { revision: 2 });
    expect(applyGateResult(repaired, result({ taskRevision: 1 }), at(1))).toMatchObject({ rejected: "stale", run: repaired });
    const digested = withVerification(gated(plain(true)), "T1", { revision: 1, digest: "abc" });
    const { rejected } = applyGateResult(digested, result({ digest: "zzz" }), at(1));
    expect(rejected).toBe("stale");
    expect(digested.tasks.find((entry) => entry.id === "T1")?.verification).toMatchObject({ state: "pending", revision: 1 });
  });

  it("ignores a replayed result: the same seq, or a completed record applied again, changes nothing", () => {
    const first = applyGateResult(gated(plain(true), {}, [TYPECHECK]), result(), at(1)).run;
    const replay = applyGateResult(first, result(), at(2));
    expect(replay.rejected).toBeUndefined();
    expect(replay.run).toBe(first);
    expect(applyGateResult(first, result({ id: "G1" }), at(3)).run).toBe(first);
  });

  it("orders same-timestamp results by seq: the higher seq is the latest verdict (S1-a)", () => {
    const one = gated(plain(true), {}, [TYPECHECK]);
    const failedThenPassed = applyGateResult(applyGateResult(one, result({ state: "failed", seq: 1, summary: "no" }), T0).run, result({ seq: 2 }), T0);
    expect(failedThenPassed.run.tasks.find((entry) => entry.id === "T1")?.verification?.state).toBe("passed");
    const passedThenFailed = applyGateResult(applyGateResult(one, result({ seq: 1 }), T0).run, result({ state: "failed", seq: 2, summary: "no" }), T0);
    expect(passedThenFailed.run.tasks.find((entry) => entry.id === "T1")?.verification?.state).toBe("failed");
    expect(passedThenFailed.run.tasks.find((entry) => entry.id === "T1")?.verification?.gateRuns).toEqual(["G1", "G2"]);
  });

  it("keeps seq authoritative even when the timestamps run backwards (B3, M5)", () => {
    const one = gated(plain(true), {}, [TYPECHECK]);
    const passedLate = applyGateResult(one, result({ seq: 1 }), at(90)).run;
    const failedEarly = applyGateResult(passedLate, result({ state: "failed", seq: 2, summary: "no" }), T0).run;
    expect(failedEarly.tasks.find((entry) => entry.id === "T1")?.verification?.state).toBe("failed");
  });

  it("keeps record ids and seqs unique across gates (H5)", () => {
    const one = gated(plain(true));
    const first = applyGateResult(one, result({ seq: 1 }), at(1)).run;
    const second = applyGateResult(first, result({ gateId: "test", seq: 1 }), at(1)).run;
    const runs = second.quality?.runs ?? [];
    expect(runs.map((entry) => entry.seq)).toEqual([1, 2]);
    expect(new Set(runs.map((entry) => entry.id)).size).toBe(runs.length);
    expect(runs[1]).toMatchObject({ gateId: "test", kind: "command" });
  });

  it("stays idempotent after a seq collision: the same result replayed changes nothing (H5, M5)", () => {
    const first = applyGateResult(gated(plain(true)), result(), at(1)).run;
    const collided = applyGateResult(first, result({ gateId: "test" }), at(2)).run; // seq 1 taken → renumbered
    expect((collided.quality?.runs ?? []).map((entry) => entry.seq)).toEqual([1, 2]);
    const replay = applyGateResult(collided, result(), at(3));
    expect(replay.rejected).toBeUndefined();
    expect(replay.run).toBe(collided);
    expect((replay.run.quality?.runs ?? []).map((entry) => entry.seq)).toEqual([1, 2]);
  });

  it("keeps a same-content result from another author distinct instead of overriding (seq-replay probe)", () => {
    const first = applyGateResult(gated(plain(true), {}, [TYPECHECK]), result(), at(1)).run;
    const foreign = applyGateResult(first, result({ by: "m2" }), at(2)).run;
    expect(foreign.quality?.runs).toHaveLength(2);
    expect(foreign.quality?.runs[1]).toMatchObject({ by: "m2", seq: 2, id: "G2" });
  });

  it("stores evidence as referenced ids (H6)", () => {
    const { run } = applyGateResult(gated(plain(true), { evidence: [{ id: "E1", kind: "changed-paths", content: "[]", capturedAt: T0, capturedBy: "plugin" }] }), result({ evidence: ["E1"] }), at(1));
    expect(run.quality?.runs[0]?.evidence).toEqual(["E1"]);
  });

  it("flips the run to needs-human on an infra error, and back to active when a retry passes (H3)", () => {
    const one = gated(plain(true), {}, [TYPECHECK]);
    const infra = applyGateResult(one, result({ state: "infra-error", summary: "npm not found" }), at(1)).run;
    expect(infra.quality?.status).toBe("needs-human");
    expect(infra.tasks.find((entry) => entry.id === "T1")?.verification?.state).toBe("needs-human");
    expect(auditDelivery(infra, at(2)).verdict).toBe("needs-human");
    const budgetUntouched = { ...infra.quality!, budget: { max: 1, used: 0 } };
    const retry = applyGateResult({ ...infra, quality: budgetUntouched }, result({ state: "passed", seq: 2, summary: "clean" }), at(3)).run;
    // B1: T1 is verified again, but the brief's required acceptances still
    // have no results — the run stays blocked at run level (awaiting-run-gates).
    expect(retry.quality?.status).toBe("awaiting-run-gates");
    expect(retry.tasks.find((entry) => entry.id === "T1")?.verification?.state).toBe("passed");
  });

  it("counts every required gate of the task: a failed one keeps the task pending (M1)", () => {
    const { run } = applyGateResult(gated(plain(true)), result({ state: "passed", seq: 1 }), at(1));
    const withTest = applyGateResult(run, result({ gateId: "test", state: "failed", seq: 2, summary: "2 tests failed" }), at(2)).run;
    expect(withTest.tasks.find((entry) => entry.id === "T1")?.verification).toMatchObject({ state: "failed" });
    expect(pendingGates(withTest).map((task) => task.id)).toEqual(["T1"]);
    const docs = gated(plain(true), {}, [TYPECHECK, { id: "docs", kind: "command", command: "txt", title: "Docs", required: true, applies: { files: ["docs/"] }, source: "team" }]);
    const docsGate = applyGateResult(docs, result({ gateId: "docs", taskId: "T2", taskRevision: 0, seq: 1 }), at(1)).run;
    expect(docsGate.tasks.find((entry) => entry.id === "T1")?.verification).toBeUndefined();
    expect(docsGate.tasks.find((entry) => entry.id === "T2")?.verification).toMatchObject({ state: "passed" });
  });
});

describe("requestRepair spends the budget and honors infra errors and review rejects (H3)", () => {
  const failedRun = () => applyGateResult(gated(plain(true)), result({ state: "failed", summary: "2 tests failed" }), at(1)).run;

  it("records a repair and increments the used budget while it lasts", () => {
    const first = requestRepair(failedRun(), "T1", { gateRunId: "G1", findingIds: ["F1"] }, at(1));
    expect(first.action).toBe("repair");
    expect(first.run.quality?.budget).toEqual({ max: MAX_REPAIRS, used: 1 });
    expect(first.run.quality?.repairs).toEqual([expect.objectContaining({ taskId: "T1", revision: 0, seq: 1, by: "m1", cause: { gateRunId: "G1", findingIds: ["F1"] } })]);
    const spent = { ...first.run.quality!, budget: { max: 2, used: 2 } };
    const outcome = requestRepair({ ...first.run, quality: spent }, "T1", { findingIds: ["F1"] }, at(2));
    expect(outcome.action).toBe("needs-human");
    expect(outcome.run.quality?.status).toBe("needs-human");
    expect(outcome.run.quality?.budget).toEqual({ max: 2, used: 2 });
  });

  it("sends an infra error straight to needs-human without spending the budget", () => {
    const run = gated(plain(true), { runs: [record({ state: "infra-error", summary: "npm missing" })] });
    const outcome = requestRepair(run, "T1", { gateRunId: "G1" }, at(1));
    expect(outcome.action).toBe("needs-human");
    expect(outcome.run.quality?.status).toBe("needs-human");
    expect(outcome.run.quality?.budget).toEqual({ max: MAX_REPAIRS, used: 0 });
    expect(outcome.run.quality?.repairs).toEqual([]);
  });

  it("sends a review rejection to needs-human without spending the budget (R3)", () => {
    const run = reviewed(gated(plain(true)), ["src/api.ts"], { state: "failed", summary: "logic is wrong", by: "m3" });
    const before = run.quality!.budget;
    const outcome = requestRepair(run, "T1", { gateRunId: "GR1" }, at(1));
    expect(outcome.action).toBe("needs-human");
    expect(outcome.run.quality?.status).toBe("needs-human");
    expect(outcome.run.quality?.budget).toEqual(before);
    expect(outcome.run.quality?.repairs).toEqual([]);
  });

  it("fails closed on an empty cause: no repair, no budget spent (M5)", () => {
    const run = failedRun();
    const outcome = requestRepair(run, "T1", {}, at(1));
    expect(outcome.action).toBe("needs-human");
    expect(outcome.run.quality?.status).toBe("needs-human");
    expect(outcome.run.quality?.repairs).toEqual([]);
    expect(outcome.run.quality?.budget.used).toBe(0);
  });

  it("fails closed when gates are off or the task is unknown", () => {
    expect(requestRepair(plain(true), "T1", { findingIds: ["F1"] }, at(1)).action).toBe("needs-human");
    expect(requestRepair(gated(plain(true)), "TX", { findingIds: ["F1"] }, at(1)).action).toBe("needs-human");
  });

  it("honors the team's maxRepairs instead of the default (M2)", () => {
    const run = gated(plain(true), { budget: { max: 1, used: 0 }, runs: [record({ state: "failed", summary: "no" })] });
    const first = requestRepair(run, "T1", { gateRunId: "G1", findingIds: ["F1"] }, at(1));
    expect(first.action).toBe("repair");
    const second = requestRepair(first.run, "T1", { gateRunId: "G1", findingIds: ["F1"] }, at(2));
    expect(second.action).toBe("needs-human");
    expect(second.run.quality?.budget).toEqual({ max: 1, used: 1 });
  });

  it("keeps a zero-budget run active while gates are merely pending — the budget is spent by repairs, not waiting (M1)", () => {
    const waiting = applyGateResult(gated(plain(true), { budget: { max: 0, used: 0 } }), result(), at(1)).run;
    expect(waiting.quality?.status).toBe("active");
    const failed = applyGateResult(gated(plain(true), { budget: { max: 0, used: 0 } }), result({ state: "failed", summary: "nope" }), at(1)).run;
    const exhausted = requestRepair(failed, "T1", { gateRunId: "G1" }, at(2));
    expect(exhausted.action).toBe("needs-human");
    expect(exhausted.run.quality?.budget).toEqual({ max: 0, used: 0 });
    expect(exhausted.run.quality?.repairs).toEqual([]);
  });

  it("validates the cited gate run: wrong task, stale revision, wrong digest, passed state, or an unknown record all fail closed (H3)", () => {
    const base = failedRun();
    const probes: [string, Run, () => { action: string }][] = [
      ["someone else's record", base, () => requestRepair(base, "T2", { gateRunId: "G1" }, at(1))],
      ["an older revision", withVerification(base, "T1", { revision: 1 }), () => requestRepair(withVerification(base, "T1", { revision: 1 }), "T1", { gateRunId: "G1" }, at(1))],
      ["a digest mismatch", withVerification(base, "T1", { revision: 0, digest: "abc" }), () => requestRepair(withVerification(base, "T1", { revision: 0, digest: "abc" }), "T1", { gateRunId: "G1" }, at(1))],
      ["a record that did not fail", gated(plain(true), { runs: [record({ state: "passed", summary: "ok" })] }, [TYPECHECK]), () => requestRepair(gated(plain(true), { runs: [record({ state: "passed", summary: "ok" })] }, [TYPECHECK]), "T1", { gateRunId: "G1" }, at(1))],
      ["an unknown record", base, () => requestRepair(base, "T1", { gateRunId: "GX" }, at(1))],
      ["findings without a gate run", base, () => requestRepair(base, "T1", { findingIds: ["F1"] }, at(1))],
    ];
    for (const [label, run, probe] of probes) {
      const outcome = probe();
      expect(outcome.action, label).toBe("needs-human");
      expect(run.quality?.budget.used, label).toBe(0);
    }
  });
});

describe("pickReviewer keeps reviews independent", () => {
  const priorReview = (run: Run, by: string): Run => ({
    ...run,
    quality: {
      ...run.quality!,
      gates: [...run.quality!.gates, REVIEW],
      runs: [...run.quality!.runs, record({ id: "G9", seq: 9, gateId: "review", kind: "review", state: "failed", by, summary: "no" })],
    },
  });

  it("excludes the implementer and the previous reviewer when a fresh member exists (S1-b)", () => {
    const run = priorReview(gated(plain(true)), "m2");
    expect(pickReviewer(run, "T1", ["m1", "m2", "m3"])).toEqual({ agentId: "m3", independence: "ok" });
  });

  it("falls back to the previous reviewer marked best-effort only when nobody fresh is left (§8-5)", () => {
    const run = priorReview(gated(plain(true)), "m2");
    expect(pickReviewer(run, "T1", ["m1", "m2"])).toEqual({ agentId: "m2", independence: "best-effort" });
  });

  it("never hands a review back to an implementer, and says so when nobody qualifies", () => {
    const run = gated(plain(true));
    expect(pickReviewer(run, "T1", ["m1"])).toEqual({ agentId: null, independence: "unavailable" });
    expect(pickReviewer(run, "T1", [])).toEqual({ agentId: null, independence: "unavailable" });
    expect(pickReviewer(plain(true), "T1", ["m1"])).toEqual({ agentId: null, independence: "unavailable" });
  });

  it("excludes owners of overlapping tasks in other files too, since they shaped the change", () => {
    const run = gated(plain(true));
    const withOverlap = { ...run, tasks: run.tasks.map((task) => (task.id === "T2" ? { ...task, owner: "m3", files: ["src/api.ts", "docs/guide.md"] } : task)) };
    expect(pickReviewer(withOverlap, "T1", ["m1", "m3", "m4"])).toEqual({ agentId: "m4", independence: "ok" });
  });

  it("excludes whoever shipped a repair for the task (H2)", () => {
    const repaired = {
      ...gated(plain(true)),
      quality: { ...gated(plain(true)).quality!, repairs: [{ seq: 1, taskId: "T1", revision: 0, by: "m2", at: T0, cause: { findingIds: ["F1"] } }] },
    };
    expect(pickReviewer(repaired, "T1", ["m2", "m3"])).toEqual({ agentId: "m3", independence: "ok" });
    expect(pickReviewer(repaired, "T1", ["m2"])).toEqual({ agentId: null, independence: "unavailable" });
  });

  it("runs the S1-b scenario: A implements, B rejects, A repairs — B may re-review best-effort, A never (M5)", () => {
    // Owner m1 implemented; m2 reviewed and failed it; per R3 the rejection goes
    // needs-human without a repair record — the repair m1 ships is recorded separately.
    const rejected = requestRepair(priorReview(gated(plain(true)), "m2"), "T1", { gateRunId: "G9", findingIds: ["F9"] }, at(1)).run;
    expect(rejected.quality?.status).toBe("needs-human");
    expect(rejected.quality?.repairs).toEqual([]);
    const repaired = {
      ...rejected,
      quality: { ...rejected.quality!, repairs: [{ seq: 1, taskId: "T1", revision: 0, by: "m1", at: at(2), cause: { gateRunId: "G9", findingIds: ["F9"] } }] },
    };
    expect(pickReviewer(repaired, "T1", ["m1", "m2"])).toEqual({ agentId: "m2", independence: "best-effort" });
    expect(pickReviewer(repaired, "T1", ["m1"])).toEqual({ agentId: null, independence: "unavailable" });
  });
});

describe("auditDelivery judges the whole delivery, fail-closed", () => {
  const audited = (run: Run, overrides: Partial<RunQuality> = {}, evidence: RunQuality["evidence"] = []) => auditDelivery({ ...run, quality: { ...run.quality!, evidence, ...overrides } }, at(9));

  it("passes a fully verified run with covered acceptance lines", () => {
    const audit = audited(clean(gated(plain(true))));
    expect(audit.verdict).toBe("pass");
    expect(audit.gaps).toEqual([]);
    expect(audit.tasks.map((task) => [task.id, task.covered])).toEqual([["T1", true], ["T2", true]]);
    expect(audit.by).toBe("plugin");
    expect(audit.findings).toEqual({ blocker: 0, high: 0, medium: 0, low: 0 });
  });

  it("never passes while the run is needs-human, a verification is pending, or a task is open (S1-a)", () => {
    expect(audited(clean(gated(plain(true))), { status: "needs-human" }).verdict).toBe("needs-human");
    // Pending must be real: strip one gate record so the recompute lands on pending.
    const base = clean(gated(plain(true)));
    const stripped = withVerification(
      { ...base, quality: { ...base.quality!, runs: base.quality!.runs.filter((entry) => entry.gateId !== "test") } },
      "T1",
      { state: "passed", gateRuns: ["G1"] },
    );
    const audit = audited(stripped);
    expect(audit.verdict).toBe("fail");
    expect(audit.gaps).toContain("T1: done but not gate-verified (pending)");
    const reopened = audited({ ...clean(gated(plain(true))), tasks: clean(gated(plain(true))).tasks.map((task) => (task.id === "T2" ? { ...task, state: "doing" } : task)) });
    expect(reopened.gaps).toContain("T2: task is doing");
    expect(reopened.verdict).toBe("fail");
  });

  it("never trusts a self-reported verification: done with no gate records fails (B1, M5)", () => {
    const lies = clean(gated(plain(true)));
    const stripped = { ...lies, quality: { ...lies.quality!, runs: [] } };
    const audit = auditDelivery(stripped, at(9));
    expect(audit.verdict).toBe("fail");
    expect(audit.tasks.find((task) => task.id === "T1")?.verification).toBe("stale");
    expect(audit.gaps).toContain("T1: done but not gate-verified (stale)");
    expect(audit.gaps.join("\n")).toContain('gate "typecheck" has no results');
  });

  it("fails a delivery whose only evidence is fenced off by its digest (B1, M5)", () => {
    const base = clean(gated(plain(true)));
    const fenced = withVerification(base, "T1", { digest: "new" });
    const staleQuality = { ...fenced.quality!, runs: fenced.quality!.runs.map((entry) => (entry.taskId === "T1" ? { ...entry, digest: "old" } : entry)) };
    const audit = auditDelivery({ ...fenced, quality: staleQuality }, at(9));
    expect(audit.verdict).toBe("fail");
    expect(audit.tasks.find((task) => task.id === "T1")?.verification).toBe("pending");
  });

  it("fails on acceptance lines without a passing gate and reports each line's state", () => {
    const run = clean(gated(plain(true)));
    const quality = { ...run.quality!, runs: run.quality!.runs.filter((entry) => entry.gateId !== "acceptance:2") };
    const audit = audited({ ...run, quality });
    expect(audit.verdict).toBe("fail");
    expect(audit.coverage.map((row) => [row.gateId, row.state])).toEqual([["acceptance:1", "passed"], ["acceptance:2", "missing"]]);
    expect(audit.gaps.some((gap) => gap.includes("Session persists"))).toBe(true);
    const waived = { ...quality, runs: [...quality.runs, record({ id: "G5", seq: 5, gateId: "acceptance:2", taskId: null, state: "waived", by: "user", summary: "pre-existing", waiver: { by: "user", reason: "pre-existing", at: T0 } })] };
    expect(audited({ ...run, quality: waived }).verdict).toBe("pass");
    // v1.2 (D): a waiver without its waiver object is a protocol breach —
    // needs-human (the round-3 "fail" ruling was tightened in v1.2).
    const bare = { ...quality, runs: [...quality.runs, record({ id: "G5", seq: 5, gateId: "acceptance:2", taskId: null, state: "waived", by: "user", summary: "trust me" })] };
    const bareAudit = audited({ ...run, quality: bare });
    expect(bareAudit.verdict).toBe("needs-human");
    expect(bareAudit.gaps.join("\n")).toContain("waived without a waiver");
  });

  it("fails an acceptance bound to a missing or failed command gate, judged from the latest records (B3)", () => {
    const run = clean(gated(plain(true)));
    const orphan = { ...run.quality!, gates: run.quality!.gates.map((gate) => (gate.id === "acceptance:1" ? { ...gate, commandGateId: "nope" } : gate)) as GateSpec[] };
    const audit = auditDelivery({ ...run, quality: orphan }, at(9));
    expect(audit.verdict).toBe("fail");
    expect(audit.gaps.join("\n")).toContain('bound to "nope", which is not a command gate');
    expect(audit.coverage).toContainEqual({ criterion: "Sign-in works", gateId: "acceptance:1", state: "missing" });
    const broken = { ...run.quality!, runs: run.quality!.runs.map((entry) => (entry.id === "G1" ? { ...entry, state: "failed" as const, summary: "type errors" } : entry)) };
    const bound = auditDelivery({ ...run, quality: broken }, at(9));
    expect(bound.verdict).toBe("fail");
    expect(bound.gaps.join("\n")).toContain("bound command gate typecheck is failed");
  });

  it("fails on forbidden, out-of-scope, illegal, or malformed changed paths; releases only via allowedArtifacts (B2, S1-d, M5)", () => {
    const run = clean(gated(plain(true)));
    const bad = audited(run, {}, changed(["src/api.ts", "dist/x.js", ".env"]));
    expect(bad.verdict).toBe("fail");
    expect(bad.forbidden).toEqual(["dist/x.js", ".env"]);
    expect(bad.changedPaths.find((row) => row.path === "dist/x.js")?.classification).toBe("forbidden");
    expect(bad.changedPaths.find((row) => row.path === ".env")?.classification).toBe("forbidden");
    expect(bad.gaps.some((gap) => gap.includes("dist/x.js is forbidden"))).toBe(true);
    // A plain out-of-scope path fails too, unless the team released it (B2).
    const offScope = audited(run, {}, changed(["src/api.ts", "docs/extra.md"]));
    expect(offScope.verdict).toBe("fail");
    expect(offScope.gaps.some((gap) => gap.includes("docs/extra.md is out of scope"))).toBe(true);
    const released = audited(run, { allowedArtifacts: ["dist/", "docs/"] }, changed(["src/api.ts", "dist/x.js", "docs/extra.md"]));
    expect(released.forbidden).toEqual([]);
    expect(released.changedPaths.find((row) => row.path === "dist/x.js")?.classification).toBe("out-of-scope");
    expect(released.verdict).toBe("pass");
    const illegal = audited(run, { allowedArtifacts: ["dist/"] }, changed(["../escape"]));
    expect(illegal.verdict).toBe("fail");
    expect(illegal.changedPaths.find((row) => row.path === "../escape")?.classification).toBe("illegal");
    const secret = audited(run, { allowedArtifacts: ["dist/", ".env"] }, changed([".env"]));
    expect(secret.verdict).toBe("fail");
    // Malformed capture: fail, don't guess (B2).
    const malformed = audited(run, {}, [{ id: "E9", kind: "changed-paths", content: "not-json", capturedAt: T0, capturedBy: "plugin" }]);
    expect(malformed.verdict).toBe("fail");
    expect(malformed.gaps.join("\n")).toContain("E9 is malformed");
  });

  it("fails when a review did not cover the task's files (H1)", () => {
    const run = clean(gated(plain(true)));
    const narrow = auditDelivery(reviewed(run, ["src/b.ts"]), at(9));
    expect(narrow.verdict).toBe("fail");
    expect(narrow.gaps.join("\n")).toContain("did not cover src/api.ts");
    const covered = auditDelivery(reviewed(run, ["src/api.ts"]), at(9));
    expect(covered.verdict).toBe("pass");
  });

  it("recomputes independence from the run's data: implementer reviews fail, re-reviews pass marked best-effort (H2/H4, §8-5)", () => {
    const run = clean(gated(plain(true)));
    // A reviewer inside the implementer set fails the audit — regardless of what the record claims.
    const implementer = auditDelivery(reviewed(run, ["src/api.ts"], { by: "m1" }), at(9));
    expect(implementer.verdict).toBe("fail");
    expect(implementer.gaps.join("\n")).toContain("reviewed by its implementer m1");
    // A re-review by a prior reviewer passes but is marked best-effort (§8-5: pass and mark).
    const prior = reviewed(run, ["src/api.ts"], { by: "m3" });
    const reReview = auditDelivery({ ...prior, quality: { ...prior.quality!, runs: [...prior.quality!.runs, record({ id: "GR0", seq: 89, gateId: "review", kind: "review", state: "failed", by: "m3", summary: "no" })] } }, at(9));
    expect(reReview.verdict).toBe("pass");
    expect(reReview.gaps.join("\n")).toContain("re-reviewed by m3 (best-effort");
    // A self-reported best-effort flag is ignored: the recompute decides.
    const claimed = auditDelivery(reviewed(run, ["src/api.ts"], { by: "m3", independence: "best-effort" }), at(9));
    expect(claimed.verdict).toBe("pass");
    expect(claimed.gaps.join("\n")).not.toContain("best-effort");
  });

  it("grows the review requirement from standalone changed-path captures too (M2)", () => {
    const base = reviewed(clean(gated(plain(true))), ["src/api.ts"]);
    const standalone = { id: "E9", kind: "changed-paths" as const, content: JSON.stringify(["docs/extra.md"]), capturedAt: T0, capturedBy: "plugin" };
    const grown = auditDelivery({ ...base, quality: { ...base.quality!, evidence: [...base.quality!.evidence, standalone] } }, at(9));
    expect(grown.verdict).toBe("fail");
    expect(grown.gaps.join("\n")).toContain("did not cover docs/extra.md");
    // A capture attached to the review run itself is the review's own claim — it never grows the requirement
    // (docs/ stays released so the path itself trips nothing: only the requirement is under test here).
    const reviewCapture = { id: "E10", kind: "changed-paths" as const, gateRunId: "GR1", taskId: "T1", taskRevision: 0, content: JSON.stringify(["docs/extra.md"]), capturedAt: T0, capturedBy: "plugin" };
    const owned = { ...base.quality!, allowedArtifacts: ["docs/"], runs: base.quality!.runs.map((entry) => (entry.id === "GR1" ? { ...entry, evidence: ["ER1", "E10"] } : entry)), evidence: [...base.quality!.evidence, reviewCapture] };
    const excluded = auditDelivery({ ...base, quality: owned }, at(9));
    expect(excluded.verdict).toBe("pass");
  });

  it("fails on unresolved blocker or high findings (as counts), and only warns about non-blocking gates", () => {
    const run = clean(gated(plain(true)));
    const withFinding = { ...run.quality!, runs: run.quality!.runs.map((entry) => (entry.id === "G1" ? { ...entry, findings: [{ id: "F1", severity: "blocker" as const, problem: "leak", resolved: false }, { id: "F2", severity: "low" as const, problem: "nit", resolved: false }] } : entry)) };
    const open = audited(run, withFinding);
    expect(open.verdict).toBe("fail");
    expect(open.findings).toEqual({ blocker: 1, high: 0, medium: 0, low: 1 });
    const mediumOnly = audited(run, { ...withFinding, runs: withFinding.runs.map((entry) => ({ ...entry, findings: entry.findings.map((finding) => ({ ...finding, severity: "medium" as const })) })) });
    expect(mediumOnly.verdict).toBe("pass");
    expect(mediumOnly.findings).toEqual({ blocker: 0, high: 0, medium: 2, low: 0 });
    const resolved = { ...withFinding, runs: withFinding.runs.map((entry) => (entry.id === "G1" ? { ...entry, findings: entry.findings.map((finding) => ({ ...finding, resolved: true })) } : entry)) };
    expect(audited(run, resolved).verdict).toBe("pass");
    const warnGate = { ...run.quality!, gates: [...run.quality!.gates, { id: "lint", kind: "command" as const, command: "lint", title: "Lint", required: false, source: "lead" as const }], runs: [...run.quality!.runs, record({ id: "G6", seq: 6, gateId: "lint", state: "failed", summary: "style" })] };
    const warned = audited(run, warnGate);
    expect(warned.verdict).toBe("pass");
    expect(warned.gaps).toContain("gate lint failed (non-blocking)");
  });

  it("fails closed when gates are off or the run has no quality model", () => {
    const off = clean(gated(plain(true), { status: "off" }));
    const audit = auditDelivery(off, at(9));
    expect(audit.verdict).toBe("fail");
    expect(audit.gaps[0]).toBe("quality gates are off");
    expect(auditDelivery(plain(true), at(9)).verdict).toBe("fail");
    expect(auditDelivery(plain(true), at(9)).changedPaths).toEqual([]);
  });
});

describe("runFinished and nextStep honor pending quality (M3, §5.1 S1-a)", () => {
  it("keeps a gated run open while quality is pending, and lets it finish once gates pass", () => {
    const pending = gated(allDone());
    expect(qualityBlocksFinish(pending)).toBe(true);
    expect(runFinished(pending)).toBe(false);
    const resolved = { ...clean(gated(allDone())), round: 2 };
    expect(qualityBlocksFinish(resolved)).toBe(false);
    // Once gates resolve, the run finishes exactly when the ungated run would.
    expect(runFinished(resolved)).toBe(runFinished({ ...allDone(), round: 2 }));
  });

  it("returns the gates step instead of advancing the run while gates are pending and idle", () => {
    const run = gated(allDone());
    expect(nextStep(run)).toEqual({ kind: "gates", taskIds: ["T1"] });
    const lastRound = { ...run, round: 2 };
    expect(nextStep(lastRound)).toEqual({ kind: "gates", taskIds: ["T1"] });
    expect(nextStep(lastRound).kind).not.toBe("notify-lead");
  });

  it("does not repeat the gates step while a gate run is queued or running (M5)", () => {
    const run = gated(allDone(), { runs: [record({ id: "G8", seq: 8, state: "running", finishedAt: undefined })] });
    expect(activeGateRuns(run)).toHaveLength(1);
    // B2 (QA round 3, PM ruling): the run is blocked and nothing is dispatchable —
    // it waits (the run-level gate executor is S2) instead of ending the round.
    expect(nextStep(run)).toEqual({ kind: "none" });
  });

  it("schedules gates per task: a task with a running gate run waits while others proceed (M3)", () => {
    const blocked = gated(allDone(), { runs: [record({ id: "G8", seq: 8, state: "running", finishedAt: undefined })] });
    expect(dispatchableGates(blocked).map((task) => task.id)).toEqual([]);
    const docs: GateSpec = { id: "docs", kind: "command", command: "txt", title: "Docs", required: true, applies: { files: ["docs/"] }, source: "team" };
    const other = gated(allDone(), { runs: [record({ id: "G8", seq: 8, gateId: "test", taskId: "T2", state: "running", finishedAt: undefined })] }, [TYPECHECK, TEST, docs]);
    expect(dispatchableGates(other).map((task) => task.id)).toEqual(["T1"]);
    expect(nextStep(other)).toEqual({ kind: "gates", taskIds: ["T1"] });
  });

  it("leaves ungated and delegation runs untouched (worker zero-change)", () => {
    const off = gated(allDone(), { status: "off" });
    expect(nextStep(off)).toEqual(nextStep(allDone()));
    expect(nextStep({ ...off, round: 2 })).toEqual(nextStep({ ...allDone(), round: 2 }));
  });
});

describe("run-level gates are judged at run level (B1)", () => {
  const RUNGATE: GateSpec = { id: "delivery", kind: "command", command: "npm run -s build", title: "Delivery build", required: true, source: "lead" };
  const base = () => ({ ...clean(gated(allDone())), round: 2 });
  const withRunGate = (run: Run, records: GateRun[]): Run => ({
    ...run,
    quality: { ...run.quality!, gates: [...run.quality!.gates, RUNGATE], runs: [...run.quality!.runs, ...records] },
  });

  it("blocks the finish while a required run-level gate has no passing record — task verifications never stand in for it", () => {
    const missing = withRunGate(base(), []);
    expect(qualityBlocksFinish(missing)).toBe(true);
    expect(runFinished(missing)).toBe(false);
    const ok = withRunGate(base(), [record({ id: "G7", seq: 7, gateId: "delivery", taskId: null, summary: "built" })]);
    expect(qualityBlocksFinish(ok)).toBe(false);
    expect(runFinished(ok)).toBe(true);
    expect(auditDelivery(ok, at(9)).verdict).toBe("pass");
  });

  it("follows the LATEST run-level record: passed then failed blocks the delivery, failed then passed clears", () => {
    const regressed = withRunGate(base(), [
      record({ id: "G7", seq: 7, gateId: "delivery", taskId: null, summary: "built" }),
      record({ id: "G8", seq: 8, gateId: "delivery", taskId: null, state: "failed", summary: "build broke" }),
    ]);
    const audit = auditDelivery(regressed, at(9));
    expect(audit.verdict).toBe("fail");
    expect(audit.gaps.join("\n")).toContain('run-level gate "delivery" not satisfied (latest: failed)');
    expect(audit.coverage).toContainEqual({ criterion: "Delivery build", gateId: "delivery", state: "failed" });
    expect(qualityBlocksFinish(regressed)).toBe(true);
    expect(runFinished(regressed)).toBe(false);
    const recovered = withRunGate(base(), [
      record({ id: "G7", seq: 7, gateId: "delivery", taskId: null, state: "failed", summary: "build broke" }),
      record({ id: "G8", seq: 8, gateId: "delivery", taskId: null, summary: "built" }),
    ]);
    expect(auditDelivery(recovered, at(9)).verdict).toBe("pass");
    expect(runFinished(recovered)).toBe(true);
  });
});

describe("delegation runs go through gates too (H1)", () => {
  it("keeps a gated delegation run open and returns the gates step before notifying the lead", () => {
    const pending = gated(delegated());
    expect(pendingGates(pending).map((task) => task.id)).toEqual(["T1"]);
    expect(runFinished(pending)).toBe(false);
    expect(nextStep(pending)).toEqual({ kind: "gates", taskIds: ["T1"] });
  });

  it("lets a gated delegation run finish once gates pass, like the ungated one", () => {
    const resolved = clean(gated(delegated()));
    expect(qualityBlocksFinish(resolved)).toBe(false);
    expect(runFinished(resolved)).toBe(true);
    expect(nextStep(resolved)).toEqual(nextStep(delegated()));
  });
});

describe("traceQuality and the flow events", () => {
  it("emits nothing for transient, unchanged, or feature-off states", () => {
    const before = gated(plain(true));
    const running = applyGateResult(before, { ...result({ state: "infra-error" }), state: "passed" }, at(1)).run;
    const queuedOnly = gated(plain(true), { runs: [record({ state: "running", finishedAt: undefined })] });
    expect(traceQuality(queuedOnly, queuedOnly)).toEqual([]);
    expect(traceQuality(null, queuedOnly)).toEqual([]);
    expect(traceQuality(before, before)).toEqual([]);
    expect(running.quality?.runs[0]?.state).toBe("passed");
  });

  it("maps each quality change to its flow event", () => {
    const before = gated(plain(true));
    const afterGate = applyGateResult(before, result(), at(1)).run;
    expect(traceQuality(before, afterGate)).toEqual([expect.objectContaining({ component: "gates", action: "verify", direction: "in", from: "plugin", subject: "T1", note: "typecheck: ok" })]);
    const afterFail = applyGateResult(before, result({ state: "failed", summary: "boom", seq: 2 }), at(1)).run;
    expect(traceQuality(before, afterFail)[0]).toMatchObject({ component: "gates", action: "fail", subject: "T1", note: "typecheck: boom" });
    const waived = { ...before, quality: { ...before.quality!, runs: [record({ state: "waived", by: "user", summary: "pre-existing", waiver: { by: "user", reason: "pre-existing", at: T0 } })] } };
    expect(traceQuality(before, waived)[0]).toMatchObject({ component: "gates", action: "waive", from: "user" });
    // L1: the repair request goes to the agent that will repair, not to nobody.
    const repaired = requestRepair(afterFail, "T1", { gateRunId: "G2", findingIds: ["F1"] }, at(2)).run;
    expect(traceQuality(afterFail, repaired)[0]).toMatchObject({ component: "gates", action: "repair", direction: "out", from: "plugin", to: ["m1"], subject: "T1", note: "repair #1" });
    const attention = { ...afterGate, quality: { ...afterGate.quality!, status: "needs-human" as const } };
    expect(traceQuality(afterGate, attention)[0]).toMatchObject({ component: "gates", action: "attention", note: "needs-human" });
    expect(traceQuality(attention, afterGate)[0]).toMatchObject({ component: "gates", action: "resume", from: "plugin" });
    const auditedRun = { ...afterGate, quality: { ...afterGate.quality!, audit: { at: at(3), by: "plugin" as const, verdict: "pass" as const, tasks: [], coverage: [], changedPaths: [], forbidden: [], findings: { blocker: 0, high: 0, medium: 0, low: 0 }, gaps: [] } } };
    expect(traceQuality(afterGate, auditedRun)[0]).toMatchObject({ component: "audit", action: "verify", subject: "delivery", note: "pass" });
    const withEvidence = { ...before, quality: { ...before.quality!, evidence: changed(["src/api.ts"]) } };
    expect(traceQuality(before, withEvidence)[0]).toMatchObject({ component: "evidence", action: "verify", subject: "E1" });
  });

  it("logs the quality events into the run's flow, in order, and snapshots them", () => {
    const step = (run: Run, change: (current: Run) => Run, seconds: number): Run => {
      const after = change(run);
      return after === run ? run : logEvents(after, traceRun(run, after, "plugin"), at(seconds));
    };
    let run = gated(plain(true), {}, [TYPECHECK, TEST]);
    run = step(run, (current) => applyGateResult(current, result({ state: "failed", summary: "2 errors", seq: 1 }), at(1)).run, 1);
    run = step(run, (current) => requestRepair(current, "T1", { gateRunId: "G1", findingIds: ["F1"] }, at(2)).run, 2);
    run = step(run, (current) => applyGateResult(withVerification(current, "T1", { revision: 1 }), result({ taskRevision: 1, seq: 2, summary: "clean" }), at(3)).run, 3);
    const gates = run.events.filter((event) => event.component === "gates");
    expect(gates.map((event) => [event.seq, event.action, event.subject, event.note])).toEqual([
      [1, "fail", "T1", "typecheck: 2 errors"],
      [2, "repair", "T1", "repair #1"],
      [3, "verify", "T1", "typecheck: clean"],
    ]);
    expect(run.events).toMatchSnapshot();
  });

  it("is pure: quality.ts imports only types from siblings and nothing from node", () => {
    const source = readFileSync(new URL("../src/shared/quality.ts", import.meta.url), "utf8");
    const imports = source.match(/^import .+;$/gm) ?? [];
    expect(imports.length).toBeGreaterThan(0);
    for (const line of imports) expect(line).toMatch(/^import type /);
    expect(source).not.toContain("node:");
  });
});

describe("normalize keeps old runs and old quality shapes working (L2, H4)", () => {
  /** A run exactly as the pre-S1 normalizeRun (7486213) left it on disk. */
  const legacyRun = (over: Partial<Run> = {}): Run => ({
    version: 1,
    id: "R1",
    mode: "team",
    language: "en",
    leadAgentId: "lead1",
    workspaceId: "w",
    title: "Login",
    status: "active",
    round: 1,
    rounds: 2,
    brief,
    members: [],
    posts: [],
    claims: [],
    tasks: [{
      id: "T1",
      title: "Endpoint",
      detail: "",
      role: "api",
      deps: [],
      files: ["src/api.ts"],
      state: "done",
      owner: "m1",
      ownerTitle: "",
      result: "",
      plan: null,
      feedback: "",
      returnedBy: null,
      createdBy: "lead",
      updatedAt: T0,
    }],
    planApproval: false,
    leadInboxSeq: 0,
    leadMailNotified: 0,
    leadReadSeq: 0,
    notifiedRound: 0,
    events: [],
    eventSeq: 0,
    batches: [],
    updatedAt: T0,
    ...over,
  }) as Run;

  it("leaves a run without quality exactly as it was: no quality key, no verification, same behavior", () => {
    const normalized = normalizeRun(legacyRun());
    expect(normalized.quality).toBeUndefined();
    expect(normalized.tasks.every((task) => task.verification === undefined)).toBe(true);
    expect(normalized).toEqual({ ...legacyRun(), tasks: normalized.tasks });
    expect(pendingGates(normalized)).toEqual([]);
    expect(normalizeRun(normalized)).toEqual(normalized);
  });

  it("fills an old-format quality object with the defaults and keeps unknown fields (round-trip)", () => {
    const old = { ...legacyRun(), quality: { futureFlag: true } } as unknown as Run;
    const normalized = normalizeRun(old);
    expect(normalized.quality).toMatchObject({ version: 1, status: "active", gates: [], runs: [], evidence: [], repairs: [], outOfScope: [], allowedArtifacts: [], budget: { max: MAX_REPAIRS, used: 0 } });
    expect((normalized.quality as unknown as { futureFlag?: boolean }).futureFlag).toBe(true);
    // And a task verification that predates the revision field still normalizes.
    const withOldVerification = withVerification(normalized, "T1", { state: "passed" });
    const twice = normalizeRun({ ...withOldVerification, quality: { ...withOldVerification.quality!, version: 1 } });
    expect(twice.tasks.find((task) => task.id === "T1")?.verification).toMatchObject({ state: "passed", revision: 0, gateRuns: [] });
  });

  it("maps legacy quality fields onto the §3.2 contract (agentId→by, message→problem, kinds, by/at)", () => {
    const legacy = {
      gates: [{ id: "typecheck", kind: "command", command: "npm run -s typecheck", required: true, source: "team" }],
      runs: [{ id: "G1", seq: 1, gateId: "typecheck", taskId: "T1", taskRevision: 0, state: "passed", startedAt: T0, finishedAt: T0, agentId: "m2", evidence: [], findings: [{ id: "F1", severity: "info", message: "nit", resolved: false }] }],
      evidence: [{ id: "E1", kind: "log-tail", by: "plugin", at: T0, content: "log line" }],
      repairs: [{ seq: 1, taskId: "T1", revision: 0, by: "m1", at: T0, cause: { gateRunId: "G1" } }],
    };
    const normalized = normalizeQuality(legacy)!;
    expect(normalized.version).toBe(1);
    // QA round 6 (②): an unknown severity no longer escalates — the RECORD
    // becomes invalid (fail-closed) and the raw severity is kept as diagnostics.
    expect(normalized.runs[0]).toMatchObject({ state: "invalid", by: "m2", kind: "command", digest: "", summary: "", findings: [{ severity: "info", problem: "nit", resolved: false }] });
    expect(normalized.evidence[0]).toMatchObject({ kind: "gate-output", capturedBy: "plugin", capturedAt: T0 });
    expect(normalized.repairs[0]?.cause).toEqual({ gateRunId: "G1", findingIds: [] });
    expect(normalizeQuality(normalized)).toEqual(normalized);
  });

  it("keeps a full quality model intact through normalize", () => {
    const run = clean(gated(plain(true)));
    expect(normalizeRun(run).quality).toEqual(run.quality);
  });

  it("accepts runs the frozen 7486213 normalizeRun had not touched yet (M4)", () => {
    // A raw run from the createRun era: tasks still lack the feedback/returnedBy fields
    // that the old normalizeRun filled in — the new one must land on the same shape.
    const raw = {
      ...legacyRun(),
      tasks: [{ id: "T1", title: "Endpoint", detail: "", role: "api", deps: [], files: ["src/api.ts"], state: "done", owner: "m1", ownerTitle: "", result: "", plan: null, createdBy: "lead", updatedAt: T0 }],
    } as unknown as Run;
    expect(normalizeRun(raw)).toEqual(legacyRun());
    expect(normalizeRun(normalizeRun(raw))).toEqual(legacyRun());
  });

  it("fills required fields on legacy gate runs and sanitizes the budget (H6)", () => {
    const legacy = {
      runs: [
        { gateId: "typecheck", kind: "command", startedAt: T0, finishedAt: T0, summary: "", evidence: [], findings: [] },
        { seq: 7, gateId: "test", kind: "command", state: "bogus", startedAt: T0, finishedAt: T0, summary: "", evidence: [], findings: [] },
      ],
      budget: { max: Number.NaN, used: -2 },
    } as unknown as Parameters<typeof normalizeQuality>[0];
    const normalized = normalizeQuality(legacy)!;
    expect(normalized.runs[0]).toMatchObject({ id: "G0", seq: 0, taskId: null, taskRevision: 0, state: "invalid" });
    expect(normalized.runs[1]).toMatchObject({ id: "G7", seq: 7, taskId: null, taskRevision: 0, state: "invalid" });
    expect(normalized.budget).toEqual({ max: MAX_REPAIRS, used: 0 });
  });
});

describe("round 3 QA: finish and scheduling stay fail-closed (B1/B2/B3)", () => {
  const RUNGATE: GateSpec = { id: "smoke", kind: "command", command: "npm run smoke", title: "Smoke", required: true, source: "lead" };
  const verified = () => ({ ...clean(gated(allDone())), round: 2 });
  const addGate = (run: Run, gate: GateSpec): Run => ({ ...run, quality: { ...run.quality!, gates: [...run.quality!.gates, gate] } });
  const withoutAcceptance = (run: Run): Run => ({
    ...run,
    quality: { ...run.quality!, runs: run.quality!.runs.filter((entry) => !entry.gateId.startsWith("acceptance:")) },
  });

  // B1 (QA probe 1): a required acceptance gate with no valid result must keep
  // the run open and the scheduler quiet.
  it("blocks the finish while a required acceptance gate has no valid result", () => {
    const run = withoutAcceptance(verified());
    expect(qualityBlocksFinish(run)).toBe(true);
    expect(runFinished(run)).toBe(false);
    expect(nextStep(run)).toEqual({ kind: "none" }); // not notify-lead, not next-round
    expect(auditDelivery(run, at(9)).verdict).toBe("fail");
  });

  // B1 (QA probe 4): an acceptance passes only together with a valid latest
  // result of the command gate it is bound to — the pair, never either alone.
  it("judges an acceptance together with the latest result of its bound command gate", () => {
    // The bound command gate is optional, so the run-level required sweep does
    // not fire and the pair check below is what blocks — isolated, not doubled.
    const gates = resolveGates({ gates: [{ ...RUNGATE, required: false }] }, brief); // [smoke, acceptance:1, acceptance:2]
    // Keep the two task-gate records the fixture's verifications cite, drop the
    // old acceptance records, and let each variant bring its own gate results.
    const taskRuns = verified().quality!.runs.filter((entry) => entry.gateId === "typecheck" || entry.gateId === "test");
    const withRuns = (extra: GateRun[]): Run => ({ ...verified(), quality: { ...verified().quality!, gates, runs: [...taskRuns, ...extra] } });
    const acceptances = [
      record({ id: "G7", seq: 7, gateId: "acceptance:1", kind: "acceptance", taskId: null, summary: "ok" }),
      record({ id: "G8", seq: 8, gateId: "acceptance:2", kind: "acceptance", taskId: null, summary: "ok" }),
    ];
    expect(qualityBlocksFinish(withRuns([]))).toBe(true);
    const unbacked = withRuns(acceptances);
    expect(qualityBlocksFinish(unbacked)).toBe(true);
    expect(runFinished(unbacked)).toBe(false);
    expect(nextStep(unbacked)).toEqual({ kind: "none" });
    const failed = withRuns([record({ id: "G9", seq: 9, gateId: "smoke", taskId: null, state: "failed", summary: "nope" }), ...acceptances]);
    expect(qualityBlocksFinish(failed)).toBe(true);
    expect(runFinished(failed)).toBe(false);
    const ok = withRuns([record({ id: "G9", seq: 9, gateId: "smoke", taskId: null, summary: "ok" }), ...acceptances]);
    expect(qualityBlocksFinish(ok)).toBe(false);
    expect(runFinished(ok)).toBe(true);
  });

  it("escalates an acceptance infra-error to needs-human and keeps the run open", () => {
    const run = applyGateResult(verified(), { gateId: "acceptance:1", taskId: null, taskRevision: 0, state: "infra-error", summary: "runner down" }, at(1)).run;
    expect(run.quality!.status).toBe("needs-human");
    expect(qualityBlocksFinish(run)).toBe(true);
    expect(runFinished(run)).toBe(false);
    expect(nextStep(run)).toEqual({ kind: "none" });
  });

  // Self-adversarial matrix (QA round 3): acceptance stale × no dispatch ×
  // team/delegation, acceptance failed × dispatchable, run-level stale.
  it("acceptance stale blocks finish and scheduling in team and delegation runs", () => {
    const staleAcceptances = verified().quality!.runs.map((entry) => (entry.gateId.startsWith("acceptance:") ? { ...entry, state: "stale" as const } : entry));
    const team: Run = { ...verified(), quality: { ...verified().quality!, runs: staleAcceptances } };
    expect(qualityBlocksFinish(team)).toBe(true);
    expect(runFinished(team)).toBe(false);
    expect(nextStep(team)).toEqual({ kind: "none" }); // not notify-lead, not next-round
    expect(qualityStatus(team)).toBe("awaiting-run-gates");
    const delegation = withoutAcceptance(clean(gated(delegated())));
    const delegationStale: Run = {
      ...delegation,
      quality: { ...delegation.quality!, runs: [...delegation.quality!.runs, record({ id: "G9", seq: 9, gateId: "acceptance:1", kind: "acceptance", taskId: null, state: "stale" })] },
    };
    expect(qualityBlocksFinish(delegationStale)).toBe(true);
    expect(runFinished(delegationStale)).toBe(false);
    expect(nextStep(delegationStale)).toEqual({ kind: "none" });
  });

  it("acceptance failed still dispatches a pending task, then blocks (matrix)", () => {
    const docs: GateSpec = { id: "docs", kind: "command", command: "txt", title: "Docs", required: true, applies: { files: ["docs/"] }, source: "team" };
    const run = applyGateResult(addGate(verified(), docs), { gateId: "acceptance:1", taskId: null, taskRevision: 0, state: "failed", summary: "nope" }, at(1)).run;
    expect(qualityBlocksFinish(run)).toBe(true);
    expect(runFinished(run)).toBe(false);
    expect(nextStep(run)).toEqual({ kind: "gates", taskIds: ["T2"] });
    expect(nextStep(run).kind).not.toBe("notify-lead");
  });

  it("a run-level gate record in state stale blocks like a missing one (matrix)", () => {
    const run: Run = { ...addGate(verified(), RUNGATE), quality: { ...addGate(verified(), RUNGATE).quality!, runs: [...addGate(verified(), RUNGATE).quality!.runs, record({ id: "G9", seq: 9, gateId: "smoke", taskId: null, state: "stale" })] } };
    expect(qualityBlocksFinish(run)).toBe(true);
    expect(runFinished(run)).toBe(false);
    expect(nextStep(run)).toEqual({ kind: "none" });
    expect(qualityStatus(run)).toBe("awaiting-run-gates");
  });

  it("blocks on a waived acceptance that carries no waiver, and flags the protocol breach", () => {
    const run = verified();
    const bare = {
      ...run,
      quality: { ...run.quality!, runs: run.quality!.runs.map((entry) => (entry.id === "G3" ? { ...entry, state: "waived" as const, waiver: undefined } : entry)) },
    };
    expect(qualityBlocksFinish(bare)).toBe(true);
    expect(runFinished(bare)).toBe(false);
    expect(nextStep(bare)).toEqual({ kind: "none" });
    const probed = applyGateResult(bare, result({ summary: "recheck" }), at(1)).run;
    expect(probed.quality!.status).toBe("needs-human");
  });

  // B2 (QA probe 2): blocked with nothing dispatchable waits — status names
  // the gate kind it waits on so the S2 run-level executor has its basis.
  it("waits on run-level gates: missing and queued both return none", () => {
    const missing = addGate(verified(), RUNGATE);
    expect(qualityBlocksFinish(missing)).toBe(true);
    expect(runFinished(missing)).toBe(false);
    expect(nextStep(missing)).toEqual({ kind: "none" }); // not notify-lead
    const probed = applyGateResult(missing, result({ summary: "recheck" }), at(1)).run;
    expect(probed.quality!.status).toBe("awaiting-run-gates");
    const queued: Run = { ...missing, quality: { ...missing.quality!, runs: [...missing.quality!.runs, record({ id: "G9", seq: 9, gateId: "smoke", taskId: null, state: "queued" })] } };
    expect(qualityStatus(queued)).toBe("awaiting-run-gates");
    expect(nextStep(queued)).toEqual({ kind: "none" });
    expect(runFinished(queued)).toBe(false);
  });

  it("waits on active task gates instead of starting the next round", () => {
    const run: Run = { ...verified(), quality: { ...verified().quality!, runs: [...verified().quality!.runs, record({ id: "G8", seq: 8, gateId: "typecheck", state: "running" })] } };
    expect(qualityStatus(run)).toBe("awaiting-task-gates");
    expect(nextStep(run)).toEqual({ kind: "none" }); // not next-round
    expect(runFinished(run)).toBe(false);
  });

  it("still dispatches other pending tasks while one gate run is active (M3 unchanged)", () => {
    const docs: GateSpec = { id: "docs", kind: "command", command: "txt", title: "Docs", required: true, applies: { files: ["docs/"] }, source: "team" };
    const base = addGate(verified(), docs);
    const run: Run = { ...base, quality: { ...base.quality!, runs: [...base.quality!.runs, record({ id: "G8", seq: 8, gateId: "typecheck", state: "running" })] } };
    expect(run.quality!.status).toBe("active");
    expect(nextStep(run)).toEqual({ kind: "gates", taskIds: ["T2"] });
  });

  it("delegation runs wait the same way", () => {
    const noAcceptance = withoutAcceptance(clean(gated(delegated())));
    expect(runFinished(noAcceptance)).toBe(false);
    expect(nextStep(noAcceptance)).toEqual({ kind: "none" });
    const blocked = addGate(noAcceptance, RUNGATE);
    expect(qualityBlocksFinish(blocked)).toBe(true);
    expect(nextStep(blocked)).toEqual({ kind: "none" });
  });

  it("never lets a gate id collision silently drop a required acceptance (B3)", () => {
    // An explicit acceptance and a command sharing one id conflict — that throws.
    expect(() => resolveGates({ gates: [
      { id: "acc", kind: "acceptance", title: "a", commandGateId: "c1", required: true, source: "team" },
      { id: "acc", kind: "command", command: "x", title: "Sneaky", required: true, source: "team" },
      { id: "c1", kind: "command", command: "x", title: "C1", required: true, source: "team" },
    ] }, null)).toThrow(/conflicting/);
    // Two commands with one id conflict; an exact duplicate dedupes silently.
    expect(() => resolveGates({ gates: [TYPECHECK, { ...TYPECHECK, command: "other" }] }, null)).toThrow(/conflicting/);
    expect(resolveGates({ gates: [TYPECHECK, { ...TYPECHECK }] }, null).map((gate) => gate.id)).toEqual(["typecheck"]);
    // Two acceptances with one id but different bindings conflict.
    expect(() => resolveGates({ gates: [
      { id: "acc", kind: "acceptance", title: "a", commandGateId: "c1", required: true, source: "team" },
      { id: "acc", kind: "acceptance", title: "b", commandGateId: "c2", required: true, source: "team" },
      { id: "c1", kind: "command", command: "x", title: "C1", required: true, source: "team" },
      { id: "c2", kind: "command", command: "y", title: "C2", required: true, source: "team" },
    ] }, null)).toThrow(/conflicting/);
    // The brief's auto ids skip ids the team already took.
    const gates = resolveGates({ gates: [{ id: "acceptance:1", kind: "command", command: "npm test", title: "T", required: true, source: "team" }] }, brief);
    expect(gates.map((gate) => gate.id)).toEqual(["acceptance:1", "acceptance:2", "acceptance:3"]);
    expect(gates.filter((gate) => gate.kind === "acceptance")).toHaveLength(2);
  });
});

describe("round 4 QA: full gate identity and one waiver predicate (B1)", () => {
  const waiver = { by: "user" as const, reason: "accepted", at: T0 };
  const verified = () => ({ ...clean(gated(allDone())), round: 2 });

  it("treats same-id redeclarations that differ in any semantic field as conflicts (B1)", () => {
    const conflicting = (over: Partial<Omit<GateSpec, "kind">>) => resolveGates({ gates: [{ ...TYPECHECK, ...over } as GateSpec] }, null, [{ ...TYPECHECK }]);
    expect(() => conflicting({ required: false })).toThrow(/conflicting/); // optional → required downgrade
    expect(() => conflicting({ applies: { files: ["docs/"] } })).toThrow(/conflicting/);
    expect(() => conflicting({ timeoutMs: 5_000 })).toThrow(/conflicting/);
    expect(() => conflicting({ title: "Other" })).toThrow(/conflicting/);
    expect(() => conflicting({ source: "lead" })).toThrow(/conflicting/);
    // A required acceptance must not be downgraded to optional by a redeclaration.
    const acceptance: GateSpec = { id: "acc", kind: "acceptance", title: "a", commandGateId: "c1", required: true, source: "team" };
    expect(() =>
      resolveGates(
        { gates: [{ ...acceptance, required: false }, acceptance, { id: "c1", kind: "command", command: "x", title: "C1", required: true, source: "team" }] },
        null,
      ),
    ).toThrow(/conflicting/);
    // Redeclarations that are identical after normalization still dedupe.
    expect(resolveGates({ gates: [{ ...TYPECHECK, timeoutMs: 5_000 }, { ...TYPECHECK, timeoutMs: 5_000 }] }, null).map((gate) => gate.id)).toEqual(["typecheck"]);
  });

  it("judges acceptance waivers with one predicate at finish and in the audit (B1)", () => {
    // Direction 1 (QA probe): acceptance passed + bound command valid-waived →
    // finish allows AND the audit passes with no bound-gate violation.
    const boundWaived: Run = {
      ...verified(),
      quality: { ...verified().quality!, runs: verified().quality!.runs.map((entry) => (entry.id === "G1" ? { ...entry, state: "waived" as const, waiver } : entry)) },
    };
    expect(qualityBlocksFinish(boundWaived)).toBe(false);
    expect(runFinished(boundWaived)).toBe(true);
    const auditAllowed = auditDelivery(boundWaived, at(9));
    expect(auditAllowed.verdict).toBe("pass");
    expect(auditAllowed.gaps.join("\n")).not.toContain("bound command gate");
    // Direction 2 (QA probe): acceptance valid-waived + bound command missing →
    // finish blocks AND the audit fails with the same pair predicate.
    const accWaived: Run = {
      ...verified(),
      quality: {
        ...verified().quality!,
        runs: verified().quality!.runs.filter((entry) => entry.id !== "G1").map((entry) => (entry.id === "G3" ? { ...entry, state: "waived" as const, waiver } : entry)),
      },
    };
    expect(qualityBlocksFinish(accWaived)).toBe(true);
    expect(runFinished(accWaived)).toBe(false);
    const auditBlocked = auditDelivery(accWaived, at(9));
    expect(auditBlocked.verdict).toBe("fail");
    expect(auditBlocked.gaps.join("\n")).toContain("bound command gate typecheck has no valid result");
  });

  it("never finishes a gated run its own audit would fail (invariant)", () => {
    const waiverize = (ids: string[]) => ({ ...verified(), quality: { ...verified().quality!, runs: verified().quality!.runs.map((entry) => (ids.includes(entry.id) ? { ...entry, state: "waived" as const, waiver } : entry)) } });
    const satisfied: Run[] = [verified(), waiverize(["G1"]), waiverize(["G1", "G3"])];
    for (const run of satisfied) {
      expect(runFinished(run)).toBe(true);
      expect(auditDelivery(run, at(9)).verdict).toBe("pass");
    }
  });
});

describe("round 5 QA: waiver shape, derived status, semantic compares", () => {
  const SMOKE: GateSpec = { id: "smoke", kind: "command", command: "npm run smoke", title: "Smoke", required: false, source: "lead" };
  const validWaiver = { by: "user" as const, reason: "accepted", at: T0 };
  // The QA round-5 scan's waiver shapes: omitted, null, false, "", {}, valid.
  const shapes: unknown[] = [undefined, null, false, "", {}, validWaiver];
  const valid = (w: unknown): boolean =>
    typeof w === "object" && w !== null &&
    (w as { by?: unknown }).by === "user" &&
    typeof (w as { reason?: unknown }).reason === "string" && ((w as { reason?: unknown }).reason as string).trim().length > 0 &&
    typeof (w as { at?: unknown }).at === "string" && !Number.isNaN(Date.parse((w as { at?: unknown }).at as string));
  const satisfied = (state: "passed" | "waived", waiver: unknown) => state === "passed" || (state === "waived" && valid(waiver));

  /** A finished-to-audit-consistent run whose acceptance pair carries the given states/waivers (the bound command is run-level, so task verifications stay clean). */
  const pairRun = (accState: "passed" | "waived", boundState: "passed" | "waived", accWaiver: unknown, boundWaiver: unknown): Run => {
    const base = clean(gated(allDone(), {}, [SMOKE]));
    const taskRuns = base.quality!.runs.filter((entry) => entry.gateId === "typecheck" || entry.gateId === "test");
    const runs: GateRun[] = [
      ...taskRuns,
      record({ id: "G5", seq: 5, gateId: "smoke", kind: "command", taskId: null, state: boundState, waiver: boundWaiver as GateRun["waiver"] }),
      record({ id: "G6", seq: 6, gateId: "acceptance:1", kind: "acceptance", taskId: null, state: accState, waiver: accWaiver as GateRun["waiver"] }),
      record({ id: "G7", seq: 7, gateId: "acceptance:2", kind: "acceptance", taskId: null, state: "passed" }),
    ];
    const quality = normalizeQuality({ ...base.quality!, runs })!;
    return { ...base, round: 2, quality: { ...quality, status: "active" } }; // final round; stored status stays "active": finish must derive needs-human itself
  };

  it("144-shape waiver scan: invalid waivers never finish, finish and audit never disagree (B1)", () => {
    let invalidFinished = 0;
    let conflicts = 0;
    for (const accState of ["passed", "waived"] as const) {
      for (const boundState of ["passed", "waived"] as const) {
        for (const accWaiver of shapes) {
          for (const boundWaiver of shapes) {
            const run = pairRun(accState, boundState, accWaiver, boundWaiver);
            const expected = satisfied(accState, accWaiver) && satisfied(boundState, boundWaiver);
            const finished = runFinished(run);
            const audit = auditDelivery(run, at(9));
            if (!expected) invalidFinished += finished ? 1 : 0;
            if (finished !== expected || qualityBlocksFinish(run) !== !expected) conflicts += 1;
            expect(finished).toBe(expected);
            expect(qualityBlocksFinish(run)).toBe(!expected);
            if (finished) {
              expect(audit.verdict).toBe("pass");
              expect(qualityStatus(run)).not.toBe("needs-human");
            } else {
              expect(audit.verdict).not.toBe("pass");
              expect(nextStep(run).kind).not.toBe("notify-lead");
            }
          }
        }
      }
    }
    expect(invalidFinished).toBe(0);
    expect(conflicts).toBe(0);
  });

  it("normalizes a malformed waiver to a missing one and fails the record closed (B1)", () => {
    const quality = normalizeQuality({
      gates: [TYPECHECK],
      runs: [
        record({ id: "G1", gateId: "typecheck", taskId: "T1", state: "waived", waiver: null as unknown as GateRun["waiver"] }),
        record({ id: "G2", seq: 2, gateId: "typecheck", taskId: "T1", state: "passed", waiver: {} as unknown as GateRun["waiver"] }),
      ],
    })!;
    expect(quality.runs[0]).toMatchObject({ state: "invalid", waiver: undefined });
    expect(quality.runs[1]).toMatchObject({ state: "passed", waiver: undefined });
    const run = { ...clean(gated(plain(true))), quality: { ...clean(gated(plain(true))).quality!, runs: [quality.runs[0]!] } };
    expect(runFinished(run)).toBe(false);
    expect(auditDelivery(run, at(9)).verdict).not.toBe("pass");
  });

  it("finish follows the derived status: a stored 'active' cannot hide derived needs-human (B2)", () => {
    const base = clean(gated(allDone()));
    const bare: Run = {
      ...base,
      quality: { ...base.quality!, status: "active", runs: base.quality!.runs.map((entry) => (entry.id === "G3" ? { ...entry, state: "waived" as const, waiver: undefined } : entry)) },
    };
    expect(qualityStatus(bare)).toBe("needs-human"); // derived sees the protocol breach
    expect(qualityBlocksFinish(bare)).toBe(true);
    expect(runFinished(bare)).toBe(false);
    expect(nextStep(bare)).toEqual({ kind: "none" });
    // And a persisted needs-human still blocks even if the data re-derives clean.
    const persisted: Run = { ...base, quality: { ...base.quality!, status: "needs-human" } };
    expect(qualityBlocksFinish(persisted)).toBe(true);
    expect(runFinished(persisted)).toBe(false);
  });

  it("applies compares semantically: order, key order, and duplicates dedupe; real differences conflict (M)", () => {
    const dedupe = (a: GateSpec["applies"], b: GateSpec["applies"]) => resolveGates({ gates: [{ ...TYPECHECK, applies: a }, { ...TYPECHECK, applies: b }] }, null).map((gate) => gate.id);
    expect(dedupe({ files: ["src/", "docs/"] }, { files: ["docs/", "src/"] })).toEqual(["typecheck"]);
    expect(dedupe({ files: ["src/", "src/"] }, { files: ["src/"] })).toEqual(["typecheck"]);
    expect(dedupe({ roles: ["api"], files: ["src/"] }, { files: ["src/"], roles: ["api"] })).toEqual(["typecheck"]);
    expect(() => resolveGates({ gates: [{ ...TYPECHECK, applies: { files: ["src/"] } }, { ...TYPECHECK, applies: { files: ["docs/"] } }] }, null)).toThrow(/conflicting/);
    expect(() => resolveGates({ gates: [{ ...TYPECHECK, applies: { files: ["src/"] } }, { ...TYPECHECK, applies: undefined }] }, null)).toThrow(/conflicting/); // files vs none is a real difference
  });

  it("title compares trimmed; case differences still conflict (L)", () => {
    expect(resolveGates({ gates: [{ ...TYPECHECK, title: "Typecheck " }, { ...TYPECHECK }] }, null).map((gate) => gate.id)).toEqual(["typecheck"]);
    expect(resolveGates({ gates: [{ ...TYPECHECK }, { ...TYPECHECK, title: " Typecheck" }] }, null).map((gate) => gate.id)).toEqual(["typecheck"]);
    expect(() => resolveGates({ gates: [{ ...TYPECHECK, title: "typecheck" }, { ...TYPECHECK }] }, null)).toThrow(/conflicting/);
  });

  it("malformed optional fields fail closed across GateRun/Evidence/Finding/GateSpec (self-adversarial)", () => {
    const junk: unknown[] = [null, false, "", 0, NaN, [], {}];
    // A waived record with any junk waiver can never satisfy a gate.
    for (const shape of junk) {
      const base = clean(gated(plain(true)));
      const bare: Run = { ...base, quality: { ...base.quality!, runs: base.quality!.runs.map((entry) => (entry.id === "G3" ? { ...entry, state: "waived" as const, waiver: shape as GateRun["waiver"] } : entry)) } };
      expect(runFinished(bare)).toBe(false);
      expect(auditDelivery(bare, at(9)).verdict).not.toBe("pass");
      // A junk state on a task's required record normalizes fail-closed (invalid), never passes.
      const junkState = { ...base, quality: normalizeQuality({ ...base.quality!, runs: base.quality!.runs.map((entry) => (entry.id === "G1" ? { ...entry, state: shape } : entry)) })! };
      expect(junkState.quality!.runs.find((entry) => entry.id === "G1")?.state).toBe("invalid");
      expect(runFinished(junkState)).toBe(false);
    }
    // Junk changed-paths content is malformed, not silently ignored.
    for (const content of ["null", "3", '"str"', "{}"]) {
      const base = clean(gated(plain(true)));
      const entry = { id: "E9", kind: "changed-paths" as const, content, capturedAt: T0, capturedBy: "plugin" };
      const bad = auditDelivery({ ...base, quality: { ...base.quality!, evidence: [...base.quality!.evidence, entry] } }, at(9));
      expect(bad.verdict).toBe("fail");
      expect(bad.gaps.join("\n")).toContain("E9 is malformed");
    }
    // QA round 6 (②): an unknown severity no longer escalates — the RECORD
    // becomes invalid (fail-closed, both paths) and raw severities are kept.
    const quality = normalizeQuality({
      gates: [TYPECHECK],
      runs: [record({ id: "G1", gateId: "typecheck", taskId: "T1", state: "failed", findings: [
        { id: "F1", severity: "fatal", problem: "unknown" },
        { id: "F2", problem: "missing" },
        { id: "F3", severity: "medium", problem: "ok", resolved: true },
      ] as unknown as GateRun["findings"] })],
    })!;
    expect(quality.runs[0]!.state).toBe("invalid");
    expect(quality.runs[0]!.findings.map((finding) => finding.severity)).toEqual(["fatal", undefined, "medium"]);
    // Junk GateSpec fields normalize (required/timeout), but junk APPLIES is a
    // declaration error in resolveGates — no more silent widening to run level.
    const gates = resolveGates({ gates: [{ id: "wide", kind: "command", command: "x", title: "Wide", required: "yes", timeoutMs: NaN, source: "team" } as unknown as GateSpec] }, null);
    expect(gates[0]).toMatchObject({ required: true, timeoutMs: DEFAULT_TIMEOUT_MS });
    expect(() => resolveGates({ gates: [{ id: "wide", kind: "command", command: "x", title: "Wide", required: true, applies: { files: null }, source: "team" } as unknown as GateSpec] }, null)).toThrow(/malformed applies/);
  });
});

describe("round 6 QA: one delivery predicate, junk severity/applies", () => {
  // QA's round-6 probe, turned into a permanent invariant test: every gated
  // state combination must satisfy runFinished=true ⇔ audit=pass, and an
  // unfinished run must never notify the lead. Run this FIRST every round.
  const SCAN_STATES = ["passed", "waived-valid", "waived-null", "waived-false", "waived-empty", "waived-junk", "failed", "invalid", "infra-error", "missing"] as const;
  const SCAN_SEVERITIES = ["none", "blocker", "high", "medium", "low", "junk"] as const;
  const pairOk = (state: (typeof SCAN_STATES)[number]) => state === "passed" || state === "waived-valid";
  const severityBlocks = (severity: (typeof SCAN_SEVERITIES)[number]) => severity === "blocker" || severity === "high" || severity === "junk";
  const SMOKE_CMD: GateSpec = { id: "smoke", kind: "command", command: "npm run -s smoke", title: "Smoke", required: true, source: "team" };
  const SMOKE_ACC: GateSpec = { id: "smoke-acc", kind: "acceptance", commandGateId: "smoke", title: "Smoke passes", required: true, source: "lead" };

  const scanRun = (mode: "team" | "delegation", accState: (typeof SCAN_STATES)[number], boundState: (typeof SCAN_STATES)[number], severity: (typeof SCAN_SEVERITIES)[number]): Run => {
    const plain = mode === "team" ? { ...allDone(), round: 2 } : delegated();
    const run = clean(gated(plain, {}, [TYPECHECK, TEST, SMOKE_CMD]));
    const runs: GateRun[] = run.quality!.runs.map((entry) =>
      severity !== "none" && entry.gateId === "typecheck"
        ? { ...entry, findings: [{ id: "F1", severity: severity === "junk" ? "fatal" : severity, problem: "scan finding", resolved: false } as unknown as GateRun["findings"][number]] }
        : entry,
    );
    const waiverOf = (state: (typeof SCAN_STATES)[number]): GateRun["waiver"] | false => {
      if (state === "waived-valid") return { by: "user", reason: "signed off by the lead", at: at(8) };
      if (state === "waived-null") return null as unknown as GateRun["waiver"];
      if (state === "waived-false") return false as unknown as GateRun["waiver"];
      if (state === "waived-empty") return { by: "user", reason: "", at: at(8) };
      if (state === "waived-junk") return { nope: true } as unknown as GateRun["waiver"];
      return false;
    };
    const addPair = (gateId: string, state: (typeof SCAN_STATES)[number], id: string, seq: number, kind: "command" | "acceptance"): void => {
      if (state === "missing") return;
      const over: Partial<GateRun> = { id, seq, gateId, kind, taskId: null, state: (state.startsWith("waived-") ? "waived" : state) as GateRun["state"] };
      const waiver = waiverOf(state);
      if (waiver !== false) over.waiver = waiver;
      runs.push(record(over));
    };
    addPair("smoke", boundState, "GS1", 10, "command");
    addPair("smoke-acc", accState, "GS2", 11, "acceptance");
    // The persisted path (what the plugin reads back from disk) is what QA probed.
    const quality = normalizeQuality({ ...run.quality!, gates: [...run.quality!.gates, SMOKE_ACC], runs, status: "active" })!;
    return { ...run, quality };
  };

  it("invariant scan: runFinished=true ⇔ audit=pass across the gated state space (1200 combos)", () => {
    let combos = 0;
    for (const mode of ["team", "delegation"] as const)
      for (const accState of SCAN_STATES)
        for (const boundState of SCAN_STATES)
          for (const severity of SCAN_SEVERITIES) {
            combos += 1;
            const label = `${mode}/${accState}/${boundState}/${severity}`;
            const run = scanRun(mode, accState, boundState, severity);
            const finished = runFinished(run);
            const audit = auditDelivery(run, at(9));
            expect(finished, `${label} || gaps: ${finished ? "" : audit.gaps.join(" | ")}`).toBe(pairOk(accState) && pairOk(boundState) && !severityBlocks(severity));
            expect(audit.verdict === "pass", label).toBe(finished);
            expect(qualityBlocksFinish(run), label).toBe(audit.verdict !== "pass");
            expect(nextStep(run).kind === "notify-lead", label).toBe(finished);
            if (finished) expect(qualityStatus(run), label).not.toBe("needs-human");
          }
    expect(combos).toBe(1200);
  });

  it("an unresolved blocker/high finding blocks finish and fails the audit until resolved (①)", () => {
    const base = { ...clean(gated(allDone())), round: 2 };
    const withFinding = { ...base, quality: { ...base.quality!, runs: base.quality!.runs.map((entry) => (entry.id === "G1" ? { ...entry, findings: [{ id: "F1", severity: "high" as const, problem: "leak", resolved: false }] } : entry)) } };
    expect(runFinished(withFinding)).toBe(false);
    const audit = auditDelivery(withFinding, at(9));
    expect(audit.verdict).toBe("fail");
    expect(audit.gaps.join("\n")).toContain("1 unresolved blocker/high finding(s)");
    const resolved = { ...withFinding, quality: { ...withFinding.quality!, runs: withFinding.quality!.runs.map((entry) => (entry.id === "G1" ? { ...entry, findings: entry.findings.map((finding) => ({ ...finding, resolved: true })) } : entry)) } };
    expect(runFinished(resolved), `gaps: ${auditDelivery(resolved, at(9)).gaps.join(" | ")}`).toBe(true);
    expect(auditDelivery(resolved, at(9)).verdict).toBe("pass");
  });

  it("junk severity on the live path makes the record invalid and blocks delivery (② live)", () => {
    const run = clean(gated(allDone()));
    const bad = applyGateResult(run, result({ state: "passed", summary: "looks fine", findings: [{ id: "F1", severity: "fatal", problem: "junk severity" }] as unknown as GateResultInput["findings"] }), at(5));
    expect(bad.run.quality!.runs.find((entry) => entry.gateId === "typecheck" && entry.taskId === "T1" && entry.seq > 4)?.state).toBe("invalid");
    expect(runFinished(bad.run)).toBe(false);
    expect(auditDelivery(bad.run, at(6)).verdict).not.toBe("pass");
  });

  it("a malformed applies spec is a declaration error in resolveGates (③ live)", () => {
    for (const applies of [null, 42, "src/", {}, { files: null }, { files: 42 }, { files: ["src/"], extras: true }]) {
      expect(() => resolveGates({ gates: [{ ...TYPECHECK, applies } as unknown as GateSpec] }, null), JSON.stringify(applies)).toThrow(/malformed applies/);
    }
    // Valid shapes still resolve and sanitize (dedupe, order-insensitive).
    expect(resolveGates({ gates: [{ ...TYPECHECK, applies: { files: ["src/", "src/"] } }] }, null)[0]?.applies).toEqual({ files: ["src/"] });
  });

  it("persisted junk applies normalize to missing and the gate can no longer be released by task records (③ persisted)", () => {
    const quality = normalizeQuality({
      version: 1,
      outOfScope: [],
      allowedArtifacts: [],
      gates: [{ ...TYPECHECK, applies: { files: 42 } } as unknown as GateSpec],
      runs: [record({}), record({ id: "G2", seq: 2, gateId: "test" })],
      evidence: [],
      repairs: [],
      budget: { max: 3, used: 0 },
      status: "active",
    })!;
    expect(quality.gates[0]?.applies).toBeUndefined();
    const run = { ...clean(gated(allDone())), quality };
    expect(runFinished(run)).toBe(false);
    const audit = auditDelivery(run, at(9));
    expect(audit.verdict).toBe("fail");
    expect(audit.gaps.join("\n")).toContain('run-level gate "typecheck" not satisfied');
  });
});

describe("v1.2 alignment: invalidReason markers, global invalid scan, replay idempotency", () => {
  it("live junk severity stores invalidReason=malformed-finding (derived, never self-reported)", () => {
    const run = clean(gated(allDone()));
    const bad = applyGateResult(
      run,
      result({ state: "passed", summary: "looks fine", findings: [{ id: "F1", severity: "fatal", problem: "junk" }] as unknown as GateResultInput["findings"] }),
      at(5),
    );
    const invalid = bad.run.quality!.runs.find((entry) => entry.state === "invalid");
    expect(invalid?.invalidReason).toBe("malformed-finding");
  });

  it("persisted junk severity/junk waiver normalize with the derived invalidReason (B/D)", () => {
    const junkSeverity = normalizeQuality({
      version: 1, outOfScope: [], allowedArtifacts: [], gates: [TYPECHECK, TEST],
      runs: [record({ findings: [{ id: "F1", severity: "fatal", problem: "junk" }] as unknown as GateRun["findings"] })],
      evidence: [], repairs: [], budget: { max: 3, used: 0 }, status: "active",
    })!;
    expect(junkSeverity.runs[0]?.state).toBe("invalid");
    expect(junkSeverity.runs[0]?.invalidReason).toBe("malformed-finding");
    const junkWaiver = normalizeQuality({
      version: 1, outOfScope: [], allowedArtifacts: [], gates: [TYPECHECK, TEST],
      runs: [record({ state: "waived", waiver: { by: "user", reason: "", at: at(8) } })],
      evidence: [], repairs: [], budget: { max: 3, used: 0 }, status: "active",
    })!;
    expect(junkWaiver.runs[0]?.state).toBe("invalid");
    expect(junkWaiver.runs[0]?.invalidReason).toBe("malformed-waiver");
    // Unknown incoming invalidReason is dropped and re-derived from shape.
    const selfReported = normalizeQuality({
      version: 1, outOfScope: [], allowedArtifacts: [], gates: [TYPECHECK, TEST],
      runs: [record({ state: "passed", invalidReason: "malformed-finding" } as Partial<GateRun>)],
      evidence: [], repairs: [], budget: { max: 3, used: 0 }, status: "active",
    })!;
    expect(selfReported.runs[0]?.state).toBe("passed");
    expect(selfReported.runs[0]?.invalidReason).toBeUndefined();
  });

  it("an invalid record on an OPTIONAL gate still needs a human (B: required/optional scanned)", () => {
    const base = clean(gated(allDone()));
    const optGate: GateSpec = { id: "opt-review", kind: "review", title: "Optional second look", required: false, source: "team" };
    const run = {
      ...base,
      quality: normalizeQuality({
        ...base.quality!,
        gates: [...base.quality!.gates, optGate],
        runs: [...base.quality!.runs, record({ id: "GO1", seq: 9, gateId: "opt-review", findings: [{ id: "F9", severity: "fatal", problem: "junk" }] as unknown as GateRun["findings"] })],
        status: "active",
      })!,
    };
    expect(qualityStatus(run)).toBe("needs-human");
    expect(runFinished(run)).toBe(false);
    expect(auditDelivery(run, at(9)).verdict).toBe("needs-human");
  });

  it("an invalid record on a SUPERSEDED revision still needs a human (B: latest/superseded scanned)", () => {
    const base = clean(gated(allDone()));
    // The persisted path is what normalizeQuality reads back from disk: the
    // junk-severity record on revision 0 (superseded by G1 at revision 1)
    // becomes invalid there.
    const run = {
      ...base,
      quality: normalizeQuality({
        ...base.quality!,
        runs: [...base.quality!.runs, record({ id: "GOLD", seq: 9, gateId: "typecheck", taskId: "T1", taskRevision: 0, findings: [{ id: "F0", severity: "fatal", problem: "junk" }] as unknown as GateRun["findings"] })],
        status: "active",
      })!,
    };
    expect(run.quality!.runs.find((entry) => entry.id === "GOLD")?.state).toBe("invalid");
    expect(qualityStatus(run)).toBe("needs-human");
    expect(runFinished(run)).toBe(false);
    expect(auditDelivery(run, at(9)).verdict).not.toBe("pass");
  });

  it("a replayed malformed result stays idempotent (normalization before the replay compare)", () => {
    const run = clean(gated(allDone()));
    const badInput = {
      gateId: "typecheck", taskId: "T1", taskRevision: 1, state: "passed" as const, by: "plugin" as const,
      summary: "looks fine", findings: [{ id: "F1", severity: "fatal", problem: "junk" }] as unknown as GateResultInput["findings"],
    };
    const first = applyGateResult(run, result(badInput), at(5));
    const invalids = first.run.quality!.runs.filter((entry) => entry.state === "invalid");
    expect(invalids).toHaveLength(1);
    const again = applyGateResult(first.run, result(badInput), at(6));
    expect(again.run.quality!.runs).toHaveLength(first.run.quality!.runs.length);
    expect(again.run.quality!.runs.filter((entry) => entry.state === "invalid")).toHaveLength(1);
  });
});

describe("round 7 QA: findings shapes, invalid routing, garbage-proof evaluators", () => {
  const JUNK_FINDINGS: unknown[] = [
    { id: "F1", severity: "high", problem: "not a container" }, // bare object container
    "severity high, but a string",
    42,
    null,
    [{ id: "F1", severity: "high", problem: "ok" }, null],
    [{ id: "F1", severity: "high", problem: "ok" }, undefined],
    [{ id: "F1", severity: "high", problem: "ok" }, 42],
    [{ id: "F1", severity: "high", problem: "ok" }, "junk entry"],
    [{ id: "F1", severity: "high", problem: "ok" }, { id: "F2", severity: "fatal", problem: "junk severity" }],
  ];

  it("malformed findings containers/entries fail closed on the LIVE path without throwing (blocker)", () => {
    for (const [index, junk] of JUNK_FINDINGS.entries()) {
      const run = clean(gated(allDone()));
      const bad = applyGateResult(run, result({ state: "passed", summary: "looks fine", findings: junk as GateResultInput["findings"] }), at(5));
      const invalid = bad.run.quality!.runs.filter((entry) => entry.state === "invalid");
      expect(invalid, `junk#${index}`).toHaveLength(1);
      expect(invalid[0]?.invalidReason, `junk#${index}`).toBe("malformed-finding");
      expect(qualityStatus(bad.run), `junk#${index}`).toBe("needs-human");
      expect(runFinished(bad.run), `junk#${index}`).toBe(false);
      expect(auditDelivery(bad.run, at(6)).verdict, `junk#${index}`).toBe("needs-human");
    }
    // undefined still means "no findings" — a clean result stays clean.
    const ok = { ...applyGateResult(clean(gated(allDone())), result({ state: "passed", summary: "clean" }), at(5)).run, round: 2 };
    expect(qualityStatus(ok)).not.toBe("needs-human");
    expect(runFinished(ok)).toBe(true);
    expect(auditDelivery(ok, at(6)).verdict).toBe("pass");
  });

  it("malformed findings containers/entries fail closed on the PERSISTED path without throwing (blocker)", () => {
    for (const [index, junk] of JUNK_FINDINGS.entries()) {
      const quality = normalizeQuality({
        version: 1, outOfScope: [], allowedArtifacts: [], gates: [TYPECHECK, TEST],
        runs: [record({ state: "passed", summary: "looks fine", findings: junk as GateRun["findings"] })],
        evidence: [], repairs: [], budget: { max: 3, used: 0 }, status: "active",
      });
      expect(quality, `junk#${index}`).not.toBeNull();
      expect(quality!.runs[0]?.state, `junk#${index}`).toBe("invalid");
      expect(quality!.runs[0]?.invalidReason, `junk#${index}`).toBe("malformed-finding");
      const run = { ...clean(gated(allDone())), quality };
      expect(auditDelivery(run, at(9)).verdict, `junk#${index}`).toBe("needs-human");
      expect(runFinished(run), `junk#${index}`).toBe(false);
    }
    // Round-trip stable: re-normalizing a malformed record keeps invalid + reason.
    const once = normalizeQuality({ version: 1, outOfScope: [], allowedArtifacts: [], gates: [TYPECHECK, TEST], runs: [record({ findings: "junk" as unknown as GateRun["findings"] })], evidence: [], repairs: [], budget: { max: 3, used: 0 }, status: "active" })!;
    const twice = normalizeQuality(once)!;
    expect(twice.runs[0]?.state).toBe("invalid");
    expect(twice.runs[0]?.invalidReason).toBe("malformed-finding");
  });

  it("a scope invalid (no invalidReason) routes as failed and stays repairable (high)", () => {
    const base = clean(gated(allDone()));
    const run = { ...base, quality: { ...base.quality!, runs: base.quality!.runs.map((entry) => (entry.id === "G1" ? { ...entry, state: "invalid" as const, invalidReason: undefined } : entry)) } };
    expect(verificationOf(run, run.tasks[0]!)).toBe("failed");
    expect(qualityStatus(run)).not.toBe("needs-human");
    expect(auditDelivery(run, at(9)).verdict).toBe("fail");
    expect(requestRepair(run, "T1", { gateRunId: "G1" }, at(10)).action).toBe("repair");
    expect(runFinished(run)).toBe(false);
  });

  it("protocol-malformed invalid routes to needs-human and requestRepair refuses to repair (high)", () => {
    for (const reason of ["malformed-finding", "malformed-waiver", "malformed-applies"] as const) {
      const base = clean(gated(allDone()));
      const run = { ...base, quality: { ...base.quality!, runs: base.quality!.runs.map((entry) => (entry.id === "G1" ? { ...entry, state: "invalid" as const, invalidReason: reason } : entry)) } };
      expect(verificationOf(run, run.tasks[0]!), reason).toBe("needs-human");
      expect(qualityStatus(run), reason).toBe("needs-human");
      expect(auditDelivery(run, at(9)).verdict, reason).toBe("needs-human");
      const repair = requestRepair(run, "T1", { gateRunId: "G1" }, at(10));
      expect(repair.action, reason).toBe("needs-human");
      expect(repair.run.quality!.budget.used, reason).toBe(0);
    }
  });

  it("audit copy: a malformed invalid on an optional gate is never 'non-blocking' (medium)", () => {
    const base = clean(gated(allDone()));
    const optGate: GateSpec = { id: "opt", kind: "command", command: "npm run -s opt", title: "Optional", required: false, source: "team" };
    const addOpt = (state: GateRun["state"], invalidReason?: GateRun["invalidReason"]) => ({
      ...base,
      quality: normalizeQuality({ ...base.quality!, gates: [...base.quality!.gates, optGate], runs: [...base.quality!.runs, record({ id: "GO1", seq: 9, gateId: "opt", state, invalidReason })], status: "active" })!,
    });
    const malformedAudit = auditDelivery(addOpt("invalid", "malformed-finding"), at(9));
    expect(malformedAudit.verdict).toBe("needs-human");
    const text = malformedAudit.gaps.join("\n");
    expect(text).toContain("malformed (malformed-finding)");
    expect(text).toContain("needs-human");
    expect(text).not.toContain("non-blocking");
    // A scope invalid on an optional gate may keep the non-blocking wording.
    const scopeAudit = auditDelivery(addOpt("invalid", undefined), at(9));
    expect(scopeAudit.gaps.join("\n")).toContain("failed (non-blocking)");
  });

  it("invariant: no JSON garbage in GateRun/Evidence/Finding/GateSpec fields can crash the evaluators (全函数)", () => {
    const GARBAGE: unknown[] = [null, 42, "junk", true, {}, { a: { b: [{ c: 42 }] } }, [], ["x"], [{}], [{ severity: { deep: true } }], "true", "false", 0, 1];
    const injections: { label: string; apply: (run: Run) => Run }[] = [];
    const runFields = ["id", "seq", "gateId", "kind", "taskId", "taskRevision", "digest", "state", "by", "startedAt", "finishedAt", "exitCode", "durationMs", "summary", "evidence", "findings", "findingsRaw", "waiver", "independence", "invalidReason"] as const;
    for (const field of runFields)
      for (const garbage of GARBAGE)
        injections.push({
          label: `GateRun.${field}=${JSON.stringify(garbage)?.slice(0, 20)}`,
          apply: (run) => ({ ...run, quality: { ...run.quality!, runs: run.quality!.runs.map((entry, index) => (index === 0 ? ({ ...entry, [field]: garbage } as GateRun) : entry)) } }),
        });
    const evidenceFields = ["id", "kind", "gateRunId", "taskId", "taskRevision", "path", "sha256", "size", "content", "file", "capturedAt", "capturedBy"] as const;
    for (const field of evidenceFields)
      for (const garbage of GARBAGE)
        injections.push({
          label: `Evidence.${field}=${JSON.stringify(garbage)?.slice(0, 20)}`,
          apply: (run) => ({
            ...run,
            quality: {
              ...run.quality!,
              evidence: [{ id: "EX1", kind: "changed-paths", gateRunId: "G1", taskId: "T1", taskRevision: 0, content: JSON.stringify(["src/api.ts"]), capturedAt: T0, capturedBy: "plugin", [field]: garbage } as RunQuality["evidence"][number]],
            },
          }),
        });
    const findingFields = ["id", "severity", "path", "line", "problem", "requiredFix", "resolved"] as const;
    for (const field of findingFields)
      for (const garbage of GARBAGE)
        injections.push({
          label: `Finding.${field}=${JSON.stringify(garbage)?.slice(0, 20)}`,
          apply: (run) => ({
            ...run,
            quality: {
              ...run.quality!,
              runs: run.quality!.runs.map((entry, index) => (index === 0 ? { ...entry, findings: [{ id: "F1", severity: "low", problem: "p", resolved: false, [field]: garbage }] as GateRun["findings"] } : entry)),
            },
          }),
        });
    const specFields = ["id", "title", "kind", "command", "commandGateId", "timeoutMs", "applies", "required", "source"] as const;
    for (const field of specFields)
      for (const garbage of GARBAGE)
        injections.push({
          label: `GateSpec.${field}=${JSON.stringify(garbage)?.slice(0, 20)}`,
          apply: (run) => ({ ...run, quality: { ...run.quality!, gates: run.quality!.gates.map((gate, index) => (index === 0 ? ({ ...gate, [field]: garbage } as GateSpec) : gate)) } }),
        });

    const base = clean(gated(allDone()));
    for (const { label, apply } of injections) {
      const raw = apply(base);
      let verdict: string | undefined;
      expect(() => { verdict = auditDelivery(raw, at(9)).verdict; }, label).not.toThrow();
      expect(() => qualityStatus(raw), label).not.toThrow();
      expect(() => qualityBlocksFinish(raw), label).not.toThrow();
      expect(["pass", "fail", "needs-human"], label).toContain(verdict);
      const normalized = normalizeQuality(raw.quality!);
      if (normalized) {
        expect(["pass", "fail", "needs-human"], `${label} (normalized)`).toContain(auditDelivery({ ...raw, quality: normalized }, at(9)).verdict);
      }
    }
  });
});

describe("round 8 QA: resolved boolean-only, malformed-state, review invalid routing", () => {
  // QA round 8 probe set: every junk `resolved` value on a HIGH finding must
  // fail closed on BOTH the live and the persisted path — the old truthy
  // `if (finding.resolved) continue` made "true"/1/{}/[] silently pass.
  const RESOLVED_JUNK: unknown[] = ["true", "false", 1, 0, {}, [], null, undefined];

  it("non-boolean `resolved` is malformed AND unresolved on the LIVE path — never passes (blocker)", () => {
    for (const [index, resolved] of RESOLVED_JUNK.entries()) {
      const run = clean(gated(allDone()));
      const bad = applyGateResult(
        run,
        result({ state: "passed", summary: "looks resolved", findings: [{ id: "F1", severity: "high", problem: "leak", resolved }] as unknown as GateResultInput["findings"] }),
        at(5),
      );
      const invalid = bad.run.quality!.runs.filter((entry) => entry.state === "invalid");
      expect(invalid, `resolved#${index} (${String(resolved)})`).toHaveLength(1);
      expect(invalid[0]?.invalidReason, `resolved#${index} (${String(resolved)})`).toBe("malformed-finding");
      expect(qualityStatus(bad.run), `resolved#${index} (${String(resolved)})`).toBe("needs-human");
      expect(runFinished(bad.run), `resolved#${index} (${String(resolved)})`).toBe(false);
      expect(auditDelivery(bad.run, at(6)).verdict, `resolved#${index} (${String(resolved)})`).toBe("needs-human");
    }
    // Boolean `resolved` keeps working: true resolves, false blocks.
    const withFalse = { ...applyGateResult(clean(gated(allDone())), result({ state: "passed", summary: "open leak", findings: [{ id: "F1", severity: "high", problem: "leak", resolved: false }] }), at(5)).run, round: 2 };
    expect(qualityStatus(withFalse)).not.toBe("needs-human");
    expect(auditDelivery(withFalse, at(6)).verdict).toBe("fail");
    expect(runFinished(withFalse)).toBe(false);
    const withTrue = { ...applyGateResult(clean(gated(allDone())), result({ state: "passed", summary: "fixed leak", findings: [{ id: "F1", severity: "high", problem: "leak", resolved: true }] }), at(5)).run, round: 2 };
    expect(auditDelivery(withTrue, at(6)).verdict).toBe("pass");
    expect(runFinished(withTrue)).toBe(true);
  });

  it("non-boolean `resolved` is malformed AND unresolved on the PERSISTED path — never passes (blocker)", () => {
    for (const [index, resolved] of RESOLVED_JUNK.entries()) {
      const quality = normalizeQuality({
        version: 1, outOfScope: [], allowedArtifacts: [], gates: [TYPECHECK, TEST],
        runs: [record({ state: "passed", summary: "looks resolved", findings: [{ id: "F1", severity: "high", problem: "leak", resolved } as unknown as GateRun["findings"][number]] })],
        evidence: [], repairs: [], budget: { max: 3, used: 0 }, status: "active",
      });
      expect(quality, `resolved#${index} (${String(resolved)})`).not.toBeNull();
      expect(quality!.runs[0]?.state, `resolved#${index} (${String(resolved)})`).toBe("invalid");
      expect(quality!.runs[0]?.invalidReason, `resolved#${index} (${String(resolved)})`).toBe("malformed-finding");
      const run = { ...clean(gated(allDone())), quality };
      expect(auditDelivery(run, at(9)).verdict, `resolved#${index} (${String(resolved)})`).toBe("needs-human");
      expect(runFinished(run), `resolved#${index} (${String(resolved)})`).toBe(false);
    }
  });

  it("unknown gate state is a protocol malformation: invalid + malformed-state, needs-human, unrepairable (medium ②)", () => {
    const base = clean(gated(allDone()));
    const bad = applyGateResult(base, result({ state: "done-ish" as unknown as GateResultInput["state"], summary: "trust me" }), at(5));
    const stored = bad.run.quality!.runs.find((entry) => entry.state === "invalid");
    expect(stored?.state).toBe("invalid");
    expect(stored?.invalidReason).toBe("malformed-state");
    expect(qualityStatus(bad.run)).toBe("needs-human");
    expect(verificationOf(bad.run, bad.run.tasks[0]!)).toBe("needs-human");
    const repair = requestRepair(bad.run, "T1", { gateRunId: "G1" }, at(10));
    expect(repair.action).toBe("needs-human");
    expect(repair.run.quality!.budget.used).toBe(0);
    const persisted = normalizeQuality({ ...bad.run.quality!, status: "active" })!;
    expect(persisted.runs.find((entry) => entry.state === "invalid")?.state).toBe("invalid");
    expect(persisted.runs.find((entry) => entry.state === "invalid")?.invalidReason).toBe("malformed-state");
  });

  it("a review-gate bare invalid is needs-human everywhere, including verificationOf (medium ②a)", () => {
    const reviewGate: GateSpec = { id: "security-review", kind: "review", title: "Security review", required: true, applies: { files: ["src/"] }, source: "lead" };
    const base = clean(gated(allDone()));
    const run = {
      ...base,
      quality: normalizeQuality({
        ...base.quality!,
        gates: [...base.quality!.gates, reviewGate],
        runs: [...base.quality!.runs, { ...record({ id: "GR2", seq: 8, gateId: "security-review", state: "invalid", summary: "reviewer crashed" }), invalidReason: undefined }],
        status: "active",
      })!,
    };
    expect(verificationOf(run, run.tasks[0]!)).toBe("needs-human");
    expect(qualityStatus(run)).toBe("needs-human");
    expect(auditDelivery(run, at(9)).verdict).toBe("needs-human");
    expect(requestRepair(run, "T1", { gateRunId: "GR2" }, at(10)).action).toBe("needs-human");
    expect(runFinished(run)).toBe(false);
  });

  it("raw diagnostics survive: findingsRaw keeps dropped non-object entries without changing the verdict (low)", () => {
    const junkFindings = [{ id: "F1", severity: "high", problem: "real", resolved: false }, "junk entry", 42, null] as unknown as GateResultInput["findings"];
    const bad = applyGateResult(clean(gated(allDone())), result({ state: "passed", summary: "mixed", findings: junkFindings }), at(5));
    const stored = bad.run.quality!.runs.find((entry) => entry.state === "invalid")!;
    expect(stored.state).toBe("invalid");
    expect(stored.findingsRaw).toEqual([{ id: "F1", severity: "high", problem: "real", resolved: false }, "junk entry", 42, null]);
    const roundTripped = normalizeQuality({ ...bad.run.quality!, status: "active" })!;
    expect(roundTripped.runs.find((entry) => entry.state === "invalid")?.findingsRaw).toEqual(stored.findingsRaw);
    // A clean result carries no findingsRaw noise.
    const ok = applyGateResult(clean(gated(allDone())), result({ state: "passed", summary: "clean" }), at(5));
    expect(ok.run.quality!.runs.every((entry) => entry.findingsRaw === undefined)).toBe(true);
  });
});
