import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { addTasks, claimTask, completeTask, createRun, normalizeRun, upsertMember, type Brief, type Run } from "../src/shared/collab";
import { logEvents, traceRun } from "../src/shared/flow";
import {
  applyGateResult, auditDelivery, classifyPath, covers, forbiddenOf, gateApplies, gatesOn, MAX_REPAIRS, MAX_TIMEOUT_MS,
  normalizeQuality, pendingGates, pickReviewer, requestRepair, resolveGates, scopeOf, staleRuns, traceQuality,
  type GateResultInput, type GateRun, type GateSpec, type RunQuality, type TaskVerification,
} from "../src/shared/quality";

const T0 = "2026-11-14T10:00:00.000Z";
const at = (seconds: number) => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const brief: Brief = { title: "Login", goal: "Users sign in", requirements: ["Form"], acceptance: ["Sign-in works", "Session persists"], constraints: [], outOfScope: ["docs/"], userConfirmation: "yes, go" };

const TYPECHECK: GateSpec = { id: "typecheck", kind: "command", command: "npm run -s typecheck", required: true, applies: { files: ["src/"] }, source: "team" };
const TEST: GateSpec = { id: "test", kind: "command", command: "npm test", required: true, applies: { files: ["src/"] }, source: "team" };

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

/** Turns a run into a gated one: the team's command gates plus the brief's acceptance lines. */
const gated = (run: Run, overrides: Partial<RunQuality> = {}, gates: GateSpec[] = [TYPECHECK, TEST]): Run => ({
  ...run,
  quality: { ...normalizeQuality({})!, gates: resolveGates({ gates }, run.brief ?? null), ...overrides },
});

const gateById = (run: Run, id: string) => run.quality?.gates.find((gate) => gate.id === id)!;

/** Marks a task's verification by hand (what repairs and older versions may have left on disk). */
const withVerification = (run: Run, taskId: string, verification: Partial<TaskVerification>): Run => ({
  ...run,
  tasks: run.tasks.map((task) => (task.id === taskId ? { ...task, verification: { state: "pending", revision: 0, gateRuns: [], at: T0, ...verification } } : task)),
});

/** A terminal gate result for T1 at revision 0. */
const result = (over: Partial<GateResultInput> = {}): GateResultInput => ({
  gateId: "typecheck", taskId: "T1", taskRevision: 0, state: "passed", summary: "ok", evidence: ["E1"], seq: 1, ...over,
});

/** Evidence the plugin collected: one change set. */
const changed = (run: Run, paths: string[]): RunQuality["evidence"] => [{ id: "E1", kind: "changed-paths", by: "plugin", at: T0, content: JSON.stringify(paths) }];

/** Marks every task done and gate-verified, and both acceptance lines passed — a clean delivery to poke holes in. */
const clean = (run: Run): Run => {
  const quality = run.quality!;
  const runs: GateRun[] = [
    { id: "G1", seq: 1, gateId: "typecheck", taskId: "T1", taskRevision: 0, state: "passed", startedAt: T0, finishedAt: T0, by: "plugin", evidence: [], findings: [] },
    { id: "G2", seq: 2, gateId: "test", taskId: "T1", taskRevision: 0, state: "passed", startedAt: T0, finishedAt: T0, by: "plugin", evidence: [], findings: [] },
    { id: "G3", seq: 3, gateId: "acceptance:1", taskId: null, taskRevision: 0, state: "passed", startedAt: T0, finishedAt: T0, by: "plugin", evidence: [], findings: [] },
    { id: "G4", seq: 4, gateId: "acceptance:2", taskId: null, taskRevision: 0, state: "passed", startedAt: T0, finishedAt: T0, by: "plugin", evidence: [], findings: [] },
  ];
  return {
    ...run,
    tasks: run.tasks.map((task) => ({ ...task, state: "done", verification: { state: "passed", revision: 0, gateRuns: ["G1", "G2"], at: T0 } })),
    quality: { ...quality, runs },
  };
};

describe("resolveGates", () => {
  it("merges the team's gates, the brief's acceptance lines, and the lead's additions, deduped by id", () => {
    const gates = resolveGates(
      { gates: [TYPECHECK, { ...TYPECHECK, command: "other" }, TEST] },
      brief,
      [{ id: "typecheck", kind: "command", command: "echo lead", required: true, source: "lead" }, { id: "lint", kind: "command", command: "npm run lint", required: false, source: "lead" }],
    );
    expect(gates.map((gate) => gate.id)).toEqual(["typecheck", "test", "acceptance:1", "acceptance:2", "lint"]);
    expect(gates[0]?.command).toBe("npm run -s typecheck");
    expect(gates.find((gate) => gate.id === "acceptance:1")).toMatchObject({ kind: "acceptance", required: true, source: "brief", title: "Sign-in works" });
    expect(gates.find((gate) => gate.id === "lint")).toMatchObject({ required: false, source: "lead" });
  });

  it("drops a command gate with no command, fills required, and clamps the timeout", () => {
    const gates = resolveGates({ gates: [
      { id: "broken", kind: "command", required: true, source: "team" },
      { id: "clamped", kind: "command", command: "x", timeoutMs: 999_999_999, required: true, source: "team" },
      { id: "floored", kind: "command", command: "x", timeoutMs: 0.4, required: true, source: "team" },
    ] }, null);
    expect(gates.map((gate) => gate.id)).toEqual(["clamped", "floored"]);
    expect(gates[0]?.timeoutMs).toBe(MAX_TIMEOUT_MS);
    expect(gates[1]?.timeoutMs).toBe(1);
    expect(gates.every((gate) => typeof gate.required === "boolean")).toBe(true);
  });
});

describe("path classification", () => {
  const scope = { inScope: ["src/"], outOfScope: ["docs/"], forbidden: ["dist/", "node_modules/", ".env*"] };

  it("sorts each changed path into in-scope, out-of-scope, forbidden, or illegal", () => {
    expect(classifyPath("src/api.ts", scope)).toBe("in-scope");
    expect(classifyPath("src/deep/nested.ts", scope)).toBe("in-scope");
    expect(classifyPath("docs/guide.md", scope)).toBe("out-of-scope");
    expect(classifyPath("README.md", scope)).toBe("out-of-scope");
    expect(classifyPath("dist/report.js", scope)).toBe("forbidden");
    expect(classifyPath(".env", scope)).toBe("forbidden");
    expect(classifyPath("../outside.ts", scope)).toBe("illegal");
    expect(classifyPath("/etc/passwd", scope)).toBe("illegal");
    expect(classifyPath("C:\\temp\\x", scope)).toBe("illegal");
    expect(classifyPath("src/../.env", scope)).toBe("illegal");
  });

  it("prefers illegal over forbidden, and forbidden over out-of-scope", () => {
    expect(classifyPath("../dist/x", scope)).toBe("illegal");
    expect(classifyPath("dist/docs.md", scope)).toBe("forbidden");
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
    expect(forbiddenOf(gated(plain()))).toEqual(["node_modules/", "dist/", "build/", "out/", "coverage/", ".git/", ".orca/", ".agents/runs/", ".env*", "secrets/", "*.key", "*.pem"]);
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

  it("treats a task with no files as covering the workspace, and other tasks' files as out of scope", () => {
    const run = gated(plain());
    expect(classifyPath("src/other.ts", scopeOf(run, run.tasks[0]!))).toBe("out-of-scope");
    const bare = { ...run, tasks: run.tasks.map((task) => ({ ...task, files: [] })) };
    expect(classifyPath("anything/at/all.ts", scopeOf(bare, bare.tasks[0]!))).toBe("in-scope");
  });
});

describe("covers requires the changed paths to be a superset", () => {
  it("covers a required file through a folder prefix but not through a sibling (S1-e)", () => {
    expect(covers(["src/"], ["src/api.ts", "src/other.ts"])).toBe(true);
    expect(covers(["src/api.ts"], ["src/api.ts"])).toBe(true);
    expect(covers(["src/b.ts"], ["src/a.ts"])).toBe(false);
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
    expect(gateApplies(gateById(run, "acceptance:1"), task)).toBe(false);
  });

  it("lists done tasks whose verification is missing or pending, and nothing when gates are off or none are done", () => {
    expect(pendingGates(gated(plain(true)))).toEqual(["T1"]);
    expect(pendingGates(gated(plain(true), {}, []))).toEqual(["T1"]);
    expect(pendingGates(gated(plain(false)))).toEqual([]);
    expect(pendingGates(plain(true))).toEqual([]);
    expect(gatesOn(plain(true))).toBe(false);
    expect(gatesOn(gated(plain(true), { status: "off" }))).toBe(false);
  });

  it("reports a task's gate results as stale once a repair moved its revision or digest (fencing)", () => {
    const run = withVerification(gated(plain(true)), "T1", { revision: 2 });
    const history = { ...run.quality!, runs: [{ id: "G0", seq: 0, gateId: "typecheck", taskId: "T1", taskRevision: 1, state: "passed", startedAt: T0, finishedAt: T0, evidence: [], findings: [] } as GateRun] };
    expect(staleRuns({ ...run, quality: history }, "T1").map((entry) => entry.id)).toEqual(["G0"]);
    const digested = withVerification(gated(plain(true)), "T1", { revision: 1, digest: "abc" });
    const old = { ...digested.quality!, runs: [{ id: "G0", seq: 0, gateId: "typecheck", taskId: "T1", taskRevision: 1, digest: "zzz", state: "passed", startedAt: T0, finishedAt: T0, evidence: [], findings: [] } as GateRun] };
    expect(staleRuns({ ...digested, quality: old }, "T1").map((entry) => entry.id)).toEqual(["G0"]);
    expect(staleRuns(gated(plain(true)), "T2")).toEqual([]);
    expect(staleRuns(plain(true), "T1")).toEqual([]);
  });
});

describe("applyGateResult fences, dedupes, and recomputes verification", () => {
  it("records the result, recomputes the task's verification to passed, and stamps gateRuns", () => {
    // One required gate, so a single passing result verifies the task.
    const { run, rejected } = applyGateResult(gated(plain(true), {}, [TYPECHECK]), result(), at(1));
    expect(rejected).toBeUndefined();
    const task = run.tasks.find((entry) => entry.id === "T1")!;
    expect(task.verification).toMatchObject({ state: "passed", revision: 0 });
    expect(task.verification?.gateRuns).toEqual(["G1"]);
    expect(run.quality?.runs).toHaveLength(1);
    expect(run.quality?.runs[0]).toMatchObject({ gateId: "typecheck", state: "passed", evidence: ["E1"], by: "plugin" });
    expect(run.updatedAt).toBe(at(1));
  });

  it("completes the queued record the plugin opened, by id", () => {
    const queued: RunQuality["runs"] = [{ id: "G7", seq: 7, gateId: "typecheck", taskId: "T1", taskRevision: 0, state: "running", startedAt: T0, evidence: [], findings: [] }];
    const open = gated(plain(true), { runs: queued }, [TYPECHECK]);
    const { run, rejected } = applyGateResult(open, result({ id: "G7", seq: 9 }), at(1));
    expect(rejected).toBeUndefined();
    expect(run.quality?.runs).toEqual([expect.objectContaining({ id: "G7", state: "passed", seq: 7 })]);
    expect(run.tasks.find((entry) => entry.id === "T1")?.verification?.state).toBe("passed");
  });

  it("rejects an unknown gate, a result for no open record, and a mismatched id, leaving the run alone", () => {
    const run = gated(plain(true));
    expect(applyGateResult(run, result({ gateId: "nope" }), at(1))).toMatchObject({ rejected: "unknown", run });
    expect(applyGateResult(run, result({ id: "G404" }), at(1))).toMatchObject({ rejected: "not-running", run });
    expect(applyGateResult(plain(true), result(), at(1)).rejected).toBe("unknown");
    const queued: RunQuality["runs"] = [{ id: "G7", seq: 7, gateId: "test", taskId: "T1", taskRevision: 0, state: "running", startedAt: T0, evidence: [], findings: [] }];
    expect(applyGateResult(gated(plain(true), { runs: queued }), result({ id: "G7" }), at(1))).toMatchObject({ rejected: "not-running", run: expect.objectContaining({}) });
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
    const first = applyGateResult(gated(plain(true)), result(), at(1)).run;
    const replay = applyGateResult(first, result(), at(2));
    expect(replay.rejected).toBeUndefined();
    expect(replay.run).toBe(first);
    const again = applyGateResult(first, result({ id: "G1" }), at(3));
    expect(again.run).toBe(first);
  });

  it("orders same-timestamp results by seq: the higher seq is the latest verdict (S1-a)", () => {
    const one = gated(plain(true), {}, [TYPECHECK]);
    const failedThenPassed = applyGateResult(applyGateResult(one, result({ state: "failed", seq: 1 }), T0).run, result({ seq: 2 }), T0);
    expect(failedThenPassed.run.tasks.find((entry) => entry.id === "T1")?.verification?.state).toBe("passed");
    const passedThenFailed = applyGateResult(applyGateResult(one, result({ seq: 1 }), T0).run, result({ state: "failed", seq: 2 }), T0);
    expect(passedThenFailed.run.tasks.find((entry) => entry.id === "T1")?.verification?.state).toBe("failed");
    expect(passedThenFailed.run.tasks.find((entry) => entry.id === "T1")?.verification?.gateRuns).toEqual(["G1", "G2"]);
  });

  it("flips the run to needs-human on an infra error and marks the verification needs-human", () => {
    const run = applyGateResult(gated(plain(true)), result({ state: "infra-error", summary: "npm not found" }), at(1)).run;
    expect(run.quality?.status).toBe("needs-human");
    expect(run.tasks.find((entry) => entry.id === "T1")?.verification?.state).toBe("needs-human");
    const audit = auditDelivery(run, at(2));
    expect(audit.verdict).toBe("needs-human");
  });

  it("counts every required gate of the task: a failed one keeps the task unverified", () => {
    const { run } = applyGateResult(gated(plain(true)), result({ state: "passed", seq: 1 }), at(1));
    const withTest = applyGateResult(run, result({ gateId: "test", state: "failed", seq: 2, summary: "2 tests failed" }), at(2)).run;
    expect(withTest.tasks.find((entry) => entry.id === "T1")?.verification).toMatchObject({ state: "failed" });
    expect(pendingGates(withTest)).toEqual([]);
    // A required gate that doesn't apply to T1 (it is scoped to docs/) is not counted against it.
    const docs = gated(plain(true), {}, [TYPECHECK, { id: "docs", kind: "command", command: "txt", required: true, applies: { files: ["docs/"] }, source: "team" }]);
    const docsGate = applyGateResult(docs, result({ gateId: "docs", taskId: "T2", taskRevision: 0, seq: 1 }), at(1)).run;
    expect(docsGate.tasks.find((entry) => entry.id === "T1")?.verification).toBeUndefined();
    expect(docsGate.tasks.find((entry) => entry.id === "T2")?.verification).toMatchObject({ state: "passed" });
  });
});

describe("requestRepair spends the budget and honors infra errors", () => {
  it("records a repair and increments the used budget while it lasts", () => {
    const run = gated(plain(true));
    const first = requestRepair(run, "T1", { gateRunId: "G1", findingIds: [] }, at(1));
    expect(first.action).toBe("repair");
    expect(first.run.quality?.budget).toEqual({ max: MAX_REPAIRS, used: 1 });
    expect(first.run.quality?.repairs).toEqual([expect.objectContaining({ taskId: "T1", revision: 0, seq: 1 })]);
    const spent = { ...first.run.quality!, budget: { max: 2, used: 2 } };
    expect(requestRepair({ ...first.run, quality: spent }, "T1", {}, at(2))).toMatchObject({ action: "needs-human" });
    expect(requestRepair({ ...first.run, quality: spent }, "T1", {}, at(2)).run.quality?.status).toBe("needs-human");
  });

  it("sends an infra error straight to needs-human without spending the budget", () => {
    const run = gated(plain(true), { runs: [{ id: "G1", seq: 1, gateId: "typecheck", taskId: "T1", taskRevision: 0, state: "infra-error", startedAt: T0, finishedAt: T0, evidence: [], findings: [] }] });
    const outcome = requestRepair(run, "T1", { gateRunId: "G1" }, at(1));
    expect(outcome.action).toBe("needs-human");
    expect(outcome.run.quality?.status).toBe("needs-human");
    expect(outcome.run.quality?.budget).toEqual({ max: MAX_REPAIRS, used: 0 });
    expect(outcome.run.quality?.repairs).toEqual([]);
  });
});

describe("pickReviewer keeps reviews independent", () => {
  const reviewed = (run: Run, agentId: string): Run => ({
    ...run,
    quality: {
      ...run.quality!,
      gates: [...run.quality!.gates, { id: "review", kind: "review", required: true, source: "lead" }],
      runs: [{ id: "G9", seq: 9, gateId: "review", taskId: "T1", taskRevision: 0, state: "failed", startedAt: T0, finishedAt: T0, agentId, evidence: [], findings: [] }],
    },
  });

  it("excludes the implementer and the previous reviewer when a fresh member exists (S1-b)", () => {
    const run = reviewed(gated(plain(true)), "m2");
    expect(pickReviewer(run, "T1", ["m1", "m2", "m3"])).toEqual({ agentId: "m3", independence: "ok" });
  });

  it("falls back to the previous reviewer marked best-effort only when nobody fresh is left", () => {
    const run = reviewed(gated(plain(true)), "m2");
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
});

describe("auditDelivery judges the whole delivery, fail-closed", () => {
  const audited = (run: Run, overrides: Partial<RunQuality> = {}, evidence: RunQuality["evidence"] = []) => auditDelivery({ ...run, quality: { ...run.quality!, evidence, ...overrides } }, at(9));

  it("passes a fully verified run with covered acceptance lines", () => {
    const audit = audited(clean(gated(plain(true))));
    expect(audit.verdict).toBe("pass");
    expect(audit.gaps).toEqual([]);
    expect(audit.tasks.map((task) => [task.id, task.covered])).toEqual([["T1", true], ["T2", true]]);
  });

  it("never passes while the run is needs-human or a verification is pending (S1-a)", () => {
    expect(audited(clean(gated(plain(true))), { status: "needs-human" }).verdict).toBe("needs-human");
    const pending = clean(gated(plain(true)));
    const audit = audited({ ...pending, tasks: pending.tasks.map((task) => (task.id === "T1" ? { ...task, verification: { ...task.verification!, state: "pending" } } : task)) });
    expect(audit.verdict).toBe("fail");
    expect(audit.gaps).toContain("T1 is done but not gate-verified (pending)");
    const reopened = audited({ ...clean(gated(plain(true))), tasks: clean(gated(plain(true))).tasks.map((task) => (task.id === "T2" ? { ...task, state: "doing" } : task)) });
    expect(reopened.gaps).toContain("T2 is doing");
    expect(reopened.verdict).toBe("fail");
  });

  it("fails on acceptance lines without a passing gate and reports each line's state", () => {
    const run = clean(gated(plain(true)));
    const quality = { ...run.quality!, runs: run.quality!.runs.filter((entry) => entry.gateId !== "acceptance:2") };
    const audit = audited({ ...run, quality });
    expect(audit.verdict).toBe("fail");
    expect(audit.coverage.map((row) => [row.gateId, row.state])).toEqual([["acceptance:1", "passed"], ["acceptance:2", "missing"]]);
    expect(audit.gaps.some((gap) => gap.includes("Session persists"))).toBe(true);
    const waived = { ...quality, runs: [...quality.runs, { id: "G5", seq: 5, gateId: "acceptance:2", taskId: null, taskRevision: 0, state: "waived", startedAt: T0, finishedAt: T0, evidence: [], findings: [] } as GateRun] };
    expect(audited({ ...run, quality: waived }).verdict).toBe("pass");
  });

  it("fails on forbidden or illegal writes, and releases only what allowedArtifacts lets through (S1-d)", () => {
    const run = clean(gated(plain(true)));
    const bad = audited(run, {}, changed(run, ["src/api.ts", "dist/x.js", ".env"]));
    expect(bad.verdict).toBe("fail");
    expect(bad.forbidden).toEqual(["dist/x.js", ".env"]);
    expect(bad.changedPaths.find((row) => row.path === "dist/x.js")?.classification).toBe("forbidden");
    expect(bad.changedPaths.find((row) => row.path === ".env")?.classification).toBe("forbidden");
    expect(bad.gaps.some((gap) => gap.includes("dist/x.js is in a forbidden zone"))).toBe(true);
    const released = audited(run, { allowedArtifacts: ["dist/"] }, changed(run, ["src/api.ts", "dist/x.js"]));
    expect(released.forbidden).toEqual([]);
    expect(released.changedPaths.find((row) => row.path === "dist/x.js")?.classification).toBe("out-of-scope");
    expect(released.verdict).toBe("pass");
    const illegal = audited(run, { allowedArtifacts: ["dist/"] }, changed(run, ["../escape"]));
    expect(illegal.verdict).toBe("fail");
    expect(illegal.changedPaths.find((row) => row.path === "../escape")?.classification).toBe("illegal");
    const secret = audited(run, { allowedArtifacts: ["dist/", ".env"] }, changed(run, [".env"]));
    expect(secret.verdict).toBe("fail");
  });

  it("fails on unresolved blocker or high findings, and only warns about non-blocking gates", () => {
    const run = clean(gated(plain(true)));
    const withFinding = { ...run.quality!, runs: run.quality!.runs.map((entry) => (entry.id === "G1" ? { ...entry, findings: [{ id: "F1", severity: "blocker" as const, message: "leak" }, { id: "F2", severity: "low" as const, message: "nit" }] } : entry)) };
    const open = audited(run, withFinding);
    expect(open.verdict).toBe("fail");
    expect(open.findings).toEqual([{ id: "F1", gateId: "typecheck", severity: "blocker", resolved: false }, { id: "F2", gateId: "typecheck", severity: "low", resolved: false }]);
    const resolved = { ...withFinding, runs: withFinding.runs.map((entry) => (entry.id === "G1" ? { ...entry, findings: entry.findings.map((finding) => ({ ...finding, resolved: true })) } : entry)) };
    expect(audited(run, resolved).verdict).toBe("pass");
    const warnGate = { ...run.quality!, gates: [...run.quality!.gates, { id: "lint", kind: "command" as const, command: "lint", required: false, source: "lead" as const }], runs: [...run.quality!.runs, { id: "G6", seq: 6, gateId: "lint", taskId: "T1", taskRevision: 0, state: "failed", startedAt: T0, finishedAt: T0, evidence: [], findings: [] } as GateRun] };
    const warned = audited(run, warnGate);
    expect(warned.verdict).toBe("pass");
    expect(warned.gaps).toContain(`gate "lint" failed (non-blocking)`);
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

describe("normalizeRun keeps old runs working and fills the quality defaults", () => {
  it("leaves a run without quality exactly as it was: no quality key, no verification, same behavior", () => {
    const run = plain(true);
    const normalized = normalizeRun(run);
    expect(normalized.quality).toBeUndefined();
    expect(normalized.tasks.every((task) => task.verification === undefined)).toBe(true);
    expect(normalized).toEqual({ ...run, tasks: normalized.tasks });
    expect(pendingGates(normalized)).toEqual([]);
    expect(normalizeRun(normalized)).toEqual(normalized);
  });

  it("fills an old-format quality object with the defaults and keeps unknown fields (round-trip)", () => {
    const old = { ...plain(true), quality: { futureFlag: true } } as unknown as Run;
    const normalized = normalizeRun(old);
    expect(normalized.quality).toMatchObject({ version: 1, status: "active", gates: [], runs: [], evidence: [], repairs: [], outOfScope: [], allowedArtifacts: [], budget: { max: MAX_REPAIRS, used: 0 } });
    expect((normalized.quality as unknown as { futureFlag?: boolean }).futureFlag).toBe(true);
    // And a task verification that predates the revision field still normalizes.
    const withOldVerification = withVerification(normalized, "T1", { state: "passed" });
    const twice = normalizeRun({ ...withOldVerification, quality: { ...withOldVerification.quality!, version: 1 } });
    expect(twice.tasks.find((task) => task.id === "T1")?.verification).toMatchObject({ state: "passed", revision: 0, gateRuns: [] });
  });

  it("keeps a full quality model intact through normalize", () => {
    const run = clean(gated(plain(true)));
    expect(normalizeRun(run).quality).toEqual(run.quality);
  });
});

describe("traceQuality and the flow events", () => {
  it("emits nothing for transient, unchanged, or feature-off states", () => {
    const before = gated(plain(true));
    const running = applyGateResult(before, { ...result({ state: "infra-error" }), state: "passed" }, at(1)).run;
    const queuedOnly = gated(plain(true), { runs: [{ id: "G1", seq: 1, gateId: "typecheck", taskId: "T1", taskRevision: 0, state: "running", startedAt: T0, evidence: [], findings: [] }] });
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
    const waived = { ...before, quality: { ...before.quality!, runs: [{ id: "G1", seq: 1, gateId: "typecheck", taskId: "T1", taskRevision: 0, state: "waived" as const, startedAt: T0, finishedAt: T0, evidence: [], findings: [] }] } };
    expect(traceQuality(before, waived)[0]).toMatchObject({ component: "gates", action: "waive", from: "user" });
    const repaired = requestRepair(afterGate, "T1", { gateRunId: "G1" }, at(2)).run;
    expect(traceQuality(afterGate, repaired)[0]).toMatchObject({ component: "gates", action: "repair", subject: "T1", note: "G1" });
    const attention = { ...afterGate, quality: { ...afterGate.quality!, status: "needs-human" as const } };
    expect(traceQuality(afterGate, attention)[0]).toMatchObject({ component: "gates", action: "attention", note: "needs-human" });
    expect(traceQuality(attention, afterGate)[0]).toMatchObject({ component: "gates", action: "resume", from: "user" });
    const audited = { ...afterGate, quality: { ...afterGate.quality!, audit: { at: at(3), verdict: "pass" as const, tasks: [], coverage: [], changedPaths: [], forbidden: [], findings: [], gaps: [] } } };
    expect(traceQuality(afterGate, audited)[0]).toMatchObject({ component: "audit", action: "audit", subject: "pass" });
    const seen = new Set<string>();
    for (const evidence of afterGate.quality!.evidence) seen.add(evidence.id);
    const withEvidence = { ...before, quality: { ...before.quality!, evidence: changed(before, ["src/api.ts"]) } };
    expect(traceQuality(before, withEvidence)[0]).toMatchObject({ component: "evidence", action: "verify", subject: "E1" });
  });

  it("logs the quality events into the run's flow, in order, and snapshots them", () => {
    const step = (run: Run, change: (current: Run) => Run, seconds: number): Run => {
      const after = change(run);
      return after === run ? run : logEvents(after, traceRun(run, after, "plugin"), at(seconds));
    };
    let run = gated(plain(true));
    run = step(run, (current) => applyGateResult(current, result({ state: "failed", summary: "2 errors", seq: 1 }), at(1)).run, 1);
    run = step(run, (current) => requestRepair(current, "T1", { gateRunId: "G1" }, at(2)).run, 2);
    run = step(run, (current) => applyGateResult(withVerification(current, "T1", { revision: 1 }), result({ taskRevision: 1, seq: 2, summary: "clean" }), at(3)).run, 3);
    const picks = run.events.map((event) => `${event.component}:${event.action}:${event.direction}:${event.from}>${event.to.join("+")}:${event.subject}`);
    expect(picks.filter((pick) => pick.startsWith("gates") || pick.startsWith("audit") || pick.startsWith("tasks"))).toEqual([
      "gates:fail:in:plugin>:T1",
      "gates:repair:in:plugin>:T1",
      "gates:verify:in:plugin>:T1",
    ]);
    expect(picks).toMatchSnapshot();
  });

  it("is pure: quality.ts imports only types from siblings and nothing from node", () => {
    const source = readFileSync(new URL("../src/shared/quality.ts", import.meta.url), "utf8");
    const imports = source.match(/^import .+;$/gm) ?? [];
    expect(imports.length).toBeGreaterThan(0);
    for (const line of imports) expect(line).toMatch(/^import type /);
    expect(source).not.toContain("node:");
  });
});
